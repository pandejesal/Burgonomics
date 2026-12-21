# BURGONOMICS — Production-Ready UI/UX Specification (Layer 3 Reference)

> **La Pino'z-Inspired QSR Mobile App Experience (Delivery • Takeaway • Dine-In)**  
> **Version:** 2.0 (Production Release)  
> **Methodology:** Interpretable Context Methodology (ICM — arXiv:2603.16021v2)  
> **Authoritative Backend Alignment:** `references/backend_upgrade_spec.md`, `references/order_flow.md`  
> **Design System Constraints:** Strict 60-30-10 Palette (`_config/design_system.md`), WCAG 2.2 AA Accessibility  

> **Launch precedence, 28–29 October 2026:** the approved requirements and
> [design-system override](../_config/design_system.md)
> replace conflicting historical examples below: white/light and black/dark,
> self-hosted Inter, green primary with sparse orange, one System/Light/Dark
> preference, four image-flipping Home shortcuts, continuous full Menu, empty-Cart
> reorder and one order-level Cart cooking note. Typography roles are the shipped
> ones: **Inter** (`--font-sans`) for body, labels, buttons, prices and metadata;
> **Montserrat 700** (`--font-display`) for every heading role;
> **MonstroSolid** (`--font-brand`) for the BURGONOMICS wordmark only
> (`.type-brand-heading` / `.brand-wordmark`), never for headings, body, prices,
> buttons or instructions.
> Green may be used as a section **field** (awards panel) with white
> text at ≥ 8:1, while the app canvas stays white/black. Preserve legitimate current
> customization/ordering flows; do not remove them merely because an older
> example says “no modifiers”. Historical “production release” wording and token
> tables are not current build, installed-app or launch-acceptance evidence.

---

## 1. 🎯 Executive Overview & Product Vision

Burgonomics is a 100% Pure Vegetarian QSR (Quick Service Restaurant) mobile application inspired by the clean, high-conversion, food-first interface of **La Pino'z Pizza**, adapted into Burgonomics' signature **Forest Green & Vibrant Orange** visual identity.

The application serves three distinct fulfillment modes:
1. **🛵 Delivery**: Real-time address validation, nearest outlet auto-routing, dynamic server courier quote with free delivery at a gross food subtotal of Rs.300 or more, multi-provider dispatch router (Borzo/Shadowfax adapters - Borzo has a configured production profile and a read-only production quote verified 2026-12-21, with live booking/callback use pending wallet funding and the full rollout; Shadowfax is contract-gated and stays out of the fan-out until `SHADOWFAX_CONTRACT_VERIFIED=true`, `SHADOWFAX_HMAC_CONFIRMED=true` and a production webhook secret; restaurant in-house riders via `POST /orders/manualDispatch` only where a branch actually has them; Porter retired, dormant behind `PORTER_ENABLED="true"`), live driver status tracking once the courier callback is registered.
2. **🛍️ Takeaway**: Store pickup with dynamic counter ETA, outlet directions, the real order reference (`orderNumber` / `shortCode`) for counter collection, and ready-for-pickup notifications. The old 4-digit pickup security PIN is **retired** — no pickup PIN is generated or displayed; the only 4-digit secret is the **delivery** handover OTP (delivery orders only).
3. **🍽️ Dine-In**: Frictionless in-store ordering with zero table selection complexity, routing orders directly to the store POS/KOT with an in-store order token.

### 🔒 Core Architectural & Backend Principles
- **Modifier Customization Is Product-Declared**: Pre-configured burgers, sides and beverages add in one tap ("ADD +"). When a product declares modifier groups, that tap opens the product customizer (`ProductCustomizerModal` + `ModifierGroupSelector`) instead of adding silently. Combos and special promotional bundles originate directly from **Petpooja POS** or are created via the **Burgonomics Partner app** (Branch Owner = branch-specific; Brand Owner/Support/Dev = brand-wide).
- **Single Source of Truth**: Single Firestore database (`orders`, `branches`, `products`, `users`, `support_tickets`, `coupons`).
- **Petpooja POS Bridge**: Hourly menu sync, authoritative MRP at checkout, order push upon verified payment.
- **FCM Push Notifications**: Customer order updates go to the signed-in user's registered device tokens (multicast); staff POS alerts use the server-published branch topics `branch_<id>_orders` / `branch_<id>_tickets` (see `push_notifications.md`).
- **Strict 60-30-10 Rule**: 60% canvas background, 30% Forest Green surfaces/brand headers, 10% Vibrant Orange accent CTAs. Zero raw hex or un-tokenized Tailwind color classes.

