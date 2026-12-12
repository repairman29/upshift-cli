import { describe, it, expect, vi, afterEach } from "vitest";
import { sendNotification, type NotificationPayload } from "./notifications.js";

const payload: NotificationPayload = { title: "t", message: "m", level: "info" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("notification errors never leak webhook secrets", () => {
  it("redacts webhook URLs and custom headers echoed in fetch errors", async () => {
    const slack = "https://hooks.slack.com/services/T111/B222/slackSecretXYZ";
    const discord = "https://discord.com/api/webhooks/42/discordSecretXYZ";
    const generic = "https://hooks.example.com/ingest/genericSecretXYZ";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const headers = JSON.stringify(init?.headers ?? {});
        throw new TypeError(`Failed to parse URL from ${url} headers=${headers}`);
      })
    );

    const results = await sendNotification(payload, {
      slack: { webhookUrl: slack },
      discord: { webhookUrl: discord },
      webhook: { url: generic, headers: { "X-Api-Key": "headerSecretXYZ" } },
    });

    expect(results).toHaveLength(3);
    const serialized = JSON.stringify(results);
    for (const secret of ["slackSecretXYZ", "discordSecretXYZ", "genericSecretXYZ", "headerSecretXYZ"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(results.every((r) => !r.ok && r.error?.includes("[REDACTED]"))).toBe(true);
  });
});
