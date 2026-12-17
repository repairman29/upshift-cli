/**
 * Resilience of the non-npm scanners that feed scan/debt/radar for Python, Go, Rust and Ruby:
 * empty repos, offline registries, missing tools and malformed tool output / lockfiles must
 * degrade to "nothing found" rather than throw.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

type Responder = (cmd: string, args: string[]) => { stdout?: string } | Error;
let respond: Responder = () => new Error("spawn ENOENT");

vi.mock("./exec.js", () => ({
  runCommand: vi.fn(async (cmd: string, args: string[]) => {
    const r = respond(cmd, args);
    if (r instanceof Error) throw r;
    return { stdout: r.stdout ?? "", stderr: "", exitCode: 0 };
  }),
}));

const eco = await import("./ecosystem.js");

const dirs: string[] = [];
function project(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "upshift-eco-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
  return dir;
}

beforeEach(() => {
  respond = () => new Error("spawn ENOENT");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const pypi = (versions: Record<string, string>) =>
  vi.fn(async (url: string) => {
    const name = decodeURIComponent(url.split("/pypi/")[1]?.split("/")[0] ?? "");
    return versions[name]
      ? new Response(JSON.stringify({ info: { version: versions[name] } }), { status: 200 })
      : new Response("not found", { status: 404 });
  });

describe("empty repository", () => {
  it("every non-npm scanner returns [] without tools or network", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const dir = project({});
    expect(await eco.getPythonOutdated(dir)).toEqual([]);
    expect(await eco.getGoOutdated(dir)).toEqual([]);
    expect(await eco.getRubyOutdated(dir)).toEqual([]);
    expect(await eco.getCargoOutdated(dir)).toEqual([]);
    expect(await eco.getCargoAudit(dir)).toEqual({ vulnerabilities: [], warnings: [] });
    expect(await eco.detectPythonDiamondConflicts(dir)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("detectEcosystem warns and defaults to node", () => {
    expect(eco.detectEcosystem(project({}))).toBe("node");
    expect(console.warn).toHaveBeenCalled();
  });
});

describe("Python (PyPI fallback)", () => {
  it("offline: returns [] instead of throwing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new TypeError("fetch failed")))
    );
    expect(await eco.getPythonOutdatedPyPI(project({ "requirements.txt": "requests==2.0.0\n" }))).toEqual([]);
  });

  it("ignores a registry returning HTML / malformed JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>proxy login</html>", { status: 200 }))
    );
    expect(await eco.getPythonOutdatedPyPI(project({ "requirements.txt": "requests==2.0.0\n" }))).toEqual([]);
  });

  it("reports outdated pins from requirements.txt and skips comments / options / unpinned", async () => {
    vi.stubGlobal("fetch", pypi({ requests: "2.32.3", flask: "3.0.0" }));
    const dir = project({ "requirements.txt": "# c\n-r base.txt\nrequests==2.0.0\nflask\n" });
    expect(await eco.getPythonOutdatedPyPI(dir)).toEqual([
      { name: "requests", current: "2.0.0", wanted: "2.32.3", latest: "2.32.3" },
    ]);
  });

  it("malformed pyproject.toml falls back to requirements.txt instead of throwing", async () => {
    vi.stubGlobal("fetch", pypi({ requests: "2.32.3" }));
    const dir = project({ "pyproject.toml": "[[[ not toml", "requirements.txt": "requests==2.0.0\n" });
    expect(await eco.getPythonOutdatedPyPI(dir)).toHaveLength(1);
  });

  it("garbage `pip list --format=json` output falls through to PyPI", async () => {
    respond = (cmd) => (cmd === "pip" ? { stdout: "WARNING: pip is outdated\nnot json" } : new Error("ENOENT"));
    vi.stubGlobal("fetch", pypi({ requests: "2.32.3" }));
    const out = await eco.getPythonOutdated(project({ "requirements.txt": "requests==2.0.0\n" }));
    expect(out.map((e) => e.name)).toEqual(["requests"]);
  });
});

describe("Go", () => {
  it("skips malformed lines in `go list -m -u -json all` output", async () => {
    respond = () => ({
      stdout: [
        '{"Path":"example.com/app","Main":true}',
        "go: downloading example.com/x v1.0.0",
        '{"Path":"github.com/a/b","Version":"v1.0.0","Update":{"Version":"v1.2.0"}}',
        "{ truncated",
      ].join("\n"),
    });
    expect(await eco.getGoOutdated(project({ "go.mod": "module example.com/app\n" }))).toEqual([
      { name: "github.com/a/b", current: "v1.0.0", wanted: "v1.2.0", latest: "v1.2.0" },
    ]);
  });

  it("offline module proxy (go list fails) returns []", async () => {
    respond = () => new Error("dial tcp: lookup proxy.golang.org: no such host");
    expect(await eco.getGoOutdated(project({ "go.mod": "module x\n" }))).toEqual([]);
  });
});

describe("Rust / Cargo", () => {
  it("malformed `cargo outdated` JSON falls back to Cargo.toml + crates.io", async () => {
    respond = (cmd) => (cmd === "cargo" ? { stdout: "error: no such subcommand: `outdated`" } : new Error("x"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ crate: { newest_version: "1.0.200" } }), { status: 200 }))
    );
    const dir = project({ "Cargo.toml": '[package]\nname = "x"\n\n[dependencies]\nserde = "1.0.100"\n' });
    expect(await eco.getCargoOutdated(dir)).toEqual([
      { name: "serde", current: "1.0.100", wanted: "1.0.200", latest: "1.0.200" },
    ]);
  });

  it("uses cargo metadata resolved version from Cargo.lock as `current` instead of Cargo.toml req", async () => {
    const dir = project({
      "Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nserde = "^1.0.0"\n',
      "Cargo.lock":
        "# This file is automatically @generated by Cargo.\nversion = 3\n\n[[package]]\nname = \"app\"\nversion = \"0.1.0\"\n\n[[package]]\nname = \"serde\"\nversion = \"1.0.199\"\nsource = \"registry+https://github.com/rust-lang/crates.io-index\"\n",
    });
    respond = (cmd, args) => {
      if (cmd === "cargo" && args[0] === "outdated") return new Error("spawn ENOENT");
      if (cmd === "cargo" && args[0] === "metadata")
        return { stdout: JSON.stringify({ workspace_root: dir, packages: [], workspace_members: [], version: 1 }) };
      return new Error("unexpected command");
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ crate: { newest_version: "1.0.200" } }), { status: 200 }))
    );
    const result = await eco.getCargoOutdated(dir);
    expect(result).toEqual([{ name: "serde", current: "1.0.199", wanted: "1.0.200", latest: "1.0.200" }]);
  });

  it("offline crates.io returns []", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new TypeError("fetch failed")))
    );
    const dir = project({ "Cargo.toml": '[dependencies]\nserde = "1.0.100"\n' });
    expect(await eco.getCargoOutdated(dir)).toEqual([]);
  });

  it("malformed `cargo audit --json` output yields an empty report", async () => {
    respond = () => ({ stdout: "Fetching advisory database… error: couldn't fetch" });
    expect(await eco.getCargoAudit(project({ "Cargo.toml": "" }))).toEqual({ vulnerabilities: [], warnings: [] });
  });

  it("maps cargo audit CVSS scores to severities", async () => {
    respond = () => ({
      stdout: JSON.stringify({
        vulnerabilities: {
          found: true,
          list: [
            { advisory: { id: "RUSTSEC-1", title: "a", cvss: { score: 9.8 } }, package: { name: "a", version: "1" } },
            { advisory: { id: "RUSTSEC-2", title: "b" }, package: { name: "b", version: "1" } },
          ],
        },
      }),
    });
    const { vulnerabilities } = await eco.getCargoAudit(project({ "Cargo.toml": "" }));
    expect(vulnerabilities.map((v) => v.severity)).toEqual(["critical", undefined]);
  });
});

describe("Ruby", () => {
  it("bundler missing / offline returns []", async () => {
    respond = () => new Error("Could not reach host index.rubygems.org");
    expect(await eco.getRubyOutdated(project({ Gemfile: "" }))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Known bugs in ecosystem.ts, verified here but left unfixed because ecosystem.ts is also
// modified by an open PR (#37). `it.fails` keeps CI green while recording the bug; once fixed,
// these will start failing — convert them to plain `it` at that point.
// ---------------------------------------------------------------------------
describe("known scanner bugs (ecosystem.ts)", () => {
  it.fails("Ruby: parses real `bundle outdated --parseable` output (single paren group)", async () => {
    respond = () => ({
      stdout: "Fetching gem metadata...\nrails (newest 7.1.3, installed 7.0.8, requested ~> 7.0)\n",
    });
    expect(await eco.getRubyOutdated(project({ Gemfile: "" }))).toEqual([
      { name: "rails", current: "7.0.8", wanted: "7.1.3", latest: "7.1.3" },
    ]);
  });

  it.fails("Python: finds Poetry dependencies when their table is the last one in pyproject.toml", async () => {
    vi.stubGlobal("fetch", pypi({ requests: "2.32.3" }));
    const dir = project({
      "pyproject.toml": '[tool.poetry]\nname = "x"\n\n[tool.poetry.dependencies]\nrequests = "^2.0"\n',
    });
    expect((await eco.getPythonOutdatedPyPI(dir)).map((e) => e.name)).toEqual(["requests"]);
  });

  it.fails("Python: PEP 621 dependency with extras does not truncate the dependency list", async () => {
    vi.stubGlobal("fetch", pypi({ pydantic: "2.6.1", httpx: "0.27.0" }));
    const dir = project({
      "pyproject.toml": '[project]\nname = "x"\ndependencies = [\n  "pydantic[email]==2.0.0",\n  "httpx==0.20.0",\n]\n',
    });
    expect((await eco.getPythonOutdatedPyPI(dir)).map((e) => e.name).sort()).toEqual(["httpx", "pydantic"]);
  });
});