---

## 2. 🎨 Design System & Visual Tokens

### 2.1 Color Tokens (Strict 60-30-10 Invariant)

> Source of truth: `burgonomics-foundation-core/src/styles.css` (verified 2026-10-14, B01 semantic-token polish). Contrast ratios are WCAG 2.2 relative-luminance values against their stated partner color. **The orange accent is role-split**: a saturated fill value (white label, AA ≥ 4.5:1) and a lighter text value (on-surface orange text, AA). There is no single orange that serves both roles (fill needs L ≤ 0.1833, dark-on-orange text needs L ≥ 0.1887 — an empty window). Decorative Vibrant Orange `#FF6600` remains the brand identity hue for graphics only and is **never** a text color (2.94:1 vs white).

```css
/* Light Mode (:root) */
:root {
  --background: #F5F5F5;         /* 60% Canvas — clean light grey */
  --surface: #FFFFFF;            /* Cards, modals, sheets */
  --surface-elevated: #FFFFFF;   /* Dropdowns, tooltips, popovers */
  --bg-secondary: #F0F3F1;       /* Secondary card background / input fill */

  --primary: #0E4825;            /* 30% Brand — Forest Green */
  --primary-hover: #0A371C;
  --primary-foreground: #FFFFFF; /* Crisp white text on green */
  --primary-text: #0E4825;       /* Green text on light surface (10.09:1 vs white) */

  --accent: #C2410C;             /* 10% Accent — CTA fill; white label 5.18:1 (AA) */
  --accent-hover: #9A3412;       /* Darker hover; white label 7.31:1 */
  --accent-foreground: #FFFFFF;  /* White text on accent */
  --accent-text: #C2410C;        /* Orange text on light surfaces (4.64–5.18:1) */

  --text-primary: #16281D;       /* High-contrast charcoal text */
  --text-secondary: #586B60;     /* Muted sage secondary text */
  --border: #E5EDE7;             /* Subtle dividers and card borders */
  --divider: #E5EDE7;
  --ring: #C2410C;               /* Focus ring (4.64–5.18:1 non-text on light) */

  --success: #16A34A;            /* 100% Pure Veg badge / status */
  --warning: #F59E0B;            /* Warnings (no price-lock timer UI) */
  --error: #DC2626;              /* Critical errors / cancellations */
}

/* Dark Mode (.dark) */
.dark {
  --background: #0A0A0A;         /* 60% Canvas — Deep black */
  --surface: #1A1A1A;            /* Dark cards and containers */
  --surface-elevated: #222222;   /* Elevated sheets / modals */
  --bg-secondary: #141414;       /* Dark input fill */

  --primary: #0E4825;            /* 30% Brand Forest Green anchor */
  --primary-hover: #145830;
  --primary-foreground: #FFFFFF;
  --primary-text: #4ADE80;       /* WCAG AAA Emerald text on dark surface */

  --accent: #C2410C;             /* CTA fill; white label 5.18:1 (was #CC5200, 4.40:1 — sub-AA) */
  --accent-hover: #B34700;       /* White label 5.50:1 */
  --accent-foreground: #FFFFFF;
  --accent-text: #FF802B;        /* Orange text on dark surfaces (6.34–7.90:1) */

  --text-primary: #F3F5F4;       /* High-contrast near-white text */
  --text-secondary: #A0A0A0;     /* Muted grey secondary text */
  --border: #262626;
  --divider: #262626;
  --ring: #CC5200;               /* Focus ring (3.62–4.50:1 non-text; orange identity kept) */

  --success: #22C55E;
  --warning: #FBBF24;
  --error: #EF4444;
}

/* Decorative / identity orange (graphics & gradients only — never text):
   #FF6600 (2.94:1 vs white), gradient stops #CC5200 / #B34700 / #9A3412 */
```

Focus visibility is un-gated: `*:focus-visible` renders a 2px outline + 2px offset on every input modality (no `hover:hover and pointer:fine` gate). Reduced-motion is bounded, not eliminated (120ms, 1 iteration).

