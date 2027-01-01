#!/usr/bin/env node
/**
 * Runs first in `prepublishOnly`, so npm aborts `npm publish` when this exits 1.
 *
 * release.yml starts on every push to main that touches package.json. Merging a version bump
 * must not publish it: publishing is a separate, manual decision (Actions -> Release -> Run
 * workflow, on main). This guards against accidents, not against someone with publish rights
 * who passes --ignore-scripts.
 */
const { GITHUB_ACTIONS, GITHUB_EVENT_NAME, GITHUB_REF } = process.env;

if (GITHUB_ACTIONS === "true" && GITHUB_EVENT_NAME === "workflow_dispatch" && GITHUB_REF === "refs/heads/main") {
  console.log("publish guard: manual release run on main, continuing.");
} else {
  const message =
    "Not published, on purpose. Publishing needs a manual run: Actions -> Release -> Run workflow, on main. See docs/LAUNCH.md.";
  console.error(GITHUB_ACTIONS === "true" ? `::error title=Publish guard::${message}` : `publish guard: ${message}`);
  process.exit(1);
}
