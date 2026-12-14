/**
 * Stable-id failure snapshots for the scheduled ops workers (retention,
 * audit archive, age retention).
 *
 * These workers used to swallow partial failures into a counter and return a
 * green summary: a broken policy or a failed archive copy could grow forever
 * with no page. The snapshot id is derived from the operation (and the policy
 * for retention), never from a timestamp, so a retrying tick OVERWRITES one
 * `dev_error_snapshots` row instead of spamming a new one every run while the
 * developer-alert dedupe window still suppresses the channel send.
 *
 * `captureOpsFailure` is best effort and never throws: a failure to alert must
 * never abort the remaining work or mask the original failure.
 */
export interface OpsFailureSnapshot {
  snapshotId: string;
  message: string;
  context?: Record<string, unknown>;
  severity?: "medium" | "high" | "p0_critical";
}

/** Stable, bounded, PII-free snapshot id: `ops_<kind>[_<detail>]`. */
export function opsFailureSnapshotId(kind: string, detail?: string): string {
  const safeKind = kind.replace(/[^A-Za-z0-9_-]/g, "_") || "failure";
  const safeDetail = detail
    ?.replace(/[^A-Za-z0-9_-]/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return `ops_${safeKind}${safeDetail ? `_${safeDetail}` : ""}`.slice(0, 200);
}

/**
 * Writes/overwrites the snapshot and dispatches the developer alert.
 * Returns whether the capture path completed; a false never propagates.
 */
export async function captureOpsFailure(snapshot: OpsFailureSnapshot): Promise<boolean> {
  try {
    const { captureErrorSnapshot } = await import("../../core/errors");
    await captureErrorSnapshot(
      {
        source: "system",
        severity: snapshot.severity ?? "high",
        message: snapshot.message,
        context: snapshot.context,
      },
      { snapshotId: snapshot.snapshotId }
    );
    return true;
  } catch (err) {
    console.warn(
      `[Ops] failure snapshot ${snapshot.snapshotId} could not be captured:`,
      (err as { code?: unknown } | null)?.code ?? "unknown"
    );
    return false;
  }
}
