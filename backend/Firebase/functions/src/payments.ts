import * as admin from "firebase-admin";
import { logger } from "firebase-functions";
import { onCall, onRequest, HttpsError } from "firebase-functions/v2/https";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { v4 as uuidv4 } from "uuid";
import { randomBytes } from "crypto";

import { createOrder, captureOrder, verifyWebhookSignature, PaymentSource } from "./paypal";
import { createBitOrder, BitNotConfiguredError } from "./bit";
import {
  generateBraintreeClientToken,
  createBraintreeSale,
  BraintreeNotConfiguredError,
  BraintreeCurrencyNotSupportedError,
  generateVaultClientToken,
  vaultPayPalNonce,
  deleteVaultedPaymentMethod,
  createSaleWithVaultedPaymentMethod,
} from "./braintree";
import {
  isTranzilaConfigured,
  isTranzilaWalletEnabled,
  isValidNotifyKey,
  parseTranzilaNotification,
  tranzilaPageBaseUrl,
  tranzilaSupportsCurrency,
  tranzilaTerminalName,
  createHandshake,
  createCardTransaction,
  TranzilaApiError,
} from "./tranzila";
import { PricingDoc, PaymentCheckoutDoc, PurchaseDoc } from "./types";
import { extendLessonMinutes } from "./lessons";

const firestore = admin.firestore();

/** This deployment's own functions, so a staging deploy never hands out
 *  production URLs when PUBLIC_BASE_URL is not set. */
const FUNCTIONS_BASE_URL =
  `https://us-central1-${process.env.GCLOUD_PROJECT ?? "teacher-in-a-moment"}.cloudfunctions.net`;

/** Coerce a value from Firestore (may be string, number, null, undefined) to a safe integer. */
function toSafeMinutes(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Look up a pricing package and create its `paymentCheckouts` doc. Shared by every checkout entry point. */
async function resolvePricingAndCreateCheckout(params: {
  uid: string;
  packageId: string;
  paymentMethod?: string;
  webReturnUrl?: string;
}): Promise<{
  checkoutId: string;
  checkoutRef: FirebaseFirestore.DocumentReference;
  pkg: PricingDoc & { priceCents: number };
}> {
  const packageSnap = await firestore.collection("pricing").doc(params.packageId).get();
  if (!packageSnap.exists) throw new HttpsError("not-found", "Pricing package not found");

  const pkg = packageSnap.data() as PricingDoc;
  // The app hides inactive packages; an older build may still offer one.
  if (pkg.active === false) throw new HttpsError("failed-precondition", "Pricing package is no longer available");
  const minutes = toSafeMinutes(pkg.minutes ?? pkg.minutesGranted);
  // Coerce to number — Firestore may return string if field was set via console
  const priceCents = Math.floor(Number(pkg.priceCents));

  // A code typed into the console can carry stray quotes or spaces (staging's
  // package read `"ILS"`), which no provider recognises: Tranzila was skipped
  // for it and PayPal refused the order. Keep the letters only.
  const currency = String(pkg.currency ?? "").replace(/[^A-Za-z]/g, "").toUpperCase();
  if (!priceCents || priceCents <= 0)
    throw new HttpsError("internal", "Invalid package price");
  if (currency.length !== 3)
    throw new HttpsError("internal", "Invalid package currency");
  if (minutes <= 0)
    throw new HttpsError("internal", "Invalid package minutes");

  logger.info(
    `[payments] package fetched packageId=${params.packageId} priceCents=${priceCents} currency=${currency} minutes=${minutes}`
  );

  const checkoutId = uuidv4();
  const checkoutRef = firestore.collection("paymentCheckouts").doc(checkoutId);
  const checkoutDoc: PaymentCheckoutDoc = {
    uid: params.uid,
    packageId: params.packageId,
    packageType: pkg.type,
    priceCents,
    currency,
    minutes,
    status: "created",
    createdAt: Timestamp.now(),
    paypalOrderId: null,
    // Omit rather than write `undefined` — the plain-PayPal flow sends no
    // wallet, and Firestore rejects undefined field values.
    ...(params.paymentMethod ? { paymentMethod: params.paymentMethod } : {}),
    ...(params.webReturnUrl ? { webReturnUrl: params.webReturnUrl } : {}),
  };
  await checkoutRef.set(checkoutDoc);

  return { checkoutId, checkoutRef, pkg: { ...pkg, priceCents, currency } };
}

/**
 * Credit a completed checkout's minutes to the buyer and record the purchase.
 * Idempotent — safe to call from multiple completion paths (redirect return,
 * webhook, direct confirm) racing on the same checkout.
 */
async function creditCompletedCheckout(params: {
  checkoutRef: FirebaseFirestore.DocumentReference;
  checkout: PaymentCheckoutDoc;
  checkoutId: string;
  provider: PurchaseDoc["provider"];
  providerTransactionId: string;
  extraCheckoutFields?: Record<string, unknown>;
}): Promise<void> {
  const userRef = firestore.collection("users").doc(params.checkout.uid);

  await firestore.runTransaction(async (tx) => {
    const freshSnap = await tx.get(params.checkoutRef);
    if (freshSnap.data()?.status === "completed") return;

    const now = Timestamp.now();
    tx.update(params.checkoutRef, {
      status: "completed",
      completedAt: now,
      updatedAt: now,
      ...(params.provider === "paypal"
        ? { paypalCaptureId: params.providerTransactionId }
        : params.provider === "tranzila"
          ? { tranzilaTransactionId: params.providerTransactionId }
          : { braintreeTransactionId: params.providerTransactionId }),
      ...params.extraCheckoutFields,
    });
    tx.set(
      userRef,
      {
        remainingMinutes: FieldValue.increment(toSafeMinutes(params.checkout.minutes)),
        totalMinutes: FieldValue.increment(toSafeMinutes(params.checkout.minutes)),
      },
      { merge: true }
    );

    const purchaseRef = userRef.collection("purchases").doc(params.checkoutId);
    tx.set(
      purchaseRef,
      {
        pricingOptionId: params.checkout.packageId,
        provider: params.provider,
        amountCents: params.checkout.priceCents,
        currency: params.checkout.currency,
        type: params.checkout.packageType ?? "pay_as_you_go",
        status: "active",
        purchasedAt: now,
        updatedAt: now,
        minutesPurchased: toSafeMinutes(params.checkout.minutes),
        minutesRemaining: toSafeMinutes(params.checkout.minutes),
        minutesUsed: 0,
      },
      { merge: true }
    );
  });

  // A student whose minutes run out mid-lesson is held rather than cut off, so
  // minutes bought during a lesson have to reach that lesson and lift the hold,
  // not merely land in the balance. Best-effort: the purchase is already paid
  // for and credited, and the student can still spend it on the next question.
  await extendLessonMinutes(params.checkout.uid, toSafeMinutes(params.checkout.minutes)).catch(
    (err) =>
      logger.warn(
        `[payments] could not extend a running lesson uid=${params.checkout.uid}`,
        err
      )
  );
}

/**
 * Marks a checkout cancelled — unless it has already completed.
 *
 * Every cancel path is a failure that happened *around* a payment: a provider
 * call that threw, a buyer who backed out of the approval page, a webhook
 * reporting a declined capture. None of them can see whether some other path
 * captured the money in the meantime, and they used to write the status
 * blindly, so a paid checkout could be recorded as cancelled — minutes still
 * credited, but the payment record saying the purchase never happened, which is
 * what a refund or chargeback is later judged against.
 *
 * `expectedOrderId` binds the cancel to one PayPal order, for the redirect
 * endpoint where the order id arrives in the query string.
 *
 * Returns whether the status was actually changed.
 */
async function markCheckoutCancelled(
  checkoutRef: FirebaseFirestore.DocumentReference,
  reason: string,
  expectedOrderId?: string
): Promise<boolean> {
  return firestore.runTransaction(async (tx) => {
    const snap = await tx.get(checkoutRef);
    if (!snap.exists) {
      logger.warn(
        `[payments] cancel skipped, checkout not found checkoutId=${checkoutRef.id} reason=${reason}`
      );
      return false;
    }

    const checkout = snap.data() as PaymentCheckoutDoc;

    if (checkout.status === "completed") {
      logger.warn(
        `[payments] refused to cancel a completed checkout checkoutId=${checkoutRef.id} reason=${reason}`
      );
      return false;
    }

    if (checkout.status === "cancelled") return false;

    // A Tranzila debit is in flight or ended without a clear answer; the card
    // may have been charged, so only a person reconciling it may close it.
    if (checkout.status === "tranzila_charging") {
      logger.warn(
        `[payments] refused to cancel a charging checkout checkoutId=${checkoutRef.id} reason=${reason}`
      );
      return false;
    }

    if (expectedOrderId && checkout.paypalOrderId && checkout.paypalOrderId !== expectedOrderId) {
      logger.warn(
        `[payments] cancel skipped, order mismatch checkoutId=${checkoutRef.id} stored=${checkout.paypalOrderId} supplied=${expectedOrderId}`
      );
      return false;
    }

    tx.update(checkoutRef, { status: "cancelled", updatedAt: Timestamp.now() });
    logger.info(`[payments] checkout cancelled checkoutId=${checkoutRef.id} reason=${reason}`);
    return true;
  });
}

/**
 * The page a web checkout returns to, if the caller asked for one we trust:
 * this project's own Hosting site (`<project>.web.app`, `.firebaseapp.com`),
 * or localhost under the emulators. Anything else is dropped, so a checkout
 * link can never be made to send a buyer to someone else's site.
 */
export function allowedWebReturnUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const project = process.env.GCLOUD_PROJECT ?? "";
  const hosted =
    url.protocol === "https:" &&
    !!project &&
    (url.host === `${project}.web.app` || url.host === `${project}.firebaseapp.com`);
  const local =
    process.env.FUNCTIONS_EMULATOR === "true" &&
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (!hosted && !local) return undefined;
  url.hash = "";
  url.search = "";
  return url.toString();
}

