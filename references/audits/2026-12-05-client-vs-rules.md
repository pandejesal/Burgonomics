# Client-vs-Firestore Rules Audit (`AUDIT-CLIENT-RULES.md`)

**Worktree:** `.swarm-worktrees/w-agy-audit2` (workspace-relative worktree)
**Canonical Rules:** `firestore.rules` (1,759 lines at the 2026-12-05 snapshot; the current file is longer, so every line number below is stale — cite helper names, not line numbers; mirrors in `../../burgonomics-foundation-core/firestore.rules` and `../../burgonomics-partner/firestore.rules` verified byte-identical at the snapshot)
**Client Sources Audited:** `../../burgonomics-foundation-core/src` (`core`) and `../../burgonomics-partner/src` (`partner`), non-test `.ts`/`.tsx` files

> **Supersession note (added 2026-12-19).** This is a dated 2026-12-05 audit snapshot. Scope is now
> REGISTRY-ONLY: `ownsBranch(branchId)`, `ownsBranchAsOwner(branchId)` and `regionalOrderRead(branchId)`
> read `admins/{uid}.branchIds` (plus the legacy singular `admins/{uid}.branchId` on that same registry
> row) and NEVER the ID-token `branchIds` claim — a token minted before a reassignment carries stale
> scope for up to ~1h. The §1 helper summary below is corrected accordingly; findings are kept
> verbatim as audit evidence.

> **Settlement note (added 2026-12-06).** Findings below about `branch_monthly_fees`
> describe the rules/client code as audited (legacy fee ledger), not the current
> commercial model. The flat monthly fee was retired 2026-11-30; the live model
> is 5% of pre-GST net food plus 18% GST on the commission with month-end
> franchise statements (`../backend_upgrade_spec.md` §3.1). Findings are kept
> verbatim as audit evidence.

---

## Coverage Counts

| Metric | Count | Notes |
| --- | ---: | --- |
| Canonical `firestore.rules` match blocks | 77 | 77 collection/subcollection blocks (plus 1 root `/databases/{database}/documents` block) |
| Total direct client Firestore SDK call sites | 167 | `getDoc`, `getDocFromServer`, `getDocs`, `onSnapshot`, `addDoc`, `setDoc`, `updateDoc`, `deleteDoc`, `runTransaction`, `writeBatch` across 48 non-test files |
| `burgonomics-foundation-core/src` call sites | 57 | Across 15 non-test files |
| `burgonomics-partner/src` call sites | 110 | Across 33 non-test files |
| Classified mismatches reported | 15 | 12 runtime/code mismatches (`DENIED-BUT-USED`, `SCOPE MISMATCH`, `FIELD MISMATCH`) + 3 dead-grant groups (`ALLOWED-BUT-UNUSED`) |

---

## 1. Canonical `firestore.rules` Grants & Classifications (All 77 Match Blocks)

Helper roles in `firestore.rules`:
- `isAdmin()` / `isBrandOwner()` (`firestore.rules:50-52, 81-83, 92-94`): `admins/{uid}.role in ['brand_owner', 'developer'] && staffActive()`.
- `isStaff()` (`54-56, 88-90`): `['brand_owner', 'developer', 'support', 'regional_manager', 'branch_owner', 'branch_staff']` + `staffActive()`.
- `isBranchOwner()` (`96-98`): `['branch_owner', 'branch_staff']` + `staffActive()`.
- `ownsBranch(branchId)` **[corrected 2026-12-19; the 2026-12-05 snapshot read the ID token]**: `isBrandOwner() || (isBranchOwner() && registry scope)` where registry scope is `admins/{uid}.branchIds` or the legacy singular `admins/{uid}.branchId`. The ID-token `branchIds` claim is NEVER consulted (a stale token cannot grant scope).
- `regionalOrderRead(branchId)` (`609-617`): `admins.role == 'regional_manager' && branchId in admins.branchIds && staffActive()`.

