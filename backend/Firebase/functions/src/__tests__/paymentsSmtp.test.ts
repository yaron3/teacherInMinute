import { paymentsSmtpConfig } from "../mailer";

const KEYS = [
  "PAYMENTS_SMTP_HOST", "PAYMENTS_SMTP_PORT", "PAYMENTS_SMTP_USER", "PAYMENTS_SMTP_PASS", "PAYMENTS_SMTP_FROM",
  "SUPPORT_SMTP_HOST", "SUPPORT_SMTP_PORT", "SMTP_HOST", "SMTP_PORT",
];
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

const LOGIN = { PAYMENTS_SMTP_USER: "payments@moreh-lerega.co.il", PAYMENTS_SMTP_PASS: "secret" };

describe("paymentsSmtpConfig", () => {
  it("uses the support server, which every moreh-lerega.co.il mailbox shares, with the payments login", () => {
    setEnv({ ...LOGIN, SUPPORT_SMTP_HOST: "mail.domain", SUPPORT_SMTP_PORT: "465", SMTP_HOST: "other", SMTP_PORT: "25" });
    expect(paymentsSmtpConfig()).toEqual({
      host: "mail.domain",
      port: 465,
      user: "payments@moreh-lerega.co.il",
      pass: "secret",
      from: "Payments <payments@moreh-lerega.co.il>",
    });
  });

  it("falls back to the default server, keeping its own port", () => {
    setEnv({ ...LOGIN, SMTP_HOST: "smtp.default", SMTP_PORT: "2525" });
    expect(paymentsSmtpConfig()).toMatchObject({ host: "smtp.default", port: 2525 });
  });

  it("never pairs a host with another server's port", () => {
    setEnv({ ...LOGIN, SUPPORT_SMTP_HOST: "mail.domain", SMTP_PORT: "25" });
    expect(paymentsSmtpConfig().port).toBe(587);
  });

  it("lets PAYMENTS_SMTP_HOST override, and PAYMENTS_SMTP_FROM name the sender", () => {
    setEnv({ ...LOGIN, PAYMENTS_SMTP_HOST: "pay.host", SUPPORT_SMTP_HOST: "mail.domain", PAYMENTS_SMTP_FROM: "Pay <p@x>" });
    expect(paymentsSmtpConfig()).toMatchObject({ host: "pay.host", from: "Pay <p@x>" });
  });

  it("has no login when the payments mailbox is not set", () => {
    setEnv({ SUPPORT_SMTP_HOST: "mail.domain" });
    expect(paymentsSmtpConfig()).toMatchObject({ user: undefined, pass: undefined });
  });
});
