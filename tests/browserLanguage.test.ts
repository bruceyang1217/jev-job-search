import { describe, expect, it } from "vitest";
import { BROWSER } from "../src/config.js";
import { browserArgs } from "../src/browser/cdp.js";

describe("the runner's browser language", () => {
  it("asks for English pages whatever the computer's language is", () => {
    expect(BROWSER.language).toBe("en-US");
    expect(BROWSER.acceptLanguage).toMatch(/^en-US,en/);
    const args = browserArgs();
    expect(args).toContain("--lang=en-US");
    expect(args).toContain("--accept-lang=en-US,en");
  });
  it("still starts the window the way it did, driven from this machine only", () => {
    const args = browserArgs();
    expect(args).toContain("--remote-debugging-address=127.0.0.1");
    expect(args.some((a) => a.startsWith("--user-data-dir="))).toBe(true);
    expect(args.at(-1)).toBe("about:blank");
  });
});