### 2.2 Typography Hierarchy

> Source of truth: `burgonomics-foundation-core/src/styles.css` `.type-*` utilities. Heading roles use **Montserrat 700** (`--font-display`); body, labels, buttons, prices and metadata use **Inter** (`--font-sans`); **MonstroSolid** (`--font-brand`) is the BURGONOMICS wordmark only (`.type-brand-heading` / `.brand-wordmark`).

| Class | Font Family | Size | Weight | Line Height | Usage |
|---|---|---|---|---|---|
| `.type-hero` | Montserrat | 40px | 700 | 1.1 | Hero promo titles |
| `.type-display` | Montserrat | 28px | 700 | 1.2 | Major page headlines |
| `.type-display-large` | Montserrat | 32px | 700 | 1.15 | Large page headlines |
| `.type-display-medium` | Montserrat | 24px | 700 | 1.3 | Medium page headlines |
| `.type-headline-large` | Montserrat | 22px | 700 | 1.35 | Section headers |
| `.type-headline-medium` | Montserrat | 20px | 700 | 1.4 | Card group headers |
| `.type-title-large` | Montserrat | 18px | 700 | 1.45 | Product & combo card titles |
| `.type-title` | Montserrat | 17px | 700 | 1.45 | Card titles |
| `.type-title-medium` | Montserrat | 16px | 700 | 1.5 | Category tab labels |
| `.type-subheading` | Montserrat | inherit | 700 | inherit | Bold subheads |
| `.type-body-large` | Inter | 17px | 400 | 1.6 | Lead text / descriptions |
| `.type-body` | Inter | 16px | 400 | 1.6 | Body text & card subtitles |
| `.type-body-medium` | Inter | 16px | 400 | 1.6 | Body text (medium) |
| `.type-body-sm` | Inter | 16px | 400 | 1.55 | Secondary body text |
| `.type-label-large` | Inter | 14px | 700 | 1.45 | Buttons & action pills |
| `.type-label-medium` | Inter | 14px | 700 | 1.45 | Small labels |
| `.type-caption` | Inter | 14px | 400 | 1.5 | ETA, badges, footnotes |
| `.type-caption-sm` | Inter | 14px | 400 | 1.5 | Compact footnotes |
| `.type-button` | Inter | 16px | 700 | 1.25 | Primary buttons |
| `.type-button-sm` | Inter | 14px | 700 | 1.3 | Small buttons |
| `.type-price` | Inter | inherit | 400 | inherit | Prices (tabular figures) |
| `.type-brand-heading` | MonstroSolid | inherit | 400 | inherit | The BURGONOMICS wordmark only |

---

## 3. 📱 Screen-by-Screen UX & UI Architecture

```
+-------------------------------------------------------------------------+
|                               APP FLOW                                  |
|                                                                         |
|  [ Home Screen ] ───► [ Menu & Combos ] ───► [ Cart Screen ]            |
|        │                     │                       │                  |
|        ├─ Mode Switcher      └─ 1-Tap Quick Add                        |
|        ├─ Hero Banners       (Sticky Cart Bar)       (Notes / Offers)   |
|        ├─ 3-Col Explore                              │                  |
|        ├─ Bestseller Rail                            ▼                  |
|        └─ Franchise/Awards                 [ 1-Page Checkout ]          |
|                                                      │                  |
|                                             (Razorpay / COD)            |
|                                                      ▼                  |
|                                            [ Live Order Tracker ]       |
+-------------------------------------------------------------------------+
```

---

### 3.1 🏠 Screen 1: Home Screen (`src/routes/home.tsx`)

#### A. La Pino'z Full-Bleed Brand Header (`LaPinozHeader.tsx`)
- **Visuals**: Rich Forest Green (`#0E4825`) header with curved bottom (`rounded-b-3xl`), safe-area inset support, and subtle elevation shadow.
- **Top Brand Row**:
  - Left: Burgonomics Burger Logo + "100% Pure Veg" gold badge.
  - Center: Outlet Location pill (e.g., `📍 Prahlad Nagar, Ahmedabad ▼`) with tap-to-change store drawer.
  - Right: Profile Avatar with notification badge.