/**
 * Where a payment page sends the buyer once it is done: back into the app by
 * its `teacherminute://payment-return` link, or, for a checkout the web client
 * opened, to its page with the same outcome in `payment` and `checkout_id`.
 */
function paymentReturnLink(
  checkout: Pick<PaymentCheckoutDoc, "webReturnUrl"> | null | undefined,
  status: "success" | "cancelled" | "no_response",
  checkoutId: string,
  orderId?: string
): string {
  if (checkout?.webReturnUrl) {
    const url = new URL(checkout.webReturnUrl);
    url.searchParams.set("payment", status);
    url.searchParams.set("checkout_id", checkoutId);
    return url.toString();
  }
  if (status === "no_response") return `teacherminute://payment-return?status=no_response&checkout_id=${checkoutId}`;
  if (status === "cancelled") {
    return orderId === undefined
      ? `teacherminute://payment-return?status=cancelled&checkout_id=${checkoutId}`
      : `teacherminute://payment-return?status=cancelled&checkout_id=${checkoutId}&order_id=${orderId}`;
  }
  return `teacherminute://payment-return?status=success&order_id=${orderId ?? "unknown"}&checkout_id=${checkoutId}`;
}

/** Points a fresh checkout at the Tranzila checkout page and returns its URL. */
async function openTranzilaCheckout(
  checkoutRef: FirebaseFirestore.DocumentReference
): Promise<string> {
  const checkoutUrl = `${tranzilaPageBaseUrl(FUNCTIONS_BASE_URL)}/tranzilaCheckout?checkoutId=${checkoutRef.id}`;
  await checkoutRef.update({
    approvalUrl: checkoutUrl,
    status: "tranzila_created",
    updatedAt: Timestamp.now(),
  });
  logger.info(`[payments] Tranzila checkout saved checkoutId=${checkoutRef.id}`);
  return checkoutUrl;
}

// ─── createCheckoutSession ────────────────────────────────────────────────────

export const createCheckoutSession = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  const data = req.data as Record<string, unknown>;
  const packageId = (
    data.pricingOptionId ??
    data.pricingOptionID ??
    data.packageId ??
    data.packageID ??
    data.pricingOption
  ) as string | undefined;

  logger.info(
    `[payments] createCheckoutSession uid=${uid} packageId=${packageId ?? "(missing)"}`
  );

  if (!packageId) throw new HttpsError("invalid-argument", "Missing pricing package id");

  const rawWallet = (data.paymentMethod ?? data.preferredPaymentMethod ?? data.wallet) as string | undefined;
  const rawPlatform = data.platform as string | undefined;
  const SUPPORTED_WALLETS = ["apple_pay", "google_pay", "credit_card", "bit"] as const;
  let paypalSource: PaymentSource = "paypal";
  if (rawWallet !== undefined) {
    if (!(SUPPORTED_WALLETS as readonly string[]).includes(rawWallet)) {
      throw new HttpsError("invalid-argument", `Unsupported paymentMethod "${rawWallet}"`);
    }
    if (rawWallet === "apple_pay" && rawPlatform === "android") {
      throw new HttpsError("invalid-argument", "Apple Pay is not supported on Android");
    }
    if (rawWallet === "apple_pay") {
      // Apple Pay needs a native PassKit sheet, which this PayPal Orders v2
      // integration cannot drive — see createApplePayCheckout below.
      throw new HttpsError(
        "failed-precondition",
        "Apple Pay checkout uses a separate flow — call createApplePayCheckout instead."
      );
    } else if (rawWallet === "google_pay") {
      // Same as Apple Pay: PayPal silently drops a `google_pay` payment_source
      // that carries only an experience_context (it wants a Google Pay token),
      // returning a plain order whose approval link is the ordinary PayPal
      // login page. Buyers tapping "Google Pay" would land on PayPal instead,
      // so route them to the Braintree flow — see createGooglePayCheckout.
      throw new HttpsError(
        "failed-precondition",
        "Google Pay checkout uses a separate flow — call createGooglePayCheckout instead."
      );
    } else if (rawWallet === "credit_card") {
      paypalSource = "card";
    }
    // "bit" has no PayPal payment_source — it's routed to a separate provider below.
  }

  const { checkoutId, checkoutRef, pkg } = await resolvePricingAndCreateCheckout({
    uid,
    packageId,
    paymentMethod: rawWallet,
    webReturnUrl: allowedWebReturnUrl(data.webReturnUrl),
  });
  const returnUrl = `${FUNCTIONS_BASE_URL}/paypalSuccess?checkoutId=${checkoutId}`;
  const cancelUrl = `${FUNCTIONS_BASE_URL}/paypalCancel?checkoutId=${checkoutId}`;

  // Cards go to Tranzila once it is configured, for the currencies it takes;
  // anything else stays on PayPal Card Fields below.
  if (
    rawWallet === "credit_card" &&
    isTranzilaConfigured() &&
    tranzilaSupportsCurrency(pkg.currency)
  ) {
    return { checkoutUrl: await openTranzilaCheckout(checkoutRef), checkoutId };
  }

  if (rawWallet === "bit") {
    try {
      await createBitOrder({
        amountCents: pkg.priceCents,
        currency: pkg.currency,
        description: pkg.name,
        uid,
        sessionId: checkoutId,
        returnUrl,
        cancelUrl,
      });
    } catch (err) {
      await markCheckoutCancelled(checkoutRef, "bit-create-order-failed");
      if (err instanceof BitNotConfiguredError) {
        logger.warn(`[payments] Bit checkout requested but no provider is configured checkoutId=${checkoutId}`);
        throw new HttpsError(
          "failed-precondition",
          "Bit payments are not available yet. Please choose another payment method."
        );
      }
      logger.error(`[payments] Bit createOrder failed checkoutId=${checkoutId}`, err);
      throw new HttpsError("internal", "Failed to start Bit checkout");
    }
    // createBitOrder always throws while unconfigured — unreachable until a
    // real provider call replaces the stub in ./bit.ts.
    throw new HttpsError("internal", "Bit checkout did not return a URL");
  }

  let order;
  try {
    logger.info(
      `[payments] PayPal createOrder checkoutId=${checkoutId} amount=${(pkg.priceCents / 100).toFixed(2)} ${pkg.currency}`
    );
    order = await createOrder({
      amountCents: pkg.priceCents,
      currency: pkg.currency,
      description: pkg.name,
      uid,
      sessionId: checkoutId,
      returnUrl,
      cancelUrl,
      paymentSource: paypalSource,
    });
  } catch (err) {
    logger.error(`[payments] PayPal createOrder failed checkoutId=${checkoutId}`, err);
    await markCheckoutCancelled(checkoutRef, "paypal-create-order-failed");
    throw new HttpsError("internal", "Failed to create PayPal order");
  }

  // Card orders are completed on our own hosted Card Fields page (there is no
  // PayPal-hosted approval redirect to follow, since we didn't set a
  // payment_source at order-creation time — see paypal.ts).
  let checkoutUrl: string;
  if (paypalSource === "card") {
    checkoutUrl = `${FUNCTIONS_BASE_URL}/payCardCheckout?checkoutId=${checkoutId}`;
  } else {
    const approvalLink = order.links?.find(
      (l) => l.rel === "approve" || l.rel === "payer-action"
    );
    if (!approvalLink?.href) {
      logger.error(
        `[payments] no approval URL checkoutId=${checkoutId} orderId=${order.id} links=${JSON.stringify(order.links)}`
      );
      throw new HttpsError("internal", "PayPal did not return an approval URL");
    }
    logger.info(
      `[payments] approval URL selected rel=${approvalLink.rel} href=${approvalLink.href}`
    );
    checkoutUrl = approvalLink.href;
  }

  await checkoutRef.update({
    paypalOrderId: order.id,
    approvalUrl: checkoutUrl,
    status: "paypal_created",
    updatedAt: Timestamp.now(),
  });

  logger.info(
    `[payments] checkout saved checkoutId=${checkoutId} paypalOrderId=${order.id}`
  );

  // The ids let the web client follow a PayPal checkout, whose approval link
  // does not carry the checkout's, and hand the order to PayPal's buttons.
  return { checkoutUrl, checkoutId, orderId: order.id };
});

// ─── createPaymentSettingsSession ─────────────────────────────────────────────

/** How long a minted billing link stays usable. Long enough to survive the
 *  hop out to the browser, short enough that a leaked URL (history, referrer,
 *  screenshot) is worthless soon after. */
const BILLING_SESSION_TTL_MS = 15 * 60 * 1000;

export const createPaymentSettingsSession = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  const baseUrl = process.env.PUBLIC_BASE_URL ?? FUNCTIONS_BASE_URL;

  // The billing page is a public HTTP endpoint, so the URL cannot carry the
  // uid: anyone could then read anyone else's payment history by editing it.
  // Mint an unguessable, expiring token here — where the caller is
  // authenticated — and let the page resolve it back to this uid.
  const sessionId = randomBytes(32).toString("hex");
  await firestore.collection("billingSessions").doc(sessionId).set({
    uid,
    createdAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + BILLING_SESSION_TTL_MS),
  });

  logger.info(`[payments] settings session uid=${uid}`);
  return { settingsUrl: `${baseUrl}/billingPage?session=${sessionId}` };
});

// ─── Wallet checkouts (Apple Pay / Google Pay) ────────────────────────────────
// Both wallets are processed through Braintree (see ./braintree.ts), not
// PayPal — the app presents the native sheet itself, then submits the
// resulting token through a create/confirm callable pair instead of opening a
// checkout URL. Neither wallet works as a PayPal Orders v2 `payment_source`:
// that API drives a browser redirect and cannot raise a native sheet.

