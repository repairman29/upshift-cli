#!/usr/bin/env node
/**
 * Runs first in `prepublishOnly`, so npm aborts `npm publish` when this exits 1.
 *
 * release.yml starts on every push to main that touches package.json. Merging a version bump
 * must not publish it: publishing is a separate, manual decision (Actions -> Release -> Run
 * workflow, on main). This guards against accidents, not against someone with publish rights
 * who passes --ignore-scripts.
 *
 * It also refuses when CHANGELOG.md still has entries under "Unreleased": they describe code that
 * is about to ship, and release.yml copies only the section of the published version into the
 * GitHub Release.
 */
import { readFileSync } from "fs";

const { GITHUB_ACTIONS, GITHUB_EVENT_NAME, GITHUB_REF } = process.env;

/** What is wrong with the release notes, or undefined. npm runs this in the package root. */
function notesProblem() {
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  const sections = readFileSync("CHANGELOG.md", "utf8").split(/^## /m).slice(1);
  const body = (section) => section.split("\n").slice(1).join("\n").trim();
  if (sections.some((s) => /^\[?unreleased\b/i.test(s) && body(s))) {
    return `CHANGELOG.md has entries under "Unreleased". Move them into the ${version} section, or bump the version.`;
  }
  const notes = sections.find((s) => s.startsWith(`${version} (`));
  if (!notes || !body(notes)) return `CHANGELOG.md has no dated "## ${version} (YYYY-MM-DD)" section with entries.`;
}

const manualRunOnMain =
  GITHUB_ACTIONS === "true" && GITHUB_EVENT_NAME === "workflow_dispatch" && GITHUB_REF === "refs/heads/main";
const message = manualRunOnMain
  ? notesProblem()
  : "Not published, on purpose. Publishing needs a manual run: Actions -> Release -> Run workflow, on main. See docs/LAUNCH.md.";

if (!message) {
  console.log("publish guard: manual release run on main, continuing.");
} else {
  console.error(GITHUB_ACTIONS === "true" ? `::error title=Publish guard::${message}` : `publish guard: ${message}`);
  process.exit(1);
}