| # | Collection / Subcollection | Rule Lines | Client Read | Client Write (`create` / `update` / `delete`) | Masks / `hasOnly` / Scope | Classification |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `/customers/{customerId}` | 516-523 | `isUser(customerId) \|\| isAdmin()` | `C`: `isUser(customerId)` + mask; `U`: `isUser \|\| isBrandOwner()` + mask; `D`: `false` | Denies `customerServerOwnedKeys` (`loyaltyPoints`, `grillCoins`, `role`, `isStaff`, `isBrandOwner`, `isBrandAdmin`, `isSuperAdmin`, `isAdmin`, `isOwner`, `phone`, `email`, `createdAt`) | `ALLOWED-BUT-UNUSED` (`create`/`update` unused; `core` `getDoc` uncalled) |
| 2 | `/customers/{customerId}/addresses/{addressId}` | 524-527 | `isUser(customerId) \|\| isAdmin()` | `W`: `isUser(customerId)` | Owner-only write | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 3 | `/users/{userId}` | 555-574 | `isUser(userId) \|\| isAdmin()` | `C`: `isUser` + mask + no `fcmTokens`; `U`: `isBrandOwner()` (`fcmTokensRemovalOnly` + no suspension keys) or `isUser` + mask + `fcmTokensRemovalOnly`; `D`: `false` | Denies `role`, `isStaff`, `isBrandAdmin`, `isSuperAdmin`, `grillCoins`, `loyaltyPoints`, `branchIds`, `cityIds`, `active`, `isDeleted`, `deletedAt`, `suspendedAt`, `suspendedBy` | `DENIED-BUT-USED` (`partner` `/users`, `/admin`) |
| 4 | `/users/{userId}/addresses/{addressId}` | 576-579 | `isUser(userId) \|\| isAdmin()` | `W`: `isUser(userId)` | Owner-only write | Aligned (`core`) |
| 5 | `/users/{userId}/notifications/{notifId}` | 581-588 | `isUser(userId) \|\| isAdmin()` | `C`: `false`; `U`: `isUser(userId)` + `hasOnly`; `D`: `isUser(userId)` | `affectedKeys().hasOnly(['read', 'readAt', 'updatedAt'])` | Aligned (`core` & `partner`) |
| 6 | `/users/{userId}/orders/{orderId}` | 595-598 | `isUser(userId) \|\| isAdmin()` | `C,U,D`: `false` | Shadow collection | `ALLOWED-BUT-UNUSED` (read unused) |
| 7 | `/orders/{orderId}` | 619-666 | `support`, `regionalOrderRead(branchId)`, `customerId == uid`, `userId == uid`, `ownsBranch(branchId)` | `C`: `false`; `U`: `(isBrandOwner \|\| ownsBranch)` non-status/non-server-owned, OR customer `whatsappOptIn` only; `D`: `false` | `orderServerOwnedKeys` (`429`), `orderReceiptEvidenceServerOwned`, `!directDeliveredBypass()`, `!affectedKeys.hasAny(['status'])`; customer `hasOnly(['whatsappOptIn', 'updatedAt'])` | `SCOPE MISMATCH` / `DENIED-BUT-USED` (`partner` `/admin/payments`, `/admin` dashboard); `ALLOWED-BUT-UNUSED` (partner update) |
| 8 | `/branches/{branchId}` | 696-729 | `isStaff()` | `C`: `isBrandOwner() && storeStatusMarkerAbsentOnCreate()`; `U`: `isBrandOwner() \|\| ownsBranch(branchId)` + guards; `D`: `isBrandOwner()` | `storeStatusMarkerUnchanged()`, `!branchReopenOnUpdate()`, `branchGateFieldsUnchanged()` (`active` locked; `status` only `coming_soon`/`paused`), `courierCod` unchanged, denies secrets & fee keys | `DENIED-BUT-USED` (`partner` `/branches` create by `support`; `/settings` update by `regional_manager`) |
| 9 | `/branch_secrets/{branchId}` | 737-739 | `isBrandOwner()` | `W`: `isBrandOwner()` | Brand-only POS & fee keys | Aligned (UI gated; fails closed if `createBranch` reached by `support`) |
| 10 | `/products/{productId}` | 743-786 | `true` | `C`: `isBrandOwner() \|\| (isBranchOwner() && ownsBranch(req.branchId))` + mask; `U`: `isBrandOwner() \|\| (isBranchOwner() && ownsBranch(res.branchId))` + mask; `D`: `isBrandOwner()` | Create denies `costPrice`, `compareAtPrice`, `discountPercentage`, `petpoojaItemId`, `stockVersion`, `stockPushClaim`, `customizations`, `packingCharge`, `priceAvailable`; update also denies `price`, `name`, `description`, `category*`, `branchId`, `restId`, `id`, `delisted*` | Aligned (`delete` unused) |
| 11 | `/pos_sync_divergences/{docId}` | 810-813 | `isAuthenticated() && ownsBranch(res.branchId)` | `C,U,D`: `false` | Branch-scoped `branchId` equality required on list | Aligned (`partner` filters `branchId ==`) |
| 12 | `/menu_items/{docId}` | 815-818 | `true` | `W`: `isBrandOwner()` | Unmasked | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 13 | `/menu/{branchId}/categories/{docId}` | 821-825 | `true` | `C,U`: `isBrandOwner() \|\| ownsBranch(branchId)`; `D`: `isBrandOwner()` | Unmasked | `ALLOWED-BUT-UNUSED` in prod (DEV seed only) |
| 14 | `/menu/{branchId}/items/{itemId}` | 848-859 | `true` | `C,U`: `isBrandOwner() \|\| (ownsBranch(branchId) && !hasAny(menuItemMaskedKeys))`; `D`: `isBrandOwner()` | Denies `price`, `name`, `description`, `customizations`, `petpoojaItemId` | `ALLOWED-BUT-UNUSED` in prod (DEV seed fails mask for branch roles) |
| 15 | `/stores/{storeId}` | 861-869 | `true` | `C,U,D`: `isBrandOwner()` + close/marker guards | `storeStatusMarkerAbsentOnCreate()`, `storeStatusMarkerUnchanged()`, `!storeReopen*`, `!storeDeleteWouldRemoveClose()` | `ALLOWED-BUT-UNUSED` (writes unused) |
| 16 | `/banners/{docId}` | 874-877 | `true` | `W`: `isBrandOwner()` | — | `ALLOWED-BUT-UNUSED` (writes unused) |
| 17 | `/categories/{docId}` | 879-882 | `true` | `W`: `isBrandOwner()` | — | `ALLOWED-BUT-UNUSED` (writes unused) |
| 18 | `/combos/{docId}` | 884-887 | `true` | `W`: `isBrandOwner()` | — | `ALLOWED-BUT-UNUSED` (writes unused) |
| 19 | `/offers/{docId}` | 889-892 | `true` | `W`: `isBrandOwner()` | — | `ALLOWED-BUT-UNUSED` (writes unused) |
| 20 | `/recommendations/{docId}` | 894-897 | `true` | `W`: `isBrandOwner()` | — | `ALLOWED-BUT-UNUSED` (writes unused) |
| 21 | `/admin_stores/{storeId}` | 1060-1069 | `true` | `C`: `isBrandOwner()` + shape; `U`: `(isBrandOwner() + fullShape) \|\| (ownsBranch(storeId) + branchShape)` + `!storeReopenOnUpdate()`; `D`: `isBrandOwner()` + `!storeDeleteWouldRemoveClose()` | `adminStorePublicKeys` (`hasOnly` + strict scalar/map typing); branch update `hasOnly(['title','name','address','city','area','phone','isActive','updatedAt'])` + `hasAny` non-empty | Aligned (`delete` & branch `update` unused client-side) |
| 22 | `/admin_stores_private/{storeId}` | 1076-1078 | `isBrandOwner()` | `W`: `isBrandOwner()` | Brand-only PII/ops/analytics | Aligned (`partner` `mode === "brand"` only) |
| 23 | `/petpooja_categories/{docId}` | 1081-1084 | `true` | `W`: `false` | — | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 24 | `/petpooja_products/{docId}` | 1086-1089 | `true` | `W`: `false` | — | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 25 | `/petpooja_offers/{docId}` | 1091-1094 | `true` | `W`: `false` | — | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 26 | `/petpooja_sync_logs/{docId}` | 1096-1099 | `isAdmin()` | `W`: `false` | Brand-only | `DENIED-BUT-USED` (`partner` `/admin/petpooja/logs` for `regional_manager`; unused `core` gateway) |
| 27 | `/petpooja_webhook_logs/{docId}` | 1101-1104 | `isAdmin()` | `C,U,D`: `false` | Brand-only | `DENIED-BUT-USED` (`partner` `/admin/petpooja/webhooks` for `regional_manager`; unused `core` gateway) |
| 28 | `/pos_webhook_audits/{docId}` | 1116-1118 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 29 | `/petpooja_store_status_events/{docId}` | 1120-1122 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 30 | `/rate_limits/{docId}` | 1132-1134 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 31 | `/branch_announcements/{docId}` | 1188-1194 | `true` | `C`: `(brand_owner \| developer \| support \| ownsBranch(branchId))` + shape + topic; `U,D`: `false` | `hasOnly(['branchId','branchName','title','body','targetTopic','fanoutStatus','createdAt'])`, `targetTopic == 'upcoming_' + branchId`, `fanoutStatus == 'sent'` | `ALLOWED-BUT-UNUSED` (public `read` has 0 client callers) |
| 32 | `/support_tickets/{ticketId}` | 1261-1297 | `isBrandOwner() \|\| (isBranchOwner() && ownsBranch(branchId)) \|\| (isAuthenticated() && customerId == uid)` | `C`: auth + `customerId == uid` + `status == 'open'` + `hasOnly(18 keys)`; `U`: `(isBrandOwner() \|\| ownsBranch)` + `ticketWorkflowUpdateOnly()`; `D`: `false` | `ticketWorkflowUpdateOnly`: `hasOnly(['status','resolution','assignedTo','lastActivityAt','updatedAt'])` (timeline server-only) | `DENIED-BUT-USED` (`support` & `regional_manager` denied reads); `ALLOWED-BUT-UNUSED` (client `create`/`update`) |
| 33 | `/tickets/{ticketId}` | 1299-1325 | Same as `support_tickets` | Same as `support_tickets` | Same as `support_tickets` | `DENIED-BUT-USED` (`support` & `regional_manager` denied reads); `ALLOWED-BUT-UNUSED` (client `create`/`update`) |
| 34 | `/payment_audits/{auditId}` | 1332-1335 | `isBrandOwner()` | `C,U,D`: `false` | Brand-only | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 35 | `/paymentAudits/{auditId}` | 1337-1340 | `isBrandOwner()` | `C,U,D`: `false` | Brand-only | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 36 | `/unmatched_payments/{docId}` | 1343-1346 | `isBrandOwner()` | `C,U,D`: `false` | Brand-only | `DENIED-BUT-USED` (`regional_manager` on `/admin` via `dashboardService`) |
| 37 | `/unmatched_petpooja_orders/{docId}` | 1349-1352 | `isBrandOwner()` | `C,U,D`: `false` | Brand-only | `DENIED-BUT-USED` (`regional_manager` on `/admin` via `dashboardService`) |
| 38 | `/unmatched_petpooja_stock/{docId}` | 1359-1361 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 39 | `/unmatched_porter_events/{docId}` | 1364-1367 | `isBrandOwner()` | `C,U,D`: `false` | Brand-only | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 40 | `/route_transfer_events/{docId}` | 1370-1373 | `isBrandOwner()` | `C,U,D`: `false` | Brand-only | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 41 | `/payment_refund_requests/{docId}` | 1380-1382 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 42 | `/dispatch_correlation_map/{docId}` | 1387-1389 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 43 | `/order_ratings/{orderId}` | 1399-1401 | `false` | `false` | Server-only (`POST /orders/rate`, `GET /admin/ratings`) | Confirmed server-only (0 client calls) |
| 44 | `/dev_error_snapshots/{snapshotId}` | 1403-1406 | `isBrandOwner()` | `C,U,D`: `false` | Brand-only | Aligned (`partner` `DevDiagnosticsModal` gated) |
| 45 | `/payments/{docId}` | 1409-1412 | `isBrandOwner()` | `C,U,D`: `false` | Brand-only | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 46 | `/refunds/{refundId}` | 1414-1419 | `isBrandOwner()` | `C,U,D`: `false` | Brand-only | `DENIED-BUT-USED` (`regional_manager` on `/admin/refunds`, `/admin`) |
| 47 | `/payment_discrepancies/{docId}` | 1421-1426 | `isBrandOwner()` | `C,U,D`: `false` | Brand-only | `DENIED-BUT-USED` (`regional_manager` on `/admin/reconciliation`, `/admin/payment-health`, `/admin`) |
| 48 | `/chats/{chatId}` | 1433-1458 | `isBrandOwner() \|\| (isAuthenticated() && uid in res.participantIds)` | `C`: auth + `uid in req.participantIds`; `U`: `isBrandOwner() \|\| (uid in res.participantIds && hasOnly(['lastMessageText','lastMessageSender','lastMessageAt','updatedAt']))`; `D`: `false` | Non-brand cannot modify membership or `createdAt` | `DENIED-BUT-USED` / `SCOPE MISMATCH` (`support` thread read) + `FIELD MISMATCH` (`getOrCreate*` / fallback `setDoc`) |
| 49 | `/chats/{pairId}/messages/{messageId}` | 1505-1519 | `isBrandOwner() \|\| (isAuthenticated() && uid in chatParticipantIds(pairId))` | `C`: `chatMessageShapeIsOwn()` + (brand OR participant + `chatId == pairId` + `readBy == [uid]`); `U,D`: `false` | `hasOnly(10 keys)`, `senderId == uid`, `senderRole == admins.role` (or `'customer'`) | Aligned (gated by parent `chats` membership) |
| 50 | `/admins/{uid}` | 1525-1528 | `isUser(uid) \|\| isBrandOwner()` | `W`: `isBrandOwner()` | Unmasked | `ALLOWED-BUT-UNUSED` (client `write` unused) |
| 51 | `/admins/{uid}/sessions/{sessionId}` | 1535-1538 | `isUser(uid) \|\| isBrandOwner()` | `C,U,D`: `false` | Server-only writes | `DENIED-BUT-USED` (deprecated `adminAuthService` writes; `AdminProfilePage` always empty) |
| 52 | `/notifications/{notifId}` | 1543-1551 | `isAdmin() \|\| (auth && userId == uid)` | `C`: `false`; `U`: `isBrandOwner() \|\| (auth && userId == uid && hasOnly(['read','readAt','updatedAt']))`; `D`: `isBrandOwner()` | Legacy top-level collection | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 53 | `/app_settings/{docId}` | 1553-1556 | `true` | `W`: `isBrandOwner()` | Brand-only write | `DENIED-BUT-USED` (`regional_manager` saving `/admin/settings`) |
| 54 | `/device_tokens/{token}` | 1558-1561 | `false` | `C,U,D`: `false` | Server-only | Confirmed server-only (0 client calls) |
| 55 | `/users/{prefOwnerUid}/device_prefs/{installationId}` | 1582-1584 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 56 | `/notification_quarantine/{docId}` | 1586-1588 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 57 | `/notification_dispatch/{docId}` | 1590-1592 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 58 | `/dispatch_order_map/{docId}` | 1594-1596 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 59 | `/dispatch_webhook_events/{docId}` | 1598-1600 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 60 | `/unmatched_dispatch_events/{docId}` | 1602-1604 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 61 | `/franchise_leads/{leadId}` | 1631-1640 | `isBrandOwner()` | `C`: auth + `customerId == uid` + `hasOnly(17 keys)` + `status == 'new'`; `U,D`: `isBrandOwner()` | Legacy collection | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 62 | `/franchise_inquiries/{leadId}` | 1643-1652 | `isBrandOwner()` | `C`: auth + `customerId == uid` + `hasOnly(17 keys)` + `status == 'new'`; `U,D`: `isBrandOwner()` | Applicant keys allowlist | `FIELD MISMATCH` (unwired `createLead` omits `customerId`); `create`/`delete` unused |
| 63 | `/branch_monthly_fees/{docId}` | 1657-1660 | `isBrandOwner() \|\| ownsBranch(res.branchId)` | `W`: `false` | Branch-scoped by `branchId` | `SCOPE MISMATCH` / `DENIED-BUT-USED` (`partner` `useAnalytics.ts:563` omits `branchId` filter) |
| 64 | `/branch_settlements/{docId}` | 1668-1674 | `isBrandOwner()` | `W`: `false` | Brand-only | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 65 | `/settlement_versions/{docId}` | 1676-1679 | `isBrandOwner()` | `W`: `false` | Brand-only | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 66 | `/settlement_payments/{docId}` | 1687-1689 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 67 | `/coupons/{couponCode}` | 1697-1699 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 68 | `/coupon_redemptions/{redemptionId}` | 1703-1705 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 69 | `/coupon_stats/{code}` | 1708-1710 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 70 | `/coupon_customer_usage/{usageId}` | 1712-1714 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 71 | `/coupon_issues/{issueId}` | 1717-1720 | `isBrandOwner()` | `W`: `false` | Brand-only | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 72 | `/settlement_capture_issues/{docId}` | 1724-1727 | `isBrandOwner()` | `W`: `false` | Brand-only | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 73 | `/settlement_capture_resolutions/{docId}` | 1729-1732 | `isBrandOwner()` | `W`: `false` | Brand-only | `ALLOWED-BUT-UNUSED` (0 client calls) |
| 74 | `/settlement_capture_regeneration/{docId}` | 1735-1737 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 75 | `/settlement_corrections/{docId}` | 1741-1743 | `false` | `false` | Server-only | Confirmed server-only (0 client calls) |
| 76 | `/admin_audit_logs/{logId}` | 1746-1749 | `isBrandOwner()` | `C,U,D`: `false` | Brand-only | `DENIED-BUT-USED` (`regional_manager` on `/admin/developer`) |
| 77 | `/broadcasts/{broadcastId}` | 1754-1757 | `isBrandOwner()` | `C,U,D`: `false` | Brand-only | `ALLOWED-BUT-UNUSED` (0 client calls) |

