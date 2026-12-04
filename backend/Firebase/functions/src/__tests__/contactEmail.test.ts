import { contactEmailFor, storedContactEmail } from "../contactEmail";

describe("contact email", () => {
  it("prefers the contact email over the sign-in address", () => {
    expect(contactEmailFor({ contactEmail: "pay@me.com" }, "login@me.com")).toBe("pay@me.com");
  });

  it("falls back to the sign-in address when none is set or it is blank", () => {
    expect(contactEmailFor({}, "login@me.com")).toBe("login@me.com");
    expect(contactEmailFor({ contactEmail: "  " }, "login@me.com")).toBe("login@me.com");
    expect(contactEmailFor(undefined, " login@me.com ")).toBe("login@me.com");
  });

  it("is empty with neither", () => {
    expect(contactEmailFor({}, null)).toBe("");
    expect(storedContactEmail({ contactEmail: 42 })).toBe("");
  });
});
