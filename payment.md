# Payments — what is left to support every method

Status as of 2026-11-26. Covers the web client (`web/`), the iOS and Android
apps (`teacher-minute/`) and the backend (`backend/Firebase/functions`).

## Where each method stands

| Method | Processor | Web | iOS app | Android app | Staging | Production |
|---|---|---|---|---|---|---|
| Credit card | Tranzila (hosted fields) | In-app sheet | Browser page | Browser page | Works; real card not yet tried in the web sheet | Tranzila is set up; web not deployed |
| PayPal | PayPal Orders v2 | PayPal's own buttons (JS SDK) | Redirect | Redirect | **Verified end to end** (sandbox payment captured, 60 minutes credited) | **Live** since 2026-11-27; first real purchase not yet made |
| Apple Pay | Tranzila page (web, and apps when `TRANZILA_WALLETS` lists it); else Braintree | Safari only, in the sheet | Native sheet (Braintree) or Tranzila page | — | Wallet page opens; button not yet seen in Safari | `TRANZILA_WALLETS` empty; Braintree is sandbox |
| Google Pay | Braintree (web, Google Pay API); Tranzila page or Braintree in the app | **Hidden** (`enable_google_pay=false`) | — | **Hidden** (`enable_google_pay=false`) | Built, not tested | Needs Google's approval + live Braintree |
| Bit | none | — | — | — | Backend rejects it | Not started |

Current production settings on the functions (read 2026-11-26):

- `PAYPAL_ENV=live` (since 2026-11-27), `BRAINTREE_ENV=sandbox`,
  `TRANZILA_WALLETS=` (empty).
- Tranzila keys, terminal and notify key are set.
- Production reads the shared `functions/.env`, overridden by
  `functions/.env.teacher-in-a-moment` (git-ignored; live PayPal keys only).
  Staging overrides the shared file with
  `functions/.env.teacher-in-a-moment-staging`, which since 2026-11-27 also
  puts staging's PayPal on **live** (real money): `PAYPAL_ENV`, the live client
  ID and staging's own live webhook `3AW26738MP262832D` are in that committed
  file; the live secret comes from the shared, git-ignored `functions/.env`.
  The emulators keep PayPal sandbox via `.env.demo-teacher-in-a-moment`.

## 1. Deploy what is already built

Nothing below takes effect until it is deployed. Staging is up to date except
the Google Pay pieces; production has none of the web payment work.

1. **Commit** the open work (Google Pay on the web, the `enable_google_pay` flag
   in the apps and on the web, the PayPal button class fix, `payment.md`).
2. **Remote Config** — `enable_google_pay=false`:
   - Staging: **done** 2026-11-26 (template version 6). Do not run
     `firebase deploy --only remoteconfig -P staging`: `remote_config_tim.json`
     is production's template, and its conditions name production's app IDs,
     which staging rejects. Edit staging in the console, or add keys to its
     live template through the REST API.
   - Production: the live template matched the file exactly on 2026-11-26
     (values and conditions) except the new key, so this adds only that:

     ```bash
     cd backend/Firebase && npx firebase deploy --only remoteconfig -P prod
     ```

     It replaces the whole live template, so compare again first if the
     console was edited since (`npx firebase remoteconfig:get -P prod`).
3. **Functions, then hosting**, in that order, per project:

   ```bash
   npx firebase deploy --only functions:createCheckoutSession,functions:createApplePayCheckout,functions:createGooglePayCheckout,functions:getGooglePayWebConfig,functions:confirmGooglePayPayment,functions:getPayPalWebConfig,functions:capturePayPalOrder,functions:payCardCheckout,functions:tranzilaCheckout,functions:tranzilaCharge,functions:tranzilaCheckoutStatus,functions:paypalSuccess,functions:paypalCancel -P prod
   ```

   ```bash
   npx firebase deploy --only hosting -P prod
   ```

4. **App releases** — the `enable_google_pay` gate is in the apps' code
   (`PaymentMethod.configuredForCheckout`), so it reaches users with the next
   App Store / Google Play build. Until then, older Android builds still show
   Google Pay.

## 2. Credit card (Tranzila)

