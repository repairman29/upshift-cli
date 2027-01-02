/**
 * Peer ranges of specific package versions, read the way npm itself would.
 *
 * A direct request to the registry takes milliseconds, and starting `npm view` takes about half a
 * second per package, so the direct request comes first. It can't do everything npm can: no login
 * tokens, no `proxy` setting, no certificates from `.npmrc`. Whatever it can't get is asked of
 * `npm view`, which reads the user's whole npm configuration.
 */
import { runCommand } from "./exec.js";
import { fetchPackument, npmRegistry, readNpmrcFiles, type Packument } from "./yarn-berry.js";

const NPM_VIEW_TIMEOUT_MS = 60_000;
/** Each `npm view` is a whole Node.js process. */
const MAX_NPM_PROCESSES = 4;

/** Node's fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY is set; npm always uses it. */
function needsProxy(registry: string, env: NodeJS.ProcessEnv): boolean {
  if (env.NODE_USE_ENV_PROXY) return false;
  const proxy = registry.startsWith("https:")
    ? (env.HTTPS_PROXY ?? env.https_proxy ?? env.npm_config_https_proxy)
    : (env.HTTP_PROXY ?? env.http_proxy ?? env.npm_config_proxy);
  return Boolean(proxy) && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(registry);
}

/** Scopes with a registry of their own (`@acme:registry=...`). Their package names must not go to the default registry. */
function scopesWithOwnRegistry(cwd: string, env: NodeJS.ProcessEnv): Set<string> {
  const scopes = new Set<string>();
  const lines = readNpmrcFiles(cwd, env).flatMap((text) => text.split(/\r?\n/));
  const keys = Object.keys(env).map((key) => key.replace(/^npm_config_/i, ""));
  for (const line of [...lines, ...keys]) {
    const m = /^\s*["']?(@[^:\s/]+):registry\b/i.exec(line);
    if (m) scopes.add(m[1].toLowerCase());
  }
  return scopes;
}

function limit(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
      return await task();
    } finally {
      running--;
      waiting.shift()?.();
    }
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const stringValues = (v: unknown): Record<string, string> =>
  isRecord(v)
    ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string"))
    : {};

/**
 * Returns a function that gives the peer ranges each of `versions` declares: {} when it has none or they
 * can't be read. `registry` overrides npm's own setting (Yarn 2+ has its own).
 */
export function createPeerReader(
  cwd: string,
  opts: { registry?: string; env?: NodeJS.ProcessEnv } = {}
): (pkg: string, versions: string[]) => Promise<Array<Record<string, string>>> {
  const env = opts.env ?? process.env;
  const registry = opts.registry ?? npmRegistry(cwd, env);
  const ownRegistry = scopesWithOwnRegistry(cwd, env);
  const queued = limit(MAX_NPM_PROCESSES);
  // Once the network refused one direct request, don't wait for a timeout on every other package.
  let direct = !needsProxy(registry, env);

  const askDirectly = async (pkg: string): Promise<Packument | null> => {
    if (!direct || (pkg.startsWith("@") && ownRegistry.has(pkg.split("/")[0].toLowerCase()))) return null;
    try {
      return await fetchPackument(registry, pkg);
    } catch (error) {
      // `fetch failed`, a timeout or a reset, as opposed to an answer such as "401 Unauthorized".
      if (!(error instanceof Error && /^\d{3}\b/.test(error.message))) direct = false;
      return null;
    }
  };

  /** One object per version, or only the version when it has no peerDependencies. */
  const askNpm = async (pkg: string, versions: string[]): Promise<unknown[]> => {
    const args = ["view", `${pkg}@${versions.join(" || ")}`, "version", "peerDependencies", "--json"];
    if (opts.registry) args.push(`--registry=${opts.registry}`);
    const { stdout } = await queued(() => runCommand("npm", args, cwd, [0], { timeoutMs: NPM_VIEW_TIMEOUT_MS }));
    return [JSON.parse(stdout)].flat();
  };

  return async (pkg, versions) => {
    const doc = await askDirectly(pkg);
    if (doc) return versions.map((v) => stringValues(doc.versions?.[v]?.peerDependencies));
    const found = (await askNpm(pkg, versions).catch((): unknown[] => [])).filter(isRecord);
    return versions.map((v) => stringValues(found.find((manifest) => manifest.version === v)?.peerDependencies));
  };
}