---

## 2. Direct Client Firestore Call-Site Inventory (167 Call Sites, Grouped by Collection)

### `admin_audit_logs`
- `partner:src/admin/pages/AdminDeveloperPage.tsx:40` — `getDocs(query(collection(db, "admin_audit_logs"), orderBy("createdAt", "desc"), limit(100)))` (routed `/admin/developer`)

### `admin_stores`
- `core:src/features/stores/services/storesService.ts:123` — `getDocs(query(collection(db, "admin_stores"), where(documentId(), "in", chunk)))`
- `core:src/features/stores/services/storesService.ts:145` — `getDoc(doc(db, "admin_stores", store.id))`
- `core:src/features/stores/services/storesService.ts:190` — `getDocs(query(collection(db, "admin_stores"), limit(DIRECTORY_LIMIT)))`
- `core:src/features/stores/services/storesService.ts:243` — `getDoc(doc(db, "admin_stores", id))`
- `partner:src/admin/dashboard/services/dashboardService.ts:918` — `getDocs(query(collection(db, "admin_stores"), limit(100)))`
- `partner:src/admin/services/adminStoresService.ts:701` — `getDocs(query(collection(db, "admin_stores")))`
- `partner:src/admin/services/adminStoresService.ts:772` — `getDoc(doc(db, "admin_stores", store.id))`
- `partner:src/admin/services/adminStoresService.ts:843` — `writeBatch(db)` -> `stageStoreWrite` -> `batch.set(doc(db, "admin_stores", store.id), toPublicStoreDoc(store))`
- `partner:src/admin/services/adminStoresService.ts:883` — `getDoc(doc(db, "admin_stores", storeId))`
- `partner:src/admin/services/adminStoresService.ts:951-952` — `runTransaction(db, ...)` -> `tx.get(doc(db, "admin_stores", storeId))` -> `tx.set(doc(db, "admin_stores", storeId), toPublicStoreDoc(merged))`
- `partner:src/admin/services/adminStoresService.ts:1006` — `writeBatch(db)` -> `stageStoreWrite` -> `batch.set(doc(db, "admin_stores", store.id), toPublicStoreDoc(store))`

### `admin_stores_private`
- `partner:src/admin/services/adminStoresService.ts:717` — `getDocs(query(collection(db, "admin_stores_private")))` (only when `mode === "brand"`)
- `partner:src/admin/services/adminStoresService.ts:843` — `batch.set(doc(db, "admin_stores_private", store.id), toPrivateStoreDoc(store), { merge: true })`
- `partner:src/admin/services/adminStoresService.ts:960` — `tx.get(doc(db, "admin_stores_private", storeId))` -> `tx.set(..., toPrivateStoreDoc(merged), { merge: true })`
- `partner:src/admin/services/adminStoresService.ts:1006` — `batch.set(doc(db, "admin_stores_private", store.id), toPrivateStoreDoc(store), { merge: true })`

