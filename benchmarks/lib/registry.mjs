/**
 * A pass-through npm registry pinned to a date, so every tool sees the same packages and a later rerun
 * sees the same `latest` versions. Packages are the real ones from registry.npmjs.org.
 *
 *  - Packuments drop versions published after `asOf`; `latest` comes from registry-snapshot.json, or is
 *    the highest stable version left.
 *  - Everything fetched is kept in `cacheDir`, so measured runs never wait for npmjs.org.
 *  - Every response waits `latencyMs` first, because a loopback registry would hide how many round trips
 *    a tool makes.
 *  - The audit endpoint is forwarded to npmjs.org and its answers are cached by request body.
 *
 * GET /-/bench/stats returns the requests since the last call, and resets them.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import semver from "semver";

const UPSTREAM = "https://registry.npmjs.org";
const ABBREVIATED = "application/vnd.npm.install-v1+json";

async function upstream(url, init) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
      if (res.status < 500 && res.status !== 429) return res;
      if (attempt === 5) return res;
    } catch (error) {
      if (attempt === 5) throw error;
    }
    await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
  }
}

/** 0.0.0.0 and ::, however they are written. */
const isEveryInterface = (ip) => /^(?:::ffff:)?[0:.]+$/i.test(ip);

/**
 * Listens on loopback unless the caller names another IP address of this machine. There is no login, so it refuses
 * to listen on every interface. Host names are refused too, because what they resolve to is not known here.
 */
export async function startRegistry({ cacheDir, asOf, latest, latencyMs = 0, host = "127.0.0.1" }) {
  if (!isIP(host) || isEveryInterface(host))
    throw new Error(`Refusing to listen on "${host}": name one IP address of this machine, such as 127.0.0.1`);
  mkdirSync(cacheDir, { recursive: true });
  const cutoff = Date.parse(asOf);
  const memory = new Map();
  const pending = new Map();
  const misses = new Set();
  let stats = { requests: 0, bytes: 0, byKind: {} };

  /** Load `key` from memory or disk, or make it once. Returns a Buffer, or null for "not found". */
  function cached(key, make) {
    if (memory.has(key)) return memory.get(key);
    if (pending.has(key)) return pending.get(key);
    const file = path.join(cacheDir, createHash("sha256").update(key).digest("hex").slice(0, 32));
    const task = (async () => {
      let body = existsSync(file) ? readFileSync(file) : undefined;
      if (body === undefined) {
        misses.add(key);
        body = await make();
        if (body) {
          writeFileSync(`${file}.tmp`, body);
          renameSync(`${file}.tmp`, file);
        }
      }
      memory.set(key, body);
      pending.delete(key);
      return body;
    })();
    pending.set(key, task);
    task.catch(() => pending.delete(key));
    return task;
  }

  /** The packument as of the cutoff date, gzipped, in npm's full or abbreviated form. */
  const packument = (name, abbreviated) =>
    cached(`${asOf} ${abbreviated ? "abbreviated" : "full"} ${name}`, async () => {
      const url = `${UPSTREAM}/${name.replace("/", "%2f")}`;
      const res = await upstream(url);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      const full = await res.json();
      const doc = abbreviated ? await (await upstream(url, { headers: { accept: ABBREVIATED } })).json() : full;
      const keep = (v) => doc.versions[v] && Date.parse(full.time?.[v]) <= cutoff;
      const versions = Object.keys(doc.versions).filter(keep);
      doc.versions = Object.fromEntries(versions.map((v) => [v, doc.versions[v]]));
      doc["dist-tags"] = Object.fromEntries(Object.entries(doc["dist-tags"]).filter(([, v]) => keep(v)));
      const pinned = latest[name] ?? doc["dist-tags"].latest ?? semver.maxSatisfying(versions, "*") ?? versions.at(-1);
      if (pinned) doc["dist-tags"].latest = pinned;
      if (doc.time) doc.time = Object.fromEntries(Object.entries(doc.time).filter(([v]) => !/^\d/.test(v) || keep(v)));
      return gzipSync(JSON.stringify(doc));
    });

  const tarball = (url) =>
    cached(`tarball ${url}`, async () => {
      const res = await upstream(UPSTREAM + url);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    });

  const audit = (url, body) =>
    cached(`audit ${url} ${createHash("sha256").update(body).digest("hex")}`, async () => {
      const headers = { "content-type": "application/json" };
      const res = await upstream(UPSTREAM + url, { method: "POST", headers, body });
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      return gzipSync(Buffer.from(await res.arrayBuffer()));
    });

  async function handle(req, res) {
    const url = decodeURIComponent(req.url.split("?")[0]);
    if (url === "/-/bench/stats") {
      res.end(JSON.stringify(stats));
      stats = { requests: 0, bytes: 0, byKind: {} };
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const arrived = performance.now();

    let kind;
    let body;
    let type = "application/json";
    if (req.method === "POST" && url.startsWith("/-/npm/v1/security/")) {
      kind = "audit";
      const raw = Buffer.concat(chunks);
      body = await audit(url, req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw);
    } else if (url.endsWith(".tgz")) {
      kind = "tarball";
      type = "application/octet-stream";
      body = await tarball(url);
    } else {
      kind = "packument";
      const abbreviated = (req.headers.accept ?? "").includes(ABBREVIATED);
      if (abbreviated) type = ABBREVIATED;
      body = await packument(url.slice(1), abbreviated);
    }

    await new Promise((r) => setTimeout(r, Math.max(0, latencyMs - (performance.now() - arrived))));
    stats.requests++;
    stats.byKind[kind] = (stats.byKind[kind] ?? 0) + 1;
    if (!body) {
      res.writeHead(404, { "content-type": "application/json" }).end('{"error":"Not found"}');
      return;
    }
    const headers = { "content-type": type, "cache-control": "public, max-age=300", vary: "accept-encoding, accept" };
    if (kind === "packument") {
      headers.etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
      if (req.headers["if-none-match"] === headers.etag) {
        res.writeHead(304, headers).end();
        return;
      }
    }
    if (kind !== "tarball") {
      if (/\bgzip\b/.test(req.headers["accept-encoding"] ?? "")) headers["content-encoding"] = "gzip";
      else body = gunzipSync(body);
    }
    stats.bytes += body.length;
    res.writeHead(200, { ...headers, "content-length": body.length }).end(body);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      console.error(`registry: ${req.method} ${req.url}: ${error.message}`);
      res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: error.message }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () =>
      resolve({
        host: server.address().address,
        port: server.address().port,
        /** `dist-tags.latest` of `name` as served. */
        latestOf: async (name) => {
          const body = await packument(name, true);
          return body ? JSON.parse(gunzipSync(body))["dist-tags"].latest : undefined;
        },
        /** Keys that had to be fetched from npmjs.org since the last call. */
        takeMisses: () => {
          const keys = [...misses];
          misses.clear();
          return keys;
        },
        /** name → latest for every package served so far. */
        served: () => {
          const out = {};
          for (const [key, body] of memory) {
            const m = /^\S+ (?:full|abbreviated) (.+)$/.exec(key);
            if (m && body) out[m[1]] = JSON.parse(gunzipSync(body))["dist-tags"].latest;
          }
          return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
        },
        close: () => server.close(),
      })
    );
  });
}
