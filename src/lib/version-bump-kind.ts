import semver from "semver";

/**
 * Classify semver delta between locked/current and target versions (used by plan and tests).
 * Any change in the major component (including a downgrade, e.g. 2.0.0 → 1.9.0) is "major";
 * a minor-component change within the same major (either direction) is "minor".
 */
export function getUpgradeType(current: string, target: string): "major" | "minor" | "patch" {
  const c = semver.coerce(current)?.version;
  const t = semver.coerce(target)?.version;
  if (!c || !t) return "major";
  if (semver.major(t) !== semver.major(c)) return "major";
  if (semver.minor(t) !== semver.minor(c)) return "minor";
  return "patch";
}

/**
 * Like getUpgradeType, but returns null when either version can't be parsed
 * (e.g. "git", "linked", "MISSING") instead of assuming a major bump.
 */
export function classifyBump(current: string, target: string): "major" | "minor" | "patch" | null {
  if (!semver.coerce(current) || !semver.coerce(target)) return null;
  return getUpgradeType(current, target);
}

/** True only when the target's major version is greater than the current one. */
export function isMajorBump(current: string, target: string): boolean {
  return classifyBump(current, target) === "major" && !isDowngrade(current, target);
}

/**
 * True when `target` is older than `current`, e.g. `latest` for a package installed from a `beta`
 * or `next` tag, which `npm outdated` still lists. False when either version can't be parsed.
 */
export function isDowngrade(current: string, target: string): boolean {
  const from = semver.coerce(current);
  const to = semver.coerce(target);
  return Boolean(from && to && semver.lt(to, from));
}