### `admins` & `admins/{uid}/sessions`
- `partner:src/stores/authStore.ts:152` — `getDoc(doc(db, "admins", firebaseUser.uid))`
- `partner:src/admin/services/adminAuthService.ts:45, 148` — `getDoc(doc(db, "admins", user.uid))` (deprecated store)
- `partner:src/admin/services/adminOrdersService.ts:101` — `getDoc(doc(db, "admins", uid))`
- `partner:src/admin/services/adminOrdersService.ts:740, 792` — `onSnapshot(doc(db, "admins", user.id), { includeMetadataChanges: true })`
- `partner:src/hooks/useOrders.ts:287` — `onSnapshot(doc(db, "admins", user.id), { includeMetadataChanges: true })`
- `partner:src/admin/pages/AdminProfilePage.tsx:38` — `onSnapshot(query(collection(db, "admins", admin.id, "sessions"), orderBy("lastSeen", "desc")))`
- `partner:src/admin/services/adminAuthService.ts:93` — `setDoc(doc(collection(db, "admins", user.uid, "sessions")), ...)` (deprecated store; rules deny)
- `partner:src/admin/services/adminAuthService.ts:131` — `updateDoc(doc(db, "admins", user.uid, "sessions", sessionId), { active: false })` (deprecated store; rules deny)

### `app_settings`
- `partner:src/admin/pages/AdminSettingsPage.tsx:84` — `getDoc(doc(db, "app_settings", "partner_settings"))`
- `partner:src/admin/pages/AdminSettingsPage.tsx:118` — `setDoc(doc(db, "app_settings", "partner_settings"), { gstRate, deliveryFee, minOrder, supportPhone, autoClose }, { merge: true })`
- `partner:src/admin/pages/AdminLoyaltyConfigPage.tsx:118` — `getDoc(doc(db, "app_settings", "loyalty_config"))` (unrouted)
- `partner:src/admin/pages/AdminLoyaltyConfigPage.tsx:175` — `setDoc(doc(db, "app_settings", "loyalty_config"), patch, { merge: true })` (unrouted)

### `banners`, `categories`, `combos`, `offers`, `recommendations`
- `core:src/core/services/firebase/firestoreService.ts:35` — `getDocs(query(collection(db, "banners"), where("active", "==", true), orderBy("order", "asc")))`
- `core:src/core/services/firebase/firestoreService.ts:42` — `getDocs(query(collection(db, "categories"), where("active", "==", true), orderBy("order", "asc")))`
- `core:src/core/services/firebase/firestoreService.ts:49` — `getDocs(query(collection(db, "offers"), where("active", "==", true), orderBy("priority", "desc"), limit(10)))`
- `core:src/core/services/firebase/firestoreService.ts:74` — `getDocs(query(collection(db, "combos"), where("branchId", "==", storeId), where("inStock", "==", true), limit(10)))`
- `core:src/core/services/firebase/firestoreService.ts:88` — `getDocs(query(collection(db, "recommendations"), where("storeId", "==", storeId), where("active", "==", true), orderBy("priority", "desc"), limit(10)))`

### `branch_announcements`
- `partner:src/hooks/useBranches.ts:295` — `addDoc(collection(db, "branch_announcements"), { branchId, branchName, title, body, targetTopic, fanoutStatus: "sent", createdAt })`

### `branch_monthly_fees`
- `partner:src/hooks/useAnalytics.ts:563` — `getDocs(query(collection(db, "branch_monthly_fees"), where("monthKey", "in", [currentMonthKey, previousMonthKey]), limit(500)))`

### `branch_secrets`
- `partner:src/utils/branchSecrets.ts:93` — `getDoc(doc(db, "branch_secrets", branchId))`
- `partner:src/utils/branchSecrets.ts:109` — `getDocs(collection(db, "branch_secrets"))`
- `partner:src/utils/branchSecrets.ts:126` — `setDoc(doc(db, "branch_secrets", branchId), { branchId, ...patch, updatedAt }, { merge: true })`

### `branches`
- `partner:src/admin/services/adminStoresService.ts:779, 889` — `getDoc(doc(db, "branches", branchId))`
- `partner:src/hooks/useAnalytics.ts:251` — `getDocs(query(collection(db, "branches"), where("city", "in", cityIds), limit(100)))`
- `partner:src/hooks/useAnalytics.ts:287` — `getDocs(query(collection(db, "branches"), limit(100)))`
- `partner:src/hooks/useAnalytics.ts:319` — `getDoc(doc(db, "branches", id))`
- `partner:src/hooks/useBranches.ts:118` — `getDocs(collection(db, "branches"))`
- `partner:src/hooks/useBranches.ts:200` — `addDoc(collection(db, "branches"), { name, city, address, phone, active, status, expectedLaunchDate, bannerImage, deliveryRadiusKm, prepTimeMinutes, operatingHours, allowComingSoonSubscribers, subscribersCount, coordinates, createdAt, updatedAt })`
- `partner:src/hooks/useBranches.ts:438` — `runTransaction(db, async (tx) => { tx.get(branchRef); tx.update(branchRef, { ...writable, updatedAt }); })`
- `partner:src/hooks/useBranches.ts:466` — `updateDoc(doc(db, "branches", branchId), { ...writable, updatedAt })`
- `partner:src/hooks/useTickets.ts:58, 78` — `getDocs(query(collection(db, "branches"), where("city", "in", cityIds)))`
- `partner:src/hooks/useTickets.ts:71` — `getDocs(collection(db, "branches"))`

### `chats` & `chats/{chatId}/messages`
- `partner:src/services/chatService.ts:99` — `onSnapshot(query(collection(db, "chats"), ...))` (unfiltered for `brand_owner`/`developer`/`support`; `where("participantIds", "array-contains", userId)` otherwise)
- `partner:src/services/chatService.ts:141` — `onSnapshot(query(collection(db, "chats", chatId, "messages"), orderBy("createdAt", "desc"), limit(50)))`
- `partner:src/services/chatService.ts:170` — `setDoc(doc(db, "chats", params.chatId), { type, title, branchId, branchName, participantIds, participantNames, lastMessageText, lastMessageSender, lastMessageAt, updatedAt }, { merge: true })`
- `partner:src/services/chatService.ts:187` — `updateDoc(doc(db, "chats", params.chatId), { lastMessageText, lastMessageSender, lastMessageAt, updatedAt })`
- `partner:src/services/chatService.ts:194` — `setDoc(doc(db, "chats", params.chatId), { lastMessageText, lastMessageSender, lastMessageAt, updatedAt }, { merge: true })` (fallback missing `participantIds`)
- `partner:src/services/chatService.ts:209` — `addDoc(collection(db, "chats", params.chatId, "messages"), { chatId, senderId, senderName, senderRole, text, imageUrl, orderReference, ticketReference, createdAt, readBy })`
- `partner:src/services/chatService.ts:237` — `setDoc(doc(db, "chats", channelId), { id, type, title, branchId, branchName, participantIds, participantNames, lastMessageText, lastMessageSender, lastMessageAt, createdAt }, { merge: true })`
- `partner:src/services/chatService.ts:276` — `setDoc(doc(db, "chats", dmId), { id, type, title, participantIds, participantNames, lastMessageText, lastMessageSender, lastMessageAt, createdAt }, { merge: true })`

### `customers`
- `core:src/features/loyalty/state/loyaltyStore.ts:86` — `getDoc(doc(db, "customers", uid))` (dormant/uncalled)
- `partner:src/hooks/useCustomer.ts:18` — `getDoc(doc(db, "customers", customerId))`
- `partner:src/hooks/useCustomers.ts:25` — `getDocs(query(collection(db, "customers"), orderBy("createdAt", "desc"), limit(500)))`

### `dev_error_snapshots`
- `partner:src/components/admin/DevDiagnosticsModal.tsx:58` — `onSnapshot(query(collection(db, "dev_error_snapshots"), orderBy("createdAt", "desc"), limit(20)))`

### `franchise_inquiries`
- `partner:src/hooks/useFranchiseLeads.ts:41` — `getDocs(query(collection(db, "franchise_inquiries"), orderBy("createdAt", "desc")))`
- `partner:src/hooks/useFranchiseLeads.ts:148` — `updateDoc(doc(db, "franchise_inquiries", leadId), { status, updatedAt, notes? })`
- `partner:src/hooks/useFranchiseLeads.ts:166` — `addDoc(collection(db, "franchise_inquiries"), { ...leadData, status, createdAt, updatedAt })` (uncalled)

### `menu/{branchId}/categories` & `menu/{branchId}/items` (DEV-only seed)
- `partner:src/services/petpoojaSync.ts:903` — `writeBatch(db)` -> `batch.set(doc(db, "menu", branchId, "categories", cat.id), ...)` (`910`) + `batch.set(doc(db, "menu", branchId, "items", item.id), ...)` (`925`) (guarded by `if (!import.meta.env.DEV) throw`)

