import { mkdtempSync, rmSync } from "node:fs";
import { get } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

interface Registry {
  host: string;
  port: number;
  close: () => void;
}
type StartRegistry = (options: {
  cacheDir: string;
  asOf: string;
  latest: Record<string, string>;
  host?: string;
}) => Promise<Registry>;

const MODULE = new URL("../benchmarks/lib/registry.mjs", import.meta.url).href;
const { startRegistry } = (await import(MODULE)) as { startRegistry: StartRegistry };

/** HTTP status of the stats endpoint at `host`, or the connection error code. */
const reach = (host: string, port: number) =>
  new Promise<number | string | undefined>((resolve) => {
    get({ host, port, path: "/-/bench/stats", agent: false, timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode);
    })
      .on("timeout", () => resolve("TIMEOUT"))
      .on("error", (error: NodeJS.ErrnoException) => resolve(error.code));
  });

/** This machine's addresses on real networks: what another device would connect to. */
const networkAddresses = Object.values(os.networkInterfaces())
  .flatMap((list) => list ?? [])
  .filter(({ family, internal }) => family === "IPv4" && !internal)
  .map(({ address }) => address);

describe("benchmark registry address", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

  async function start(host?: string): Promise<Registry> {
    const cacheDir = mkdtempSync(path.join(os.tmpdir(), "upshift-bench-registry-"));
    cleanups.push(() => rmSync(cacheDir, { recursive: true, force: true }));
    const registry = await startRegistry({ cacheDir, asOf: "2027-01-01T00:00:00Z", latest: {}, host });
    cleanups.push(() => registry.close());
    return registry;
  }

  it("binds 127.0.0.1 by default", async () => {
    const registry = await start();
    expect(registry.host).toBe("127.0.0.1");
    expect(await reach("127.0.0.1", registry.port)).toBe(200);
  });

  it.skipIf(networkAddresses.length === 0)("is not reachable through this machine's network address", async () => {
    const { port } = await start();
    for (const address of networkAddresses) expect(await reach(address, port), address).not.toBe(200);
  });

  it.each(["0.0.0.0", "::", "0:0:0:0:0:0:0:0", "::ffff:0.0.0.0", "0", "", "localhost"])(
    "refuses to listen on %j",
    async (host) => {
      await expect(start(host)).rejects.toThrow(/Refusing to listen/);
    }
  );
});
