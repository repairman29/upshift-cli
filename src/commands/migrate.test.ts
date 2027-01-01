import { describe, it, expect, vi, afterEach } from "vitest";
import { migrateCommand } from "./migrate.js";

async function run(args: string[]): Promise<{ out: string; err: string; exitCode?: number }> {
  let out = "";
  let err = "";
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    err += String(chunk);
    return true;
  });
  const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit:${code}`);
  });
  let exitCode: number | undefined;
  try {
    await migrateCommand().exitOverride().parseAsync(args, { from: "user" });
  } catch (e) {
    const m = /^exit:(\d+)$/.exec((e as Error).message);
    if (!m) throw e;
    exitCode = Number(m[1]);
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { out, err, exitCode };
}

describe("upshift migrate (command)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("--list without a package lists every bundled template and labels [codemod] vs [guide] honestly", async () => {
    const { out, exitCode } = await run(["--list"]);
    expect(exitCode).toBeUndefined();
    expect(out).toContain("Available migration templates");
    expect(out).toContain("react-18-to-19");
    expect(out).toContain("[codemod]");
    expect(out).toContain("eslint-8-to-9");
    expect(out).toContain("[guide]");
    expect(out).toContain("vue-2-to-3");
  });

  it("<package> --list filters to that package", async () => {
    const { out } = await run(["react", "--list"]);
    expect(out).toContain("Templates for react");
    expect(out).toContain("react-18-to-19");
    expect(out).not.toContain("vue-2-to-3");
  });

  it("still requires a package when applying a template", async () => {
    const { err, exitCode } = await run([]);
    expect(exitCode).toBe(1);
    expect(err).toContain("missing required argument 'package'");
  });
});