### `orders`
- `core:src/core/services/firebase/firestoreService.ts:110` — `getDocs(query(collection(db, "orders"), where("customerId"|"userId", "==", userId), orderBy("createdAt", "desc"), limit(10)))`
- `core:src/features/orders/repositories/OrderRepository.ts:973` — `onSnapshot(doc(db, "orders", id))`
- `core:src/features/orders/services/ordersService.ts:491, 948, 998, 1269` — `getDoc(doc(db, "orders", id))`
- `core:src/features/orders/services/ordersService.ts:806` — `getDocs(query(collection(db, "orders"), where("userId", "==", startedUid)))`
- `core:src/features/orders/services/ordersService.ts:1057` — `getDocFromServer(doc(db, "orders", cleanId))`
- `core:src/features/orders/services/ordersService.ts:1182` — `setDoc(doc(db, "orders", id), { whatsappOptIn: optIn, updatedAt }, { merge: true })`
- `core:src/routes/order-confirmation.$orderId.tsx:145` — `onSnapshot(doc(db, "orders", orderId))`
- `partner:src/admin/dashboard/services/dashboardService.ts:175` — `getDocs(query(collection(db, "orders"), where("branchId", "in", assigned.slice(0, 10)), limit(1000)))`
- `partner:src/admin/dashboard/services/dashboardService.ts:260` — `getDocs(query(collection(db, "orders"), ...(branchId/store.id or none), limit(1000)))`
- `partner:src/admin/dashboard/services/dashboardService.ts:288` — `getDocs(query(collection(db, "orders"), orderBy("createdAt", "desc"), limit(200)))`
- `partner:src/admin/services/adminOrdersService.ts:567` — `getDocs(query(collection(db, "orders"), orderBy("createdAt"|"placedAt", "desc"), limit(500)))` (global roles only)
- `partner:src/admin/services/adminOrdersService.ts:577` — `getDocs(query(collection(db, "orders"), where("branchId", "in", chunk), orderBy("createdAt", "desc"), limit(500)))`
- `partner:src/admin/services/adminOrdersService.ts:720` — `onSnapshot(query(collection(db, "orders"), ...predicates, orderBy(field, "desc"), limit(500)))`
- `partner:src/admin/services/adminPaymentsService.ts:361` — `onSnapshot(query(collection(db, "orders"), orderBy("createdAt", "desc"), limit(limitCount)))`
- `partner:src/features/kds/hooks/useKDSRealtimeStream.ts:1380` — `onSnapshot(query(collection(db, "orders"), ...constraints))` (`regional` returns early)
- `partner:src/features/kds/hooks/useKDSRealtimeStream.ts:1444` — `onSnapshot(query(collection(db, "orders"), orderBy("placedAt", "desc"), limit(500)))` (global only)
- `partner:src/hooks/useAnalytics.ts:384, 536` — `getDocs(ordersQuery)` (`where("branchId", "in", ...)` when `branchIds.length > 0`)
- `partner:src/hooks/useCustomer.ts:30` — `getDocs(query(collection(db, "orders"), where("customerId", "==", customerId), orderBy("createdAt", "desc")))`
- `partner:src/hooks/useOrder.ts:25, 48` — `onSnapshot(doc(db, "orders", orderId))` & `getDoc(doc(db, "orders", orderId))`
- `partner:src/hooks/useOrders.ts:260` — `onSnapshot(query(collection(db, "orders"), where("branchId", "in", chunk), orderBy("createdAt", "desc"), limit(500)))`
- `partner:src/hooks/useOrders.ts:420` — `getDocs(query(collection(db, "orders"), where("branchId", "in", ...), orderBy("createdAt", "desc"), limit(500)))`
- `partner:src/hooks/useOrders.ts:437` — `getDocs(query(collection(db, "orders"), orderBy("createdAt"|"placedAt", "desc"), limit(500)))` (`!scopedFeed.scoped`: `brand_owner`/`developer`/`support` only)
- `partner:src/hooks/useRefundableBalance.ts:25` — `getDoc(doc(db, "orders", id))`
- `partner:src/utils/orderContract.ts:625` — `getDocs(query(collection(db, "orders"), where("store.id", "in", storeIds)))` (`brand_owner`/`developer` only)

### `payment_discrepancies`, `refunds`, `unmatched_payments`, `unmatched_petpooja_orders`
- `partner:src/admin/dashboard/services/dashboardService.ts:349` — `getDocs(query(collection(db, "refunds"), orderBy("createdAt", "desc"), limit(100)))`
- `partner:src/admin/dashboard/services/dashboardService.ts:399` — `getDocs(query(collection(db, "unmatched_payments"), limit(100)))`
- `partner:src/admin/dashboard/services/dashboardService.ts:409` — `getDocs(query(collection(db, "unmatched_petpooja_orders"), limit(100)))`
- `partner:src/admin/dashboard/services/dashboardService.ts:798` — `getDocs(query(collection(db, "payment_discrepancies"), limit(200)))`
- `partner:src/admin/dashboard/services/dashboardService.ts:869` — `getDocs(query(collection(db, "payment_discrepancies"), where("status", "==", "needs_review"), where("createdAt", ...), limit(201)))`
- `partner:src/admin/services/adminPaymentsService.ts:396` — `onSnapshot(query(collection(db, "refunds"), orderBy("createdAt", "desc"), limit(limitCount)))`
- `partner:src/admin/services/adminPaymentsService.ts:426` — `onSnapshot(query(collection(db, "payment_discrepancies"), orderBy("createdAt", "desc"), limit(limitCount)))`

### `petpooja_sync_logs` & `petpooja_webhook_logs`
- `core:src/core/integrations/petpooja/httpGateway.ts:248` — `getDocs(query(collection(db, "petpooja_sync_logs"), orderBy("createdAt", "desc"), limit(50)))` (uncalled)
- `core:src/core/integrations/petpooja/httpGateway.ts:283, 313` — `getDocs`/`onSnapshot` on `petpooja_webhook_logs` (`orderBy("timestamp", "desc")`, uncalled)
- `partner:src/core/integrations/petpooja/httpGateway.ts:628` — `getDocs(query(collection(db, "petpooja_sync_logs"), orderBy("createdAt", "desc"), limit(50)))`
- `partner:src/core/integrations/petpooja/httpGateway.ts:664, 695` — `getDocs`/`onSnapshot` on `petpooja_webhook_logs` (`orderBy("createdAt", "desc")`, `limit(50)`)

### `pos_sync_divergences`
- `partner:src/features/menu/services/posSyncDivergence.ts:160` — `onSnapshot(query(collection(db, "pos_sync_divergences"), where("branchId", "==", branchId), orderBy("updatedAt", "desc")))`

### `products`
- `core:src/core/services/firebase/firestoreService.ts:61` — `getDocs(query(collection(db, "products"), where("branchId", "==", storeId), where("isBestSeller", "==", true), where("inStock", "==", true), limit(10)))`
- `core:src/features/menu/services/menuService.ts:313` — `getDocs(query(collection(db, "products"), where("restId", "==", restId)))`
- `core:src/features/menu/services/menuService.ts:378, 410` — `getDoc(doc(db, "products", id))`
- `core:src/features/menu/services/menuService.ts:381, 419` — `getDocs(query(collection(db, "products"), where("petpoojaItemId", "==", id), ...))`
- `core:src/features/menu/services/menuService.ts:697, 746, 798` — `onSnapshot(query(collection(db, "products"), where("restId", "==", restId)))`
- `core:src/features/menu/services/menuService.ts:839` — `onSnapshot(doc(db, "products", id))`
- `partner:src/features/menu/hooks/useBranchMenu.ts:189` — `updateDoc(doc(db, "products", itemId), { inStock, isAvailable, available, disabledUntil: null, eightSixDuration: null, eightSixReason: null, updatedAt, lastSyncedAt })`
- `partner:src/features/menu/hooks/useBranchMenu.ts:286` — `updateDoc(doc(db, "products", itemId), { inStock: false, isAvailable: false, available: false, disabledUntil, eightSixReason, eightSixDuration, updatedAt })`
- `partner:src/features/menu/hooks/useBranchMenu.ts:395, 402` — `getDocs(query(collection(db, "products"), where("branchId", "==", branchId), where("categoryId", "==", categoryId)))` + `writeBatch(db)` -> `batch.set(d.ref, { inStock, isAvailable, available, ... }, { merge: true })` (`404`)
- `partner:src/features/menu/hooks/useBranchMenu.ts:496` — `setDoc(doc(db, "products", comboId), { id, restId?, name, description, price, originalPrice, categoryId, categoryName, branchId, inStock, isVeg, isCombo, comboComponents, createdAt, updatedAt })`
- `partner:src/hooks/useMenu.ts:480, 493, 636` — `getDocs(query(collection(db, "products"), where("branchId", "==", branchId)))`
- `partner:src/services/petpoojaSync.ts:969` — `getDocs(query(collection(db, "products"), where("branchId", "==", branchId)))`