const APPLE_PAY_MERCHANT_ID = process.env.APPLE_PAY_MERCHANT_ID ?? "";
const APPLE_PAY_MERCHANT_NAME = process.env.APPLE_PAY_MERCHANT_NAME ?? "Instant Teacher";
const APPLE_PAY_COUNTRY_CODE = process.env.APPLE_PAY_COUNTRY_CODE ?? "US";
const GOOGLE_PAY_MERCHANT_NAME = process.env.GOOGLE_PAY_MERCHANT_NAME ?? "Instant Teacher";
const GOOGLE_PAY_COUNTRY_CODE =
  process.env.GOOGLE_PAY_COUNTRY_CODE ?? APPLE_PAY_COUNTRY_CODE;

/** Reads the pricing package, opens a checkout, and mints a Braintree client
 *  token scoped to the package currency. Shared by both wallet flows; the
 *  caller adds its own wallet-specific fields to the response.
 *
 *  When the wallet runs through Tranzila (see isTranzilaWalletEnabled) there
 *  is no native sheet: the checkout gets a Tranzila page URL instead, which
 *  the app opens in the browser like the PayPal flow. */
async function startWalletCheckout(params: {
  uid: string;
  packageId: string;
  wallet: "apple_pay" | "google_pay";
  walletLabel: string;
  webReturnUrl?: string;
  /** Skip Tranzila's page: the caller raises the wallet itself and needs a
   *  Braintree client token (the web's own Google Pay button). */
  braintreeOnly?: boolean;
}): Promise<
  | { checkoutId: string; checkoutUrl: string }
  | { checkoutId: string; clientToken: string; pkg: PricingDoc & { priceCents: number } }
> {
  const { checkoutId, checkoutRef, pkg } = await resolvePricingAndCreateCheckout({
    uid: params.uid,
    packageId: params.packageId,
    paymentMethod: params.wallet,
    webReturnUrl: params.webReturnUrl,
  });

  if (!params.braintreeOnly && isTranzilaWalletEnabled(params.wallet) && tranzilaSupportsCurrency(pkg.currency)) {
    return { checkoutId, checkoutUrl: await openTranzilaCheckout(checkoutRef) };
  }

  let clientToken: string;
  try {
    // Throws BraintreeCurrencyNotSupportedError when no merchant account is
    // declared for this currency — see merchantAccountIdFor.
    clientToken = await generateBraintreeClientToken(pkg.currency);
  } catch (err) {
    await markCheckoutCancelled(checkoutRef, "wallet-client-token-failed");
    if (err instanceof BraintreeNotConfiguredError) {
      logger.warn(
        `[payments] ${params.walletLabel} checkout requested but Braintree is not configured checkoutId=${checkoutId}`
      );
      throw new HttpsError(
        "failed-precondition",
        `${params.walletLabel} is not available yet. Please choose another payment method.`
      );
    }
    if (err instanceof BraintreeCurrencyNotSupportedError) {
      logger.warn(
        `[payments] ${params.walletLabel} checkout requested in unsupported currency=${pkg.currency} checkoutId=${checkoutId}`
      );
      throw new HttpsError(
        "failed-precondition",
        `${params.walletLabel} does not support ${pkg.currency} yet. Please choose another payment method.`
      );
    }
    logger.error(
      `[payments] Braintree client token generation failed checkoutId=${checkoutId}`,
      err
    );
    throw new HttpsError("internal", `Failed to start ${params.walletLabel} checkout`);
  }

  logger.info(`[payments] ${params.walletLabel} checkout created checkoutId=${checkoutId}`);
  return { checkoutId, clientToken, pkg };
}

/** Runs the Braintree sale for a wallet nonce and credits the buyer. Shared by
 *  both wallet confirm callables. */
async function confirmWalletPayment(params: {
  uid: string;
  checkoutId: string;
  nonce: string;
  walletLabel: string;
}): Promise<{ status: string }> {
  const checkoutRef = firestore.collection("paymentCheckouts").doc(params.checkoutId);
  const checkoutSnap = await checkoutRef.get();
  if (!checkoutSnap.exists) throw new HttpsError("not-found", "Checkout not found");

  const checkout = checkoutSnap.data() as PaymentCheckoutDoc;
  if (checkout.uid !== params.uid)
    throw new HttpsError("permission-denied", "Checkout does not belong to this user");
  if (checkout.status === "completed") return { status: "completed" };
  if (checkout.status !== "created")
    throw new HttpsError("failed-precondition", `Checkout is ${checkout.status}`);

  let sale;
  try {
    sale = await createBraintreeSale({
      amountCents: checkout.priceCents,
      currency: checkout.currency,
      nonce: params.nonce,
      orderId: params.checkoutId,
    });
  } catch (err) {
    logger.error(`[payments] Braintree sale failed checkoutId=${params.checkoutId}`, err);
    await markCheckoutCancelled(checkoutRef, "wallet-sale-threw");
    throw new HttpsError("internal", `${params.walletLabel} payment failed`);
  }

  if (!sale.success) {
    logger.warn(
      `[payments] Braintree sale declined checkoutId=${params.checkoutId} message=${sale.message}`
    );
    await markCheckoutCancelled(checkoutRef, "wallet-sale-declined");
    throw new HttpsError("aborted", sale.message ?? `${params.walletLabel} payment was declined`);
  }

  await creditCompletedCheckout({
    checkoutRef,
    checkout,
    checkoutId: params.checkoutId,
    provider: "braintree",
    providerTransactionId: sale.transactionId,
  });

  logger.info(
    `[payments] ${params.walletLabel} credited uid=${params.uid} minutes=${checkout.minutes} checkoutId=${params.checkoutId}`
  );

  return { status: "completed" };
}

/** Shared argument parsing for the two wallet confirm callables. */
function walletConfirmArgs(req: { auth?: { uid?: string }; data: unknown }): {
  uid: string;
  checkoutId: string;
  nonce: string;
} {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  const data = req.data as Record<string, unknown>;
  const checkoutId = data.checkoutId as string | undefined;
  const nonce = data.nonce as string | undefined;
  if (!checkoutId || !nonce)
    throw new HttpsError("invalid-argument", "Missing checkoutId or nonce");

  return { uid, checkoutId, nonce };
}

export const createApplePayCheckout = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  const data = req.data as Record<string, unknown>;
  const packageId = (data.pricingOptionId ?? data.packageId) as string | undefined;
  if (!packageId) throw new HttpsError("invalid-argument", "Missing pricing package id");

  logger.info(`[payments] createApplePayCheckout uid=${uid} packageId=${packageId}`);

  const started = await startWalletCheckout({
    uid,
    packageId,
    wallet: "apple_pay",
    walletLabel: "Apple Pay",
    webReturnUrl: allowedWebReturnUrl(data.webReturnUrl),
  });
  if ("checkoutUrl" in started) return started;
  const { checkoutId, clientToken, pkg } = started;

  return {
    checkoutId,
    clientToken,
    amountCents: pkg.priceCents,
    currency: pkg.currency,
    merchantIdentifier: APPLE_PAY_MERCHANT_ID,
    countryCode: APPLE_PAY_COUNTRY_CODE,
    label: APPLE_PAY_MERCHANT_NAME,
  };
});

export const confirmApplePayPayment = onCall(async (req) => {
  const { uid, checkoutId, nonce } = walletConfirmArgs(req);
  return confirmWalletPayment({ uid, checkoutId, nonce, walletLabel: "Apple Pay" });
});

// Google Pay mirrors Apple Pay: the Android app raises the Google Pay sheet
// through Braintree's SDK, which tokenizes the card into a nonce that
// confirmGooglePayPayment charges. `environment` selects Google's TEST vs
// PRODUCTION wallet and must track the Braintree environment — a PRODUCTION
// sheet against a sandbox gateway fails at tokenization.
export const createGooglePayCheckout = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  const data = req.data as Record<string, unknown>;
  const packageId = (data.pricingOptionId ?? data.packageId) as string | undefined;
  if (!packageId) throw new HttpsError("invalid-argument", "Missing pricing package id");

  logger.info(`[payments] createGooglePayCheckout uid=${uid} packageId=${packageId}`);

  const started = await startWalletCheckout({
    uid,
    packageId,
    wallet: "google_pay",
    walletLabel: "Google Pay",
    webReturnUrl: allowedWebReturnUrl(data.webReturnUrl),
    // The web raises Google's own sheet (pay.js) with Braintree as the
    // gateway, then confirms the nonce through confirmGooglePayPayment.
    braintreeOnly: data.processor === "braintree",
  });
  if ("checkoutUrl" in started) return started;
  const { checkoutId, clientToken, pkg } = started;

  return {
    checkoutId,
    clientToken,
    amountCents: pkg.priceCents,
    currency: pkg.currency,
    environment: process.env.BRAINTREE_ENV === "production" ? "PRODUCTION" : "TEST",
    merchantName: GOOGLE_PAY_MERCHANT_NAME,
    countryCode: GOOGLE_PAY_COUNTRY_CODE,
    label: GOOGLE_PAY_MERCHANT_NAME,
    // Google's merchant id, issued once Google approves production access in
    // the Google Pay & Wallet Console; not needed in TEST.
    ...(process.env.GOOGLE_PAY_MERCHANT_ID ? { googleMerchantId: process.env.GOOGLE_PAY_MERCHANT_ID } : {}),
  };
});

/**
 * What the web's own Google Pay button needs before a buyer taps it (Google
 * requires loadPaymentData to open straight from the tap): a Braintree client
 * token for the gateway parameters, Google's environment and merchant details.
 * The checkout itself is opened after the buyer approves, with
 * createGooglePayCheckout({ processor: "braintree" }).
 */
export const getGooglePayWebConfig = onCall(async (req) => {
  if (!req.auth?.uid) throw new HttpsError("unauthenticated", "Sign in required");
  const data = (req.data ?? {}) as Record<string, unknown>;
  const currency = String(data.currency ?? "ILS").replace(/[^A-Za-z]/g, "").toUpperCase();
  let clientToken: string;
  try {
    clientToken = await generateBraintreeClientToken(currency);
  } catch (err) {
    logger.warn(`[payments] getGooglePayWebConfig: no Braintree token for currency=${currency}`, err);
    throw new HttpsError("failed-precondition", "Google Pay is not available yet. Please choose another payment method.");
  }
  return {
    clientToken,
    environment: process.env.BRAINTREE_ENV === "production" ? "PRODUCTION" : "TEST",
    merchantName: GOOGLE_PAY_MERCHANT_NAME,
    countryCode: GOOGLE_PAY_COUNTRY_CODE,
    ...(process.env.GOOGLE_PAY_MERCHANT_ID ? { googleMerchantId: process.env.GOOGLE_PAY_MERCHANT_ID } : {}),
  };
});

