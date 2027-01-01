# Security Policy

## Supported versions

Upshift is pre-1.0. Security fixes go into the **latest published release** on npm, and only that release is supported.

| Version                         | Supported                         |
| ------------------------------- | --------------------------------- |
| Latest release on npm           | Yes                               |
| Anything older                  | No: upgrade to the latest release |

Check what you have with `upshift --version`. Upgrade with `npm install -g upshift-cli@latest`, or run `npx upshift-cli@latest`.

## Reporting a vulnerability

**Do not open a public issue, pull request or discussion for a security problem.**

Report it privately through GitHub:

1. Go to **[Report a vulnerability](https://github.com/repairman29/upshift-cli/security/advisories/new)** (repository **Security** tab, then **Report a vulnerability**).
2. Include:
   - the affected version (`upshift --version`) and the command you ran
   - your OS, Node.js version and package manager
   - steps to reproduce, or a proof of concept
   - the impact you believe it has (for example code execution, a file written outside the project, or a credential leak)

If the private reporting form is not available, open a public issue that says only that you have a security report and need a private channel. **Leave out all details.** The maintainer will reply with a private way to send them.

### What to expect

Upshift has one maintainer, so these are targets, not guarantees:

| Stage                                   | Target                               |
| --------------------------------------- | ------------------------------------ |
| Acknowledge your report                 | within **3 business days**           |
| Initial assessment and severity         | within **7 days**                    |
| Fix released (critical / high severity) | within **30 days**                   |
| Fix released (medium / low severity)    | next regular release, within 90 days |

You will hear about progress along the way. Once a fix is released, we publish a GitHub Security Advisory and note it in the **Security** section of [CHANGELOG.md](CHANGELOG.md). If you like, we credit you in both.

Please give us up to **90 days** from your report to fix the problem before you disclose it publicly. Tell us if you need a different timeline.

### In scope

- The `upshift` CLI published to npm as `upshift-cli`, and the source in this repository
- The GitHub Action defined in [`action.yml`](action.yml)
- Migration templates bundled in [`migrations/`](migrations/)

Examples: command or shell injection, writes outside the project directory, unsafe handling of untrusted package metadata, changelogs or templates, secrets leaking into output or network requests, and rollback failures that leave a project in a corrupted state.

### Out of scope

- Vulnerabilities in a third-party dependency that Upshift does not make worse (report those upstream; we will still upgrade promptly)
- Advice produced by an AI model you configured. Treat AI output as untrusted and review it before applying it.
- The upshiftai.dev website and hosted services, which are not part of this repository. You may still report them through the channel above, and we will forward the report.

## What data leaves your machine

Upshift runs locally. **It sends no source code anywhere.** Its only telemetry is the upgrade outcome signal, which you can turn off. It sends the network requests below. This list comes from the code in `src/` at the version above.

**Always, as part of normal operation:**

- **Package registries and metadata services.** Upshift requests package names and versions from public services: `registry.npmjs.org`, `api.npmjs.org`, `pypi.org`, `rubygems.org`, `crates.io`, `api.github.com` and `raw.githubusercontent.com` (for release notes and changelogs), and `bundlephobia.com` (`compare`). Your package manager (`npm`, `yarn`, `pnpm`, `pip`, `bundle`, `go`, `cargo`) makes its own registry requests when Upshift runs it. For Yarn 2+ projects, which have no `yarn outdated`, Upshift itself requests the public metadata of each declared dependency from the registry in `npmRegistryServer` in `.yarnrc.yml` (default `registry.npmjs.org`). For npm workspaces that are not installed yet, where `npm outdated` reports nothing, Upshift does the same against the registry configured by `npm_config_registry` or `registry=` in `.npmrc` (default `registry.npmjs.org`). It sends only the package name, with no token and no project data.
- **Upgrade outcome signal (`upshift upgrade`).** After each npm-ecosystem upgrade, Upshift posts the **package name, the from and to versions, and the result** (success, failure or partial, and whether tests passed) to `https://upshiftai.dev/api/confidence/signal`. This feeds the community confidence scores. It sends no project names, file paths or code. If `UPSHIFT_API_TOKEN` is set, the token goes along as a bearer token. It is on by default. To turn it off, set `DO_NOT_TRACK=1` or `UPSHIFT_NO_TELEMETRY=1`, or put `"telemetry": false` in `.upshiftrc.json` (see [Privacy and telemetry](docs/PRIVACY_AND_TELEMETRY.md)). To send it to a server you control instead, set `UPSHIFT_API_URL`.
- **Confidence lookups (`upshift suggest`, `upshift compare`).** These send a **package name and two version numbers** to `https://upshiftai.dev/api/confidence` (or to `UPSHIFT_API_URL`).
- **Reachability check (`upshift doctor`).** A plain `GET` to `https://upshiftai.dev/api/health` (or to `UPSHIFT_API_URL`). It carries no project data and no token.

**Only when you configure them:**

| Feature                                                                       | Sent when                                                                                        | Destination                                                         | What is sent                                                                                                                                                                                             |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AI explanations, fixes and remediation (`explain --ai`, `fix`, `audit --ai`)  | `OPENAI_API_KEY` is set, or `OPENAI_BASE_URL` points at a local model                            | `OPENAI_BASE_URL` (default `https://api.openai.com/v1`)             | Package names and versions, up to 3,000 characters of the package's public changelog, and for `audit`, the names, severities and titles of up to 10 vulnerabilities. **Your source code is never sent.** |
| Credits and billing (`credits`, `buy-credits`, `subscribe`, metered commands) | `UPSHIFT_CREDITS_ENDPOINT` and `UPSHIFT_API_TOKEN` are set                                       | Your configured endpoint                                            | The action name and count, plus `UPSHIFT_ORG` if set. Without these variables, credits are tracked locally in `~/.upshift/credits.json`.                                                                 |
| Audit events                                                                  | `UPSHIFT_AUDIT_URL` is set                                                                       | `UPSHIFT_AUDIT_URL`                                                 | Event type, package name, from and to versions, outcome, `UPSHIFT_ORG`                                                                                                                                   |
| Radar report upload (`scan --report --upload`)                                | `--upload`, `UPSHIFT_RADAR_UPLOAD_URL` and `UPSHIFT_RADAR_TOKEN`                                 | `UPSHIFT_RADAR_UPLOAD_URL`                                          | The scan report: outdated packages, licenses, the project's absolute path, a timestamp                                                                                                                   |
| Notifications (`notify`)                                                      | `UPSHIFT_SLACK_WEBHOOK`, `UPSHIFT_DISCORD_WEBHOOK`, `UPSHIFT_WEBHOOK_URL`, or the matching flags | The webhook you set                                                 | Summary of outdated and vulnerable packages                                                                                                                                                              |
| Approval webhook (`upgrade`, major versions)                                  | `approval.mode: "webhook"` in `.upshiftrc.json`                                                  | `approval.webhookUrl`                                               | Package name, current and target versions, the project's absolute path                                                                                                                                   |
| Template submission (`migrate --submit`)                                      | You run it and confirm the prompt                                                                | `https://upshiftai.dev/api/templates/submit` (or `UPSHIFT_API_URL`) | The migration template you wrote                                                                                                                                                                         |

**Stored locally:** credits balance in `~/.upshift/credits.json`; backups and rollback state in the project's `.upshift/` folder; upgrade outcomes in `.upshift/outcomes.json` only when `UPSHIFT_RECORD_OUTCOMES=1`.

**Keeping everything local:** point `OPENAI_BASE_URL` at a local model such as LM Studio or Ollama, leave the optional variables above unset, and set `UPSHIFT_API_URL` to a server you control or an unreachable address. Requests to it fail quietly and do not block the CLI.

If you find network traffic that this section does not describe, please report it as a security issue.