### `stores`
- `core:src/features/menu/services/menuService.ts:269, 295` — `getDoc(doc(db, "stores", storeId))`
- `core:src/features/stores/services/storesService.ts:176` — `getDocs(query(collection(db, "stores"), limit(DIRECTORY_LIMIT)))`
- `core:src/features/stores/services/storesService.ts:236` — `getDoc(doc(db, "stores", id))`
- `partner:src/admin/dashboard/services/dashboardService.ts:214` — `getDoc(doc(db, "stores", storeId))`
- `partner:src/core/integrations/petpooja/httpGateway.ts:528` — `getDocs(query(collection(db, "stores"), limit(200)))`

### `support_tickets` & `tickets`
- `core:src/features/support/services/ticketReads.ts:179` — `getDocs(query(collection(db, "support_tickets"), where("customerId", "==", uid), orderBy("createdAt", "desc"), limit(50)))`
- `partner:src/hooks/useTicket.ts:17` — `getDoc(doc(db, "support_tickets", ticketId))`
- `partner:src/hooks/useTicket.ts:22` — `getDoc(doc(db, "tickets", ticketId))`
- `partner:src/hooks/useTickets.ts:122` — `getDocs(query(collection(db, "support_tickets"), where("branchId", "in", branchIds.slice(0, 10)), orderBy("createdAt", "desc"), ...))`
- `partner:src/hooks/useTickets.ts:140` — `getDocs(query(collection(db, "tickets"), where("branchId", "in", branchIds.slice(0, 10)), orderBy("createdAt", "desc"), ...))`

### `users`, `users/{uid}/addresses`, `users/{uid}/notifications`
- `core:src/core/services/firebase/userService.ts:19, 32` — `getDoc`/`updateDoc` on `users/{userId}`
- `core:src/features/auth/services/authService.ts:360, 363` — `getDoc`/`setDoc` (`{ id, phone, createdAt }`) on `users/{uid}`
- `core:src/features/notifications/services/notificationsService.ts:583` — `updateDoc(doc(db, "users", userId), { fcmTokens: arrayRemove(token), updatedAt })`
- `core:src/features/profile/services/profileService.ts:67, 167` — `setDoc(..., { merge: true })` / `getDoc` on `users/{user.uid}`
- `core:src/features/addresses/services/addressService.ts:122, 151, 173, 187, 202, 204` — `getDocs`, `setDoc`, `updateDoc`, `deleteDoc`, `writeBatch` (`batch.update` at `207`) on `users/${user.uid}/addresses`
- `core:src/features/notifications/services/notificationInbox.ts:45` — `getDoc(doc(db, "users", uid, "notifications", safeRef))`
- `core:src/features/notifications/services/notificationsService.ts:341, 398, 415, 416, 443` — `getDocs`, `updateDoc` (`{ read, updatedAt }`), `writeBatch` (`batch.update` at `419`), `deleteDoc` on `users/{uid}/notifications`
- `partner:src/admin/dashboard/services/dashboardService.ts:378` — `getDocs(query(collection(db, "users"), limit(500)))`
- `partner:src/admin/services/adminCustomersService.ts:16` — `onSnapshot(query(collection(db, "users"), orderBy("lastActiveAt", "desc"), limit(limitCount)))` (uncalled)
- `partner:src/hooks/useNotifications.ts:59, 84, 105, 117` — `getDocs`, `updateDoc` (`{ read, readAt }`) on `users/{userId}/notifications`
- `partner:src/hooks/useUsers.ts:205` — `updateDoc(doc(db, "users", userId), { ...profileUpdates, updatedAt })`
- `partner:src/hooks/useUsers.ts:305` — `getDocs(query(collection(db, "users"), ...))`
- `partner:src/stores/authStore.ts:172, 232` — `getDoc(doc(db, "users", firebaseUser.uid))`

---

## 3. Focus Area Verification

| Focus Area | Status | Evidence Summary |
| --- | --- | --- |
| `order_ratings` | Confirmed server-only | `firestore.rules:1399-1401` (`allow read, write: if false`). Zero direct client Firestore calls in `core/src` or `partner/src` (`core` posts `POST /orders/rate`; `partner` fetches `GET /admin/ratings`). |
| `rate_limits` | Confirmed server-only | `firestore.rules:1132-1134` (`allow read, write: if false`). Zero direct client Firestore calls in `core/src` or `partner/src`. |
| Admin dashboards (`orders`, `products`, `stores`) | Partial mismatch (`regional_manager`) | `/admin/stores` splits `admin_stores` (`public-only`) vs `admin_stores_private` (`brand`) cleanly; `/admin/orders` scopes `regional_manager` via `admins/{uid}` + `branchId in`. However `/admin` (`AdminDashboardPlaceholder`), `/admin/analytics-hub`, `/admin/payments`, `/admin/refunds`, `/admin/reconciliation`, `/admin/payment-health`, `/admin/developer`, `/admin/settings`, and `/admin/petpooja/logs\|webhooks` admit `regional_manager` via `ADMIN_PORTAL_ROLES` and issue unfiltered `orders` or brand-only reads/writes (Findings 2, 3, 6, 8, 9, 10). |
| KDS streams | Aligned | `useKDSRealtimeStream.ts:1184` delegates `regional_manager` to `useOrders` (`useScopedOrderFeed`, watching `admins/{uid}` + `where('branchId', 'in', chunk)`), scopes `branch_owner`/`branch_staff` by `branchId in`, and `posSyncDivergence.ts:137-143` filters `where('branchId', '==', branchId)`. |
| Notifications | Aligned (with dead top-level grant) | Both apps read/update `users/{uid}/notifications` matching `hasOnly(['read','readAt','updatedAt'])`; `core` `fcmTokens` fallback uses `arrayRemove` allowed by `fcmTokensRemovalOnly()`; server-only notification collections have zero client access. Legacy top-level `/notifications/{notifId}` has unused grants (Finding 14). |
| Support tickets | **Broken for `support` & `regional_manager`** | `core` reads own tickets via `where('customerId', '==', uid)` cleanly. In `partner`, `routePolicy.ts` and `useTickets.ts` route `support` & `regional_manager` to `/tickets`, `/tickets/:id`, and Chat attachments, but `firestore.rules:1261-1325` omits both roles from `allow read` (Finding 1). |
| Coin balances | Aligned / hardened | `grillCoins` and `loyaltyPoints` are blocked on all client writes to `users` and `customers` (including brand owners); `core` retired wallet UI (`loyaltyStore.ts:86` read is uncalled) and `partner` removed coin adjustments. |
| Branch settings | **Broken for `support` (create) & `regional_manager` (`/settings`)** | `branch_secrets` is brand-gated; `BranchSettingsModal` is `readOnly` for `support`/`regional_manager` on `/branches`. However `BranchesPage.tsx:100,257` shows "Add New Branch" (`addDoc(branches)`) to `support`, and `SettingsPage.tsx:31` + `StoreOperatingToggle.tsx` expose editable prep-time/busy saves (`updateDoc(branches)`) to `regional_manager` with `branchIds` (Finding 7). |
| `storeId` / `branchId` filters | Mismatch on `branch_monthly_fees`, `dashboardService.fetchOrders`, `adminPaymentsService` | `useOrders` (`useScopedOrderFeed`), `useKDSRealtimeStream`, `adminOrdersService`, `useAnalytics` (for `orders`), `posSyncDivergence`, and `useMenu` properly pass `where('branchId', ...)` or restrict `store.id` aliases to brand roles. `useAnalytics.ts:563` (`branch_monthly_fees`) omits `branchId` for `branch_owner` (Finding 4); `dashboardService.ts:253,260,288` & `adminPaymentsService.ts:359` omit `branchId` for `regional_manager` (Finding 2). |

---

## 4. Findings (Severity-Ordered, Max 15)