- [ ] **Pay with a real card in the web sheet on staging.** The fix for Pay
      hanging (`returnTo: "parent"`, Tranzila's control frame answered
      `window.top`) was verified with empty fields only. Confirm a real
      charge lands: `tranzilaCharge` in the logs, the checkout `completed`,
      minutes added, the sheet closes on "Payment received".
- [ ] **Decline path** — a declined card shows Tranzila's message and the Pay
      button comes back.
- [ ] **3-D Secure** — if the terminal challenges cards, confirm the challenge
      opens and completes inside the sheet (Tranzila's script positions it in
      the page; it may need more room than the 760px sheet).
- [ ] Optional: set `TRANZILA_VAT_PERCENT` if invoices must show VAT (empty
      on both projects).

## 3. PayPal

- [x] **Go live** (2026-11-27). Live app "Teacher In a Moment"; its keys are
      in `functions/.env.teacher-in-a-moment`. Live webhook
      `98395909FH710450L` → `…/paypalWebhook` with `CHECKOUT.ORDER.APPROVED`,
      `PAYMENT.CAPTURE.COMPLETED`, `PAYMENT.CAPTURE.DENIED`,
      `PAYMENT.CAPTURE.REFUNDED`. Deployed `createCheckoutSession`,
      `getPayPalWebConfig`, `capturePayPalOrder`, `paypalSuccess`,
      `paypalCancel`, `paypalWebhook`; all read `PAYPAL_ENV=live`.
- [x] The live PayPal account's primary currency is **ILS** (USD also held;
      other currencies convert to ILS).
- [ ] Link a bank to the PayPal business account so payouts can be withdrawn.
- [ ] After going live, one small real purchase from the web and from each
      app, then refund it.
- Note: the web loads PayPal's script with the client id from
  `getPayPalWebConfig`, so it switches with the backend — no web change.

## 4. Apple Pay

Two routes exist; pick one for production.

**A. Through Tranzila's page (what the web uses)**

- [ ] Ask Tranzila to enable **Apple Pay on the production terminal** (and the
      staging one if separate). Tranzila's docs say Apple Pay has no sandbox —
      testing is in production.
- [ ] Confirm `backend/Firebase/public/.well-known/apple-developer-merchantid-domain-association`
      is Tranzila's file for `teacher-in-a-moment.web.app` (and the staging
      domain), and that Tranzila registered those domains with Apple.
- [ ] Set `TRANZILA_WALLETS=apple_pay` (or `apple_pay,google_pay`) in
      production's functions env and redeploy `createApplePayCheckout`.
      This also moves the **iOS app's** Apple Pay to the Tranzila page.
- [ ] Test in Safari on a Mac and an iPhone with a real card in Wallet: the
      Apple Pay button appears on the page in the sheet, payment completes,
      `tranzilaNotify` credits the minutes.

