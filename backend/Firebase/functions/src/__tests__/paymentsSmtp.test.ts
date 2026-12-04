import { paymentsSmtpConfig } from "../mailer";

const KEYS = ["PAYMENTS_", "SUPPORT_", ""].flatMap((p) =>
  ["HOST", "PORT", "USER", "PASS", "FROM"].map((k) => `${p}SMTP_${k}`)
);
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

function setEnv(values: Record<string, string>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, values);
}
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const SUPPORT = {
  SUPPORT_SMTP_HOST: "smtp-relay.brevo.com",
  SUPPORT_SMTP_PORT: "587",
  SUPPORT_SMTP_USER: "abc@smtp-brevo.com",
  SUPPORT_SMTP_PASS: "support-key",
  SUPPORT_SMTP_FROM: "Support <support@moreh-lerega.co.il>",
};

describe("paymentsSmtpConfig", () => {
  it("sends through the support account's Brevo login, as payments@", () => {
    setEnv({ ...SUPPORT, SMTP_HOST: "other", SMTP_USER: "u", SMTP_PASS: "default-key" });
    expect(paymentsSmtpConfig()).toEqual({
      host: "smtp-relay.brevo.com",
      port: 587,
      user: "abc@smtp-brevo.com",
      pass: "support-key",
      from: "Payments <payments@moreh-lerega.co.il>",
    });
  });

  it("falls back to the default account whole — its port and key, not support's", () => {
    setEnv({ SMTP_HOST: "smtp.default", SMTP_PORT: "2525", SMTP_USER: "d", SMTP_PASS: "default-key", SUPPORT_SMTP_PASS: "stray" });
    expect(paymentsSmtpConfig()).toMatchObject({ host: "smtp.default", port: 2525, user: "d", pass: "default-key" });
  });

  it("never sends as the relay login", () => {
    setEnv({ SMTP_HOST: "smtp-relay.brevo.com", SMTP_USER: "abc@smtp-brevo.com", SMTP_PASS: "k" });
    expect(paymentsSmtpConfig().from).toBe("Payments <payments@moreh-lerega.co.il>");
  });

  it("takes a separate payments account, and a different sender, when set", () => {
    setEnv({ ...SUPPORT, PAYMENTS_SMTP_HOST: "pay.host", PAYMENTS_SMTP_PASS: "pay-key", PAYMENTS_SMTP_FROM: "Pay <p@x>" });
    expect(paymentsSmtpConfig()).toMatchObject({ host: "pay.host", pass: "pay-key", from: "Pay <p@x>" });
  });

  it("has no server when no account is configured", () => {
    setEnv({});
    expect(paymentsSmtpConfig()).toMatchObject({ host: undefined, pass: undefined });
  });
});
