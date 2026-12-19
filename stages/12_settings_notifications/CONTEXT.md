# Stage 12: Settings, FCM Notifications & Direct Messaging (DMs)

> **Layer 2 Stage Contract**: System settings, Firebase Cloud Messaging (FCM) push dispatch, Capacitor native push registration, and 1:1 Branch Manager ↔ Brand Owner Direct Messaging inbox.

---

## 1. Inputs
- **Layer 3 (Reference)**: `../../references/firestore_schema.md`
- **Layer 3 (Reference)**: `../../references/rbac.md`
- **Layer 3 (Reference)**: `../../references/push_notifications.md`
- **Layer 3 (Reference)**: `../../_config/design_system.md`
- **Authoritative Backend Spec**: `../../references/backend_upgrade_spec.md`
- **Layer 4 (Working)**: `../11_users/output/stage_summary.md`

---

## 2. Process
1. **Direct Messaging (1:1 DMs) System**:
   - Host 1:1 communication between Branch Managers and Brand Owners (Yash and Nehh).
   - Maximum 2 chat rooms per branch (`${branchId}_Yash` and `${branchId}_Nehh`).
   - Listen to `chats/{pairId}/messages` via Firestore `onSnapshot`.
   - Dispatch background FCM push to the recipient's registered device tokens on message send via `functions/src/modules/notifications/fcm.service.ts` (no chat topic is published).
   - Support optional reference chips for linking specific `orderId` or `ticketId`.
   - Lean invariant: Zero typing indicators, zero presence tracking, zero read receipts.
2. **Settings & Preferences**:
   - Theme toggle (Dark Mode / Light Mode with 60-30-10 palette).
   - Audible alert toggle for incoming orders.
   - FCM notification permissions toggle & Capacitor native push registration (`@capacitor/push-notifications`).

---

## 3. Outputs
- `burgonomics-partner/src/pages/ChatPage.tsx`
- `burgonomics-partner/src/hooks/useChats.ts`
- `burgonomics-partner/src/features/settings/components/AudioNotificationTester.tsx`
- `functions/src/modules/notifications/fcm.service.ts` (FCM dispatch)
- `output/stage_summary.md` -> Stage verification summary

---

## 4. Verify
Run the gate for every package you touched. The root has no `tsconfig.json` and no
build, so each package owns its commands: one command per line, never joined with
`&&` (PowerShell 5.1 cannot chain them) — stop on the first non-zero exit.
```bash
# Root: credential-free guard suites only
npm test
npm test --prefix shared
# Firebase Cloud Functions backend
npm test --prefix functions
npm run build --prefix functions
# Customer app (sibling checkout): local gate is the staging build + boot budget, not a production build
npm test --prefix burgonomics-foundation-core
npm run build:mobile:staging --prefix burgonomics-foundation-core
npm run test:budget:mobile --prefix burgonomics-foundation-core
# Partner app (sibling checkout): the full web-job gate + boot budget; native/release
# node tests and Python guards are listed in burgonomics-partner/AGENTS.md (run from that directory)
npm run typecheck --prefix burgonomics-partner
npm run typecheck:config --prefix burgonomics-partner
npm run typecheck:test-harness --prefix burgonomics-partner
npm run typecheck:new-tests --prefix burgonomics-partner
npm run lint --prefix burgonomics-partner
npm test --prefix burgonomics-partner
npm run build:staging --prefix burgonomics-partner
npm run check:budget --prefix burgonomics-partner
```
- Verify chat queries restrict access strictly to participants of `pairId`.
- Assert no external WebSocket or presence dependencies are introduced.
