# BURGONOMICS — Push Notifications & Audio Invariants (Layer 3 Constraint)

> **Reference Specification**: Firebase Cloud Messaging (FCM) topics, APNS / Android push tokens, and Partner POS looping audio alarms.

---

## 1. FCM Subscription Topics

Current server-published allowlist (`functions/src/modules/notifications/topics.ts`):

| Topic | Target Audience | Trigger Event |
|---|---|---|
| `branch_<id>_orders` | Branch Staff & Manager | New incoming order, Borzo/Shadowfax courier updates, cancellation/rebook alerts for that outlet |
| `branch_<id>_tickets` | Branch Staff & Manager | New support ticket or escalation for that outlet |
| `regional_managers` | Regional Managers | Regional fan-out for multi-branch oversight |
| `superadmins` | Brand Admins | Brand-wide escalation / admin fan-out |
| `tickets_escalated` | Brand / Support / Regional | Cross-branch ticket escalation |

Customer order-status and chat notifications are not topics: they are sent as direct multicast to the signed-in user's registered device tokens (`users/{uid}.fcmTokens` index, ownership re-checked against `device_tokens/{token}.userId` at send time). Historical topic names (`order_{orderId}`, `branch_{branchId}`, `brand`, `chat_{pairId}`, `upcoming_{branchId}`, `support_ticket_{ticketId}`) are no longer published and are rejected by the allowlist.

---

## 2. Partner POS Loud Audio Alarms
- When a new order arrives on `branch_<id>_orders`, the Partner native app uses the bundled looping high-urgency audio alarm (`res/raw/new_order.wav`, referenced without its extension as `res/raw/new_order`); the Partner web console synthesizes its looping chime via the Web Audio API (`burgonomics-partner/src/utils/kdsAudio.ts`) so autoplay unlock works without waiting on an audio asset fetch. Ticket topics use the default notification sound.
- Prevents missed orders during high-velocity lunch and dinner peak rushes.

---

## 3. In-App Notification Center
- Push notifications are mirrored into Firestore `users/{uid}/notifications/{id}`.
- Unread notification badges displayed in header profile avatar.

## 4. Recipient ownership at send time

- `users/{uid}.fcmTokens` is an index, not delivery authority. Logout cleanup can
  be best-effort or skip after a concurrent token rebind, leaving stale memberships.
- Recipient-bound multicast reads `device_tokens/{token}.userId` before each
  transport chunk (at most 500 tokens) and sends only matching owned tokens.
  Missing, ownerless, foreign or unreadable destinations are withheld, not reported
  as delivered and not pruned from another user's profile. Withheld noncritical
  customer messages can still use the recipient's in-app inbox fallback.
- Explicitly empty recipient IDs fail closed. Omitting a recipient retains the
  trusted server's generic multicast API; private customer sends must supply a UID.
- The ledger read and external FCM send are not atomic. This closes stale-list
  delivery after a completed rebind, not every possible account-switch timing
  window; client token lifecycle and real-device acceptance remain separate gates.
- Regression tests of this boundary must exercise the production send path with a
  mocked transport, not count the NODE_ENV=test/VITEST simulation as delivery proof.
