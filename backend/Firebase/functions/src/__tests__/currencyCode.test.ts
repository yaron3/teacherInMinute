import { normalizeCurrencyCode } from "../currencyCode";

describe("normalizeCurrencyCode", () => {
  test("keeps a clean code", () => {
    expect(normalizeCurrencyCode("ILS")).toBe("ILS");
  });

  test("strips JSON quotes, spaces and case", () => {
    expect(normalizeCurrencyCode('"ILS"')).toBe("ILS");
    expect(normalizeCurrencyCode(" usd ")).toBe("USD");
  });

  test("falls back when there is no 3-letter code", () => {
    expect(normalizeCurrencyCode(undefined)).toBe("USD");
    expect(normalizeCurrencyCode("")).toBe("USD");
    expect(normalizeCurrencyCode("??", "ILS")).toBe("ILS");
    expect(normalizeCurrencyCode("SHEKEL", "ILS")).toBe("ILS");
  });
});
