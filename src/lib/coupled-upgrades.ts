/**
 * Which upgrades in a batch only work together.
 *
 * react 19 and react-dom 19 each require the other's new version, so upgrading either one alone breaks
 * a peer range. `--isolate` therefore installs, tests and (on failure) reverts such a group as one unit.
 * A group is kept as small as possible, because everything in it stands or falls together: packages
 * that merely mention each other as peers, with ranges that fit both versions, are still tried alone.
 */
import semver from "semver";

export type PeerRanges = Record<string, string>;
/** The peer ranges a package declares in its current and in its target version. */
export type CandidatePeers = { current: PeerRanges; target: PeerRanges };

/**
 * Packages that are released and meant to be upgraded together although their peer ranges don't
 * (fully) say so. Everything else is found through peerDependencies.
 */
const LOCKSTEP_FAMILIES: RegExp[] = [
  /^(@types\/)?react(-dom|-test-renderer)?$/,
  /^(vue|vue-template-compiler|vue-server-renderer|@vue\/(compiler-sfc|server-renderer))$/,
  /^(prisma|@prisma\/client)$/,
  /^(next|eslint-config-next|@next\/.+)$/,
];

/** False only when both are plain semver and the version is outside the range. */
const fits = (version: string, range: string | undefined): boolean =>
  range === undefined ||
  !semver.valid(version) ||
  semver.validRange(range) === null ||
  semver.satisfies(version, range, { includePrerelease: true });

/**
 * True when `a` can only be upgraded if `b` is upgraded too: one of the peer ranges between them rejects
 * (new a, current b) and the same range accepts (new a, new b).
 */
function needs(
  a: { name: string; target: string; peers?: CandidatePeers },
  b: { name: string; current: string; target: string; peers?: CandidatePeers }
): boolean {
  const wantsNewB = a.peers?.target[b.name];
  if (!fits(b.current, wantsNewB) && fits(b.target, wantsNewB)) return true;
  return !fits(a.target, b.peers?.current[a.name]) && fits(a.target, b.peers?.target[a.name]);
}

/**
 * Split `candidates` into the units to upgrade one after the other. Packages that need each other share
 * a unit. When only one side needs the other, both stay separate and the needed one goes first.
 * Otherwise the given order is kept.
 */
export function groupCoupledUpgrades<T extends { name: string; current: string; target: string }>(
  candidates: T[],
  peersOf: ReadonlyMap<string, CandidatePeers>
): T[][] {
  const nodes = candidates.map((c) => ({ ...c, peers: peersOf.get(c.name) }));
  const sameFamily = (a: string, b: string) => LOCKSTEP_FAMILIES.some((f) => f.test(a) && f.test(b));
  const edges = nodes.map((a) =>
    nodes.flatMap((b, j) => (a.name !== b.name && (sameFamily(a.name, b.name) || needs(a, b)) ? [j] : []))
  );

  // Tarjan's strongly connected components. It finishes a component after everything that component needs.
  const units: T[][] = [];
  const index = new Map<number, number>();
  const low: number[] = [];
  const stack: number[] = [];
  const visit = (i: number) => {
    low[i] = index.size;
    index.set(i, index.size);
    stack.push(i);
    for (const j of edges[i]) {
      if (!index.has(j)) {
        visit(j);
        low[i] = Math.min(low[i], low[j]);
      } else if (stack.includes(j)) {
        low[i] = Math.min(low[i], index.get(j)!);
      }
    }
    if (low[i] !== index.get(i)) return;
    const members = stack.splice(stack.indexOf(i));
    units.push(members.sort((a, b) => a - b).map((m) => candidates[m]));
  };
  nodes.forEach((_, i) => {
    if (!index.has(i)) visit(i);
  });
  return units;
}
