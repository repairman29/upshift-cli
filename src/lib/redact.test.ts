import { describe, it, expect, afterEach } from "vitest";
import { redactSecrets, redactError, describeSecret } from "./redact.js";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe("redactSecrets", () => {
  it("masks Slack and Discord webhook paths", () => {
    const out = redactSecrets(
      "Failed to parse URL from https://hooks.slack.com/services/T000/B000/abcdefSECRET and https://discord.com/api/webhooks/123/tokTOKEN"
    );
    expect(out).not.toContain("abcdefSECRET");
    expect(out).not.toContain("tokTOKEN");
    expect(out).toContain("hooks.slack.com/services/[REDACTED]");
    expect(out).toContain("discord.com/api/webhooks/[REDACTED]");
  });

  it("masks URL userinfo and sensitive query params but keeps the host", () => {
    const out = redactSecrets("GET https://alice:s3cretPass@example.com/x?token=abc123&page=2");
    expect(out).not.toContain("s3cretPass");
    expect(out).not.toContain("abc123");
    expect(out).toContain("example.com/x?token=[REDACTED]&page=2");
  });

  it("masks bearer headers and well-known token shapes", () => {
    const gh = "ghp_" + "a".repeat(36);
    const npm = "npm_" + "b".repeat(36);
    const sk = "sk-proj-" + "c".repeat(40);
    const out = redactSecrets(`Authorization: Bearer abcdefghijklmnop ${gh} ${npm} ${sk}`);
    expect(out).toBe("Authorization: Bearer [REDACTED] [REDACTED] [REDACTED] [REDACTED]");
  });

  it("masks values of secret env vars (including UPSHIFT_RADAR_TOKEN) and caller-supplied secrets verbatim", () => {
    process.env.UPSHIFT_API_TOKEN = "upshift-live-0123456789";
    process.env.UPSHIFT_RADAR_TOKEN = "radar-secret-token-987654";
    const out = redactSecrets(
      "request with upshift-live-0123456789, radar-secret-token-987654 and custom-secret-value failed",
      ["custom-secret-value"]
    );
    expect(out).toBe("request with [REDACTED], [REDACTED] and [REDACTED] failed");
  });

  it("leaves ordinary text untouched and ignores very short secrets", () => {
    const msg = "fetch failed: ECONNREFUSED 127.0.0.1:443 (token configuration ok)";
    expect(redactSecrets(msg, ["a", ""])).toBe(msg);
  });
});

describe("redactError", () => {
  it("handles Error and non-Error values", () => {
    expect(redactError(new Error("bad https://u:p4ssw0rd@h.io"))).toBe("bad https://[REDACTED]@h.io");
    expect(redactError("plain")).toBe("plain");
  });
});

describe("describeSecret", () => {
  it("never reveals any characters of the secret", () => {
    const token = "upshift_abcdef123456";
    const out = describeSecret(token);
    expect(out).toBe("Set (20 chars, redacted)");
    expect(out).not.toContain("upshift_");
    expect(describeSecret(undefined)).toBe("Not set");
  });
});