### 1. [CRITICAL] `support_tickets` & `tickets`: `support` and `regional_manager` denied all reads (`DENIED-BUT-USED`)
- **App file:line:** `partner:src/hooks/useTickets.ts:122-124, 140-142`; `partner:src/hooks/useTicket.ts:16-22`; `partner:src/core/auth/routePolicy.ts:41-57`; `partner:src/App.tsx:203-204`; `partner:src/components/chat/AttachReferenceModal.tsx:24`
- **Rule match line:** `firestore.rules:1261-1266` (`support_tickets`), `firestore.rules:1299-1304` (`tickets`)
- **Affected role:** `support`, `regional_manager`
- **Fail-closed vs leak:** Fail-closed (`permission-denied` at runtime).
- **User impact:** Support agents (whose primary workspace is ticketing) and Regional Managers cannot load `/tickets`, `/tickets/:id`, or ticket attachments in `/chat`; every query fails with permission-denied and renders an error/empty queue in production.

### 2. [CRITICAL] `orders`: Control-Room `/admin/payments` and `/admin` dashboard omit `branchId` filter for `regional_manager` (`SCOPE MISMATCH` / `DENIED-BUT-USED`)
- **App file:line:** `partner:src/admin/services/adminPaymentsService.ts:359-362` via `partner:src/admin/pages/AdminPaymentsPage.tsx:44`; `partner:src/admin/dashboard/services/dashboardService.ts:253-266, 288-290` via `partner:src/admin/pages/AdminDashboardPlaceholder.tsx:106` & `partner:src/admin/pages/AdminAnalyticsPage.tsx:77-89`; `partner:src/core/auth/adminPortalRoles.ts:18-22`
- **Rule match line:** `firestore.rules:609-617, 619-626` (`regionalOrderRead(resource.data.branchId)`)
- **Affected role:** `regional_manager`
- **Fail-closed vs leak:** Fail-closed (`permission-denied`).
- **User impact:** Regional Managers admitted to `/admin/*` immediately hit live stream errors on `/admin/payments` ("Failed to connect to live payment stream") and failed order/payment/KPI panels on `/admin` and `/admin/analytics-hub` (`fetchOrders` issues unfiltered `orders` or `store.id`-only queries without `branchId`).

### 3. [HIGH] `refunds`, `payment_discrepancies`, `unmatched_payments`, `unmatched_petpooja_orders`: `regional_manager` denied brand-only payment/ops ledgers in `/admin/*` (`DENIED-BUT-USED`)
- **App file:line:** `partner:src/admin/services/adminPaymentsService.ts:394-396, 420-427` via `partner:src/admin/pages/AdminRefundsPage.tsx:51`, `AdminReconciliationPage.tsx:136`, `AdminPaymentHealthPage.tsx:69`; `partner:src/admin/dashboard/services/dashboardService.ts:349-350, 399, 409, 798, 869-870` via `PaymentOverview.tsx:24-36` & `LiveOperations.tsx:51`
- **Rule match line:** `firestore.rules:1414-1415` (`refunds`), `1421-1422` (`payment_discrepancies`), `1343-1344` (`unmatched_payments`), `1349-1350` (`unmatched_petpooja_orders`) — all `allow read: if isBrandOwner();`
- **Affected role:** `regional_manager`
- **Fail-closed vs leak:** Fail-closed (`permission-denied`).
- **User impact:** Regional Managers see live listener error states on `/admin/refunds`, `/admin/reconciliation`, and `/admin/payment-health`, while `/admin` dashboard payment/webhook backlog widgets silently degrade to `0`.

### 4. [HIGH] `branch_monthly_fees`: `/analytics` query omits `branchId` filter for `branch_owner` and denies `support` / `regional_manager` (`SCOPE MISMATCH` / `DENIED-BUT-USED`)
- **App file:line:** `partner:src/hooks/useAnalytics.ts:563-569` (caught at `582-588`); `partner:src/App.tsx:222-238`
- **Rule match line:** `firestore.rules:1657-1660` (`allow read: if isBrandOwner() || ownsBranch(resource.data.branchId);`)
- **Affected role:** `branch_owner` (primary scope mismatch), plus `support` and `regional_manager` (not granted by rule)
- **Fail-closed vs leak:** Fail-closed (`permission-denied`, mapped to `unavailableReason = 'not_available_for_role'`).
- **User impact:** Branch Owners on `/analytics` are always denied reading their own outlet's monthly fee ledger (even though rules allow `ownsBranch`) because the query filters only on `monthKey in [...]` without `where('branchId', ...)`.

### 5. [HIGH] `chats`: `support` subscription omits `participantIds` filter, and `getOrCreateBranchChannel` / `getOrCreateDirectDm` / `sendMessage` fallback violate `chats` rules (`SCOPE MISMATCH` / `FIELD MISMATCH` / `DENIED-BUT-USED`)
- **App file:line:** `partner:src/services/chatService.ts:94-97` (`subscribeToThreads`), `194-203` (`sendMessage` missing-thread fallback `setDoc`), `237-259` (`getOrCreateBranchChannel`), `276-291` (`getOrCreateDirectDm`)
- **Rule match line:** `firestore.rules:1433-1458` (`read`: `isBrandOwner() || uid in resource.data.participantIds`; `create`: `uid in request.resource.data.participantIds`; `update`: `isBrandOwner() || (uid in res.participantIds && affectedKeys().hasOnly(['lastMessageText','lastMessageSender','lastMessageAt','updatedAt']))`)
- **Affected role:** `support` (unfiltered `chats` list read denied); `branch_owner` & `regional_manager` (`getOrCreateBranchChannel`/`getOrCreateDirectDm` `setDoc(..., { merge: true })` overwrites `createdAt`/metadata keys forbidden by `hasOnly` on existing channels or fails membership); all roles on `sendMessage` fallback `setDoc` missing `participantIds`
- **Fail-closed vs leak:** Fail-closed (`permission-denied`).
- **User impact:** Support operators get "Rooms could not be refreshed" on `/chat`; non-brand operators opening an existing channel fail the merge write silently (`useChats.ts:576, 588`), and a `branch_owner` omitted from `participantIds` cannot read/send messages in that room.

### 6. [HIGH] `users`: `support` and `regional_manager` denied team roster reads on `/users` (and `regional_manager` on `/admin` customer insights) (`DENIED-BUT-USED`)
- **App file:line:** `partner:src/hooks/useUsers.ts:295-308`; `partner:src/pages/UsersPage.tsx:28-34`; `partner:src/App.tsx:250-258`; `partner:src/admin/dashboard/services/dashboardService.ts:378`
- **Rule match line:** `firestore.rules:555-556` (`allow read: if isUser(userId) || isAdmin();` — `brand_owner`/`developer` only)
- **Affected role:** `support`, `regional_manager`
- **Fail-closed vs leak:** Fail-closed (`permission-denied`, caught by `useUsers.ts:306` returning `null` -> `[]` in prod / demo fixtures in DEV; `dashboardService.ts:384` returns `[]`).
- **User impact:** Support and Regional Managers permitted to open `/users` always see an empty team roster in production (or synthetic `[DEMO]` staff in DEV builds) and `0` customer insight counts on `/admin`.

### 7. [HIGH] `branches` (& `branch_secrets`): `support` offered "Add New Branch" on `/branches` and `regional_manager` can submit `branches` updates on `/settings` (`DENIED-BUT-USED`)
- **App file:line:** `partner:src/pages/BranchesPage.tsx:100-101, 257-268` -> `partner:src/hooks/useBranches.ts:200, 250`; `partner:src/pages/SettingsPage.tsx:31, 46` + `partner:src/features/settings/components/StoreOperatingToggle.tsx:62, 92, 158` -> `partner:src/hooks/useBranches.ts:438, 466`
- **Rule match line:** `firestore.rules:696-729` (`create`: `isBrandOwner()`; `update`: `isBrandOwner() || ownsBranch(branchId)` — excludes `support` and `regional_manager`), `firestore.rules:737-739` (`branch_secrets`: `isBrandOwner()`)
- **Affected role:** `support` (create branch), `regional_manager` (update branch prep time / busy status when `admins/{uid}.branchIds` is populated)
- **Fail-closed vs leak:** Fail-closed (`permission-denied`).
- **User impact:** Support agents clicking "Add New Branch" complete the modal only to fail on submit; Regional Managers assigned to branches see editable surge/prep-time controls on `/settings` whose saves fail and revert.