**B. Through Braintree (the iOS app's native sheet today)**

- [ ] Needs a live Braintree account (`BRAINTREE_ENV=production`) with Apple
      Pay enabled and the `merchant.com.yaronj.tim` certificate uploaded to
      Braintree. Web does not use this route.

## 5. Google Pay (hidden until done)

Chosen route: Google Pay API for the web with **Braintree** as the gateway
(Tranzila documents no server API for a Google Pay token).

- [ ] **Braintree live account** (braintreepayments.com), with Google Pay
      enabled under Settings → Processing, and an **ILS** merchant account.
- [ ] **Google's approval** in the Google Pay & Wallet Console
      (https://pay.google.com/business/console):
      1. Business profile, accept the Google Pay API Terms and Acceptable Use
         Policy; copy the **Merchant ID** (`BCR2DN…`).
      2. Google Pay API → add website `https://teacher-in-a-moment.web.app`,
         integration type **Gateway**.
      3. Upload screenshots of the flow in TEST mode (packages, Google Pay
         chosen, the Google Pay sheet open, the "Payment received" message).
      4. Submit and wait for approval.
- [ ] Production functions env (a new `functions/.env.teacher-in-a-moment`
      so staging stays on sandbox): `BRAINTREE_ENV=production`, the live
      `BRAINTREE_MERCHANT_ID` / `BRAINTREE_PUBLIC_KEY` / `BRAINTREE_PRIVATE_KEY`,
      `BRAINTREE_MERCHANT_ACCOUNT_ILS`, `GOOGLE_PAY_MERCHANT_ID`. Note that
      `BRAINTREE_ENV=production` also moves the apps' native Apple Pay and
      Google Pay to the live account.
- [ ] Test on staging first: set `enable_google_pay=true` under a staging
      condition (or on staging's template), pay with Google's TEST cards in
      Chrome, check `confirmGooglePayPayment` credits the minutes.
- [ ] Android app: decide whether its Google Pay stays on Braintree's native
      sheet or uses the Tranzila page (`TRANZILA_WALLETS` lists
      `google_pay`); test with a real card.
- [ ] Flip `enable_google_pay=true` in production Remote Config.
- Open question for Tranzila: whether their Transactions API accepts a raw
  Google Pay token (`gateway: "tranzila"`), and the `gatewayMerchantId` to
  use. If yes, Google Pay could move to Tranzila like the cards.

## 6. Bit

- [ ] Not implemented: `backend/Firebase/functions/src/bit.ts` is a stub and
      `createCheckoutSession` rejects `bit`. Needs an Israeli PSP that offers
      Bit (Tranzila offers Bit through hosted fields — `chargeBit` — so this
      may be the shortest path), then a web method and the apps'
      `PaymentMethod.availableForCurrentPlatform`.

## 7. Housekeeping

- [ ] Unpaid checkouts from testing stay in `paymentCheckouts` with status
      `created`, `tranzila_created` or `paypal_created`. They do nothing;
      clean them up or add a scheduled job that cancels checkouts older than a
      day.
- [ ] The web caches itself as a PWA: after a hosting deploy, an open tab
      needs a reload or two to pick up the new version. Consider prompting to
      reload when a new service worker is waiting.
- [ ] Revoke the LiveKit development key in `functions/.env.local` (unrelated
      to payments, still pending from earlier).

## 8. Teacher payouts (admin console)

The admin console (`backend/Firebase/admin.html`) asks on its sign-in card
which Firebase project to connect to — **Staging** or **Production** — and
shows the choice on every screen (sidebar badge, page title, coloured stripe).
`?env=staging` or `?env=production` in the URL presets it.

Its **🏦 Teacher Payouts** page scans what each teacher earned and was not
paid, through the end of a chosen month (default: last month):

- The log of payouts is the `teacherPayouts` collection, one document per
  payout (`{uid}_{yyyy-MM}`, the last month it covers). For each teacher the
  scan starts at the end of their latest record; with none, at account
  creation. So on 4 December a teacher last paid through August is owed
  September, October and November.
- Earnings are `teacherEarnings` on completed `questions`, bucketed by UTC
  month — the same figures as the teacher's earnings screen. Demo accounts are
  left out unless "Include demo accounts" is ticked.
- **Mark paid** records the date paid, the amount per currency (prefilled with
  what is owed; a different amount asks first and is logged beside the owed
  amount), the channel, a reference and a note.
- **↩ Undo** on a teacher's latest record (only the latest, so no earlier
  period is left unaccounted for) asks why: **Refund** (the money came back),
  **Marked paid by mistake**, or **Other** with a written reason; a comment is
  optional for the first two. The months go back to owed, the teacher's
  "payment sent" 🔔 message is removed, and the record moves whole to
  `teacherPayoutsUndone` with the reason, who undid it and when. The Payout
  log keeps showing it, greyed out and marked undone with the reason.
- Clicking a teacher lists the lessons behind the amount, by month; clicking
  a log record lists the lessons that payment covered.
- In a teacher's lessons, **✕ Disapprove** leaves a lesson out of the amount
  owed — reason "Testing question" (note optional) or "Other" (reason
  required). Kept in `lessonPayoutDisapprovals`, apart from `questions` so the
  teacher cannot read the note. **✓ Approve** undoes it. Neither is allowed
  once the lesson's month is paid; a payout record lists the lessons it left
  out (`disapprovedLessonIds`).
- **🧪 Mark demo** on a teacher's row, or in their lessons list, marks them as
  a demo user, leaving them out of payouts and statistics. **👤 Info** opens
  the teacher's details, which offer the same (also from the Users page).
- A teacher's reminder goes to their **contact email** when one is set
  (`users/{uid}.contactEmail`, server-owned), else to their sign-in address.
  Set it in the user's details → Contact email → Edit. Setting it in the app
  is YouTrack IT-55.
- **💸 Transfer summary** lays out the transfers to make: per channel (bank,
  PayPal, Bit) each teacher's transfer details, amount, minutes taught and
  months, with a ✓ Paid button per row; and, apart, the money waiting for
  teachers to add an account. Copy it as text or download it as CSV.
  **English / עברית** at the top switches the summary, its copied text and
  the CSV (headers, status, method, Hebrew bank names) to Hebrew, right to
  left; the console remembers the choice.
- A teacher with no bank / PayPal / Bit account can be emailed (Hebrew or
  English template, editable) from `payments@moreh-lerega.co.il`. Every
  attempt is logged in `teacherPayoutNotices`: teacher, to, from, subject,
  the full message, the amount owed then, when, by which admin, and
  `status` `sent` (with the SMTP `messageId`) or `failed` (with the error).
  The page's **Reminder emails** table lists them and opens any message as
  sent; the Email dialog shows what that teacher was already sent; the row
  says how many reminders went out and when the last one did
  (`adminListPayoutNotices`).
  With the email, unless "Also tell them in the app" is unticked, the teacher
  gets a 🔔 message (`incomingMessages/payout-method-reminder`, English and
  Hebrew; a new reminder replaces the last) and a push in their app language:
  how much is waiting, for which months, and to add a bank account, Bit or
  PayPal in Settings → Teacher Payout Settings. Saving a payout method in the
  app removes that message. The reminder log records what reached the app.

- **The teacher sees it in the app.** `teacherEarningsSummary` returns the
  teacher's recorded payouts (date, amount, months, where it went; never the
  admin's note, reference or who recorded it), and each month's `paidDate`.
  Income and Payments shows a **Payments Received** card, a **Paid on …**
  badge on each paid month. The Next Payment card always shows the first
  month not yet paid: November paid on 4 December moves it on to December,
  paid 9 January (`nextUnpaidPayout`).
- **Mark paid notifies the teacher** (the "Notify the teacher" box, on by
  default; untick it to record an old payment quietly): a "Payment sent"
  message in the app's 🔔 (`users/{uid}/incomingMessages/payout-{payoutId}`,
  English and Hebrew) and a push in the language their app runs in, saying
  the amount, the months, the date and the account it went to. Sent whatever
  their announcements setting, as it is about their own money. Undoing the
  payout removes the 🔔 message; a delivered push cannot be taken back.

Before it works on a project:

- [x] Sender: `payments@moreh-lerega.co.il` is a verified Brevo sender
      (DKIM and DMARC on moreh-lerega.co.il) on the same account as the other
      addresses. Nothing to configure: notices reuse the support SMTP account
      (`SUPPORT_SMTP_*`, else `SMTP_*`) and send as
      `Payments <payments@moreh-lerega.co.il>`. `PAYMENTS_SMTP_FROM` changes the
      name shown; `PAYMENTS_SMTP_HOST`/`PORT`/`USER`/`PASS` would set a separate
      account.
- [ ] Deploy the functions, staging first:

  ```bash
  npx firebase deploy --only functions:adminTeacherPayoutScan,functions:adminRecordTeacherPayout,functions:adminListTeacherPayouts,functions:adminTeacherPayoutLessons,functions:adminSetLessonDisapproval,functions:adminDeleteTeacherPayout,functions:adminSendPayoutMethodReminder,functions:adminListPayoutNotices,functions:teacherEarningsSummary -P staging
  ```

- [ ] Signing in to the staging project needs the admin account to exist there
      (Google sign-in) with the `admin` claim or the allowlisted address.

## Reference
- Teacher payouts: `functions/src/teacherPayoutScan.ts` (scan rules, pure),
  `functions/src/teacherPayouts.ts` (admin callables).

- Backend: `backend/Firebase/functions/src/payments.ts` (checkouts, PayPal
  capture, wallet routing, Tranzila page), `tranzila.ts`, `paypal.ts`,
  `braintree.ts`.
- Web: `web/src/services/purchase.ts`, `web/src/services/googlepay.ts`,
  `web/src/screens/BuyMinutes.tsx`, `web/public/payment-return.html`; details
  in `web/README.md`.
- Apps: `teacher-minute/Sources/TeacherMinute/Model/PaymentMethod.swift`,
  `ViewModel/StudentHomeViewModel.swift` (`loadPaymentMethods`).
