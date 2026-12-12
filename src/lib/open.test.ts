import { describe, it, expect } from "vitest";
import { assertSafeBrowserUrl, openUrl } from "./open.js";

describe("assertSafeBrowserUrl", () => {
  it("accepts http(s) URLs", () => {
    expect(assertSafeBrowserUrl("https://upshiftai.dev/checkout?s=1")).toBe("https://upshiftai.dev/checkout?s=1");
    expect(assertSafeBrowserUrl("http://localhost:3000/")).toBe("http://localhost:3000/");
  });

  it.each([
    "file:///etc/passwd",
    "javascript:alert(1)",
    "vscode://evil/cmd",
    "--help",
    "-a https://x.io",
    "https://x.io/\nrm -rf /",
    "",
    "not a url",
  ])("rejects %j", (url) => {
    expect(() => assertSafeBrowserUrl(url)).toThrow(/Refusing to open browser/);
  });
});

describe("openUrl", () => {
  it("rejects unsafe URLs before spawning anything", async () => {
    await expect(openUrl("file:///etc/passwd")).rejects.toThrow(/unsupported protocol/);
  });
});
