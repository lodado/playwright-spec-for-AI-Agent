import { describe, expect, it } from "vitest";
import { refusalOf } from "../qa-browser.mjs";

describe("qa-browser as an agent's way to use the open page", () => {
  it.each([
    "open https://staging.test/dashboard",
    "snapshot -i",
    "snapshot -i -c --depth=3",
    "click @e3",
    "fill @e4 -5",
    "wait --text Saved --timeout 2000",
    "find role button click --name Save --exact",
    "tab new https://staging.test/help",
    "tab 2",
    "set viewport 390 844",
  ])("to be allowed: %s", (line) => {
    expect(refusalOf(line.split(" "))).toBeNull();
  });

  it("to be allowed when the text to type only looks like an address", () => {
    expect(refusalOf(["fill", "@e1", "mailto:someone"])).toBeNull();
  });
});

describe("qa-browser as a way around the runner's action policy", () => {
  it.each([
    "snapshot --action-policy /tmp/mine.json",
    "snapshot --action-policy=/tmp/mine.json",
    "--session other snapshot",
    "open https://staging.test --session other",
    "open https://staging.test --profile Default",
    "open https://staging.test --executable-path /tmp/browser",
    "open https://staging.test --auto-connect",
    "snapshot --cdp 9222",
    "snapshot --config /tmp/mine.json",
    "open https://staging.test -p browserbase",
  ])("to be refused for its option: %s", (line) => {
    expect(refusalOf(line.split(" "))).toMatch(/is not available here|unknown command/);
  });

  it.each(["connect 9222", "close --all", "upload @e1 /etc/hosts", "screenshot a.png", "eval 1", "cookies get", "batch x", ""])(
    "to be refused as a command: %s",
    (line) => {
      expect(refusalOf(line.split(" "))).toContain("unknown command");
    }
  );

  it.each(["open file:///etc/hosts", "open chrome://settings", "open javascript:alert(1)", "tab new file:///etc/hosts"])(
    "to be refused for its address: %s",
    (line) => {
      expect(refusalOf(line.split(" "))).toContain("only http and https");
    }
  );
});
