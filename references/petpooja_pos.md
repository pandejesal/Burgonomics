# BURGONOMICS — Petpooja POS Integration (Layer 3 Constraint)

> **Reference Specification**: Petpooja POS menu ingestion, live KOT push, item out-of-stock webhooks (instant 86ing), and backoff retries.

> **Reading correction (2026-10-28):** Sections 0–4 contain historical design
> proposals, not a verified description of the current implementation. Use §6
> below and `petpooja_save_order_api.md §§21–22` for the contract and runtime results.
> In particular, do not restore the old envelope/`Discount` object or assume that
> an echoed client order reference guarantees vendor-side retry idempotency.

---

## 0. Research Decisions & Design Constraints (locked — gap review)

> Grounding: Petpooja's documented **Online Ordering API is V2.1.0** (`api-evangelist/petpooja` OpenAPI; Apiary `onlineorderingapisv210`). Two separate API-gateway hosts: **Menu API** (`https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1`, `POST /mapped_restaurant_menus`, auth via `app-key`/`app-secret`/`access-token` **headers**) and **Orders API** (`https://47pfzh5sf2.execute-api.ap-southeast-1.amazonaws.com/V1`, `POST /save_order`, auth via `app_key`/`app_secret`/`access_token` **in the body**). Credentials are **per-restID (per branch) in the vendor's model**; our server holds them in environment variables rather than per-branch documents (§1). The callback model is **outbound to our `callback_url`** (Petpooja calls us) — the documented contract does not describe a shared inbound HMAC secret.

- **P1 — Align order push to the V2.1.0 nested contract**: `pushOrderToPetpooja` must send `{ app_key, app_secret, access_token, orderinfo: { OrderInfo: { Restaurant, Customer, Order, OrderItem[], Tax[], Discount[] } }, udid, device_type }`. The current FLAT body (`order_id`, `customer_name`, `items`, `tax_details`, `total` at top level) is structurally incompatible and must be refactored to the nested `orderinfo` shape.
- **P2 — OrderItem mapping**: On the first pass, map `OrderItem.id` to the Petpooja `itemid` (`product.petpoojaItemId` from menu sync). Confirm the **exact `AddonItem.details[]` / `variation_id` / `variation_name` and `item_tax[]` / `gst_liability` required shape with Petpooja support before implementing add-on + tax mapping** — the public spec shows the fields but not their required contract. Until then, add-ons are not transmitted (known limitation; KOT shows base item + base price).
- **P3 (historical design; binding location superseded) — restID, not the Firestore doc id**: Both menu sync and order push must use the outlet's real restID, never the branch **doc id**. The old proposal targeted `branches/{branchId}.petpooja.restId`, which was never implemented. Current canonical binding: `branch_secrets/{branchId}.petpoojaStoreId` (+ `petpoojaRestId` mirror), with `stores/{storeId}.petpoojaRestId` as the Delivery-menu join; `branches/{branchId}.petpooja.*` is legacy and suppressed under `BRANCH_SECRETS_STRICT=true` (production).
- **P4 (product scoping current; inbound-auth design superseded)**: Synced menu products are **namespaced per branch by document id** in the flat `products/{productId}` collection, where `productId = prod_<branchId>_<petpoojaItemId>` and each doc carries `branchId` + `restId`, so an 86 at one branch never flips another branch's item, and a branch's stock event is attributed correctly. The original proposal that `verifyPetpoojaAuth` resolve the calling branch's `appKey`/`accessToken` from a branch document was **never implemented**: there is no per-branch credential storage, and inbound callbacks are authenticated by the vendor bearer token described in §5 (`PETPOOJA_WEBHOOK_TOKENS` map, exclusive once configured, or the global `PETPOOJA_WEBHOOK_SECRET`), attributed by `restID`.
- **P5 — Idempotency via `clientOrderID`**: V2.1.0 has **no explicit idempotency field**; the returned `clientOrderID` (+ Petpooja `orderID`) is the dedup hook. Populate `clientOrderID` with our order id so Petpooja can dedupe a retried push. The retry worker (`petpoojaRetryCount <= 3`) must therefore re-send the SAME `clientOrderID`, otherwise a lost-response success re-pushes and **double-prints the KOT**.

