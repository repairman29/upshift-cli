import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));

import { runCommand } from "./exec.js";
import { getOutdatedDependencies, runScanForSuggest } from "./scan.js";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";

const run = vi.mocked(runCommand);
let dir: string;

function result(stdout: string, exitCode = 0, stderr = "") {
  return { stdout, stderr, exitCode };
}

beforeEach(() => {
  run.mockReset();
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-scan-"));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", dependencies: { lodash: "^4.0.0" } }));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("getOutdatedDependencies: malformed package.json", () => {
  it.each(["npm", "yarn", "pnpm"] as const)("%s: throws before running the package manager", async (pm) => {
    writeFileSync(path.join(dir, "package.json"), "{bad");
    // npm 10 prints `{}` and exits 0 here, which used to read as "nothing outdated".
    run.mockResolvedValue(result("{}", 0));
    await expect(getOutdatedDependencies(pm, dir)).rejects.toThrow(/Could not parse .*package\.json/);
    expect(run).not.toHaveBeenCalled();
  });

  it("runScanForSuggest returns null (so plan/suggest exit 1) instead of an empty list", async () => {
    writeFileSync(path.join(dir, "package.json"), "{bad");
    run.mockResolvedValue(result("{}", 0));
    await expect(runScanForSuggest(dir)).resolves.toBeNull();
  });
});

describe("getOutdatedDependencies: npm", () => {
  it("parses outdated entries (exit 1)", async () => {
    run.mockResolvedValue(
      result(
        JSON.stringify({ lodash: { current: "4.0.0", wanted: "4.17.21", latest: "4.17.21", type: "dependencies" } }),
        1
      )
    );
    await expect(getOutdatedDependencies("npm", dir)).resolves.toEqual([
      { name: "lodash", current: "4.0.0", wanted: "4.17.21", latest: "4.17.21", type: "dependencies" },
    ]);
  });

  it("returns [] for `{}` with exit 0 (genuinely up to date)", async () => {
    run.mockResolvedValue(result("{}", 0));
    await expect(getOutdatedDependencies("npm", dir)).resolves.toEqual([]);
  });

  it("returns [] for empty stdout with exit 0", async () => {
    run.mockResolvedValue(result("", 0));
    await expect(getOutdatedDependencies("npm", dir)).resolves.toEqual([]);
  });

  it("throws on an {error: {...}} payload", async () => {
    const stdout = JSON.stringify({
      error: {
        code: "EJSONPARSE",
        summary: "Failed to parse root package.json",
        detail: "package.json must be actual JSON",
      },
    });
    run.mockResolvedValue(result(stdout, 1, "npm error code EJSONPARSE\n"));
    await expect(getOutdatedDependencies("npm", dir)).rejects.toThrow(
      /npm outdated failed in .*EJSONPARSE: Failed to parse root package\.json/
    );
  });

  it("does not mistake a package named `error` for an error payload", async () => {
    run.mockResolvedValue(result(JSON.stringify({ error: { current: "1.0.0", wanted: "1.1.0", latest: "2.0.0" } }), 1));
    await expect(getOutdatedDependencies("npm", dir)).resolves.toEqual([
      { name: "error", current: "1.0.0", wanted: "1.1.0", latest: "2.0.0", type: undefined },
    ]);
  });

  it("throws on exit 1 with empty stdout, surfacing the npm error lines", async () => {
    const stderr =
      "npm ERR! code ENOWORKSPACES\nnpm ERR! This command does not support workspaces.\n\nnpm ERR! A complete log of this run can be found in: /x.log\n";
    run.mockResolvedValue(result("", 1, stderr));
    const err = await getOutdatedDependencies("npm", dir).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/npm outdated failed/);
    expect((err as Error).message).toContain("code ENOWORKSPACES");
    expect((err as Error).message).not.toContain("complete log");
  });

  it("throws on exit 1 with `npm error` on stderr and no package entries", async () => {
    run.mockResolvedValue(result("{}", 1, "npm error code E404\nnpm error 404 Not Found - GET https://registry/x\n"));
    await expect(getOutdatedDependencies("npm", dir)).rejects.toThrow(/npm outdated failed.*E404/);
  });

  it("keeps entries when exit 1 has stderr noise but packages are listed", async () => {
    run.mockResolvedValue(
      result(
        JSON.stringify({ a: { current: "1.0.0", wanted: "1.0.1", latest: "1.0.1" } }),
        1,
        "npm error something odd\n"
      )
    );
    await expect(getOutdatedDependencies("npm", dir)).resolves.toHaveLength(1);
  });

  it("throws a clear error on non-JSON stdout", async () => {
    run.mockResolvedValue(result("not json", 1));
    await expect(getOutdatedDependencies("npm", dir)).rejects.toThrow(/npm outdated failed.*non-JSON/);
  });
});

