import { describe, expect, it } from "vitest";
import { deleteTicketEvidenceObjects } from "../src/modules/auth/evidenceStorage";

/**
 * Evidence erasure must distinguish "ours but unbound" from "not ours at all".
 *
 * A ticket may still carry an attachment URL that addresses OUR bucket but is
 * not inside the customer's own `support-evidence/<uid>/` folder (a rewritten
 * owner, a rotated bucket name, a mangled path). The object may still be live
 * behind that permanent download URL, so the erasure must fail closed rather
 * than drop the only reference and report success. A URL for another host or
 * another bucket points at data this project cannot delete - dropping the
 * Firestore reference is the whole obligation, so it is not a failure.
 */
describe("ticket evidence erasure", () => {
  const BUCKET = "bucket-a";
  const ours = (objectPath: string) =>
    `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(objectPath)}?alt=media`;

  it("treats no attachments as a settled zero-object erasure", async () => {
    const result = await deleteTicketEvidenceObjects([], "u1", { bucketName: BUCKET });
    expect(result.ok).toBe(true);
    expect(result.filesDeleted).toBe(0);
  });

  it("refuses success when an attachment addresses our bucket but not the customer's folder", async () => {
    const result = await deleteTicketEvidenceObjects(
      [ours("support-evidence/someone-else/t1/photo.jpg")],
      "u1",
      { bucketName: BUCKET },
    );
    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(false);
    expect(result.errorCode).toBe("evidence_unbound");
    expect(result.filesDeleted).toBe(0);
  });

  it("refuses success when an attachment addresses our bucket outside the evidence root", async () => {
    const result = await deleteTicketEvidenceObjects([ours("invoices/2024/x.pdf")], "u1", {
      bucketName: BUCKET,
    });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("evidence_unbound");
  });

  it("does not fail an external URL this project cannot delete", async () => {
    const result = await deleteTicketEvidenceObjects(
      ["https://example.com/photo.jpg"],
      "u1",
      { bucketName: BUCKET },
    );
    expect(result.ok).toBe(true);
    expect(result.filesDeleted).toBe(0);
  });
});