- **Segmented Fulfillment Mode Switcher** (Embedded inside header):
  ```
  [ 🛵 Delivery ]  [ 🛍️ Takeaway ]  [ 🍽️ Dine-In ]
  ```
  - Active tab: Pure White pill with Forest Green bold text + smooth slide indicator.
  - Inactive tabs: Semi-transparent white text (`text-white/80`).
  - Switching behavior:
    - **Delivery**: Opens Address Selector Sheet if no active address is set. Displays ETA (e.g., `25-30 min`).
    - **Takeaway**: Opens Store Picker Sheet. Displays Pickup ETA (e.g., `Ready in 12 min`).
    - **Dine-In**: Auto-confirms current outlet with status chip (`🍽️ Dine-In at Outlet`).
- **Search Pill**:
  - Full-width white rounded search bar (`rounded-full bg-white px-4 py-2.5 shadow-md`).
  - Left: Green search magnifier icon.
  - Placeholder: `"Search delicious burgers, combos, wraps..."`.
  - Right: Pure veg filter indicator (No mic icon).

#### B. Hero Carousel & Promo Banners (`BannerCarousel.tsx`)
- **Slide 1 (Hero Promo)**: Dark green radial gradient card (`radial-gradient(120% 80% at 50% 0%, #1B5934 0%, #0E4825 100%)`), bold headline `"FLAT 50% OFF"`, transparent burger cutout image, and black coupon pill `"Use Code: BURG50"`.
- **Slides 2–4**: Curated combo deals, weekend specials, and student discounts with direct "Order Now" action links.

#### C. Explore Menu — 3-Column Visual Grid (`CategoryGrid.tsx`)
- High-converting 3-column card grid replacing old horizontal text rails.
- Each Card:
  - White surface (`bg-surface`), `rounded-2xl`, `p-3`, `shadow-low`.
  - Circular category food thumbnail (`64px x 64px`) with 2px Forest Green border ring.
  - Bold category name (e.g., `"Smash Burgers"`, `"Loaded Combos"`, `"Cheesy Sides"`, `"Thick Shakes"`, `"Wrap & Rolls"`).
  - Item count subtitle (e.g., `"14 items"`).
  - Tap navigates to `/menu` with that category auto-selected and scrolled into view.

#### D. Quick Reorder Rail (`QuickReorderRail.tsx`)
- Visible for authenticated returning users with past orders.
- 1-tap re-order button to re-add entire past basket to current cart in 1 click.

#### E. Bestsellers & Curated Combos Rails (`HorizontalRail.tsx` + `BestSellerCard.tsx`)
- Horizontal snap-scroll rail of top-selling items and pre-configured value combos.
- **Card Specifications**:
  - `w-[210px]`, `rounded-2xl`, `bg-surface`, `border border-border`, `shadow-low`, `overflow-hidden`.
  - Full-width food photo with `100% Pure Veg` green square-dot badge at top-left.
  - Title (1-line clamp, bold `type-title-large`).
  - Short appetizing description (1-line clamp).
  - Bottom row: Bold Price (`₹149`) on left, Outlined Green `"ADD +"` pill button on right.
  - Tapping `"ADD +"` instantly adds item to cart with haptic feedback, updates floating cart bar, and renders a `+ 1 -` quantity stepper.

#### F. Brand Trust & Franchise Banner (`FranchiseBanner.tsx` + `TrustSection.tsx`)
- **100% Pure Veg Promise**: only the checkable claims the shipped `TrustSection.tsx`
  renders — a dedicated pure veg kitchen, potato/paneer/veg patties, and fresh buns and
  vegetable toppings. Do not add a certification, sourcing or absolute
  cross-contamination guarantee: the owner's sign-off on that wording is still pending
  (OWNER_INFO_NEEDED D2).
- **Franchise Opportunity Banner**:
  - Forest green card: `"Own a Burgonomics Outlet — 16+ Outlets Across Gujarat & Growing"`.
  - Action button: White pill `"Enquire Now"` opening the in-app franchise inquiry modal.

---

### 3.2 🍔 Screen 2: Menu & Combos Screen (`src/routes/menu.index.tsx`)

