import { describe, expect, it } from "vitest";
import { maskEmailAddresses } from "../mask-email.mjs";

describe("maskEmailAddresses as what an agent wrote about an account", () => {
  it.each([
    ["signed in as kim@example.com", "signed in as [email address]"],
    ["Owner: kim.minsu+qa@mail.example.co.kr, Basic", "Owner: [email address], Basic"],
    ["kim@example.com, park@example.com", "[email address], [email address]"],
    ["김민수@예시.한국", "[email address]"],
  ])("to be the text without the address (%s)", (text, masked) => {
    expect(maskEmailAddresses(text)).toBe(masked);
  });

  it.each(["640 credits @ 9 USD", "@claude", "npm i vitest@3.2.4", "user@localhost"])("to be left as it is without one (%s)", text => {
    expect(maskEmailAddresses(text)).toBe(text);
  });

  it("to be done at once with a long text that has no address", () => {
    const text = "a".repeat(200_000);
    const start = performance.now();

    expect(maskEmailAddresses(text)).toBe(text);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