describe("getOutdatedDependencies: yarn", () => {
  const table = JSON.stringify({
    type: "table",
    data: { body: [["lodash", "4.0.0", "4.17.21", "4.17.21", "dependencies", "https://x"]] },
  });

  it("parses the outdated table (exit 1)", async () => {
    run.mockResolvedValue(result(`{"type":"info","data":"Color legend"}\n${table}`, 1));
    await expect(getOutdatedDependencies("yarn", dir)).resolves.toEqual([
      { name: "lodash", current: "4.0.0", wanted: "4.17.21", latest: "4.17.21", type: "dependencies" },
    ]);
  });

  it("returns [] when nothing is outdated (exit 0, no table)", async () => {
    run.mockResolvedValue(result("", 0));
    await expect(getOutdatedDependencies("yarn", dir)).resolves.toEqual([]);
  });

  it("throws on a {type: error} line", async () => {
    const stdout = [
      JSON.stringify({ type: "error", data: "SyntaxError: /p/package.json: Unexpected token\n    at JSON.parse" }),
      JSON.stringify({ type: "info", data: "Visit https://yarnpkg.com/en/docs/cli/outdated" }),
    ].join("\n");
    run.mockResolvedValue(result(stdout, 1));
    const err = await getOutdatedDependencies("yarn", dir).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/yarn outdated failed.*SyntaxError: \/p\/package\.json: Unexpected token$/);
  });

  it("throws on exit 1 without an outdated table", async () => {
    run.mockResolvedValue(result("", 1, "error An unexpected error occurred\n"));
    await expect(getOutdatedDependencies("yarn", dir)).rejects.toThrow(/yarn outdated failed.*unexpected error/);
  });
});

describe("getOutdatedDependencies: pnpm", () => {
  it("parses outdated entries (exit 1)", async () => {
    run.mockResolvedValue(
      result(
        JSON.stringify({
          lodash: { current: "4.0.0", wanted: "4.17.21", latest: "4.17.21", dependencyType: "dependencies" },
        }),
        1
      )
    );
    await expect(getOutdatedDependencies("pnpm", dir)).resolves.toEqual([
      { name: "lodash", current: "4.0.0", wanted: "4.17.21", latest: "4.17.21", type: "dependencies" },
    ]);
  });

  it("throws on exit 1 with empty stdout, surfacing the ERROR line", async () => {
    run.mockResolvedValue(result("", 1, " ERROR  Something broke\nFor help, run: pnpm help outdated\n"));
    await expect(getOutdatedDependencies("pnpm", dir)).rejects.toThrow(/pnpm outdated failed.*ERROR  Something broke/);
  });

  it("throws on an {error: {...}} payload", async () => {
    run.mockResolvedValue(result(JSON.stringify({ error: { code: "ERR_PNPM_X", message: "bad things" } }), 1));
    await expect(getOutdatedDependencies("pnpm", dir)).rejects.toThrow(/pnpm outdated failed.*ERR_PNPM_X: bad things/);
  });
});
