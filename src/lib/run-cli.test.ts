import { describe, it, expect, afterEach, vi } from "vitest";
import { spawnSync } from "child_process";
import { pathToFileURL } from "url";
import { createRequire } from "module";
import { Command } from "commander";
import { runCli } from "./run-cli.js";

function programWithThrowingAction(): Command {
  const program = new Command().name("upshift");
  program
    .command("boom")
    .option("--json")
    .action(async () => {
      await Promise.resolve();
      throw new Error("something broke");
    });
  return program;
}

describe("runCli", () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("awaits a throwing async action and reports it as a single stderr line with exit code 1", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await runCli(programWithThrowingAction(), ["node", "upshift", "boom", "--json"]);

    expect(process.exitCode).toBe(1);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith("Error: something broke");
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("reports non-Error throws via String()", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const program = new Command().name("upshift");
    program.command("boom").action(async () => {
      throw "plain string";
    });

    await runCli(program, ["node", "upshift", "boom"]);

    expect(process.exitCode).toBe(1);
    expect(errSpy).toHaveBeenCalledWith("Error: plain string");
  });

  it("leaves exitCode unset when the action succeeds", async () => {
    const program = new Command().name("upshift");
    let ran = false;
    program.command("ok").action(async () => {
      ran = true;
    });

    await runCli(program, ["node", "upshift", "ok"]);

    expect(ran).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("in a real process: exits 1, one stderr line, no stack trace, empty stdout", () => {
    // Load the TS helper directly via Node's type stripping (Node >= 22.18, which the dev
    // toolchain already requires), so this exercises real process exit behaviour.
    const helperUrl = new URL("./run-cli.ts", import.meta.url).href;
    const commanderUrl = pathToFileURL(createRequire(import.meta.url).resolve("commander")).href;
    const script = `
      const { Command } = await import(${JSON.stringify(commanderUrl)});
      const { runCli } = await import(${JSON.stringify(helperUrl)});
      const program = new Command().name("upshift");
      program.command("boom").option("--json").action(async () => { throw new Error("something broke"); });
      runCli(program, ["node", "upshift", "boom", "--json"]);
    `;
    const res = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script],
      { encoding: "utf8" }
    );

    expect(res.status).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("Error: something broke\n");
    expect(res.stderr).not.toMatch(/\n\s+at /);
  });
});