- **Sticky Top Bar**: Outlet status, fulfillment mode badge, search trigger, and Veg filter toggle.
- **Sticky Horizontal Category Pills Bar** (`CategoryTabs.tsx`):
  - Categories: `All`, `🔥 Combos`, `🍔 Smash Burgers`, `🍟 Fries & Sides`, `🥤 Shakes & Drinks`, `🌯 Wraps`, `🍨 Desserts`.
  - Active pill: Solid Forest Green (`bg-primary text-white font-bold rounded-full shadow-sm`).
  - Inactive pill: Subdued surface pill with subtle border.
  - Smooth programmatic scroll-to-section on tab click.
  - The selected category must be centered in the horizontal rail, including the first and last categories (reserve end space). Scroll only the rail, never the page; manual rail dragging must not be reset by unrelated renders.
  - Horizontal product-list swipes select the adjacent category in either direction. Lock vertical gestures to native page scrolling, ignore cancelled/multi-touch gestures, and prevent a swipe from also activating a product or Add button. URL synchronization must not restore the old category during a selection update.
  - Address entry must expose a persistent Save action outside scrolling fields, with safe-area padding. Viewport-fixed address controls and dialogs must be portaled outside transformed route-transition ancestors; submission must still target the correct form and retain delivery-pin validation.
- **Product Card Layout (`MenuProductCard.tsx`)**:
  - Clean two-column card: Left side contains Veg badge, product title, item description, and price; Right side contains rounded food photo (`110px x 110px`) with `"ADD +"` button overlapping the bottom of the image.
  - Direct 1-tap add; the customizer opens only when the product declares modifier groups (items without groups are pre-configured Petpooja products and partner-created combos).

---

### 3.3 🛒 Sticky Mini-Cart Bar (`FloatingCartBar.tsx`)

- **Placement**: Fixed floating pill directly above the 4-tab bottom navigation bar on both Home and Menu screens.
- **Visibility**: Automatically slides up whenever `cart.itemCount > 0`.
- **Content**:
  - Left: Item count badge (`2 Items`) + Total Price (`₹388`) + `"Taxes extra"`.
  - Right: Forest green button with white text `"View Cart →"` with subtle pulse indicator.
  - Tap navigates directly to `/cart`.

---

### 3.4 🛍️ Screen 3: Full Cart Screen (`src/routes/cart.tsx`)

- **Fulfillment Banner**: Shows current mode (`🛵 Delivering to: Home (32, Silver Oak...)` / `🛍️ Takeaway from: Prahlad Nagar`) with a `"Change"` action link.
- **Price Lock**: no price-lock pill or countdown is displayed (owner trim; see `_config/design_system.md`). The underlying 10-minute price lock, totals and checkout protections still apply.
- **Cart Line Items Card**:
  - Product thumbnail, veg badge, item name, unit price.
  - Inline `[-] [Qty] [+]` stepper.
  - Item total with instant recalculation.
- **Special Cooking & Packaging Notes**:
  - Quick chips: `"Less Spicy"`, `"Extra Napkins"`, `"No Onion/Garlic"`, `"Contactless Delivery"`.
  - Freeform text input.
- **Complete Value Transparency Bill Breakdown**:
  - Item Total
  - 5% GST (CGST 2.5% + SGST 2.5%)
  - Restaurant Packaging Charge (server branch config; the documented default is ₹15 when Petpooja sends no value)
  - Delivery Fee (server courier quote; `FREE` at a gross food subtotal of Rs.300 or more; ₹0 for Takeaway/Dine-In)
  - Discounts / Promo applied
  - **Grand Total Payable**
- **Bottom Fixed CTA**: `"Proceed to Checkout (₹XXX) →"`

---

### 3.5 💳 Screen 4: Single-Page Production Checkout (`src/routes/checkout.tsx`)

Clean, structured, single-page accordion/card checkout flow:

