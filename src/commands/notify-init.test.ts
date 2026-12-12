import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { findEmptyChannelFlags, notifyCommand } from "./notify.js";
import { findShadowedConfigFiles, initCommand } from "./init.js";

describe("notify: CI-safe exit codes", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.UPSHIFT_SLACK_WEBHOOK;
    delete process.env.UPSHIFT_DISCORD_WEBHOOK;
    delete process.env.UPSHIFT_WEBHOOK_URL;
    process.exitCode = undefined;
  });
  afterEach(() => {
    process.env = { ...saved };
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("findEmptyChannelFlags reports explicitly-empty channel flags only", () => {
    expect(findEmptyChannelFlags({})).toEqual([]);
    expect(findEmptyChannelFlags({ slack: "", discord: "  ", webhook: "https://x" })).toEqual(["--slack", "--discord"]);
  });

  it("exits 1 when --slack is passed an empty value (unset CI secret)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as never);
    await expect(notifyCommand().parseAsync(["node", "x", "--slack", ""])).rejects.toThrow("exit:1");
    expect(exit).toHaveBeenCalledWith(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("--slack was given an empty URL"));
  });

  it("sets exit code 1 when no channel is configured at all", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await notifyCommand().parseAsync(["node", "x"]);
    expect(process.exitCode).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("nothing was sent"));
  });
});

describe("init: does not shadow an existing config file", () => {
  let dir: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "upshift-init-"));
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(dir);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    cwdSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it("creates .upshiftrc.json in an empty project", async () => {
    await initCommand().parseAsync(["node", "x"]);
    expect(JSON.parse(readFileSync(path.join(dir, ".upshiftrc.json"), "utf8")).defaultMode).toBe("minor");
  });

  it.each([".upshiftrc", "upshift.config.json"])(
    "refuses to create .upshiftrc.json over an existing %s without --force",
    async (existing) => {
      writeFileSync(path.join(dir, existing), JSON.stringify({ upgradePolicy: { blockRisk: ["high"] } }));
      expect(findShadowedConfigFiles(dir)).toEqual([existing]);
      await initCommand().parseAsync(["node", "x"]);
      expect(existsSync(path.join(dir, ".upshiftrc.json"))).toBe(false);
    }
  );

  it("creates it with --force and warns that the other file is now ignored", async () => {
    writeFileSync(path.join(dir, "upshift.config.json"), "{}");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await initCommand().parseAsync(["node", "x", "--force"]);
    expect(existsSync(path.join(dir, ".upshiftrc.json"))).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("upshift.config.json is now ignored"));
  });
});