---

## 1. Credentials & Configuration (historical design — superseded)

**Superseded:** this section proposed per-branch credentials under
`branches/{branchId}.petpooja`; that object was never implemented. Current
credentials are server env vars in `functions/.env` (`PRODUCTION_RUNBOOK.md`
§2a), and the outlet binding is `branch_secrets/{branchId}` (see §0 P3). The
shape below is kept as historical design only:
```json
{
  "restId": "REST_AHMEDABAD_01",
  "appKey": "pp_key_...",
  "appSecret": "pp_sec_...",
  "accessToken": "pp_token_..."
}
```
- **`restId` is the authoritative restaurant scope (P3, historical design)**: all menu/order/webhook calls must use the outlet's real restID for a branch, never the Firestore doc id. Current source: `branch_secrets/{branchId}` (`petpoojaStoreId` + `petpoojaRestId`) with `stores/{storeId}.petpoojaRestId` for the menu join; `branches/{branchId}.petpooja.*` is legacy/superseded. Credentials are not stored per branch.
- **Auth differs by API surface (P1)**: Menu/restaurant calls authenticate with `app-key`/`app-secret`/`access-token` **headers**; `save_order` sends `app_key`/`app_secret`/`access_token` in the **body**.

---

## 2. Menu Sync & Pricing Truth
- **Hourly Cron Worker (`syncMenu`)**: Fetches menu categories and items from the Menu API **`/mapped_restaurant_menus`** per active branch using the server environment credentials (§1; there is no per-branch credential storage) and the branch's `restID`, and writes items to the flat `products/{productId}` collection with `productId = prod_<branchId>_<petpoojaItemId>` plus `branchId`/`restId` on each doc (P4).
- **MRP Truth**: Item MRP is authoritative from Petpooja. Client UI displays cached data; Cloud Functions recompute authoritative totals at checkout.
- **Pre-Configured Items**: All burgers, sides, and drinks are ingested without modifier builders — except add-ons/variations whose exact `AddonItem` contract is still pending Petpooja confirmation (P2).

---

## 3. Order Push & Idempotency
- Triggered immediately upon payment capture (`payment.status == 'paid'`).
- POSTs to the Orders API **`/save_order`** with the nested V2.1.0 `orderinfo` payload (P1) and the branch's `restId` (P3).
- **Idempotency (P5)**: Each push carries our order id as `clientOrderID`; re-sends reuse the SAME `clientOrderID` so Petpooja dedupes. A `success == "1"` response stores Petpooja's `orderID` on `orders/{orderId}.petpooja`.
- **Retry Queue**: In case of temporary Petpooja gateway failure, backoff retries occur at 5m, 10m, 20m, and 40m (max 4 retry attempts per `functions/src/modules/petpooja/retryBackoff.ts`: `PETPOOJA_RETRY_BACKOFF_MS` / `PETPOOJA_MAX_RETRY_ATTEMPTS`), persisting `petpoojaNextRetryAtMs` alongside `petpoojaStatus: "pending_retry"` (supersedes the earlier 1m/5m/30m max-3 proposal). See §6 for the vendor-doc caveat on duplicate suppression.
- Orders are visible immediately in Partner POS regardless of Petpooja status.

---

