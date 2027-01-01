/**
 * A loopback npm registry that serves the stub packages in cases.json. Nothing touches npmjs.org.
 *
 * Every case gets its own URL prefix (http://127.0.0.1:<port>/<case id>/) and sees only its own packages,
 * so `latest` is per case and every request can be attributed to the case that made it.
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import semver from "semver";

/** Same timestamp npm pack uses, so a stub's bytes depend only on its contents. */
const MTIME = 499162500;

function tarEntry(name, content) {
  const header = Buffer.alloc(512);
  const octal = (value, offset, width) =>
    header.write(value.toString(8).padStart(width - 1, "0") + "\0", offset, width, "ascii");
  header.write(name, 0, 100, "utf8");
  octal(0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(content.length, 124, 12);
  octal(MTIME, 136, 12);
  header.write("        0", 148, "ascii"); // blank checksum, then type "0" (regular file)
  header.write("ustar\u000000", 257, "ascii");
  const sum = header.reduce((a, b) => a + b, 0);
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return Buffer.concat([header, content, Buffer.alloc((512 - (content.length % 512)) % 512)]);
}

/** Byte-stable .tgz of `files` ({ path: text }): sorted, fixed times, stored rather than compressed. */
export function makeTarball(files) {
  const entries = Object.keys(files)
    .sort()
    .map((file) => tarEntry(`package/${file}`, Buffer.from(files[file])));
  const gz = gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]), { level: 0 });
  gz[9] = 255; // gzip "OS" byte: differs between platforms
  return gz;
}

export const fileText = (lines) => (Array.isArray(lines) ? lines.join("\n") + "\n" : lines);

/** { name: { version: { manifest, tarball } } } for the `packages` a case lists as "name@version". */
export function buildPackages(stubs, specs) {
  const out = {};
  for (const spec of specs) {
    const at = spec.lastIndexOf("@");
    const [name, version] = [spec.slice(0, at), spec.slice(at + 1)];
    const stub = stubs[name]?.[version];
    if (!stub) throw new Error(`cases.json has no stub for ${spec}`);
    const manifest = { name, version, description: "Replay-lab stub, not the real package", ...stub.manifest };
    const files = Object.fromEntries(Object.entries(stub.files ?? {}).map(([f, lines]) => [f, fileText(lines)]));
    const tarball = makeTarball({ ...files, "package.json": JSON.stringify(manifest, null, 2) + "\n" });
    (out[name] ??= {})[version] = { manifest, tarball };
  }
  return out;
}

function packument(name, versions, base) {
  return {
    _id: name,
    name,
    "dist-tags": { latest: semver.rsort(Object.keys(versions))[0] },
    versions: Object.fromEntries(
      Object.entries(versions).map(([version, { manifest, tarball }]) => [
        version,
        {
          ...manifest,
          _id: `${name}@${version}`,
          dist: {
            tarball: `${base}/-/tgz/${encodeURIComponent(name)}/${version}.tgz`,
            integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
            shasum: createHash("sha1").update(tarball).digest("hex"),
          },
        },
      ])
    ),
  };
}

export async function startRegistry(stubs) {
  const cases = new Map();
  const server = createServer((req, res) => {
    const [, id, ...rest] = new URL(req.url, "http://localhost").pathname.split("/");
    const route = decodeURIComponent(rest.join("/"));
    const entry = cases.get(id);
    const send = (status, type, body) => res.writeHead(status, { "content-type": type }).end(body);
    if (entry && req.method === "GET") {
      const tgz = /^-\/tgz\/(.+)\/([^/]+)\.tgz$/.exec(route);
      const tarball = tgz && entry.packages[tgz[1]]?.[tgz[2]]?.tarball;
      if (tarball) return send(200, "application/octet-stream", tarball);
      const versions = entry.packages[route];
      if (versions) {
        return send(200, "application/json", JSON.stringify(packument(route, versions, `${base}/${id}`)));
      }
    }
    // Anything else (telemetry, audits, unknown packages) should not have been sent.
    entry?.unexpected.push(`${req.method} /${route}`);
    send(404, "application/json", "{}");
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    /** Serve `specs` under their own prefix; returns the registry URL and the live list of stray requests. */
    addCase(id, specs) {
      const entry = { packages: buildPackages(stubs, specs), unexpected: [] };
      cases.set(id, entry);
      return { url: `${base}/${id}/`, unexpected: entry.unexpected };
    },
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
