/**
 * The two benchmark projects as a fresh clone: a scan without node_modules must find every package that is
 * behind (25 and 43), not only the 18 and 23 that `npm outdated` alone reports. Offline: the real manifests
 * and lockfiles, and a fake npm that leaves out uninstalled devDependencies as npm 10 does.
 */
import { it, expect, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { runCommand } from "./exec.js";
import { getOutdatedDependencies } from "./scan.js";

vi.mock("./exec.js", () => ({ runCommand: vi.fn() }));

const bench = path.resolve(import.meta.dirname, "../../benchmarks");
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

it.each([
  ["api-service", 25],
  ["web-app", 43],
])("%s: a scan without node_modules finds all %i outdated packages", async (fixture, behind) => {
  const { latest } = read(path.join(bench, "registry-snapshot.json")) as { latest: Record<string, string> };
  vi.mocked(runCommand).mockImplementation(async (_cmd, _args, cwd) => {
    const declared = Object.keys(read(path.join(cwd, "package.json")).dependencies);
    const outdated = Object.fromEntries(declared.map((name) => [name, { wanted: latest[name], latest: latest[name] }]));
    return { stdout: JSON.stringify(outdated), stderr: "", exitCode: 1 };
  });
  const dir = mkdtempSync(path.join(os.tmpdir(), "upshift-bench-clone-"));
  try {
    writeFileSync(path.join(dir, "package.json"), readFileSync(path.join(bench, `fixtures/${fixture}/manifest.json`)));
    writeFileSync(path.join(dir, "package-lock.json"), readFileSync(path.join(bench, `fixtures/${fixture}/lock.json`)));
    const outdated = await getOutdatedDependencies("npm", dir);
    expect(outdated).toHaveLength(behind);
    for (const e of outdated) expect(e).toMatchObject({ currentSource: "lockfile", latest: latest[e.name] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
