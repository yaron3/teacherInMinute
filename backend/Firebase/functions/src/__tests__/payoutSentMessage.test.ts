import {
  PAYOUT_METHOD_REMINDER_INBOX_ID,
  payoutInboxId,
  payoutMethodReminderMessage,
  payoutSentMessage,
} from "../inboxMessages";

describe("payout sent message", () => {
  const bank = {
    type: "bank" as const, bankCode: "12", bankName: "Bank Hapoalim", branchNumber: "532",
    accountNumber: "123456", accountHolderName: "Dana Levi",
  };

  it("says how much, for which months, when and where — in English and Hebrew", () => {
    const m = payoutSentMessage({ amounts: { ILS: 84250 }, months: ["2026-11", "2026-10"], throughMonth: "2026-11", paidDate: "2026-12-04", method: bank });
    expect(m.inbox.title).toBe("Payment sent: ₪842.50");
    expect(m.inbox.text).toBe(
      "We sent you ₪842.50 for your teaching from October 2026 to November 2026, on 4 December 2026, to Bank Hapoalim ••••3456. " +
        "It may take a few business days to reach your account."
    );
    expect(m.inbox.titleHe).toContain("התשלום נשלח");
    expect(m.inbox.titleHe).toContain("842.50");
    expect(m.inbox.textHe).toContain("בחודשים אוקטובר 2026 – נובמבר 2026");
    expect(m.inbox.textHe).toContain("בנק הפועלים ••••3456");
    expect(m.inbox.textHe).toContain("4 בדצמבר 2026");
    expect(m.push.en).toEqual({ title: "Payment sent: ₪842.50", body: "For your teaching from October 2026 to November 2026. It's on its way to Bank Hapoalim ••••3456." });
    expect(m.push.he.body).toContain("הכסף בדרך אל בנק הפועלים ••••3456");
  });

  it("names a single month, and leaves out an unknown destination", () => {
    const m = payoutSentMessage({ amounts: { ILS: 12000 }, months: [], throughMonth: "2026-11", paidDate: "2026-12-04", method: null });
    expect(m.inbox.text).toBe("We sent you ₪120.00 for your teaching in November 2026, on 4 December 2026. It may take a few business days to reach your account.");
    expect(m.inbox.textHe).toContain("בחודש נובמבר 2026");
    expect(m.inbox.textHe).not.toContain("אל ");
    expect(m.push.en.body).toBe("For your teaching in November 2026. It's on its way.");
  });

  it("names Bit and PayPal, and keeps currencies apart", () => {
    const bit = payoutSentMessage({ amounts: { ILS: 100 }, months: ["2026-11"], throughMonth: "2026-11", paidDate: "2026-12-04", method: { type: "bit", phone: "0521234567" } });
    expect(bit.inbox.text).toContain("to Bit 0521234567");
    const pp = payoutSentMessage({ amounts: { ILS: 100, USD: 500 }, months: ["2026-11"], throughMonth: "2026-11", paidDate: "2026-12-04", method: { type: "paypal", email: "d@x.com", verified: true } });
    expect(pp.inbox.title).toBe("Payment sent: ₪1.00 + US$5.00");
    expect(pp.inbox.text).toContain("to PayPal d@x.com");
  });

  it("has one inbox id per payout", () => {
    expect(payoutInboxId("t-1_2026-11")).toBe("payout-t-1_2026-11");
  });
});

describe("payout details reminder message", () => {
  it("says how much is waiting, for which months, and where to add the details", () => {
    const m = payoutMethodReminderMessage({ amounts: { ILS: 84250 }, months: ["2026-11", "2026-10"] });
    expect(m.inbox.title).toBe("Add your payout details to get paid");
    expect(m.inbox.text).toBe(
      "You have ₪842.50 waiting for your teaching from October 2026 to November 2026, but we don't have an account to send it to yet. " +
        "Open Settings → Teacher Payout Settings and add a bank account, Bit or PayPal, and we'll send your payment."
    );
    expect(m.inbox.textHe).toContain("842.50");
    expect(m.inbox.textHe).toContain("בחודשים אוקטובר 2026 – נובמבר 2026");
    expect(m.inbox.textHe).toContain("הגדרות תשלום למורה");
    expect(m.push.en).toEqual({
      title: "₪842.50 is waiting for you",
      body: "Add a bank account, Bit or PayPal in Settings → Teacher Payout Settings so we can send it.",
    });
    expect(m.push.he.title).toContain("מחכים לך");
  });

  it("reads well with one month, or with nothing known", () => {
    expect(payoutMethodReminderMessage({ amounts: { ILS: 12000 }, months: ["2026-11"] }).inbox.text)
      .toContain("You have ₪120.00 waiting for your teaching in November 2026, but");
    const bare = payoutMethodReminderMessage({ amounts: {}, months: [] });
    expect(bare.inbox.text).toMatch(/^You have earnings waiting, but/);
    expect(bare.push.en.title).toBe("A payment is waiting for you");
    expect(bare.push.he.title).toBe("מחכה לך תשלום");
  });

  it("has one fixed inbox id, so a new reminder replaces the last", () => {
    expect(PAYOUT_METHOD_REMINDER_INBOX_ID).toBe("payout-method-reminder");
  });
});
