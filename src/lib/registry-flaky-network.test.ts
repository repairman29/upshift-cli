/**
 * Registry lookups on the scan path under a flaky network: rate limits (429) are retried and
 * recover, and a registry that never answers costs one bounded timeout per request instead of
 * hanging `upshift scan` in CI. Covers the Yarn 2+ npm registry check, PyPI and crates.io.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { getYarnBerryOutdated } from "./yarn-berry.js";
import { getCargoOutdated, getPythonOutdatedPyPI } from "./ecosystem.js";
import { assessRisk } from "./explain.js";

vi.mock("./exec.js", () => ({
  // `cargo outdated` is not installed: fall through to the crates.io API.
  runCommand: vi.fn(async () => {
    throw new Error("cargo: command not found");
  }),
}));

let dir: string;
let stderr: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "upshift-flaky-"));
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => {
    stderr += String(c);
    return true;
  });
  // Retry-After: 0 keeps the retry path real but instant.
  process.env.UPSHIFT_HTTP_TIMEOUT_MS = "100";
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.UPSHIFT_HTTP_TIMEOUT_MS;
  delete process.env.UPSHIFT_HTTP_RETRIES;
  rmSync(dir, { recursive: true, force: true });
});

type Route = (url: string) => Response | "hang";

/** Mocked fetch: per-URL replies; "hang" never answers but honours the abort signal like real fetch. */
function network(route: Route) {
  const hits = new Map<string, number>();
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = String(input);
    hits.set(url, (hits.get(url) ?? 0) + 1);
    const reply = route(url);
    if (reply !== "hang") return Promise.resolve(reply);
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  return hits;
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const rateLimited = () => new Response("slow down", { status: 429, headers: { "Retry-After": "0" } });

/** A URL answers 429 `times` times, then `ok`. */
function flaky(times: number, ok: () => Response) {
  let n = 0;
  return () => (n++ < times ? rateLimited() : ok());
}

describe("Yarn 2+ registry check", () => {
  function berry(deps: Record<string, string>) {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "x", dependencies: deps }));
    writeFileSync(path.join(dir, "yarn.lock"), "__metadata:\n  version: 8\n");
  }
  const packument = (latest: string, versions: string[]) =>
    json({ "dist-tags": { latest }, versions: Object.fromEntries(versions.map((v) => [v, {}])) });

  it("recovers from 429s instead of skipping the package", async () => {
    berry({ react: "^18.2.0" });
    const react = flaky(2, () => packument("19.3.1", ["18.3.1", "19.3.1"]));
    const hits = network(() => react());
    const out = await getYarnBerryOutdated(dir);
    expect(out).toEqual([{ name: "react", current: "", wanted: "18.3.1", latest: "19.3.1", type: "dependencies" }]);
    expect(hits.get("https://registry.npmjs.org/react")).toBe(3);
    expect(stderr).not.toContain("skipped");
  });

  it("a package still rate-limited after the retries is skipped with a note; the rest is reported", async () => {
    berry({ react: "^18.2.0", ms: "^2.0.0" });
    network((url) => (url.endsWith("/react") ? rateLimited() : packument("2.1.3", ["2.0.0", "2.1.3"])));
    const out = await getYarnBerryOutdated(dir);
    expect(out.map((e) => e.name)).toEqual(["ms"]);
    expect(stderr).toMatch(/skipped 1 package .*react \(429/);
  });

  it("a registry that never answers fails fast (one timeout per package, no retries) instead of hanging", async () => {
    berry({ react: "^18.2.0", ms: "^2.0.0", lodash: "^4.0.0" });
    const hits = network(() => "hang");
    const started = Date.now();
    await expect(getYarnBerryOutdated(dir)).rejects.toMatchObject({ code: "OUTDATED_FAILED" });
    expect(Date.now() - started).toBeLessThan(2000);
    expect([...hits.values()]).toEqual([1, 1, 1]);
  });
});

