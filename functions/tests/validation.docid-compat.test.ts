import { describe, expect, it } from "vitest";
import {
  dispatchNotificationSchema,
  escalateTicketSchema,
  listRefundsSchema,
  resolveNoteSchema,
  resolveTicketSchema,
  ticketMessageSchema,
} from "../src/core/validation";

/**
 * Compatibility + safety contracts for the shared document-id boundaries:
 * legacy single-segment punctuation in ticket ids/refund cursors stays valid,
 * while path separators/reserved ids and oversized ids are refused; device
 * tokens may use the full shared 500-char cap on dispatch; refund cursors may
 * exceed the 128-char generic doc-id cap because refund ids are order-derived.
 */
describe("document-id boundary compatibility", () => {
  it("accepts single-segment ticket ids with legal punctuation in every route schema", () => {
    const ticketId = "tkt_sample:item:1";
    expect(ticketMessageSchema.safeParse({ ticketId, text: "hello" }).success).toBe(true);
    expect(
      ticketMessageSchema.safeParse({ ticketId, senderId: "cust:1", text: "hello" }).success
    ).toBe(true);
    for (const schema of [resolveTicketSchema, escalateTicketSchema, resolveNoteSchema]) {
      const base =
        schema === resolveTicketSchema
          ? { ticketId, resolvedBy: "staff_a", action: "explanation", notes: "done" }
          : schema === escalateTicketSchema
            ? { ticketId, targetTier: "brand_support", reason: "needs help" }
            : { ticketId, resolution: "done" };
      expect(schema.safeParse(base).success, JSON.stringify(base)).toBe(true);
    }
    for (const bad of ["a/b", "../escape", "__reserved__", "a\\b", "a\u0000b"]) {
      expect(ticketMessageSchema.safeParse({ ticketId: bad, text: "hello" }).success, bad).toBe(
        false
      );
    }
  });

  it("allows the shared 500-char device-token cap on notification dispatch", () => {
    const base = { title: "Title", body: "Body" };
    expect(
      dispatchNotificationSchema.safeParse({ ...base, token: "a".repeat(500) }).success
    ).toBe(true);
    expect(
      dispatchNotificationSchema.safeParse({ ...base, token: "a".repeat(501) }).success
    ).toBe(false);
  });

  it("matches the 512-char single-segment refund cursor contract", () => {
    const longRefundId = `refund_cancel_${"o".repeat(128)}`;
    expect(listRefundsSchema.safeParse({ cursor: longRefundId }).success).toBe(true);
    expect(listRefundsSchema.safeParse({ cursor: "c".repeat(512) }).success).toBe(true);
    expect(listRefundsSchema.safeParse({ cursor: "c".repeat(513) }).success).toBe(false);
    expect(listRefundsSchema.safeParse({ cursor: "a/b" }).success).toBe(false);
    expect(listRefundsSchema.safeParse({ cursor: "__reserved__" }).success).toBe(false);
  });
});
