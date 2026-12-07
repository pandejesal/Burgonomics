import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serviceError } from "../src/core/errors";
import { publicProviderOutcomes, publicQuoteOutcomes } from "../src/core/httpErrors";
import { bumpStatusErrorResponse } from "../src/modules/orders/bumpRouteErrors";
import { ticketErrorResponse } from "../src/modules/tickets/ticketRouteErrors";
import { operatingStatusErrorResponse } from "../src/modules/stores/storeStatusRouteErrors";

const SENTINEL = "SENTINEL_PII_9876543210@example.com";

/** A sentinel in ANY response field is a leak; a sentinel in logs is expected. */
function expectNoSentinel(body: unknown): void {
  expect(JSON.stringify(body)).not.toContain("SENTINEL");
  expect(JSON.stringify(body)).not.toContain("9876543210");
}

describe("route error sanitization — unknown failures never speak", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => errorSpy.mockRestore());

  it("/orders/bumpStatus: a raw 500 with sentinel text/code is opaque", () => {
    const err: any = new Error(`Firestore aborted: ${SENTINEL}`);
    err.statusCode = 500;
    err.code = "SENTINEL_INTERNAL";
    const res = bumpStatusErrorResponse(err);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: "Failed to update order status",
      code: "ORDER_STATUS_UPDATE_FAILED",
    });
    expectNoSentinel(res.body);
  });

  it("/orders/bumpStatus: a documented refusal keeps its message and code", () => {
    const res = bumpStatusErrorResponse(
      serviceError("STALE_ORDER_STATUS", "Order moved — refresh before acting", 409)
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("STALE_ORDER_STATUS");
    expect(res.body.error).toContain("refresh before acting");
    expectNoSentinel(res.body);
  });

  it("/orders/customerCancel uses the same opaque contract for unknown faults", () => {
    const res = bumpStatusErrorResponse(new Error(`SDK exploded ${SENTINEL}`));
    expect(res.status).toBe(500);
    expect(res.body.code).toBe("ORDER_STATUS_UPDATE_FAILED");
    expectNoSentinel(res.body);
  });

  it("/tickets/resolve: an undocumented status with sentinel text is opaque", () => {
    const res = ticketErrorResponse(
      serviceError("SENTINEL_CODE", `internal ${SENTINEL}`, 418),
      "Failed to resolve ticket"
    );
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: "Failed to resolve ticket",
      code: "TICKET_RESOLUTION_FAILED",
    });
    expectNoSentinel(res.body);
  });

  it("/tickets/resolveNote: a documented lease refusal still carries its message", () => {
    const res = ticketErrorResponse(
      serviceError(
        "TICKET_RESOLUTION_IN_PROGRESS",
        "Another staff member is resolving this ticket",
        409
      ),
      "Failed to resolve ticket"
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("TICKET_RESOLUTION_IN_PROGRESS");
    expect(res.body.error).toContain("Another staff member");
  });

  it("/stores/setOperatingStatus: sentinel fault is a 500; authored refusals speak", () => {
    const unknown = operatingStatusErrorResponse(new Error(`permission denied ${SENTINEL}`));
    expect(unknown.status).toBe(500);
    expect(unknown.body).toEqual({
      error: "Store status could not be changed",
      code: "STORE_STATUS_UPDATE_FAILED",
    });
    expectNoSentinel(unknown.body);

    expect(operatingStatusErrorResponse(new Error("Forbidden: not your branch"))).toEqual({
      status: 403,
      body: { code: "BRANCH_FORBIDDEN", error: "Forbidden: not your branch" },
    });
    expect(
      operatingStatusErrorResponse(new Error("This outlet resolves to more than one storefront — nothing was saved."))
    ).toMatchObject({ status: 409, body: { code: "STOREFRONT_AMBIGUOUS" } });
  });

  it("a successful quote keeps its bookable fields but never provider diagnostics", () => {
    const outcomes = publicQuoteOutcomes([
      {
        provider: "borzo",
        outcome: "ok",
        fare: 87,
        quoteId: "q1",
        currency: "INR",
        etaMinutes: 6,
        distanceKm: 3.2,
        error: SENTINEL,
        rawBody: "provider secret",
      },
      {
        provider: "shadowfax",
        outcome: "transient_failure",
        error: SENTINEL,
        rawBody: "provider secret",
      },
    ]);
    expect(outcomes[0]).toEqual({
      provider: "borzo",
      outcome: "ok",
      fare: 87,
      quoteId: "q1",
      currency: "INR",
      etaMinutes: 6,
      distanceKm: 3.2,
    });
    expect(outcomes[1]).toEqual({ provider: "shadowfax", outcome: "transient_failure" });
    expectNoSentinel(outcomes);
    expect(JSON.stringify(outcomes)).not.toContain("provider secret");
  });

  it("anonymous dispatch quote ERROR outcomes carry only provider + stable outcome", () => {
    const outcomes = publicProviderOutcomes([
      { provider: "borzo", outcome: "transient_failure", error: SENTINEL, rawBody: "secret" },
      { provider: "shadowfax", outcome: "not_serviced", error: "provider said hidden" },
      { provider: "borzo", outcome: "ok", fare: 42 },
      { provider: "borzo", outcome: "ok", __proto__: { polluted: true } },
    ]);
    expect(outcomes).toEqual([
      { provider: "borzo", outcome: "transient_failure" },
      { provider: "shadowfax", outcome: "not_serviced" },
      { provider: "borzo", outcome: "ok" },
      { provider: "borzo", outcome: "ok" },
    ]);
    expectNoSentinel(outcomes);
  });
});