describe("PyPI (Python scan without pip)", () => {
  it("retries a rate-limited PyPI and reports the package", async () => {
    writeFileSync(path.join(dir, "requirements.txt"), "requests==2.31.0\n");
    const pypi = flaky(1, () => json({ info: { version: "2.32.3" } }));
    const hits = network(() => pypi());
    expect(await getPythonOutdatedPyPI(dir)).toEqual([
      { name: "requests", current: "2.31.0", wanted: "2.32.3", latest: "2.32.3" },
    ]);
    expect(hits.get("https://pypi.org/pypi/requests/json")).toBe(2);
  });

  it("a hanging PyPI degrades to 'no data' within the timeout instead of hanging the scan", async () => {
    writeFileSync(path.join(dir, "requirements.txt"), "requests==2.31.0\nflask==3.0.0\n");
    network(() => "hang");
    const started = Date.now();
    expect(await getPythonOutdatedPyPI(dir)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("crates.io (Rust scan without cargo-outdated)", () => {
  it("retries crates.io's rate limit and reports the crate", async () => {
    writeFileSync(path.join(dir, "Cargo.toml"), '[package]\nname = "x"\n\n[dependencies]\nserde = "1.0.100"\n');
    const crates = flaky(2, () => json({ crate: { newest_version: "1.0.228" } }));
    const hits = network(() => crates());
    expect(await getCargoOutdated(dir)).toEqual([
      { name: "serde", current: "1.0.100", wanted: "1.0.228", latest: "1.0.228" },
    ]);
    expect(hits.get("https://crates.io/api/v1/crates/serde")).toBe(3);
  });

  it("a hanging crates.io degrades within the timeout", async () => {
    writeFileSync(path.join(dir, "Cargo.toml"), '[package]\nname = "x"\n\n[dependencies]\nserde = "1.0.100"\n');
    network(() => "hang");
    const started = Date.now();
    expect(await getCargoOutdated(dir)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("plan's risk check (assessRisk) on a flaky network", () => {
  const downloadsUrl = "https://api.npmjs.org/downloads/point/last-week/ms";

  it("an unreachable downloads API is 'unknown', not 'low popularity': a patch stays low risk", async () => {
    network(() => "hang");
    const started = Date.now();
    const risk = await assessRisk(dir, "ms", "2.1.2", "2.1.3");
    expect(Date.now() - started).toBeLessThan(2000);
    expect(risk.level).toBe("low");
    expect(risk.reasons).toContain("Download count unavailable (npm downloads API unreachable)");
    expect(risk.reasons.join(" ")).not.toMatch(/Low popularity/);
    expect(risk.weeklyDownloads).toBe(0);
  });

  it("a failed audit is 'unknown' in the risk, not 'no vulnerabilities'", async () => {
    network(() => json({ downloads: 250_000_000 }));
    const risk = await assessRisk(dir, "ms", "2.1.2", "2.1.3"); // every command throws (see the exec mock)
    expect(risk).toMatchObject({ level: "low", hasVulnerabilities: false, auditStatus: "unknown" });
    expect(risk.reasons).toContain("Vulnerabilities in current version unknown (the audit did not finish)");
  });

  it("a downloads API still rate-limited after retries is also 'unknown'", async () => {
    const hits = network(() => rateLimited());
    const risk = await assessRisk(dir, "ms", "2.1.2", "2.1.3");
    expect(risk.level).toBe("low");
    expect(hits.get(downloadsUrl)).toBe(3);
  });

  it("recovers from a 429 and uses the real count", async () => {
    const downloads = flaky(1, () => json({ downloads: 250_000_000 }));
    network(() => downloads());
    const risk = await assessRisk(dir, "ms", "2.1.2", "2.1.3");
    expect(risk.weeklyDownloads).toBe(250_000_000);
    expect(risk.reasons.join(" ")).toMatch(/High popularity/);
  });

  it("a real low count still raises a patch to medium", async () => {
    network(() => json({ downloads: 12 }));
    const risk = await assessRisk(dir, "tiny-pkg", "1.0.0", "1.0.1");
    expect(risk.level).toBe("medium");
    expect(risk.reasons).toContain("Low popularity (12 weekly downloads)");
  });
});