```
+-------------------------------------------------------------+
| 1. Fulfillment & Address / Outlet Card                      |
|    - Delivery: Selected Address + Change Address link       |
|    - Takeaway: Store Address + Pickup ETA                   |
|    - Dine-In: Store Name + Dine-In Counter Service          |
+-------------------------------------------------------------+
| 2. Order Review & Cooking Notes                             |
|    - Compact item list (x2 Smash Burger, x1 Peri Peri Fries)|
|    - Active special notes                                   |
+-------------------------------------------------------------+
| 3. Coupons & Offers                                         |
|    - [ BURG50 ] [ Apply ]                                   |
+-------------------------------------------------------------+
| 4. Bill Summary                                             |
|    - Item Total: ₹380 | Coupon Discount: -₹50               |
|    - GST (5%): ₹16.50 on ₹330 food + ₹0.75 on ₹15 packing    |
|    - Packing: ₹15 | Delivery Fee: FREE                       |
|    - To Pay: ₹362.25                                         |
+-------------------------------------------------------------+
| 5. Payment Method Selector                                  |
|    - 🟢 Razorpay (UPI: GPay/PhonePe/Paytm, Cards, Netbank)  |
|    - ⚪ Pay at Counter (takeaway / dine-in only)             |
+-------------------------------------------------------------+
| [ PAY ₹362.25 SECURELY / PLACE ORDER ]  (Sticky Bottom Button) |
+-------------------------------------------------------------+
```

---

### 3.6 📍 Screen 5: Live Order Confirmation & Real-Time Tracking (`src/routes/orders.$orderId.track.tsx`)

- **Header**: Order ID (`#BURG-8921`) + Live Status Badge (`Cooking in Kitchen`).
- **Visual Animated Progress Stepper**:
  - Step 1: `Order Placed & Confirmed` (POS Acknowledged)
  - Step 2: `Grilling in Kitchen` (Animated burger flame illustration)
  - Step 3:
    - *For Delivery*: `Out for Delivery` (Rider name, phone icon, vehicle number — Borzo / Shadowfax / in-house rider; historical Porter wording)
    - *For Takeaway*: `Ready for Pickup at Counter` (prominent real order reference / short code — no pickup PIN; the only 4-digit secret is the delivery handover OTP)
    - *For Dine-In*: `Order Ready at Counter / Dine-In Table`
  - Step 4: `Delivered / Order Enjoyed`
- **Dynamic ETA Countdown**: Large prominent circular countdown timer (`14 Mins Remaining`).
- **Support & Actions**:
  - `📞 Call Restaurant` (Direct phone call to outlet manager).
  - `💬 Chat with Support` (Opens instant support ticket).
  - `🧾 View Detailed Receipt` (Expandable itemized tax invoice).

---

### 3.7 👤 Screen 6: Profile & Support (`src/routes/profile.index.tsx`)

- **Profile Card**: Customer Name, Phone.

> **Retirement note:** the Grill Coins loyalty pass (balance card, tiers, redemption) is retired (owner decision 2026-11-20). Coupons and offers are the only promotional surface and must not be rebuilt as points, coins or tiers.

- **Navigation Menu List**:
  - 📦 `My Orders & Reorder`
  - 📍 `Saved Addresses` (Home, Work, Other with GPS tag)
  - 🎟️ `My Coupons & Offers`
  - 🏢 `Franchise Enquiry` (Interactive lead submission)
  - 🎧 `Help & Support Tickets` (24h SLA ticket creation & status)
  - ⚙️ `App Settings & Dark Mode Toggle`
  - 🚪 `Logout`

---

## 4. 🧭 Bottom Tab Bar Navigation (`BottomTabBar.tsx`)

Fixed 4-tab bar (La Pino'z style):

```
+---------------------------------------------------------------+
|   [ 🏠 Home ]    [ 🍔 Menu ]    [ 🛍️ Cart (2) ]   [ 👤 Profile ] |
+---------------------------------------------------------------+
```
- Active tab: Forest Green icon & label + emerald active top indicator line.
- Inactive tabs: Muted charcoal/grey.
- Cart badge: Vibrant Orange counter pill (`bg-accent text-white`).

---

## 5. 🧪 Verification & Acceptance Quality Gates

Before any UI/UX milestone is marked complete, all of the following commands must execute cleanly with zero errors. Run them from the repository root; each package owns its command (there is no root `tsconfig.json`):

```bash
# 1. Type check (Partner app; the Customer app typechecks inside its own gate)
npm run typecheck --prefix burgonomics-partner

# 2. Unit & integration test suites
npm test --prefix burgonomics-foundation-core
npm test --prefix burgonomics-partner

# 3. Web build in STAGING mode (a production build is fail-closed and needs live release env)
npm run build:staging --prefix burgonomics-partner

# 4. Mobile Capacitor build (staging) + boot budget
npm run build:mobile:staging --prefix burgonomics-foundation-core
npm run test:budget:mobile --prefix burgonomics-foundation-core
```
