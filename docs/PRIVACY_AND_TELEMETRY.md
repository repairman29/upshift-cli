# Privacy and telemetry

Upshift runs locally on your machine. **Telemetry is off by default (`false`).**

Without explicit opt-in configuration, Upshift makes zero telemetry requests and zero remote confidence queries. Your local source code is never sent to any cloud AI provider unless you explicitly pass `--send-code` on `upshift fix`.

## Telemetry policy (off by default)

Upshift includes an optional upgrade-outcome signal (`POST /api/confidence/signal`) and confidence lookup (`GET /api/confidence`) designed for teams running their own internal confidence endpoint.

**Both are disabled by default.** A request is sent **only** when every one of these conditions holds:

1. **Explicit opt-in:** You set `UPSHIFT_TELEMETRY=1` (or `"true"`) in the environment, OR `"telemetry": true` in `.upshiftrc.json` (or `.upshiftrc` / `upshift.config.json`).
2. **Explicit server URL:** You set `UPSHIFT_API_URL` to a valid `http://` or `https://` endpoint you trust. There is no default telemetry server.
3. **No opt-out flags:** Neither `DO_NOT_TRACK` nor `UPSHIFT_NO_TELEMETRY` is set, and `UPSHIFT_TELEMETRY` is not `0`/`false`/`no`/`off`.
4. **Not running in CI:** `CI` is not set.
5. **Not a private project:** The project's `package.json` does not have `"private": true`.
6. **No private scoped packages:** For `@scope/*` packages, no custom npm or Yarn registry is configured in `npm_config_registry`, `.npmrc`, `.yarnrc.yml`, `package.json` `publishConfig.registry`, or `.upshiftrc.json` `registry.url`.

### What is sent when opted in

When all six conditions above are met, `upshift upgrade` posts a JSON payload bounded by a 1.5-second timeout:

| Field | Example | Meaning |
|---|---|---|
| `package` | `"chalk"` | Name of the upgraded package |
| `fromVersion` | `"4.1.2"` | Version before the upgrade |
| `toVersion` | `"5.3.0"` | Version after the upgrade |
| `outcome` | `"success"` | `success`, `partial`, or `failure` |
| `testsPassed` | `true` | Whether your test command passed (`true`, `false`, or `null`) |

No file paths, repository names, source code, lockfiles, environment variables, or machine identifiers are included. Network errors and timeouts are swallowed so telemetry can never fail or slow a run.

## All network requests made by the CLI

| When | Destination | What is sent |
|---|---|---|
| `scan`, `explain`, `upgrade`, `plan`, `suggest`, `debt`, `changelog`, `compare` | Public or project-configured package registries (`registry.npmjs.org`, `api.npmjs.org`, `pypi.org`, `rubygems.org`, `crates.io`), GitHub Releases/raw `CHANGELOG.md`, and `bundlephobia.com` (`compare` only) | Package names and version tags |
| `explain --ai`, `fix`, `audit --ai` (cloud BYOK: OpenAI, Anthropic, Gemini, custom `OPENAI_BASE_URL`) | Your configured AI provider endpoint | Package name, `from`/`to` versions, redacted public release notes or audit advisories, plus redacted compiler/test errors when `--error-file` or `--verify` is passed. **Zero local source code unless `--send-code` is explicitly passed on `upshift fix`.** |
| `explain --ai`, `fix`, `audit --ai` (local AI: `OLLAMA_HOST` or localhost `OPENAI_BASE_URL`) | Your local server on `localhost` / `127.0.0.1` | Same as above; `upshift fix` also includes redacted `+/- 3` line import and call-site snippets on your local machine |
| `scan --report <file> --upload` | `UPSHIFT_RADAR_UPLOAD_URL` (when explicitly configured) | The JSON scan report |
| Audit event webhook | `UPSHIFT_AUDIT_URL` (when explicitly configured) | Event type, package name, versions, outcome |
| `notify` (`--slack`, `--discord`, `--webhook`) | Your configured webhook URLs | Summary of outdated and vulnerable packages |
| Approval webhook (`approval.mode: "webhook"`) | `approval.webhookUrl` in `.upshiftrc.json` | Proposed package upgrade metadata |
| Opt-in telemetry / confidence (`upgrade`, `suggest`, `compare`) | `UPSHIFT_API_URL` (only when explicitly set alongside `UPSHIFT_TELEMETRY=1` or `"telemetry": true`) | Package name, `from`/`to` versions, and upgrade test outcome |

## Questions

Open an issue at <https://github.com/repairman29/upshift-cli/issues>.
