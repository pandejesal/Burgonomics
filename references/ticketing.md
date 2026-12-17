# BURGONOMICS — Unified Support Ticketing & 3-Tier Escalator (Layer 3 Constraint)

> **Reference Specification**: Customer ticket submission, branch-tier resolution, the upward-only 3-tier escalation ladder (branch → brand support → developer team), tier inactivity reminders, and developer diagnostics. Field and tier names below match `functions/src/modules/tickets/tickets.service.ts` and `ticketReminder.scheduler.ts`.

---

## 1. Ticket Creation & Auto-Assignment
- Customer raises a ticket from the live order tracker or profile screen, with category `wrong_item`, `late_delivery`, `food_quality`, `payment_issue`, `app_bug`, or `general_inquiry`.
- Ticket document created in `support_tickets/{ticketId}` with `status: 'open'` and auto-assigned to the branch tier (`assignedTo.tier = 'branch'`). `payment_issue` and `wrong_item` default to `priority: 'high'` when the client sends none.
- Attachments are accepted only as https URLs inside this deployment's bucket under `support-evidence/{customerId}/`.
- A born-urgent ticket (`priority: 'urgent'`) pages branch staff immediately; ordinary tickets are paged by the tier inactivity scheduler (section 3), not at creation.

---

## 2. 3-Tier Escalator Workflow

```mermaid
flowchart LR
    A["Customer Issues Ticket"] --> B["Tier 1: branch"]
    B -->|Resolve: Refund / Coupon / Note| C["Ticket Resolved"]
    B -->|Escalate: Policy / Business| D["Tier 2: brand_support"]
    B -->|Escalate: API / Gateway Bug| E["Tier 3: developer_team"]
    D -->|Escalate| E
    D --> C
    E --> C
```

The ladder is **upward-only** (`branch` → `brand_support` → `developer_team`); `escalateTicket` refuses a demotion or an unknown tier with a typed 409 and records the transition as a stable `escalated_to_<tier>` timeline event.

1. **Tier 1 (`branch`)**: branch staff resolve with a full/partial refund, a coupon, or a plain resolution note. Staff replies move the ticket to `in_progress`; resolving moves it to `resolved`. Terminal status and the money-resolution map are server-owned.
2. **Tier 2 (`brand_support`)**: brand support / brand-owner roles handle multi-outlet disputes, goodwill vouchers, and staff-conduct issues.
3. **Tier 3 (`developer_team`)**: receives the diagnostics captured on the ticket and the developer alert for critical payment/POS bugs.

### Client-write boundary
- Terminal status and money-action resolution maps are server-owned. Client staff cannot
  reopen, rewrite the resolution, or reassign a `resolved`/`closed` ticket, in either
  `support_tickets` or legacy `tickets`.
- The existing reply fallback may update only `timeline` and `updatedAt` on terminal
  tickets. This is a field allowlist, not an append-only history guarantee.
- Stored money-audit maps cannot be replaced by client resolution strings, even on an
  inconsistent nonterminal document. Unknown keys (including `resolutionClaim`) remain
  denied; a lease must not be described as shipped without a committed implementation.

---

## 3. Tier Inactivity Reminder Cron
- Cloud Scheduler executes `ticketInactivityReminder` (`*/15 * * * *`, Asia/Kolkata) every 15 minutes.
- The inactivity clock runs per tier: 60 minutes at `branch`, then +120 minutes at `brand_support`, then +240 minutes at `developer_team` (final tier). A ticket still `open` / `in_progress` / `escalated` past its tier window is moved one tier up and the new tier is paged; the branch reminder and the escalation alert are recorded on the ticket (`branchReminderSent`, `pendingEscalationAlertId` / `escalationAlertSentEventId`).
