import { describe, it, expect } from "vitest";
import { assertSafeBrowserUrl, buildOpenCommand, openUrl } from "./open.js";

describe("assertSafeBrowserUrl", () => {
  it("accepts http(s) URLs", () => {
    expect(assertSafeBrowserUrl("https://github.com/repairman29/upshift-cli?s=1")).toBe(
      "https://github.com/repairman29/upshift-cli?s=1"
    );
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

describe("buildOpenCommand", () => {
  const url = "https://github.com/repairman29/upshift-cli";

  it("uses rundll32.exe url.dll,FileProtocolHandler on win32 (never spawn('start'))", () => {
    expect(buildOpenCommand(url, "win32")).toEqual({
      command: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", url],
    });
  });

  it("uses open on darwin and xdg-open on linux", () => {
    expect(buildOpenCommand(url, "darwin")).toEqual({ command: "open", args: [url] });
    expect(buildOpenCommand(url, "linux")).toEqual({ command: "xdg-open", args: [url] });
  });
});

describe("openUrl", () => {
  it("rejects unsafe URLs before spawning anything", async () => {
    await expect(openUrl("file:///etc/passwd")).rejects.toThrow(/unsupported protocol/);
  });
});
