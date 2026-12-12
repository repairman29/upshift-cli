import { defineConfig } from "tsup";

/**
 * Entry, format, dts and clean come from the `build` script's CLI flags.
 *
 * `inject` routes every bare `fetch` in the bundle through the telemetry guard
 * (src/lib/telemetry.ts) so the upgrade-outcome signal honors DO_NOT_TRACK /
 * UPSHIFT_NO_TELEMETRY / `"telemetry": false`, times out quickly, and never
 * fails a run. Non-telemetry requests are passed through unchanged.
 */
export const TELEMETRY_INJECT = ["src/lib/telemetry-fetch-shim.ts"];

export default defineConfig({
  inject: TELEMETRY_INJECT,
});