export const confirmGooglePayPayment = onCall(async (req) => {
  const { uid, checkoutId, nonce } = walletConfirmArgs(req);
  return confirmWalletPayment({ uid, checkoutId, nonce, walletLabel: "Google Pay" });
});

// ─── Saved PayPal (Braintree vault) ────────────────────────────────────────────
// Lets a student save their PayPal account once so future purchases skip the
// PayPal login/approval redirect entirely. Distinct from the plain PayPal
// flow above (createCheckoutSession with no wallet) — see ./braintree.ts.

export const createPayPalVaultClientToken = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  logger.info(`[payments] createPayPalVaultClientToken uid=${uid}`);

  try {
    const clientToken = await generateVaultClientToken(uid);
    return { clientToken };
  } catch (err) {
    if (err instanceof BraintreeNotConfiguredError) {
      throw new HttpsError("failed-precondition", "Saving a PayPal account is not available yet.");
    }
    logger.error(`[payments] createPayPalVaultClientToken failed uid=${uid}`, err);
    throw new HttpsError("internal", "Failed to start saving your PayPal account");
  }
});

export const savePayPalVault = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  const data = req.data as Record<string, unknown>;
  const nonce = data.nonce as string | undefined;
  if (!nonce) throw new HttpsError("invalid-argument", "Missing PayPal nonce");

  let vaulted;
  try {
    vaulted = await vaultPayPalNonce(uid, nonce);
  } catch (err) {
    logger.error(`[payments] savePayPalVault failed uid=${uid}`, err);
    throw new HttpsError("internal", "Could not save your PayPal account. Please try again.");
  }

  await firestore.collection("users").doc(uid).set(
    {
      savedPayPal: {
        paymentMethodToken: vaulted.paymentMethodToken,
        email: vaulted.email,
        updatedAt: Timestamp.now(),
      },
    },
    { merge: true }
  );

  logger.info(`[payments] savePayPalVault saved uid=${uid}`);
  return { email: vaulted.email };
});

export const removeSavedPayPal = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  const userRef = firestore.collection("users").doc(uid);
  const snap = await userRef.get();
  const token = (snap.data()?.savedPayPal as { paymentMethodToken?: string } | undefined)
    ?.paymentMethodToken;

  if (token) {
    try {
      await deleteVaultedPaymentMethod(token);
    } catch (err) {
      logger.warn(`[payments] removeSavedPayPal delete failed uid=${uid}`, err);
    }
  }

  await userRef.set({ savedPayPal: FieldValue.delete() }, { merge: true });
  logger.info(`[payments] removeSavedPayPal removed uid=${uid}`);
  return {};
});

export const chargeSavedPayPal = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");

  const data = req.data as Record<string, unknown>;
  const packageId = (data.pricingOptionId ?? data.packageId) as string | undefined;
  if (!packageId) throw new HttpsError("invalid-argument", "Missing pricing package id");

  const userSnap = await firestore.collection("users").doc(uid).get();
  const token = (userSnap.data()?.savedPayPal as { paymentMethodToken?: string } | undefined)
    ?.paymentMethodToken;
  if (!token) throw new HttpsError("failed-precondition", "No saved PayPal account. Please add one first.");

  logger.info(`[payments] chargeSavedPayPal uid=${uid} packageId=${packageId}`);

  const { checkoutId, checkoutRef, pkg } = await resolvePricingAndCreateCheckout({
    uid,
    packageId,
    paymentMethod: "saved_paypal",
  });

  let sale;
  try {
    sale = await createSaleWithVaultedPaymentMethod({
      amountCents: pkg.priceCents,
      currency: pkg.currency,
      paymentMethodToken: token,
      orderId: checkoutId,
    });
  } catch (err) {
    logger.error(`[payments] chargeSavedPayPal sale failed checkoutId=${checkoutId}`, err);
    await markCheckoutCancelled(checkoutRef, "saved-paypal-sale-threw");
    if (err instanceof BraintreeCurrencyNotSupportedError) {
      throw new HttpsError(
        "failed-precondition",
        `Saved PayPal does not support ${pkg.currency} yet. Please choose another payment method.`
      );
    }
    throw new HttpsError("internal", "Saved PayPal payment failed");
  }

  if (!sale.success) {
    logger.warn(
      `[payments] chargeSavedPayPal declined checkoutId=${checkoutId} message=${sale.message}`
    );
    await markCheckoutCancelled(checkoutRef, "saved-paypal-declined");
    throw new HttpsError("aborted", sale.message ?? "Saved PayPal payment was declined");
  }

  const checkoutSnap = await checkoutRef.get();
  const checkout = checkoutSnap.data() as PaymentCheckoutDoc;

  await creditCompletedCheckout({
    checkoutRef,
    checkout,
    checkoutId,
    provider: "braintree",
    providerTransactionId: sale.transactionId,
  });

  logger.info(
    `[payments] chargeSavedPayPal credited uid=${uid} minutes=${checkout.minutes} checkoutId=${checkoutId}`
  );

  return { status: "completed" };
});

// ─── payCardCheckout (HTTP) ────────────────────────────────────────────────────
// Hosted PayPal Advanced Card Payments (Card Fields) page. The app opens this
// URL in the system browser; on success it redirects to `paypalSuccess`, which
// captures the order and credits minutes exactly like the PayPal-redirect flow.
//
// Requires the PayPal merchant account to be approved for "Advanced Credit and
// Debit Card Payments" — if it isn't, `cardField.isEligible()` in the page's
// script will be false and buyers see a "not available" message instead of
// the card form.