### 8. [MEDIUM] `app_settings`: `regional_manager` allowed to edit and save `/admin/settings` against brand-only write rule (`DENIED-BUT-USED`)
- **App file:line:** `partner:src/admin/pages/AdminSettingsPage.tsx:118-122`; `partner:src/admin/hooks/useAdmin.tsx:30`; `partner:src/core/auth/adminPortalRoles.ts:18-22`
- **Rule match line:** `firestore.rules:1553-1556` (`allow read: if true; allow write: if isBrandOwner();`)
- **Affected role:** `regional_manager`
- **Fail-closed vs leak:** Fail-closed (`permission-denied`).
- **User impact:** Regional Managers can load and edit the Global Store Configurations form on `/admin/settings`, but every save fails with "Settings were NOT saved."

### 9. [MEDIUM] `admin_audit_logs`: `regional_manager` denied reads on `/admin/developer` (`DENIED-BUT-USED`)
- **App file:line:** `partner:src/admin/pages/AdminDeveloperPage.tsx:40-42`; `partner:src/pages/admin/AdminRoutes.tsx:395`; `partner:src/core/auth/adminPortalRoles.ts:18-22`
- **Rule match line:** `firestore.rules:1746-1749` (`allow read: if isBrandOwner();`)
- **Affected role:** `regional_manager`
- **Fail-closed vs leak:** Fail-closed (`permission-denied`, sets `source = "unavailable"` at `AdminDeveloperPage.tsx:70`).
- **User impact:** Regional Managers accessing `/admin/developer` always see an unavailable audit-log view.

### 10. [MEDIUM] `petpooja_sync_logs` & `petpooja_webhook_logs`: `regional_manager` denied reads on `/admin/petpooja/logs|webhooks` (`DENIED-BUT-USED`)
- **App file:line:** `partner:src/core/integrations/petpooja/httpGateway.ts:628-630, 664-666, 695-697` via `partner:src/admin/pages/petpooja/PetpoojaLogsPage.tsx:49` & `PetpoojaWebhooksPage.tsx:39` (also uncalled `core:src/core/integrations/petpooja/httpGateway.ts:244-314` queries `orderBy("timestamp")` instead of `createdAt`)
- **Rule match line:** `firestore.rules:1096-1104` (`allow read: if isAdmin();` — `brand_owner`/`developer` only)
- **Affected role:** `regional_manager` (when `VITE_PETPOOJA_ENABLED=true`)
- **Fail-closed vs leak:** Fail-closed (`permission-denied`; `PetpoojaWebhooksPage.tsx:39, 51` omits `onError` and catches async errors silently, rendering a blank webhook table).
- **User impact:** With Petpooja gateway enabled, Regional Managers see query failures on Sync Logs and a misleadingly empty Webhook Monitor.

### 11. [MEDIUM] `admins/{uid}/sessions`: Deprecated `adminAuthService` attempts client writes blocked by `if false` (`DENIED-BUT-USED`)
- **App file:line:** `partner:src/admin/services/adminAuthService.ts:92-103, 130-131` (deprecated `useAdminAuthStore`, unrouted in `App.tsx`); `partner:src/admin/pages/AdminProfilePage.tsx:37-63`
- **Rule match line:** `firestore.rules:1535-1538` (`allow read: if isUser(uid) || isBrandOwner(); allow create, update, delete: if false;`)
- **Affected role:** `brand_owner`, `developer`, `regional_manager`
- **Fail-closed vs leak:** Fail-closed (`permission-denied`, caught/warned at `adminAuthService.ts:104-106, 132-134`).
- **User impact:** Client session creation/deactivation writes always fail if invoked; `AdminProfilePage` Active Sessions tab stays permanently at `0` because rules deny client writes and no server endpoint writes sessions.

### 12. [MEDIUM] `franchise_inquiries`: Unwired `useFranchiseLeads.createLead` omits required `customerId` (`FIELD MISMATCH`)
- **App file:line:** `partner:src/hooks/useFranchiseLeads.ts:164-175` (currently has zero UI callers; active UI uses `updateLeadStatus` & `useFranchiseLeads` gated to brand roles in `BranchesPage.tsx:106`)
- **Rule match line:** `firestore.rules:1643-1652` (`allow create: if isAuthenticated() && request.resource.data.customerId == request.auth.uid && request.resource.data.keys().hasOnly(franchiseLeadApplicantKeys()) && (!('status' in request.resource.data) || request.resource.data.status == 'new');`)
- **Affected role:** Any authenticated caller if wired
- **Fail-closed vs leak:** Fail-closed (`permission-denied`).
- **User impact:** Dormant today; any UI wired to `createLead` without stamping `customerId: user.uid` and enforcing `status: 'new'` would fail 100% of writes.

### 13. [LOW] Public Catalog & Storefront (`stores`, `banners`, `categories`, `combos`, `offers`, `recommendations`, `menu_items`, `menu/{branchId}/*`, `petpooja_*`, `branch_announcements` read): Dead client grants (`ALLOWED-BUT-UNUSED`)
- **App file:line:** No active client write calls in `core/src` or `partner/src` for any of these collections (only DEV-only seed batch in `partner:src/services/petpoojaSync.ts:910, 925`, which fails `menuItemMaskedKeys` for branch roles; `menu_items`, `menu/{branchId}/*`, `petpooja_categories|products|offers`, and `branch_announcements` reads also have zero client readers)
- **Rule match line:** `firestore.rules:815-897`, `1081-1094`, `1189`
- **Affected role:** `brand_owner`, `developer` (and `branch_owner`/`branch_staff` on `menu/{branchId}/*`; public on reads)
- **Fail-closed vs leak:** Excess/dead write & read surface (no customer/partner caller needs direct writes here; combos write to `products`, stores write to `admin_stores`/`branches`).
- **User impact:** None in normal flows; increases client-token blast radius and schema drift (`combos` vs `products`).

### 14. [LOW] Legacy / Server-Migrated Collections (`customers/*/addresses`, `users/*/orders`, `notifications`, `franchise_leads`, `orders` partner update, `support_tickets`/`tickets` create+update, `admins` write, `customers` create+update): Unused client grants (`ALLOWED-BUT-UNUSED`)
- **App file:line:** Zero client callers in `core/src` or `partner/src` (customer addresses use `users/{uid}/addresses`; notifications use `users/{uid}/notifications`; franchise uses `franchise_inquiries`; order status bumps, ticket creation/updates, and admin role mutations use Cloud Functions HTTP APIs; `loyaltyStore.ts:86` `customers` read is uncalled)
- **Rule match line:** `firestore.rules:518-527`, `595-598`, `634-653`, `1276-1295`, `1308-1323`, `1525-1528`, `1543-1551`, `1631-1640`
- **Affected role:** `customer`, `branch_owner`, `branch_staff`, `brand_owner`, `developer`
- **Fail-closed vs leak:** Excess/dead client surface (notably `admins/{uid}` `allow write: if isBrandOwner()` lacks any field mask and bypasses `POST /auth/assignRole` custom-claim sync and audit logging).
- **User impact:** None in normal flows; unmasked `admins/{uid}` write grant weakens server-side audit/claim invariants for compromised brand tokens.

### 15. [LOW] Brand-Only Audit & Settlement Ledgers (`payments`, `payment_audits`, `paymentAudits`, `unmatched_porter_events`, `route_transfer_events`, `branch_settlements`, `settlement_versions`, `coupon_issues`, `settlement_capture_issues|resolutions`, `broadcasts`): Unused client read grants (`ALLOWED-BUT-UNUSED`)
- **App file:line:** Zero direct Firestore reads in `core/src` or `partner/src` (settlements use HTTP API; payment UIs read `orders`, `refunds`, `payment_discrepancies`)
- **Rule match line:** `firestore.rules:1332-1340`, `1364-1373`, `1409-1412`, `1668-1679`, `1717-1732`, `1754-1757`
- **Affected role:** `brand_owner`, `developer`
- **Fail-closed vs leak:** Dead read grant (gated to `isBrandOwner()` only; zero leak to branch/support/regional/customer roles).
- **User impact:** None in normal operation; confirms zero client access to all strict `allow read, write: if false` server-only collections (`order_ratings`, `rate_limits`, `device_tokens`, `users/*/device_prefs`, `notification_quarantine`, `notification_dispatch`, `dispatch_*`, `unmatched_dispatch_events`, `payment_refund_requests`, `unmatched_petpooja_stock`, `pos_webhook_audits`, `petpooja_store_status_events`, `settlement_payments`, `settlement_capture_regeneration`, `settlement_corrections`, `coupons`, `coupon_*`).
