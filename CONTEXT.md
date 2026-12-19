# BURGONOMICS — Layer 1: Workspace Task Router

> **Interpretable Context Methodology (ICM) — Layer 1 Task Router**  
> Read this file to determine which Stage Contract to execute and which Layer 3 references apply.  
> **Master Directives**:
> - 📱 **UI/UX Standard**: [ui_ux_spec.md](references/ui_ux_spec.md) (La Pino'z-inspired 3-way fulfillment, 60-30-10 palette, 1-tap quick-add).
> - ⚡ **Backend Standard**: [backend_upgrade_spec.md](references/backend_upgrade_spec.md) (Firebase Cloud Functions v2, Razorpay payments, month-end branch settlement statements, Petpooja POS bridge, Borzo/Shadowfax/in-house dispatch, 3-tier ticketing escalator).

---

## 1. Stage Routing Matrix

Identify your current goal and open the designated Stage Contract:

| # | Stage Directory | Focus Area | Stage Contract | Key Layer 3 References & Authoritative Specs |
|---|---|---|---|---|
| **01** | `stages/01_project_setup/` | Tooling, monorepo configs, functions package, Capacitor | [01 CONTEXT.md](stages/01_project_setup/CONTEXT.md) | `_config/architecture_overview.md`, `_config/deployment_strategy.md` |
| **02** | `stages/02_firebase_firestore/` | Collections, security rules, indexes, client SDK | [02 CONTEXT.md](stages/02_firebase_firestore/CONTEXT.md) | `references/firestore_schema.md`, `references/rbac.md` |
| **03** | `stages/03_auth_roles/` | Phone/Email Auth, RBAC custom claims, guest policy | [03 CONTEXT.md](stages/03_auth_roles/CONTEXT.md) | `references/rbac.md`, `_config/coding_standards.md` |
| **04** | `stages/04_dashboard/` | Executive stats, branch performance, live KOT cards | [04 CONTEXT.md](stages/04_dashboard/CONTEXT.md) | `_config/design_system.md`, `references/push_notifications.md` |
| **05** | `stages/05_orders/` | Order creation, 3-way fulfillment, Petpooja KOT, Borzo/Shadowfax/in-house dispatch | [05 CONTEXT.md](stages/05_orders/CONTEXT.md) | `references/order_flow.md`, `references/petpooja_pos.md`, `references/delivery_routing.md` (`references/delivery_porter.md` is the retired-Porter history) |
| **06** | `stages/06_customers/` | Customer CRM, order history (loyalty programme is retired) | [06 CONTEXT.md](stages/06_customers/CONTEXT.md) | `references/firestore_schema.md` |
| **07** | `stages/07_tickets/` | Unified ticketing, 3-tier escalator, 60m reminder cron | [07 CONTEXT.md](stages/07_tickets/CONTEXT.md) | `references/ticketing.md`, `references/rbac.md` |
| **08** | `stages/08_menu/` | Menu categories, pre-made items/combos, Petpooja sync | [08 CONTEXT.md](stages/08_menu/CONTEXT.md) | `references/petpooja_pos.md`, `_config/design_system.md` |
| **09** | `stages/09_analytics/` | Sales reports, peak hours, month-end settlement statements | [09 CONTEXT.md](stages/09_analytics/CONTEXT.md) | `_config/design_system.md`, `references/firestore_schema.md` |
| **10** | `stages/10_branches/` | Dynamic branches, month-end franchise settlement, franchise leads | [10 CONTEXT.md](stages/10_branches/CONTEXT.md) | `references/scaling_architecture.md`, `references/push_notifications.md` |
| **11** | `stages/11_users/` | Staff management, custom claims assignment, audit logs | [11 CONTEXT.md](stages/11_users/CONTEXT.md) | `references/rbac.md`, `_config/coding_standards.md` |
| **12** | `stages/12_settings_notifications/` | FCM push notifications, 1:1 DMs (chats/{pairId}) | [12 CONTEXT.md](stages/12_settings_notifications/CONTEXT.md) | `references/push_notifications.md`, `references/firestore_schema.md` |
| **13** | `stages/13_production_rehearsal/` | Dry-run gate verification, mobile artifact proof, staging readiness | [13 CONTEXT.md](stages/13_production_rehearsal/CONTEXT.md) | `PRODUCTION_HANDOFF.md`, `_config/deployment_strategy.md` |

---

## 2. Layer 3 Index (Factory Configuration & Domain Specs)

### Global Factory Rules (`_config/`)
- [project_context.md](_config/project_context.md) — Product background, 100% Pure Veg proposition, core stack.
- [design_system.md](_config/design_system.md) — Strict 60-30-10 palette tokens, typography, radii, and QSR components.
- [coding_standards.md](_config/coding_standards.md) — TypeScript strictness, Zod validation boundaries, WCAG 2.2 AA.
- [architecture_overview.md](_config/architecture_overview.md) — Two-app topology, Firebase backend, and service gateways.
- [agent_protocols.md](_config/agent_protocols.md) — Selective loading and the Edit-Source principle.
- [deployment_strategy.md](_config/deployment_strategy.md) — Capacitor mobile builds and Firebase deployment.

### Domain Reference Specifications (`references/`)
- [backend_upgrade_spec.md](references/backend_upgrade_spec.md) — Master backend specification & execution roadmap.
- [ui_ux_spec.md](references/ui_ux_spec.md) — Master production UI/UX specification & La Pino'z screens.
- [firestore_schema.md](references/firestore_schema.md) — Complete collection data model and TypeScript interfaces.
- [order_flow.md](references/order_flow.md) — Delivery, Takeaway, and Dine-In lifecycle states.
- [petpooja_pos.md](references/petpooja_pos.md) — Petpooja POS bridge, hourly sync, and instant 86ing.
- [delivery_porter.md](references/delivery_porter.md) - Retired Porter adapter history (Porter was retired 2026-10-22; the Razorpay Route/flat-fee settlement model it fed was retired later, on 2026-11-30. Live dispatch is Borzo/Shadowfax/in-house).
- [delivery_routing.md](references/delivery_routing.md) — Multi-provider dispatch routing (Borzo/Shadowfax/in-house, cheapest-serviceable-wins).
- [ticketing.md](references/ticketing.md) — 3-tier support ticket escalator and 60-min reminder.
- [push_notifications.md](references/push_notifications.md) — FCM subscription topics and loud audio alarms.
- [rbac.md](references/rbac.md) — Role hierarchy, custom claims, and security rule helpers.
- [scaling_architecture.md](references/scaling_architecture.md) — Multi-branch scaling and franchise lead pipeline.
- [image_storage.md](references/image_storage.md) — Cloud Storage WebP paths and food photography standards.
- [demo_presentation_script.md](references/demo_presentation_script.md) — Executive presentation & slide-by-slide demo walkthrough.
- [changelog.md](references/changelog.md) — Version history, SemVer releases, and sprint logs.
- [known_issues.md](references/known_issues.md) — Resolved defects, active roadmap, and operational status.
- [RELEASE_AND_INTEGRATION_GUIDE.md](RELEASE_AND_INTEGRATION_GUIDE.md) — Master guide for the Petpooja and dispatch adapter setup (Borzo proven on test host; Shadowfax contract-gated and out of the fan-out until SHADOWFAX_CONTRACT_VERIFIED=true; Porter/Route are retired) and store publication.

