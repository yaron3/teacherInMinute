import { payoutInboxId, payoutSentMessage } from "../inboxMessages";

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
