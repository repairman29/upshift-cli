/**
 * Secret redaction for anything Upshift prints, logs or writes into reports.
 *
 * Error messages from `fetch` and friends routinely echo the full request URL
 * (e.g. `Failed to parse URL from https://hooks.slack.com/services/T0/B0/xyz`),
 * and Slack/Discord webhook URLs *are* the credential. Run any message that may
 * contain a URL, header or env-derived value through `redactSecrets` first.
 */

const MASK = "[REDACTED]";

/** Env vars whose values are credentials and must never appear verbatim in output. */
export const SECRET_ENV_VARS = [
  "UPSHIFT_API_TOKEN",
  "UPSHIFT_RADAR_TOKEN",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "GITHUB_WEBHOOK_SECRET",
  "GITHUB_APP_PRIVATE_KEY",
  "UPSHIFT_SLACK_WEBHOOK",
  "UPSHIFT_DISCORD_WEBHOOK",
  "UPSHIFT_WEBHOOK_URL",
] as const;

const PATTERNS: Array<[RegExp, string]> = [
  // Slack / Discord incoming-webhook paths: the path itself is the secret.
  [/(hooks\.slack\.com\/(?:services|workflows|triggers)\/)[^\s"'<>]+/gi, `$1${MASK}`],
  [/(discord(?:app)?\.com\/api\/webhooks\/)[^\s"'<>]+/gi, `$1${MASK}`],
  // Credentials embedded in URLs: scheme://user:pass@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"'<>]+:[^\s/@"'<>]+@/gi, `$1${MASK}@`],
  // Sensitive query-string parameters.
  [
    /([?&](?:access_token|token|api[_-]?key|apikey|key|secret|sig|signature|password|auth)=)[^&\s"'<>#]+/gi,
    `$1${MASK}`,
  ],
  // Authorization headers.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${MASK}`],
  // Well-known token shapes.
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, MASK],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, MASK],
  [/\bnpm_[A-Za-z0-9]{20,}/g, MASK],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, MASK],
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Mask secrets in arbitrary text: values of known secret env vars, any
 * `extraSecrets` the caller knows about, and common token/URL shapes.
 */
export function redactSecrets(text: string, extraSecrets: Array<string | undefined> = []): string {
  if (!text) return text;
  let out = String(text);

  const literals = new Set<string>();
  for (const name of SECRET_ENV_VARS) {
    const v = process.env[name];
    if (v) literals.add(v);
  }
  for (const v of extraSecrets) if (v) literals.add(v);

  // Longest first so a secret that contains another is masked whole. Very short
  // values are skipped: masking "1" everywhere would destroy the message.
  for (const secret of [...literals].sort((a, b) => b.length - a.length)) {
    if (secret.length < 6) continue;
    out = out.replace(new RegExp(escapeRegExp(secret), "g"), MASK);
  }

  for (const [re, replacement] of PATTERNS) out = out.replace(re, replacement);
  return out;
}

/** `redactSecrets` for a caught `unknown` error. */
export function redactError(error: unknown, extraSecrets: Array<string | undefined> = []): string {
  const msg = error instanceof Error ? error.message : String(error);
  return redactSecrets(msg, extraSecrets);
}

/** Describe whether a secret is configured without revealing any of its characters. */
export function describeSecret(value: string | undefined): string {
  if (!value) return "Not set";
  return `Set (${value.length} chars, redacted)`;
}

export { redactSecrets as redactText };