## 4. Instant 86ing & Post-Order Rejections
- **Stock Webhook (`/petpooja/stockWebhook`)**: Inbound bearer-token authenticated by `verifyPetpoojaAuth` (§5: the `PETPOOJA_WEBHOOK_TOKENS` per-outlet map, exclusive once configured, else the global `PETPOOJA_WEBHOOK_SECRET`; never the app key or the outbound access token), attributed by `restID`; with the map configured, an unmapped `restID` is rejected (P4 product scoping).
- When Petpooja marks an ingredient or item out-of-stock, the Cloud Function updates the branch-scoped product doc `products/{productId}` (`productId = prod_<branchId>_<petpoojaItemId>`, matched by `branchId` + `petpoojaItemId`) and writes the stock triplet `inStock`/`isAvailable`/`available` together instantly (P4) — never a shared/global product, so one branch's 86 cannot affect another branch.
- **Post-Checkout 86ing / Rejection**: If an item is 86ed during cooking (or an order is cancelled after checkout), the backend never auto-refunds. It parks a `PENDING` refund request (`refunds/refund_pos_cancel_<orderId>`, `gatewayStatus: awaiting_approval`) and sets `payment.refundStatus: PENDING_APPROVAL`; staff review the rejected item and approve any partial or full refund through the authorised refund service (captured-state, cumulative and idempotency guards apply). Recorded product decision 2026-09-23: there is no human-less refund (`order_flow.md` §3, `backend_upgrade_spec.md` §3.3, `item86ingSync.ts`).

## 5. Callback Trust Boundary and Remaining Exposure

**Contract (vendor-confirmed, supersedes the old "no inbound credential"
allowance):** Petpooja sends an unsigned bearer token on every callback it
POSTs to us — `Authorization: Bearer <token>` or its production
`x-petpooja-token` header (a presented Bearer always wins, so a wrong Bearer
cannot be rescued by a valid header). Our server compares it timing-safely
(`timingSafeEqual`) in `verifyPetpoojaAuth`
(`functions/src/core/middleware.ts`). That gate protects
`/petpooja/webhook`, `/petpooja/stockWebhook` and `/petpooja/menu-sync`.
There is **no inbound HMAC**: the vendor does not sign callbacks, so no HMAC
contract is assumed (and none is invented).

- Missing, malformed, wrong-scheme or non-matching credentials are answered
  **HTTP 401 before the route handler runs**: no order, KOT, stock or store
  write, and no review-queue row, is produced.
- **Per-outlet map is exclusive.** `PETPOOJA_WEBHOOK_TOKENS`
  (`restID`→token JSON) lets outlets rotate independently: when configured,
  the payload's restID must map to the presented token — the global secret
  never authenticates an unmapped outlet or a restID-less payload, and one
  outlet's token cannot authenticate another outlet's payload. Only while
  the map is empty/unconfigured does the single shared
  `PETPOOJA_WEBHOOK_SECRET` authenticate every outlet (backward-compatible
  mode, warned once per process).
- An unset/empty expected token fails closed — every callback is 401'd. There
  is no mock bypass and no fallback to `PETPOOJA_APP_KEY`, `content_key`,
  `body.app_key`, or the outbound `access_token`/`app_secret`. A malformed
  `PETPOOJA_WEBHOOK_TOKENS` map also denies every callback (no silent fallback
  to the global token).
- Staging and production use the same variable names with their own values.

**Exception, unchanged and by design:** Get Store Status — the documented bare
`{"restID"}` body with no status key and no order reference — stays
credential-less. It is read-only: the handler answers from stored state and
writes no canonical document (only a non-canonical evidence row in
`petpooja_store_status_events` for operator visibility), and it reports
open/closed, which `stores/*` already exposes publicly. Any body carrying a
status key or an order reference is an order event and must present the token.

**Replay protection.** Petpooja sends **no event ids**. Every admitted callback
is logged with its receipt timestamp (auth line + `pos_webhook_audits` row), and
exact duplicates are suppressed for **15 minutes**: the dedupe key is
`restID + order reference + normalized intent + hash of the whole payload`, and
the key/applied-at marker is written by the same transaction that applies the
callback. A repeat inside the window re-runs no side effect (no second refund
request, no second status write); a repeat outside it re-applies idempotently
(the status-rank and terminal guards keep it safe). Callbacks that differ in any
field are distinct and are never dropped.

