/**
 * A fake npm registry for unit tests, so that no test depends on the network or on today's versions.
 * Test-only: nothing in the CLI imports this file, so it is not bundled.
 */
import { vi } from "vitest";

export type FakePackage = {
  latest: string;
  /** Other versions, or peerDependencies per version. `latest` always exists. */
  versions?: Record<string, { peerDependencies?: Record<string, string>; deprecated?: string }>;
};

/** Replace `fetch`. Packages not listed get a 404. Returns the mock; `requested()` lists the packages asked for. */
export function stubRegistry(packages: Record<string, string | FakePackage>) {
  // A proxy in the developer's environment would send the lookups to `npm view` instead.
  for (const name of ["HTTPS_PROXY", "https_proxy", "npm_config_https_proxy"]) vi.stubEnv(name, "");
  for (const name of ["npm_config_registry", "NPM_CONFIG_REGISTRY"]) vi.stubEnv(name, "");
  const fetchMock = vi.fn(async (url: string | URL | Request) => {
    const name = decodeURIComponent(new URL(String(url)).pathname.slice(1));
    const entry = packages[name];
    if (!entry) return new Response("{}", { status: 404, statusText: "Not Found" });
    const { latest, versions = {} } = typeof entry === "string" ? { latest: entry } : entry;
    return new Response(JSON.stringify({ name, "dist-tags": { latest }, versions: { [latest]: {}, ...versions } }));
  });
  vi.stubGlobal("fetch", fetchMock);
  const requested = () =>
    fetchMock.mock.calls.map(([url]) => decodeURIComponent(new URL(String(url)).pathname.slice(1)));
  return Object.assign(fetchMock, { requested });
}