export const payCardCheckout = onRequest(async (req, res) => {
  const checkoutId = req.query.checkoutId as string | undefined;
  if (!checkoutId) {
    res.status(400).send("Missing checkoutId");
    return;
  }

  const checkoutSnap = await firestore.collection("paymentCheckouts").doc(checkoutId).get();
  if (!checkoutSnap.exists) {
    res.status(404).send("Checkout not found");
    return;
  }

  const checkout = checkoutSnap.data() as PaymentCheckoutDoc;
  if (checkout.status === "completed") {
    res.redirect(302, paymentReturnLink(checkout, "success", checkoutId, checkout.paypalOrderId ?? undefined));
    return;
  }
  if (!checkout.paypalOrderId) {
    res.status(409).send("Checkout has no order to pay");
    return;
  }

  const clientId = process.env.PAYPAL_CLIENT_ID ?? "";
  const successUrl = `${FUNCTIONS_BASE_URL}/paypalSuccess?checkoutId=${checkoutId}`;
  const cancelUrl = `${FUNCTIONS_BASE_URL}/paypalCancel?checkoutId=${checkoutId}`;
  const amountLabel = `${(checkout.priceCents / 100).toFixed(2)} ${checkout.currency}`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pay by card – TeacherMinute</title>
<style>
body{font-family:system-ui,sans-serif;max-width:420px;margin:2rem auto;padding:0 1rem;color:#111}
h1{font-size:1.2rem}
.amount{color:#555;margin-bottom:1.5rem}
label{display:block;font-size:.8rem;color:#555;margin:.75rem 0 .25rem}
.field{border:1px solid #d1d5db;border-radius:8px;padding:.6rem .75rem;height:2.4rem}
button{margin-top:1.5rem;width:100%;padding:.75rem;border:none;border-radius:8px;background:#2563eb;color:#fff;font-size:1rem;cursor:pointer}
button:disabled{background:#93c5fd;cursor:not-allowed}
.error{color:#b91c1c;font-size:.85rem;margin-top:1rem;display:none}
.cancel{display:block;text-align:center;margin-top:1rem;font-size:.85rem;color:#6b7280}
</style>
</head>
<body>
<h1>Pay by credit or debit card</h1>
<div class="amount">${amountLabel}</div>
<form id="card-form" autocomplete="on" novalidate>
  <label>Card number</label><div id="card-number" class="field"></div>
  <label>Expiry</label><div id="card-expiry" class="field"></div>
  <label>CVV</label><div id="card-cvv" class="field"></div>
  <button id="submit-btn" type="submit">Pay ${amountLabel}</button>
</form>
<div id="error" class="error"></div>
<a class="cancel" href="${cancelUrl}">Cancel and go back</a>
<script src="https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(clientId)}&currency=${encodeURIComponent(checkout.currency)}&components=card-fields&intent=capture"></script>
<script>
  const orderID = ${JSON.stringify(checkout.paypalOrderId)};
  const submitBtn = document.getElementById("submit-btn");
  const errorEl = document.getElementById("error");
  function showError(message) {
    errorEl.textContent = message;
    errorEl.style.display = "block";
  }
  try {
    const cardField = paypal.CardFields({
      createOrder: () => Promise.resolve(orderID),
      onApprove: () => { window.location.href = ${JSON.stringify(successUrl)}; },
      onError: (err) => {
        console.error(err);
        showError("Card payment failed. Please check your card details and try again.");
        submitBtn.disabled = false;
      },
    });
    if (cardField.isEligible()) {
      cardField.NumberField().render("#card-number");
      cardField.ExpiryField().render("#card-expiry");
      cardField.CVVField().render("#card-cvv");
      document.getElementById("card-form").addEventListener("submit", (event) => {
        event.preventDefault();
        if (submitBtn.disabled) return;
        submitBtn.disabled = true;
        cardField.submit().catch((err) => {
          console.error(err);
          showError("Card payment failed. Please check your card details and try again.");
          submitBtn.disabled = false;
        });
      });
    } else {
      document.getElementById("card-form").style.display = "none";
      showError("Card payments are not available right now. Please choose another payment method.");
    }
  } catch (err) {
    console.error(err);
    document.getElementById("card-form").style.display = "none";
    showError("Card payments are not available right now. Please choose another payment method.");
  }
</script>
</body></html>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(200).send(html);
});

// ─── tranzilaCheckout (HTTP) ──────────────────────────────────────────────────
// The card fields sit in a <form autocomplete="on"> (submitted by the Pay
// button, never sent: the script takes the submit) so the browser treats them
// as one card form. Chrome then groups the card number, expiry and CVV frames
// together, offers a saved card when one is clicked, and can offer to save a
// new card after a payment. The inputs themselves live in the provider's
// frames: Tranzila types them for autofill only when created with
// `autocomplete: true`.
//
// Tranzila checkout page. Cards: Hosted Fields validate the card (J2) and
// tokenize it against a handshake locking the package price; the token is then
// posted to `tranzilaCharge`, which takes the money. Apple Pay / Google Pay
// checkouts also get their wallet's button, which charges inside Tranzila;
// those are credited by `tranzilaNotify`, and the page polls
// `tranzilaCheckoutStatus` until that has happened. See ./tranzila.ts.

const TRANZILA_WALLETS: readonly string[] = ["apple_pay", "google_pay"];

/** The app's brand colours (AppTheme: brandModalBackground, brandPanelBackground,
 *  brandControlBorder, brandActionBackground/onBrandAction, brandSecondaryText,
 *  brandMutedText), for the page the iOS app opens with `theme=dark`. */
const DARK_CHECKOUT_CSS = `
html,body{background:#171625}
body{color:#fff}
.amount,label{color:#b3afca}
.field{background:#201f2f;border-color:#4c4986}
button{background:#54e8f6;color:#000;font-weight:600}
button:disabled{background:#54e8f6;opacity:.45}
#pay-apple{-apple-pay-button-style:white}
#pay-google{background:#000;color:#fff;border:1px solid #4c4986}
.divider,.cancel{color:#a6a0bb}
.error{color:#ff6b85}
.notice{color:#fff}
`;

/** Styles Tranzila applies inside its card-field iframes, which the page's
 *  own stylesheet cannot reach. */
const LIGHT_FIELD_STYLES = { input: { height: "2.4rem", "font-size": "1rem" } };
const DARK_FIELD_STYLES = {
  input: {
    height: "2.4rem",
    "font-size": "1rem",
    color: "#ffffff",
    "background-color": "transparent",
  },
  "input::placeholder": { color: "#a6a0bb" },
};

export const tranzilaCheckout = onRequest(async (req, res) => {
  // Served through Hosting, whose CDN would otherwise keep an error page (a
  // failed handshake, a checkout mid-charge) for this checkout's URL.
  res.setHeader("Cache-Control", "no-store");
  const checkoutId = req.query.checkoutId as string | undefined;
  if (!checkoutId) {
    res.status(400).send("Missing checkoutId");
    return;
  }

  const checkoutRef = firestore.collection("paymentCheckouts").doc(checkoutId);
  const checkoutSnap = await checkoutRef.get();
  if (!checkoutSnap.exists) {
    res.status(404).send("Checkout not found");
    return;
  }

  const checkout = checkoutSnap.data() as PaymentCheckoutDoc;
  if (checkout.status === "completed") {
    res.redirect(302, tranzilaSuccessDeepLink(checkout, checkoutId, checkout.tranzilaTransactionId));
    return;
  }
  if (checkout.status === "tranzila_charging") {
    res
      .status(409)
      .send("This payment is already being processed. Please return to the app.");
    return;
  }
  if (checkout.status !== "tranzila_created") {
    res.status(409).send("Checkout is not a Tranzila checkout");
    return;
  }

  let thtk: string;
  try {
    thtk = await createHandshake({ amountCents: checkout.priceCents, checkoutId });
    // Lets `tranzilaNotify` find this checkout from a notification that
    // carries only the handshake token.
    await checkoutRef.update({ tranzilaThtk: thtk, updatedAt: Timestamp.now() });
  } catch (err) {
    logger.error(`[payments] Tranzila handshake failed checkoutId=${checkoutId}`, err);
    res.status(502).send("Payments are not available right now. Please choose another payment method.");
    return;
  }

  // The iOS app shows this page in a sheet over its own dark screens and asks
  // for the same look; every other caller (the web client, a browser) gets
  // the light page as before.
  const dark = req.query.theme === "dark";
  // Set by the iOS app, which then hears about a failed card attempt and can
  // offer another way to pay; the page itself stays open for a retry.
  const reportsToApp = req.query.client === "ios";
  const wallet = TRANZILA_WALLETS.includes(checkout.paymentMethod ?? "")
    ? (checkout.paymentMethod as "apple_pay" | "google_pay")
    : null;
  const cancelUrl = `paypalCancel?checkoutId=${encodeURIComponent(checkoutId)}`;
  const amountLabel = `${(checkout.priceCents / 100).toFixed(2)} ${checkout.currency}`;
  const common = {
    terminal_name: tranzilaTerminalName(),
    amount: (checkout.priceCents / 100).toFixed(2),
    currency_code: checkout.currency.toUpperCase(),
    thtk,
    response_language: "english",
    // Tranzila's control frame answers `window.top` unless told otherwise.
    // The web client shows this page inside its own (in a checkout sheet), so
    // the top window is the app, the answer went there, and a Pay tap waited
    // forever. `parent` is this page whether it is framed or not.
    returnTo: "parent",
  };
  const cardParams = {
    ...common,
    // J2: validate the card and return a token, without charging it.
    tran_mode: "N",
    tokenize: true,
  };
  // Wallets support only a direct charge. `pdesc` names the checkout so the
  // notification can be matched to it; the notify URL itself is configured
  // on the terminal, not here, so the browser never learns its key.
  const walletParams = { ...common, tran_mode: "A", pdesc: `checkout ${checkoutId}` };
  const applePayParams = { ...walletParams, labelApple: APPLE_PAY_MERCHANT_NAME };

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Checkout – TeacherMinute</title>
<style>
body{font-family:system-ui,sans-serif;max-width:420px;margin:2rem auto;padding:0 1rem;color:#111}
h1{font-size:1.2rem}
.amount{color:#555;margin-bottom:1.5rem}
label{display:block;font-size:.8rem;color:#555;margin:.75rem 0 .25rem}
.field{border:1px solid #d1d5db;border-radius:8px;padding:0 .75rem;height:2.4rem}
button{margin-top:1.5rem;width:100%;padding:.75rem;border:none;border-radius:8px;background:#2563eb;color:#fff;font-size:1rem;cursor:pointer}
button:disabled{background:#93c5fd;cursor:not-allowed}
.wallet{margin-top:0;height:48px;display:none}
#pay-apple{-webkit-appearance:-apple-pay-button;-apple-pay-button-type:pay;-apple-pay-button-style:black;padding:0;background:none}
#pay-google{background:#000;font-weight:600}
.divider{text-align:center;color:#6b7280;font-size:.8rem;margin:1.25rem 0 0;display:none}
.error{color:#b91c1c;font-size:.85rem;margin-top:1rem;display:none}
.notice{color:#111;font-size:.95rem;margin-top:1rem;display:none}
.cancel{display:block;text-align:center;margin-top:1rem;font-size:.85rem;color:#6b7280}
${dark ? DARK_CHECKOUT_CSS : ""}
</style>
</head>
<body>
<h1>${wallet ? "Complete your payment" : "Pay by credit or debit card"}</h1>
<div class="amount">${amountLabel}</div>
<div id="pay-area">
  ${wallet === "apple_pay" ? `<button id="pay-apple" class="wallet" type="button" aria-label="Apple Pay" onclick="hfChargeApple(applePayParams, onWalletResult)"></button>` : ""}
  ${wallet === "google_pay" ? `<button id="pay-google" class="wallet" type="button" onclick="chargeGooglePay()">Pay with Google Pay</button>` : ""}
  ${wallet ? `<div id="divider" class="divider">or pay by card</div>` : ""}
  <form id="card-form" autocomplete="on" novalidate>
    <label>Card number</label><div id="card-number" class="field"></div>
    <label>Expiry</label><div id="card-expiry" class="field"></div>
    <label>CVV</label><div id="card-cvv" class="field"></div>
    <button id="submit-btn" type="submit" disabled>Pay ${amountLabel}</button>
  </form>
</div>
<div id="notice" class="notice"></div>
<div id="error" class="error"></div>
<a id="cancel" class="cancel" href="${cancelUrl}">Cancel and go back</a>
<script src="https://hf.tranzila.com/assets/js/thostedf.js"></script>
${wallet === "apple_pay" ? `<script src="https://hf.tranzila.com/assets/js/thfapplepay.js"></script>` : ""}
<script>
  const checkoutId = ${JSON.stringify(checkoutId)};
  const cardParams = ${JSON.stringify(cardParams)};
  const walletParams = ${JSON.stringify(walletParams)};
  const applePayParams = ${JSON.stringify(applePayParams)};
  const pendingUrl = ${JSON.stringify(paymentReturnLink(checkout, "no_response", checkoutId))};
  const submitBtn = document.getElementById("submit-btn");
  const errorEl = document.getElementById("error");
  const noticeEl = document.getElementById("notice");
  const GENERIC_ERROR = "Payment failed. Please check your details and try again.";
  const reportsToApp = ${JSON.stringify(reportsToApp)};
  let fields = null;

  function showError(message) {
    errorEl.textContent = message;
    errorEl.style.display = "block";
  }
  function firstError(err, response) {
    const txn = response && response.transaction_response;
    const errors = (err && (err.messages || err.errors)) || (response && response.errors) || [];
    return (txn && txn.error) || (errors[0] && errors[0].message) || GENERIC_ERROR;
  }
  // Tells the iOS app a card attempt failed. The app's sheet catches this
  // link and leaves the page where it is.
  function reportCardFailure() {
    if (!reportsToApp) return;
    window.location.href = "teacherminute://checkout-event?type=card_failed&checkout_id=" +
      encodeURIComponent(checkoutId);
  }
  function showWallet(id) {
    const button = document.getElementById(id);
    if (button) button.style.display = "block";
    const divider = document.getElementById("divider");
    if (divider) divider.style.display = "block";
  }

  // The wallet charged inside Tranzila; the server credits the minutes once
  // Tranzila notifies it, so wait for that rather than trusting this page.
  function onWalletResult(err, response) {
    const txn = response && response.transaction_response;
    if (err || !txn || !txn.success) {
      console.error(err, response);
      showError(firstError(err, response));
      return;
    }
    document.getElementById("pay-area").style.display = "none";
    document.getElementById("cancel").style.display = "none";
    errorEl.style.display = "none";
    noticeEl.textContent = "Payment approved. Confirming…";
    noticeEl.style.display = "block";
    const deadline = Date.now() + 30000;
    (function poll() {
      fetch("tranzilaCheckoutStatus?checkoutId=" + encodeURIComponent(checkoutId))
        .then((r) => r.json())
        .then((result) => {
          if (result.redirectUrl) { window.location.href = result.redirectUrl; return; }
          if (Date.now() < deadline) { setTimeout(poll, 2000); return; }
          window.location.href = pendingUrl;
        })
        .catch(() => {
          if (Date.now() < deadline) { setTimeout(poll, 2000); return; }
          window.location.href = pendingUrl;
        });
    })();
  }
  function chargeGooglePay() {
    if (fields) fields.chargeGpay(walletParams, onWalletResult);
  }


  try {
    fields = TzlaHostedFields.create({
      sandbox: false,
      // Without it Tranzila marks every card box autocomplete="off" and
      // Chrome offers no saved card; with it each box gets its own type
      // (cc-number, cc-exp, cc-csc).
      autocomplete: true,
      fields: {
        credit_card_number: { selector: "#card-number", placeholder: "4580 4580 4580 4580" },
        cvv: { selector: "#card-cvv", placeholder: "123" },
        expiry: { selector: "#card-expiry", placeholder: "MM/YY", version: "1" },
      },
      styles: ${JSON.stringify(dark ? DARK_FIELD_STYLES : LIGHT_FIELD_STYLES)},
    });
    fields.onEvent("googleIsEnable", () => showWallet("pay-google"));
    // Tranzila loads its control frame first, then the card fields, then
    // fires "ready". A charge sent before that frame exists is lost and Pay
    // stays disabled for good, so Pay and Apple Pay wait for "ready".
    fields.onEvent("ready", () => {
      submitBtn.disabled = false;
      if (document.getElementById("pay-apple") && window.ApplePaySession && ApplePaySession.canMakePayments()) {
        showWallet("pay-apple");
      }
    });
    document.getElementById("card-form").addEventListener("submit", (event) => {
      event.preventDefault();
      if (submitBtn.disabled) return;
      submitBtn.disabled = true;
      errorEl.style.display = "none";
      fields.charge(cardParams, (err, response) => {
        const txn = response && response.transaction_response;
        if (err || !txn || !txn.success || !txn.token) {
          console.error(err, response);
          showError(firstError(err, response));
          submitBtn.disabled = false;
          reportCardFailure();
          return;
        }
        fetch("tranzilaCharge", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            checkoutId,
            token: txn.token,
            expiryMonth: txn.expiry_month,
            expiryYear: txn.expiry_year,
          }),
        })
          .then((r) => r.json())
          .then((result) => {
            if (result.redirectUrl) {
              window.location.href = result.redirectUrl;
              return;
            }
            showError(result.error || GENERIC_ERROR);
            if (result.retry) submitBtn.disabled = false;
            reportCardFailure();
          })
          .catch((e) => {
            console.error(e);
            showError("We could not confirm the payment. Please check your purchases in the app before trying again.");
          });
      });
    });
  } catch (err) {
    console.error(err);
    document.getElementById("card-form").style.display = "none";
    showError("Card payments are not available right now. Please choose another payment method.");
  }
</script>
</body></html>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.status(200).send(html);
});

// ─── tranzilaCheckoutStatus (HTTP) ────────────────────────────────────────────
// Polled by the checkout page after a wallet payment, until `tranzilaNotify`
// has credited it.

export const tranzilaCheckoutStatus = onRequest(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const checkoutId = req.query.checkoutId as string | undefined;
  if (!checkoutId) {
    res.status(400).json({ error: "Missing checkoutId" });
    return;
  }
  const snap = await firestore.collection("paymentCheckouts").doc(checkoutId).get();
  const checkout = snap.data() as PaymentCheckoutDoc | undefined;
  if (checkout?.status === "completed") {
    res.json({
      status: "completed",
      redirectUrl: tranzilaSuccessDeepLink(checkout, checkoutId, checkout.tranzilaTransactionId),
    });
    return;
  }
  res.json({ status: "pending" });
});

// ─── tranzilaNotify (HTTP) ────────────────────────────────────────────────────
// Tranzila's server-to-server notification (IPN). Set on the terminal in
// my.tranzila as `<base>/tranzilaNotify?key=<TRANZILA_NOTIFY_KEY>`. It is the
// only thing that credits a wallet payment, and a safety net for a card debit
// whose answer never reached `tranzilaCharge`.

export const tranzilaNotify = onRequest(async (req, res) => {
  if (!isValidNotifyKey(req.query.key)) {
    logger.warn("[payments] tranzilaNotify rejected: bad key");
    res.status(403).send("Forbidden");
    return;
  }

  const payload = {
    ...(req.query as Record<string, unknown>),
    ...((req.body ?? {}) as Record<string, unknown>),
  };
  delete payload.key;
  const note = parseTranzilaNotification(payload);
  logger.info(
    `[payments] tranzilaNotify fields=${Object.keys(payload).join(",")} success=${note.success} checkoutId=${note.checkoutId ?? "-"} txn=${note.transactionId ?? "-"} amount=${note.amount ?? "-"} tranmode=${note.tranMode ?? "-"}`
  );

  // Always 200 from here on: a refusal is ours to log, not Tranzila's to retry.
  const done = (): void => {
    res.status(200).send("OK");
  };

  if (!note.success) return done();
  // J2 validations (N) and J5 holds (V) move no money.
  if (note.tranMode && /^[NV]/i.test(note.tranMode)) return done();

  let checkoutRef: FirebaseFirestore.DocumentReference | undefined;
  if (note.checkoutId) {
    checkoutRef = firestore.collection("paymentCheckouts").doc(note.checkoutId);
  } else if (note.thtk) {
    const match = await firestore
      .collection("paymentCheckouts")
      .where("tranzilaThtk", "==", note.thtk)
      .limit(1)
      .get();
    checkoutRef = match.docs[0]?.ref;
  }
  const snap = checkoutRef ? await checkoutRef.get() : undefined;
  if (!checkoutRef || !snap?.exists) {
    logger.error(`[payments] tranzilaNotify: paid transaction with no checkout txn=${note.transactionId ?? "-"}`);
    return done();
  }

  const checkout = snap.data() as PaymentCheckoutDoc;
  if (checkout.status === "completed") return done();

  // A card checkout is credited by `tranzilaCharge`; here only if our own
  // debit was sent and its answer was lost.
  const isWallet = TRANZILA_WALLETS.includes(checkout.paymentMethod ?? "");
  if (!isWallet && checkout.status !== "tranzila_charging") return done();

  if (note.amount !== undefined && Math.round(note.amount * 100) !== checkout.priceCents) {
    logger.error(
      `[payments] tranzilaNotify amount mismatch checkoutId=${checkoutRef.id} paid=${note.amount} expected=${checkout.priceCents / 100}`
    );
    return done();
  }

  await creditCompletedCheckout({
    checkoutRef,
    checkout,
    checkoutId: checkoutRef.id,
    provider: "tranzila",
    providerTransactionId: note.transactionId ?? "unknown",
  });
  logger.info(`[payments] tranzilaNotify credited checkoutId=${checkoutRef.id} uid=${checkout.uid}`);
  done();
});

function tranzilaSuccessDeepLink(
  checkout: Pick<PaymentCheckoutDoc, "webReturnUrl"> | null | undefined,
  checkoutId: string,
  transactionId?: string
): string {
  return paymentReturnLink(checkout, "success", checkoutId, transactionId);
}

/** Hosted Fields report the expiry year as YY or YYYY; the API wants YYYY. */
function normalizeExpiryYear(value: unknown): number {
  const year = Math.floor(Number(value));
  if (!Number.isFinite(year)) return NaN;
  return year < 100 ? 2000 + year : year;
}

// ─── tranzilaCharge (HTTP) ────────────────────────────────────────────────────
// Called by the card page with the token Hosted Fields returned. Debits the
// price stored on the checkout — the browser never states an amount — and
// credits the minutes. Answers JSON: `{ redirectUrl }` on success, otherwise
// `{ error, retry }`.

export const tranzilaCharge = onRequest(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.status(405).send("Method Not Allowed");
    return;
  }

  const body = (req.body ?? {}) as Record<string, unknown>;
  const checkoutId = typeof body.checkoutId === "string" ? body.checkoutId : "";
  const token = typeof body.token === "string" ? body.token : "";
  const expireMonth = Math.floor(Number(body.expiryMonth));
  const expireYear = normalizeExpiryYear(body.expiryYear);

  if (!checkoutId || !token || !(expireMonth >= 1 && expireMonth <= 12) || !(expireYear >= 2000)) {
    res.status(400).json({ error: "Invalid card details. Please try again.", retry: true });
    return;
  }

  const checkoutRef = firestore.collection("paymentCheckouts").doc(checkoutId);

  // Claim the checkout before charging, so a double-tap or a replayed request
  // can never debit the card twice.
  const claim = await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(checkoutRef);
    if (!snap.exists) return { outcome: "missing" as const };
    const checkout = snap.data() as PaymentCheckoutDoc;
    if (checkout.status === "completed") return { outcome: "completed" as const, checkout };
    if (checkout.status !== "tranzila_created") return { outcome: "busy" as const };
    tx.update(checkoutRef, { status: "tranzila_charging", updatedAt: Timestamp.now() });
    return { outcome: "claimed" as const, checkout };
  });

  if (claim.outcome === "missing") {
    res.status(404).json({ error: "Checkout not found." });
    return;
  }
  if (claim.outcome === "completed") {
    res.json({ redirectUrl: tranzilaSuccessDeepLink(claim.checkout, checkoutId, claim.checkout.tranzilaTransactionId) });
    return;
  }
  if (claim.outcome === "busy") {
    res.status(409).json({ error: "This payment is already being processed. Please return to the app." });
    return;
  }

  const checkout = claim.checkout;
  let result;
  try {
    const pkgSnap = await firestore.collection("pricing").doc(checkout.packageId).get();
    const description = (pkgSnap.data() as PricingDoc | undefined)?.name ?? "Lesson minutes";
    result = await createCardTransaction({
      token,
      expireMonth,
      expireYear,
      amountCents: checkout.priceCents,
      currency: checkout.currency,
      description,
      checkoutId,
      uid: checkout.uid,
    });
  } catch (err) {
    if (err instanceof TranzilaApiError) {
      // Tranzila answered with a refusal: nothing was charged, so the buyer
      // may try again with the same or another card.
      logger.warn(`[payments] Tranzila charge declined checkoutId=${checkoutId}`, err);
      await checkoutRef.update({ status: "tranzila_created", updatedAt: Timestamp.now() });
      res.status(402).json({
        error: "The card was declined. Please try another card.",
        retry: true,
      });
      return;
    }
    // No answer: the card may or may not have been charged. Leave the checkout
    // claimed so nothing charges it again, for support to reconcile.
    logger.error(
      `[payments] Tranzila charge outcome unknown checkoutId=${checkoutId} uid=${checkout.uid}`,
      err
    );
    res.status(502).json({
      error: "We could not confirm the payment. Please check your purchases in the app, or contact support, before trying again.",
    });
    return;
  }

  await creditCompletedCheckout({
    checkoutRef,
    checkout,
    checkoutId,
    provider: "tranzila",
    providerTransactionId: result.transactionId,
    extraCheckoutFields: { tranzilaAuthNumber: result.authNumber },
  });

  res.json({ redirectUrl: tranzilaSuccessDeepLink(checkout, checkoutId, result.transactionId) });
});

// ─── paypalSuccess (HTTP) ─────────────────────────────────────────────────────
// PayPal redirects here after buyer approval. Captures the order, credits the
// user, then redirects to the app deep link.

type PayPalCaptureOutcome =
  | { ok: true; checkout: PaymentCheckoutDoc; orderId: string }
  | { ok: false; checkout: PaymentCheckoutDoc | null; reason: string };

/**
 * Captures a checkout's PayPal order and credits its minutes. Shared by the
 * redirect back from PayPal (paypalSuccess) and the web's PayPal buttons
 * (capturePayPalOrder). Idempotent: a completed checkout answers ok.
 *
 * The order is the one stored on the checkout, never one the caller names:
 * approving a cheap order and then capturing against an expensive checkout's
 * id would otherwise credit the expensive package for the cheap amount.
 */
async function capturePayPalCheckout(checkoutId: string, suppliedOrderId?: string): Promise<PayPalCaptureOutcome> {
  const checkoutRef = firestore.collection("paymentCheckouts").doc(checkoutId);
  const checkoutSnap = await checkoutRef.get();
  if (!checkoutSnap.exists) {
    logger.error(`[payments] paypal capture: checkout not found checkoutId=${checkoutId}`);
    return { ok: false, checkout: null, reason: "not-found" };
  }
  const checkout = checkoutSnap.data() as PaymentCheckoutDoc;

  if (checkout.status === "completed") {
    logger.info(`[payments] paypal capture: already completed (idempotent) checkoutId=${checkoutId}`);
    return { ok: true, checkout, orderId: checkout.paypalOrderId ?? suppliedOrderId ?? "unknown" };
  }

  const storedOrderId = (checkout.paypalOrderId as string | null) ?? "";
  if (!storedOrderId) {
    logger.error(`[payments] paypal capture: checkout has no paypalOrderId checkoutId=${checkoutId}`);
    return { ok: false, checkout, reason: "no-order" };
  }
  if (suppliedOrderId && suppliedOrderId !== storedOrderId) {
    logger.error(
      `[payments] paypal capture: order mismatch checkoutId=${checkoutId} stored=${storedOrderId} supplied=${suppliedOrderId}`
    );
    return { ok: false, checkout, reason: "order-mismatch" };
  }
  const orderId = storedOrderId;

  let capture;
  try {
    capture = await captureOrder(orderId);
    logger.info(
      `[payments] paypal capture orderId=${orderId} captureId=${capture.captureId} status=${capture.orderStatus} amountCents=${capture.amountCents} currency=${capture.currency}`
    );
  } catch (err) {
    logger.error(`[payments] paypal captureOrder failed checkoutId=${checkoutId} orderId=${orderId}`, err);
    // The webhook may have captured and completed this checkout already.
    if ((await checkoutRef.get()).data()?.status === "completed") {
      logger.info(`[payments] paypal capture failed but checkout already completed (webhook race) checkoutId=${checkoutId}`);
      return { ok: true, checkout, orderId };
    }
    return { ok: false, checkout, reason: "capture-failed" };
  }

  if (capture.orderStatus !== "COMPLETED") {
    logger.error(`[payments] paypal capture: unexpected status checkoutId=${checkoutId} status=${capture.orderStatus}`);
    return { ok: false, checkout, reason: "not-completed" };
  }

  // Second guard, matching the webhook's reconciliation: never credit a
  // package that PayPal did not actually charge for.
  if (capture.amountCents !== checkout.priceCents || capture.currency !== checkout.currency) {
    logger.error(
      `[payments] paypal capture: amount mismatch checkoutId=${checkoutId} captured=${capture.amountCents}/${capture.currency} expected=${checkout.priceCents}/${checkout.currency}`
    );
    return { ok: false, checkout, reason: "amount-mismatch" };
  }

  try {
    await creditCompletedCheckout({
      checkoutRef,
      checkout,
      checkoutId,
      provider: "paypal",
      providerTransactionId: capture.captureId,
      extraCheckoutFields: { paypalOrderId: orderId },
    });
  } catch (err) {
    logger.error(`[payments] paypal capture: crediting failed checkoutId=${checkoutId}`, err);
    return { ok: false, checkout, reason: "credit-failed" };
  }

  logger.info(`[payments] paypal capture credited uid=${checkout.uid} minutes=${checkout.minutes} checkoutId=${checkoutId}`);
  return { ok: true, checkout, orderId };
}

export const paypalSuccess = onRequest(async (req, res) => {
  const checkoutId = req.query.checkoutId as string | undefined;
  const token = req.query.token as string | undefined; // PayPal order id

  logger.info(`[payments] paypalSuccess checkoutId=${checkoutId} token=${token}`);

  if (!checkoutId) {
    logger.warn(`[payments] paypalSuccess missing checkoutId`);
    res.redirect(302, paymentReturnLink(null, "cancelled", "unknown", token ?? "unknown"));
    return;
  }

  const outcome = await capturePayPalCheckout(checkoutId, token);
  const link = outcome.ok
    ? paymentReturnLink(outcome.checkout, "success", checkoutId, outcome.orderId)
    : paymentReturnLink(outcome.checkout, "cancelled", checkoutId, token ?? "unknown");
  logger.info(`[payments] paypalSuccess redirect ${link}`);
  res.redirect(302, link);
});

// ─── PayPal buttons on the web (JS SDK standard checkout) ─────────────────────
// The web client renders PayPal's own buttons: createOrder goes through
// createCheckoutSession (no paymentMethod), which returns the order id, and
// onApprove calls capturePayPalOrder. Only the client id is public; the secret
// never leaves the server.

/** The public PayPal client id and environment, for the JS SDK script and
 *  the iOS app's native PayPal SDK. The SDK also needs the merchant account
 *  id (PAYPAL_MERCHANT_ID, from the PayPal dashboard); empty while it is
 *  unset, and the app then keeps to the browser checkout. */
export const getPayPalWebConfig = onCall(async (req) => {
  if (!req.auth?.uid) throw new HttpsError("unauthenticated", "Sign in required");
  const clientId = process.env.PAYPAL_CLIENT_ID ?? "";
  if (!clientId) throw new HttpsError("failed-precondition", "PayPal is not available yet.");
  return {
    clientId,
    environment: process.env.PAYPAL_ENV === "live" ? "live" : "sandbox",
    merchantId: process.env.PAYPAL_MERCHANT_ID ?? "",
  };
});

/** Captures the buyer's approved PayPal order and credits the minutes. */
export const capturePayPalOrder = onCall(async (req) => {
  const uid = req.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Sign in required");
  const data = (req.data ?? {}) as Record<string, unknown>;
  const checkoutId = typeof data.checkoutId === "string" ? data.checkoutId : "";
  const orderId = typeof data.orderId === "string" ? data.orderId : undefined;
  if (!checkoutId) throw new HttpsError("invalid-argument", "Missing checkoutId");

  const snap = await firestore.collection("paymentCheckouts").doc(checkoutId).get();
  if (!snap.exists || (snap.data() as PaymentCheckoutDoc).uid !== uid) {
    throw new HttpsError("not-found", "Checkout not found");
  }

  const outcome = await capturePayPalCheckout(checkoutId, orderId);
  if (!outcome.ok) {
    throw new HttpsError("aborted", "The PayPal payment could not be completed.", { reason: outcome.reason });
  }
  return { status: "completed", minutes: outcome.checkout.minutes };
});

// ─── paypalCancel (HTTP) ──────────────────────────────────────────────────────

export const paypalCancel = onRequest(async (req, res) => {
  const checkoutId = req.query.checkoutId as string | undefined;
  const token = req.query.token as string | undefined;

  logger.info(`[payments] paypalCancel checkoutId=${checkoutId} token=${token}`);

  let checkout: PaymentCheckoutDoc | undefined;
  if (checkoutId) {
    checkout = (await firestore.collection("paymentCheckouts").doc(checkoutId).get().catch(() => null))?.data() as
      | PaymentCheckoutDoc
      | undefined;
    // Reachable by anyone holding a checkout id, and PayPal sends a buyer here
    // after they back out — including, on a browser Back, after they already
    // paid. The guard keeps a completed purchase completed, and the order id
    // has to match the one this checkout was created with.
    await markCheckoutCancelled(
      firestore.collection("paymentCheckouts").doc(checkoutId),
      "buyer-cancelled",
      token
    ).catch((err) =>
      logger.warn(`[payments] paypalCancel update failed checkoutId=${checkoutId}`, err)
    );
  }

  const deepLink = paymentReturnLink(checkout, "cancelled", checkoutId ?? "unknown");
  logger.info(`[payments] paypalCancel redirect ${deepLink}`);
  res.redirect(302, deepLink);
});

// ─── paypalWebhook (HTTP) ─────────────────────────────────────────────────────

export const paypalWebhook = onRequest(async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).send("Method Not Allowed");
    return;
  }

  const webhookId = process.env.PAYPAL_WEBHOOK_ID;
  if (!webhookId) {
    logger.error("[payments] PAYPAL_WEBHOOK_ID not configured");
    res.status(500).send("Webhook not configured");
    return;
  }

  // PayPal sandbox signature verification is unreliable, so it can be skipped —
  // but only on an explicit opt-in, never as a side effect of PAYPAL_ENV.
  // This endpoint is publicly reachable and credits minutes, so inferring the
  // skip from the environment meant any deploy that was not yet flipped to
  // "live" accepted forged CAPTURE.COMPLETED events from anyone.
  const skipSignature =
    process.env.PAYPAL_ENV !== "live" &&
    process.env.PAYPAL_ALLOW_UNSIGNED_WEBHOOKS === "true";
  if (!skipSignature) {
    const valid = await verifyWebhookSignature({
      transmissionId: (req.headers["paypal-transmission-id"] as string) ?? "",
      transmissionTime: (req.headers["paypal-transmission-time"] as string) ?? "",
      certUrl: (req.headers["paypal-cert-url"] as string) ?? "",
      authAlgo: (req.headers["paypal-auth-algo"] as string) ?? "",
      transmissionSig: (req.headers["paypal-transmission-sig"] as string) ?? "",
      webhookId,
      webhookEvent: req.body as Record<string, unknown>,
    });

    if (!valid) {
      logger.warn("[payments] webhook signature invalid");
      res.status(400).send("Invalid signature");
      return;
    }
  } else {
    logger.warn(
      "[payments] webhook signature check SKIPPED — PAYPAL_ALLOW_UNSIGNED_WEBHOOKS is set. " +
        "Never set this on a deployment reachable from the internet."
    );
  }

  const event = req.body as {
    id: string;
    event_type: string;
    resource: Record<string, unknown>;
  };
  const { id: eventId, event_type: eventType, resource } = event;

  const processedRef = firestore.collection("processedWebhooks").doc(eventId);
  if ((await processedRef.get()).exists) {
    logger.info(`[payments] webhook duplicate eventId=${eventId}`);
    res.status(200).send("OK");
    return;
  }

  logger.info(`[payments] webhook received eventId=${eventId} type=${eventType}`);

  try {
    await handleWebhookEvent(eventType, resource);
  } catch (err) {
    logger.error(
      `[payments] webhook handler failed eventId=${eventId} type=${eventType}`,
      err
    );
    res.status(500).send("Handler error");
    return;
  }

  await processedRef.set({ eventId, eventType, processedAt: Timestamp.now() });
  res.status(200).send("OK");
});

async function handleWebhookEvent(
  eventType: string,
  resource: Record<string, unknown>
): Promise<void> {
  switch (eventType) {
    case "CHECKOUT.ORDER.APPROVED":
      logger.info(`[payments] webhook order approved orderId=${resource["id"]}`);
      break;

    case "PAYMENT.CAPTURE.COMPLETED": {
      const captureId = resource["id"] as string;
      const invoiceId = resource["invoice_id"] as string | undefined; // == checkoutId
      const captureAmount = resource["amount"] as
        | { value: string; currency_code: string }
        | undefined;

      if (!invoiceId || !captureAmount) {
        logger.warn(
          `[payments] webhook CAPTURE.COMPLETED missing fields captureId=${captureId}`
        );
        break;
      }

      const checkoutRef = firestore.collection("paymentCheckouts").doc(invoiceId);
      const checkoutSnap = await checkoutRef.get();
      if (!checkoutSnap.exists) {
        logger.warn(
          `[payments] webhook CAPTURE.COMPLETED checkout not found checkoutId=${invoiceId}`
        );
        break;
      }

      const checkout = checkoutSnap.data() as PaymentCheckoutDoc;
      if (checkout.status === "completed") {
        logger.info(
          `[payments] webhook CAPTURE.COMPLETED already completed checkoutId=${invoiceId}`
        );
        break;
      }

      const amountCents = Math.round(parseFloat(captureAmount.value) * 100);
      if (
        amountCents !== checkout.priceCents ||
        captureAmount.currency_code !== checkout.currency
      ) {
        logger.error(
          `[payments] webhook CAPTURE.COMPLETED amount mismatch checkoutId=${invoiceId} got=${amountCents}/${captureAmount.currency_code} expected=${checkout.priceCents}/${checkout.currency}`
        );
        break;
      }

      await creditCompletedCheckout({
        checkoutRef,
        checkout,
        checkoutId: invoiceId,
        provider: "paypal",
        providerTransactionId: captureId,
      });

      logger.info(
        `[payments] webhook reconciled checkoutId=${invoiceId} captureId=${captureId} uid=${checkout.uid} minutes=${checkout.minutes}`
      );
      break;
    }

    case "PAYMENT.CAPTURE.DENIED": {
      const captureId = resource["id"] as string;
      const invoiceId = resource["invoice_id"] as string | undefined;
      if (!invoiceId) {
        logger.warn(
          `[payments] webhook CAPTURE.DENIED missing invoiceId captureId=${captureId}`
        );
        break;
      }
      await markCheckoutCancelled(
        firestore.collection("paymentCheckouts").doc(invoiceId),
        "capture-denied"
      ).catch((err) =>
        logger.warn(
          `[payments] webhook CAPTURE.DENIED update failed checkoutId=${invoiceId}`,
          err
        )
      );
      logger.info(
        `[payments] webhook capture denied checkoutId=${invoiceId} captureId=${captureId}`
      );
      break;
    }

    case "PAYMENT.CAPTURE.REFUNDED":
      logger.info(`[payments] webhook refund received captureId=${resource["id"]}`);
      break;

    default:
      logger.info(`[payments] webhook unhandled type=${eventType}`);
  }
}

// ─── billingPage (HTTP) ───────────────────────────────────────────────────────

export const billingPage = onRequest(async (req, res) => {
  // Resolve the caller from a session token minted by
  // `createPaymentSettingsSession`. Never from a `uid` query parameter — that
  // let anyone read any user's payment history with no authentication at all.
  const sessionId = req.query.session as string | undefined;
  if (!sessionId) {
    res.status(400).send("Missing session");
    return;
  }

  const sessionSnap = await firestore.collection("billingSessions").doc(sessionId).get();
  const session = sessionSnap.data();
  if (!session) {
    logger.warn(`[payments] billingPage unknown session`);
    res.status(403).send("This billing link is not valid. Please reopen it from the app.");
    return;
  }

  const expiresAt = session.expiresAt as Timestamp | undefined;
  if (!expiresAt || expiresAt.toMillis() < Date.now()) {
    logger.info(`[payments] billingPage expired session uid=${session.uid}`);
    res.status(403).send("This billing link has expired. Please reopen it from the app.");
    return;
  }

  const uid = session.uid as string;

  const checkoutsSnap = await firestore
    .collection("paymentCheckouts")
    .where("uid", "==", uid)
    .orderBy("createdAt", "desc")
    .limit(20)
    .get();

  const fmt = (ts: Timestamp | undefined) =>
    ts ? new Date(ts.toMillis()).toLocaleDateString("en-US") : "—";

  const money = (cents: number, currency: string) =>
    `${(cents / 100).toFixed(2)} ${currency}`;

  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const rows =
    checkoutsSnap.docs
      .map((doc) => {
        const d = doc.data() as PaymentCheckoutDoc;
        return `<tr><td>${esc(doc.id.slice(0, 8))}…</td><td>${fmt(d.createdAt)}</td><td>${money(d.priceCents, d.currency)}</td><td>${d.minutes} min</td><td>${esc(d.status)}</td></tr>`;
      })
      .join("") || "<tr><td colspan='5'>No payments yet.</td></tr>";

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Billing – TeacherMinute</title>
<style>
body{font-family:system-ui,sans-serif;max-width:800px;margin:2rem auto;padding:0 1rem}
h1{font-size:1.4rem}h2{font-size:1rem;margin-top:2rem;color:#555}
table{width:100%;border-collapse:collapse;font-size:.875rem}
th,td{text-align:left;padding:.5rem .75rem;border-bottom:1px solid #e5e7eb}
th{background:#f9fafb;font-weight:600}
.support{margin-top:2rem;font-size:.875rem;color:#6b7280}a{color:#2563eb}
</style>
</head>
<body>
<h1>Billing History</h1>
<table>
<thead><tr><th>ID</th><th>Date</th><th>Amount</th><th>Minutes</th><th>Status</th></tr></thead>
<tbody>${rows}</tbody>
</table>
<div class="support">Need help? <a href="mailto:support@teacherminute.com">Contact support</a></div>
</body></html>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(200).send(html);
});
