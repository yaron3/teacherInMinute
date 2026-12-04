// ─── Contact email ───────────────────────────────────────────────────────────
//
// A user's address for mail from us, when it should not be the one they sign
// in with: `users/{uid}.contactEmail`. Set from the admin console for now (an
// app setting is planned). Payout reminders go to it; anything else that
// mails a user can opt in through `contactEmailFor`.
//
// Server-owned (firestore.rules): only the backend writes it, after checking
// the address can receive mail.
//
// Pure, so it can be unit tested.

export const CONTACT_EMAIL_FIELD = "contactEmail";

/** The stored contact email, or "" when there is none. */
export function storedContactEmail(userDoc: Record<string, unknown> | undefined): string {
  const value = userDoc?.[CONTACT_EMAIL_FIELD];
  return typeof value === "string" ? value.trim() : "";
}

/** Where to write to a user: their contact email when set, else their sign-in
 *  address. "" when they have neither. */
export function contactEmailFor(
  userDoc: Record<string, unknown> | undefined,
  loginEmail: string | null | undefined
): string {
  return storedContactEmail(userDoc) || (loginEmail ?? "").trim();
}
