/**
 * esbuild `inject` shim (see tsup.config.ts): every bare `fetch(...)` call in
 * the bundled CLI resolves to `guardedFetch`, which enforces telemetry opt-out,
 * a short timeout, and non-fatal errors for the upgrade-outcome endpoint and
 * passes every other request straight through to the real fetch.
 */
export { guardedFetch as fetch } from "./telemetry.js";
