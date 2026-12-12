/**
 * `upshift explain` for Python / Ruby: manifest fallback and offline behaviour.
 * Subprocesses and the network are mocked; nothing leaves the machine.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

type Responder = (cmd: string, args: string[]) => { stdout?: string } | Error;
let respond: Responder = () => ({ stdout: "" });

vi.mock("./exec.js", () => ({
  runCommand: vi.fn(async (cmd: string, args: string[]) => {
    const r = respond(cmd, args);
    if (r instanceof Error) throw r;
    return { stdout: r.stdout ?? "", stderr: "", exitCode: 0 };
  }),
}));

const { runExplain, findDeclaredGemVersion } = await import("./explain.js");

const dirs: string[] = [];
function project(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "upshift-explain-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
  return dir;
}

let stdout = "";
beforeEach(() => {
  respond = () => ({ stdout: "" });
  stdout = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function lastJson(): Record<string, unknown> {
  const line = stdout
    .trim()
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .pop();
  return JSON.parse(line ?? "null");
}

const offline = () => vi.fn(async () => Promise.reject(new TypeError("fetch failed")));

describe("explain (Python)", () => {
  it("falls back to requirements.txt when pip is installed but the package is not (pip show exits 1)", async () => {
    // Previously the manifest fallback ran only when the pip binary itself was missing.
    respond = (cmd) => (cmd === "pip" ? { stdout: "WARNING: Package(s) not found: requests\n" } : { stdout: "" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ info: { version: "3.0.0" } }), { status: 200 }))
    );
    const cwd = project({ "requirements.txt": "requests==2.31.0\n" });
    await runExplain({ cwd, packageName: "requests", json: true });
    expect(lastJson()).toMatchObject({ currentVersion: "2.31.0", targetVersion: "3.0.0", majorDelta: 1 });
  });

  it("reads an unquoted Poetry dependency from pyproject.toml when pip is missing", async () => {
    respond = () => new Error("spawn pip ENOENT");
    vi.stubGlobal("fetch", offline());
    const cwd = project({ "pyproject.toml": '[tool.poetry.dependencies]\npython = "^3.11"\nrequests = "^2.28"\n' });
    await runExplain({ cwd, packageName: "requests", json: true });
    expect(lastJson()).toMatchObject({ currentVersion: "2.28" });
  });

  it("offline: completes with an unknown target instead of throwing", async () => {
    respond = () => new Error("spawn pip ENOENT");
    vi.stubGlobal("fetch", offline());
    const cwd = project({ "requirements.txt": "flask==3.0.0\n" });
    await runExplain({ cwd, packageName: "flask", json: true });
    expect(lastJson()).toMatchObject({ currentVersion: "3.0.0", targetVersion: null, majorDelta: 0 });
  });

  it("passes an abort signal to every registry request (no unbounded fetch)", async () => {
    respond = () => new Error("spawn pip ENOENT");
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await runExplain({ cwd: project({ "requirements.txt": "flask==3.0.0\n" }), packageName: "flask", json: true });
    expect(fetchMock).toHaveBeenCalled();
    for (const [, init] of fetchMock.mock.calls) expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("malformed registry JSON degrades to an unknown target", async () => {
    respond = () => new Error("spawn pip ENOENT");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>captive portal</html>", { status: 200 }))
    );
    await runExplain({ cwd: project({ "requirements.txt": "flask==3.0.0\n" }), packageName: "flask", json: true });
    expect(lastJson()).toMatchObject({ targetVersion: null });
  });
});

describe("explain (Ruby)", () => {
  it("uses Gemfile.lock when `bundle show` cannot answer, and survives offline", async () => {
    respond = () => new Error("spawn bundle ENOENT");
    vi.stubGlobal("fetch", offline());
    const cwd = project({
      Gemfile: 'source "https://rubygems.org"\ngem "rails", "~> 7.0"\n',
      "Gemfile.lock": "GEM\n  remote: https://rubygems.org/\n  specs:\n    rails (7.0.8)\n      actionpack (= 7.0.8)\n",
    });
    await runExplain({ cwd, packageName: "rails", json: true });
    expect(lastJson()).toMatchObject({ ecosystem: "ruby", currentVersion: "7.0.8", targetVersion: null });
  });
});

describe("findDeclaredGemVersion", () => {
  it("prefers the resolved lockfile version, then the Gemfile constraint", () => {
    expect(findDeclaredGemVersion(project({ Gemfile: "gem 'puma', '>= 6.1'\n" }), "puma")).toBe("6.1");
    expect(
      findDeclaredGemVersion(
        project({ Gemfile: "gem 'puma', '>= 6.1'\n", "Gemfile.lock": "GEM\n  specs:\n    puma (6.4.2)\n" }),
        "puma"
      )
    ).toBe("6.4.2");
  });

  it("does not match a gem whose name merely starts with the query, nor regex metacharacters", () => {
    const cwd = project({
      "Gemfile.lock": "GEM\n  specs:\n    rails-html-sanitizer (1.6.0)\n    railsXties (7.0.0)\n",
    });
    expect(findDeclaredGemVersion(cwd, "rails")).toBeNull();
    expect(findDeclaredGemVersion(cwd, "rails.ties")).toBeNull();
  });

  it("returns null for an empty repo or a malformed lockfile", () => {
    expect(findDeclaredGemVersion(project({}), "rails")).toBeNull();
    expect(findDeclaredGemVersion(project({ "Gemfile.lock": "\u0000\u0001garbage((((" }), "rails")).toBeNull();
  });
});