Remaining exposure, deliberately: the Get Store Status read itself, and any
holder of a bearer token — in shared-token mode one leaked token is a
fleet-wide rotation event; with the exclusive per-outlet map configured
(above) a leak is scoped to its outlet. A signed-callback contract would need
a new vendor commitment; none is claimed here.

The regression owner is
`functions/tests/petpooja.webhook-bearer-auth.test.ts` (with the handler-side
defence-in-depth matrix in `petpooja.webhook-auth-default-deny.test.ts` and the
transactional race sweep in `petpooja.status-callback-race.stress.test.ts`).

Before live rollout, the integrations owner must confirm the provisioned token
matches `PETPOOJA_WEBHOOK_SECRET` per environment and that the vendor is
actually sending the header; if the vendor ever stops sending it, callbacks will
401 and be retried by them, not silently applied.

## 6. Current vendor-document interpretation — 2026-10-28

- The supplied corrected attachment requires credentials at the root and
  `orderinfo: { OrderInfo: { Restaurant, Customer, Order, OrderItem, Tax }, udid,
  device_type }`. Each section carries its documented `details` wrapper. There
  is no separate `Discount` object or legacy duplicate envelope member.
- The request's client reference is `Order.details.orderID`. Save Order returns
  `clientOrderID` as an echo; the callback's `orderID` is also the client reference.
  The documentation does not promise provider duplicate suppression for repeated
  submissions. Reuse a stable client reference, but retain local serialization,
  accepted markers and manual reconciliation after ambiguous transport outcomes.
  Do not blindly replay an uncertain relay based on old P5's dedup assumption.
- Item prices include selected add-ons/variation price; `final_price` is per unit
  less item discount. Order discount fields are separate. The item-local variation
  child item ID and variation-master ID are distinct mappings, not interchangeable
  numeric strings. Fresh vendor configuration and end-to-end selection mapping
  are both required before the blocked scenarios can be resubmitted honestly.
- POS `total` means restaurant due, not automatically customer grand total.
  Menu `gst_type` defines tax ownership. The isolated candidate still hard-codes
  restaurant liability, copies grand total and populates COD `collect_cash` with
  third-party delivery enabled; these gaps are not resolved by its passing shape
  and paise-conservation tests. Full details are in the Save Order reference §21.
- Sandbox Guide p.2 supports optional Client Authorization and Headers
  Configuration. No standard inbound HMAC algorithm is specified by these docs.
  §5's spoofing exposure was the open question at the time; it is now closed by
  the vendor-confirmed static bearer-token contract recorded in §5 (added
  2026-12), which no HMAC assumption was needed for.
- The PDF and public Apiary Save Order hosts conflict. Confirm the host provisioned
  for this sandbox instead of changing endpoints or sending exploratory orders.
  No sandbox submission, deployment or production approval is authorized here.

### 6.1 Subsequent authorized correction and runtime proof

The preceding candidate-gap and authorization statements are historical.
The user subsequently authorized demo configuration, five resubmissions and a
specific demo menu publication to the existing webhook. The isolated candidate's
GST ownership, restaurant due and cash-instruction corrections passed its gates;
all16 application/test fingerprints matched those gates before live preparation.

On 2026-10-28, five corrected cases were each saved once at the Staging account's
confirmed `qle1yy2ydc` endpoint. All returned HTTP200/success1 and were separately
verified in Order Listing/detail, with real variation child/master pairs and
add-on group membership. They remain **Waiting For Acceptance**. No status action,
physical printing, callback completion or production approval is claimed.

The approved menu push returned webhook HTTP503, not successful synchronization.
Its exact generated-menu request supplied current services/vendor GST ownership,
exclusive pricing, item/variant/add-on identities and explicit charge-tax flags.
Do not replace that captured provenance with hardcoded scenario ownership, and do
not infer the deployed app can ingest or relay these selections end-to-end.
See `petpooja_save_order_api.md §22` for IDs, financial results, evidence paths
and unresolved production gates. No email was sent and no code was deployed.
