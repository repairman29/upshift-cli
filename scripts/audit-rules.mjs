/**
 * Content rules shared by audit-tarball.mjs and audit-source.mjs. Patterns are generic classes:
 * don't add real host names or addresses here, because this file is public.
 */
const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1?\d?\d)`;
export const RULES = {
  "private-key": /-----BEGIN [A-Z ]*PRIVATE KEY/,
  "npm-token": /\bnpm_[A-Za-z0-9]{36}/,
  "github-token": /\b(?:gh[oprsu]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22})/,
  "ai-api-key": /\bsk-[A-Za-z0-9_-]{20}/,
  "stripe-key": /\b(?:[rs]k_(?:live|test)|whsec)_[A-Za-z0-9]{16}/,
  "aws-access-key": /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  "google-api-key": /\bAIza[A-Za-z0-9_-]{35}/,
  "google-oauth-secret": /\bGOCSPX-[A-Za-z0-9_-]{20}/,
  "gitlab-token": /\bglpat-[A-Za-z0-9_-]{20}/,
  "model-host-token": /\b(?:hf_[A-Za-z0-9]{30}|gsk_[A-Za-z0-9]{40}|xai-[A-Za-z0-9]{40})/,
  "supabase-key": /\b(?:sbp_[a-f0-9]{40}|sb_secret_[A-Za-z0-9_-]{20})/,
  "slack-token": /\bxox[abeprs]-[A-Za-z0-9-]{10}|hooks\.slack\.com\/services\/T[A-Z0-9]+\/B/,
  "discord-webhook": /\bdiscord(?:app)?\.com\/api\/webhooks\/\d{15,}\/[\w-]{20}/,
  // `.npmrc` lines. A `${NPM_TOKEN}` reference is fine, a literal value is not.
  "npmrc-auth": /:_(?:authToken|auth|password)\s*=\s*["']?[A-Za-z0-9+/=_-]{16}/,
  "url-password": /\b[a-z][a-z0-9+.-]*:\/\/[\w.%+-]+:[\w.%+~-]{8,}@[\w-]/i,
  "tailscale-key": /\btskey-[a-z]+-[A-Za-z0-9]/,
  jwt: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./,
  "private-ip": new RegExp(
    String.raw`(?<![\d.])(?:10\.${OCTET}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.${OCTET}\.${OCTET}(?![\d.]*\d)`
  ),
  "tailnet-host": /[\w-]\.ts\.net\b/i,
  "home-path": /\/(?:home|Users)\/[A-Za-z0-9_]/,
};
