import { describe, expect, it } from "vitest";
import { withoutLinkToken } from "./parity-capture-stubs";

describe("withoutLinkToken", () => {
  it("blanks a connect link's token whatever its length, up to whitespace, a quote, or the end", () => {
    expect(withoutLinkToken("Connect it here: https://gw.example.test/connect/ab")).toBe(
      "Connect it here: https://gw.example.test/connect/<token>"
    );
    expect(withoutLinkToken('"https://gw.example.test/connect/x.y-z_1" then more')).toBe(
      '"https://gw.example.test/connect/<token>" then more'
    );
    expect(withoutLinkToken("a /connect/Q1 b")).toBe("a /connect/<token> b");
  });

  it("leaves other paths alone", () => {
    expect(withoutLinkToken("https://gw.example.test/dashboard/connections/slack")).toBe(
      "https://gw.example.test/dashboard/connections/slack"
    );
  });
});
