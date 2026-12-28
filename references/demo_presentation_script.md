# BURGONOMICS — Executive Demo Script (Slide-by-Slide) (Layer 3 Reference)

> **For office walkthrough and executive presentations.** Companion to `BURGONOMICS_Executive_Demo_Presentation.pptx`.

---

## 📱 Device Setup (Before Walkthrough)

- [ ] Phone connected, debug USB on
- [ ] App launched, on `Home` screen
- [ ] Demo user logged in (any available demo account; no seeded `demo_user_001` ships in this repo)
- [ ] Active store: `Burgonomics Mansi Circle` (or current GPS nearest)
- [ ] Dark/Light toggle tested (Settings → Theme)

---

## 🎬 Slide-by-Slide Walkthrough

### Slide 1 — Title
**Action:** Show title, hand phone to reviewer  
**Talk:** "BURGONOMICS — 100% Pure Veg, 16 outlets, zero aggregator cut."

---

### Slide 2 — Executive Summary
**Action:** Tap through 4 value props verbally; no screen taps needed.  
**Key lines:**
- "Zero aggregator cut — save 15-30% per order"
- "Direct customer loyalty — we own the phone number, order history"
- "16 outlets unified — Ahmedabad, Surat, expanding"
- "Instant KOT via Petpooja — zero manual entry"

---

### Slide 3 — Product Highlights (Tap Through App)

| Feature | Tap Path | What to Show |
|---|---|---|
| **Intelligent Store Discovery** | Home → top location | GPS auto-detect, distance km, ETA |
| **Dynamic Rich Menu (63 items)** | Home → Explore Menu grid | 3-col cards, veg dots, item counts |
| **1-Tap Quick Add** | Home → BestSellers | Outlined green ADD button, haptic feedback, mini-cart slide-up |
| **Fulfillment Mode Switcher** | Home → Header | Toggle Delivery / Takeaway / Dine-In |
| **Animated Order Tracker** | Orders → Track Order | Preparation animation, ETA countdown, real order reference (`orderNumber`/`shortCode`); the only 4-digit secret is the delivery handover OTP (delivery only) |
| **Brand Trust Section** | Home → scroll down | Pure Veg guarantee, franchise enquiry |

---

### Slide 4 — Technical Architecture
**Talk:** "Clean monorepo structure, single Firestore database, Firebase Functions v2 in `asia-south1`."
- Dual mobile apps: Customer (`burgonomics-foundation-core`) and Partner POS (`burgonomics-partner`)
- Direct integration bridges: Petpooja POS (hourly sync & instant 86ing), multi-provider dispatch (Borzo/Shadowfax adapters - Borzo has a configured production profile and a read-only production quote verified 2026-12-21, with live booking/callback use pending wallet funding and the full rollout; Shadowfax is contract-gated and stays out of the fan-out until `SHADOWFAX_CONTRACT_VERIFIED=true`, `SHADOWFAX_HMAC_CONFIRMED=true` and a production webhook secret; restaurant in-house riders via `POST /orders/manualDispatch` [`deliveryStatus: "dispatched"`, `dispatchType: "manual_branch_terminal"`, not customer pickup]; Porter retired behind `PORTER_ENABLED="true"` with no history-only mode), central Razorpay collections with 5% + GST commission and month-end franchise statements (Route splits retired 2026-11-30).

---

### Slide 5 — Design System (Strict 60-30-10)
**Action:** Flip Light/Dark theme live in front of audience.
- Light Mode: `#FFFFFF` Canvas (60%), `#0E4825` Forest Green (30%), `#C2410C` Vibrant Orange accent (10%) — the `--accent` CTA fill token.
- Dark Mode: `#000000` Canvas (60%), `#0E4825` Forest Green (30%), `#4ADE80` High-Contrast Text, `#C2410C` accent (10%) — same `--accent`; `#CC5200` survives only as the dark `--ring` / gradient stop, and `#FF6600` is graphics-only, never text (`_config/design_system.md`).

---

### Slide 6 — Quality & Verification
**Talk:** "Package gates run typecheck, unit tests, and staging mobile builds with boot budgets; production mobile builds require live owner credentials and are not run per commit."
