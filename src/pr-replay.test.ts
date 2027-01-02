/**
 * The merged-PR replay must tell a real regression test from one that would pass anyway. A scratch git
 * repository gets one commit of each kind, and the real script replays them with real vitest runs.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "pr-replay.mjs");

type Result = { subject: string; verdict: string; note?: string; red: string[] };
type Output = { pass: boolean; proven: number; scored: number; problems: string[]; results: Result[] };
type Report = {
  success: boolean;
  testResults: {
    name: string;
    status: string;
    assertionResults: { fullName: string; status: string; failureMessages: string[] }[];
  }[];
};
type Lib = {
  judge(after: Report, before: Report): { verdict: string; red: string[] };
  summarize(results: { verdict: string }[], min: number): { pass: boolean; problems: string[] };
};

let lib: Lib;
beforeAll(async () => {
  lib = (await import(new URL("../scripts/pr-replay.mjs", import.meta.url).href)) as Lib;
});

describe("replaying a git history", () => {
  let repo: string;
  let scratch: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  const commit = (subject: string, files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), text);
    }
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", subject);
  };
  const testFile = (from: string, name: string, actual: string, expected: number) =>
    `import { expect, it } from "vitest";\nimport * as m from "./${from}.js";\n` +
    `it("${name}", () => expect(m.${actual}).toBe(${expected}));\n`;
  const replay = (...args: string[]) => {
    const r = spawnSync(
      process.execPath,
      [SCRIPT, "--repo", repo, "--modules", join(ROOT, "node_modules"), "--json", ...args],
      { encoding: "utf8", env: { ...process.env, TMPDIR: scratch, TEMP: scratch, TMP: scratch } }
    );
    return { code: r.status, stderr: r.stderr, out: JSON.parse(r.stdout || "null") as Output };
  };

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "pr-replay-repo-"));
    scratch = mkdtempSync(join(tmpdir(), "pr-replay-scratch-"));
    git("init", "-q");
    commit("start", { "package.json": '{"type":"module"}\n', "src/a.ts": "export const a = 1;\n" });
    commit("real fix", { "src/a.ts": "export const a = 2;\n", "src/a.test.ts": testFile("a", "a is 2", "a", 2) });
    commit("vacuous test", {
      "src/a.ts": "export const a = 2;\nexport const b = 3;\n",
      "src/a.test.ts": testFile("a", "a is still 2", "a", 2),
    });
    commit("new module", { "src/c.ts": "export const c = 4;\n", "src/c.test.ts": testFile("c", "c is 4", "c", 4) });
    commit("untested", { "src/a.ts": "export const a = 2;\n" });
    commit("red on merge", { "src/a.ts": "export const a = 5;\n", "src/a.test.ts": testFile("a", "a is 6", "a", 6) });
    commit("slow machine", {
      "vitest.config.js": "export default { test: { testTimeout: 50 } };\n",
      "src/s.ts": "export const s = 7;\n",
      "src/s.test.ts":
        `import { expect, it } from "vitest";\n` +
        `it("s is 7", async () => {\n  await new Promise((done) => setTimeout(done, 300));\n` +
        `  expect((await import("./s.js")).s).toBe(7);\n});\n`,
    });
    commit("docs", { "README.md": "# hi\n" });
    commit("nothing", {});
  });
  afterAll(() => {
    for (const dir of [repo, scratch]) rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["with every file counted as fast", "10000"],
    ["with every file counted as slow", "0"],
  ])(
    "gives each kind of commit its own verdict and cleans up, %s",
    (_label, slowMs) => {
      const { code, out } = replay("--slow-ms", slowMs);
      expect(Object.fromEntries(out.results.map((r) => [r.subject, r.verdict]))).toEqual({
        start: "skipped",
        "real fix": "proven",
        "vacuous test": "not-red",
        "new module": "load-only",
        untested: "no-tests",
        "red on merge": "broken",
        "slow machine": "proven",
        docs: "no-code",
        nothing: "empty",
      });
      expect(out.results.find((r) => r.subject === "real fix")?.red).toEqual(["a.test.ts > a is 2"]);
      expect(out.results.find((r) => r.subject === "red on merge")?.note).toContain("a.test.ts > a is 6");
      expect([out.proven, out.scored, out.pass, code]).toEqual([2, 6, false, 1]);
      expect(out.problems).toEqual(["2/6 proven, under 75%", "1 empty commit(s)"]);
      expect(git("status", "--porcelain").toString()).toBe("");
      expect(readdirSync(scratch).filter((f) => f.startsWith("upshift-pr-replay-"))).toEqual([]);
    },
    60_000
  );

  it("rejects a bad option instead of reporting a pass", () => {
    const { code, stderr } = replay("--last", "0");
    expect(code).toBe(1);
    expect(stderr).toContain("--last must be a whole number, 1 or more");
  });
});

describe("judging two runs", () => {
  const report = (status: string, message = ""): Report => ({
    success: status === "passed",
    testResults: [
      { name: "/x/a.test.ts", status, assertionResults: [{ fullName: "t", status, failureMessages: [message] }] },
    ],
  });

  it("a timeout on the old code is not proof", () => {
    expect(lib.judge(report("passed"), report("failed", "AssertionError")).verdict).toBe("proven");
    expect(lib.judge(report("passed"), report("failed", "Error: Test timed out in 5000ms.")).verdict).toBe("not-red");
  });

  it("nothing scored is a failure, not 100%", () => {
    expect(lib.summarize([{ verdict: "no-code" }], 75)).toMatchObject({
      pass: false,
      problems: ["no commit could be scored"],
    });
  });

  it("passes at exactly the minimum, and a broken commit counts against it", () => {
    const at = (proven: number) => [...Array(proven).fill("proven"), "broken"].map((verdict) => ({ verdict }));
    expect(lib.summarize(at(3), 75).pass).toBe(true);
    expect(lib.summarize(at(2), 75).pass).toBe(false);
  });
});
