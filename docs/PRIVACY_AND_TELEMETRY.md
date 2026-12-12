# Privacy and telemetry

Upshift runs on your machine. **Your source code is never sent anywhere by
Upshift**: not to upshiftai.dev, not to an AI provider, not to anyone. Code
changes made by `upshift fix` are found and applied locally.

This page lists everything the CLI sends over the network and how to turn off
the one piece of anonymous telemetry it has.

## Telemetry: the upgrade outcome signal

After `upshift upgrade <package>` finishes (npm/yarn/pnpm projects), the CLI
sends one small request to `https://upshiftai.dev/api/confidence/signal`. It
feeds the community "upgrade confidence" score that `upshift suggest` and
`upshift compare` show.

**What is sent (all of it):**

| Field         | Example     | Meaning                                      |
| ------------- | ----------- | -------------------------------------------- |
| `package`     | `"chalk"`   | Name of the package you upgraded             |
| `fromVersion` | `"4.1.2"`   | Version before the upgrade                   |
| `toVersion`   | `"5.3.0"`   | Version after the upgrade                    |
| `outcome`     | `"success"` | `success`, `partial`, or `failure`           |
| `testsPassed` | `true`      | Whether your test command passed (or `null`) |

**What is not sent:** source code, file names or paths, project or repository
names, `package.json` contents, lockfiles, test output, environment variables,
hostnames, user names, or any machine identifier. No ID is stored to link one
run to another.

The upshiftai.dev server sees the connecting IP address, as any web server does.
If `UPSHIFT_API_TOKEN` is set, the request includes it as a bearer token, which
the server can link to your account.

### How to opt out

Any one of these turns telemetry off. When it is off, **no request is made**:

```bash
export DO_NOT_TRACK=1            # the cross-tool convention (consoledonottrack.com)
export UPSHIFT_NO_TELEMETRY=1    # Upshift-specific
export UPSHIFT_TELEMETRY=0       # same effect, if you prefer a positive switch
```

Or disable it for one project, including in CI, by adding this to
`.upshiftrc.json` (or `.upshiftrc` / `upshift.config.json`) at the project root:

```json
{
  "telemetry": false
}
```

For GitHub Actions, set the variable on the job or workflow:

```yaml
env:
  DO_NOT_TRACK: "1"
```

`DO_NOT_TRACK` and `UPSHIFT_NO_TELEMETRY` accept any value except an empty
string, `0`, `false`, `no` or `off`. `UPSHIFT_TELEMETRY` turns telemetry off
when it is `0`, `false`, `no` or `off`.

Telemetry is not turned off automatically in CI. Use one of the switches above
if you want it off there.

### It can't slow down or break a run

- The request times out after **1.5 seconds**.
- Network errors, timeouts and server errors are ignored. They never change the
  exit code or output of a command.
- A test (`src/lib/telemetry.test.ts`) builds the upgrade code the same way the
  published CLI is built and checks that **zero** requests are made when
  `DO_NOT_TRACK=1` or `UPSHIFT_NO_TELEMETRY=1` is set.

## Other network requests (not telemetry)

These requests are part of a feature you are using. The telemetry opt-outs
above do not affect them.

| When                                                  | Destination                                          | What is sent                                                    |
| ----------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------- |
| `scan`, `explain`, `upgrade` and similar              | npm / PyPI / RubyGems / crates.io registries, GitHub | Package names (to look up versions, changelogs, releases)       |
| `suggest`, `compare`                                  | `upshiftai.dev/api/confidence`                       | Package name and the two versions being compared                |
| `doctor`                                              | `upshiftai.dev/api/health`                           | Nothing (reachability check)                                    |
| `explain --ai`, `fix`, `audit --ai` (opt-in)          | Your AI provider (OpenAI, Anthropic, Gemini, local `OPENAI_BASE_URL` / `OLLAMA_HOST`, or optional Hosted AI) | Package name, versions, and public changelog / audit summary. No source code |
| Optional Hosted AI credits, `subscribe`, `buy-credits` (when configured) | upshiftai.dev billing endpoints                      | Your API token, the command name, credit count                  |
| `scan --org`, `UPSHIFT_ORG`                           | upshiftai.dev credits endpoint                       | Org ID, command name, credit count                              |
| Radar Pro upload (`UPSHIFT_RADAR_UPLOAD_URL`)         | The URL you set                                      | The dependency scan report                                      |
| Audit log (`UPSHIFT_AUDIT_URL`)                       | The URL you set                                      | Event type, package name, versions, outcome                     |
| Notifications (Slack / Discord / webhook)             | The URLs you set                                     | Upgrade summary (package names, versions, outcome)              |
| Approval webhook (`approval` in config)               | The URL you set                                      | Package name, versions, and the local project directory path    |

To use a self-hosted or staging Upshift API instead of upshiftai.dev, set
`UPSHIFT_API_URL`.

## Questions

Open an issue at <https://github.com/repairman29/upshift-cli/issues>.
