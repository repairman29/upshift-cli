/**
 * Optional self-hosted audit event webhook emission.
 * When `UPSHIFT_AUDIT_URL` is explicitly configured, the CLI POSTs JSON events after
 * `upgrade`, `fix`, or `scan` report uploads (sending `Authorization: Bearer <UPSHIFT_API_TOKEN>`
 * only if set). Completely disabled (no-op) when `UPSHIFT_AUDIT_URL` is unset.
 */

import { fetchWithTimeout } from "./http.js";

/** Audit events are best-effort; never hold up the CLI on a slow ingest endpoint. */
const AUDIT_TIMEOUT_MS = 5_000;

export type AuditEventType = "upgrade" | "fix" | "scan_upload";

export type AuditEventPayload = {
  event_type: AuditEventType;
  resource_type: string;
  resource_id?: string;
  metadata?: Record<string, unknown>;
  org_id?: string;
  timestamp: string;
  /** Optional: set by platform from env */
  user_agent?: string;
};

function getAuditUrl(): string | undefined {
  return process.env.UPSHIFT_AUDIT_URL?.trim() || undefined;
}

function getOrgId(): string | undefined {
  return process.env.UPSHIFT_ORG?.trim() || undefined;
}

/**
 * Emit an audit event to the platform. No-op if UPSHIFT_AUDIT_URL is not set.
 * Fire-and-forget: does not throw; failures are ignored so CLI flow is unaffected.
 */
export async function emitAuditEvent(
  eventType: AuditEventType,
  resourceType: string,
  resourceId: string | undefined,
  metadata?: Record<string, unknown>
): Promise<void> {
  const url = getAuditUrl();
  if (!url) return;

  const payload: AuditEventPayload = {
    event_type: eventType,
    resource_type: resourceType,
    resource_id: resourceId,
    metadata: { ...metadata },
    org_id: getOrgId(),
    timestamp: new Date().toISOString(),
  };

  try {
    const token = process.env.UPSHIFT_API_TOKEN?.trim();
    // Bounded: this is awaited at the end of every upgrade, so a hung audit endpoint must not
    // stall a run that already succeeded.
    await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(payload),
      },
      AUDIT_TIMEOUT_MS
    );
  } catch {
    // Fire-and-forget: do not throw
  }
}
