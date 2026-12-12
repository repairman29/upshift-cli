import { describe, it, expect } from "vitest";
import os from "os";
import { activeChildCount, killActiveChildren, runCommand } from "./exec.js";

describe("runCommand", () => {
  it("resolves stdout/stderr/exitCode and honours allowed exit codes", async () => {
    const r = await runCommand(
      process.execPath,
      ["-e", "process.stdout.write('out');process.stderr.write('err');process.exit(1)"],
      os.tmpdir(),
      [0, 1]
    );
    expect(r).toEqual({ stdout: "out", stderr: "err", exitCode: 1 });
    expect(activeChildCount()).toBe(0);
  });

  it("rejects with stdout/stderr attached on a disallowed exit code", async () => {
    const err = (await runCommand(
      process.execPath,
      ["-e", "process.stderr.write('npm ERR! code ERESOLVE');process.exit(1)"],
      os.tmpdir()
    ).catch((e) => e)) as Error & { stderr: string; exitCode: number };
    expect(err.message).toMatch(/\(exit 1\)$/);
    expect(err.stderr).toBe("npm ERR! code ERESOLVE");
    expect(err.exitCode).toBe(1);
  });

  it("explains a missing executable instead of surfacing a bare ENOENT", async () => {
    const err = (await runCommand("upshift-definitely-not-installed", ["--version"], os.tmpdir()).catch(
      (e) => e
    )) as Error & { code: string };
    expect(err.code).toBe("ENOENT");
    expect(err.message).toMatch(/upshift-definitely-not-installed is not installed or not on PATH/);
    expect(activeChildCount()).toBe(0);
  });

  it("killActiveChildren stops in-flight children and reports the signal", async () => {
    const p = runCommand(process.execPath, ["-e", "setInterval(()=>{},1000)"], os.tmpdir()).catch((e) => e);
    expect(activeChildCount()).toBe(1);
    expect(killActiveChildren("SIGTERM")).toBe(1);
    const err = (await p) as Error;
    expect(err.message).toMatch(/killed by SIGTERM/);
    expect(activeChildCount()).toBe(0);
  });
});
