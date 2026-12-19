# Third-party integrations — mail review, drafts & finishable work (2026-12-10)

> **Dated snapshot (2026-12-10) — superseded where it conflicts with current evidence.**
> Current truth: both iOS privacy manifests exist (Customer 11 / Partner 8 declared types);
> the committed legal source carries zero `[TO BE SUPPLIED]` marks, but the LIVE legal pages
> still serve the pre-2026-12-19 stale build as of 2026-12-20 (a redeploy is pending owner
> `APPLE_TEAM_ID` + live Razorpay key/deploy credentials); production has 1 test
> phone number configured (2026-12-17), the mailbox item is operational (temporary
> `support@burgonomics.com`, owner decision 2026-12-16), and a named Grievance
> Officer/phone is NOT required (owner decision 2026-12-10). See
> `client-handover/STORE_SUBMISSION_CHECKLIST.md` §0 and `STORE_SUBMISSION_GUIDE.md` §2/§4.
> Lines below carrying `[superseded ...]` state the older asks.

Reference session: openCode `ses_dda52fb68ffe8q5bA4Z4vU1f7z` "Triple-verify release 20261128"
(brief: `prompts/TRIPLE-VERIFY-RELEASE-20261128.md`). That session was verification-only
(staging, no deploys, no secrets read). Its open code fixes are the current uncommitted
diff on `main` (see §3). Live integrations remain gated on vendor/owner inputs by design
(fail-closed in production code) — nothing below claims a live proof that does not exist.

Mail was read in Brave via the browse MCP, from the owner-controlled Google account (address held in the secure store, not reproduced here), 2026-12-10.
**Nothing was sent.** Five drafts were created in Gmail Drafts (see §2) for human review.
Note: two vendor emails contain passwords in their bodies (Petpooja sandbox invite,
Borzo confirmations). Values are deliberately **not reproduced** here.

## 1. What the mail actually says, per vendor

### Petpooja — active thread, ball partly in our court
Thread: `Fwd: Burgonomics [135148] Petpooja Online Ordering API Sandbox`
(Petpooja account manager `<petpooja account manager>`, onboarding team; sandbox outlet 5439 Burgonomics DEMO, mapping code `31z58ciw0h`).

- Sandbox: 5 order scenarios were submitted, corrected twice (payload structure,
  totals incl. tax, GST liability, add-on/variation/group IDs). Ajay confirmed the
  corrected delivery order appropriate on 13 Nov; sandbox approved, no resubmission
  needed (2 Dec). Menu push returned success `{"success":"1", ...}` (2 Dec).
- 23 Nov (Shivam): to proceed, provide production endpoints + base URLs, static
  server IP to whitelist, restaurant ID(s), merchant display name.
- 27 Nov + 2 Dec (us): endpoints are callbacks Petpooja calls on our base; gave
  staging (live) and planned production URLs; asked token header format + secure
  channel; said no verified production IP yet (true on 2 Dec); outlet IDs pending owner.
- 1 Dec (Shivam): **no HMAC** — vendor uses Client Headers / Client Authentication;
  send a static token and they will configure it; IP whitelisting mandatory; use Reply All.
- 2 Dec (Ajay): Bearer `<token>` for all outlets; this thread is the official channel,
  one-time link acceptable; one static IP covers all outlets, for calls from our
  server to their production server (`save_order`, `rider_information`,
  `update_order_status`); endpoints/display name received; **awaiting numeric
  production outlet IDs + static server IP**; their callbacks carry no event ID.
- 2 Dec (Malvi, +Mahima Sali): nudging again for the pending production details —
  the vendor team appears not to have registered our 27 Nov/2 Dec replies.

**Change since 2 Dec (from repo evidence):** static egress IP `34.180.60.7` is now
allocated + verified IN_USE (Cloud NAT `burgonomics-nat`, asia-south1;
`PRODUCTION_LAUNCH_INPUTS.md`). The numeric production restaurant IDs are still an
owner input — that is the one remaining Petpooja blocker besides the production deploy.

### Borzo — three outbound emails, zero replies
- `api.in@borzodelivery.com`: 1 Nov (production enablement ask; Rajkot/Ayodhya
  `invalid_region` on test), 7 Nov follow-up, 26 Nov prepaid-onboarding follow-up.
  No human reply in Gmail to any of them.
- Two automated "Confirm your email address" mails (2 Oct, 31 Oct) — account
  confirmation only (passwords present in those mails; not reproduced here).
- Code/test side is proven on the **test** host only (quote + book,
  `KEYS_REQUEST_FOR_BURGONOMICS.md`); production token, Callback Secret Key and
  callback registration are still outstanding.

### Shadowfax — auto-replies only, no human contact yet
- `hello@shadowfax.in` (+ `website.queries@shadowfax.in`): 1 Nov + 7 Nov emails,
  26 Nov follow-up. Replies are automated: a web-form acknowledgement and, on
  26 Nov, ticket **#VJSF-1005282** asking for business details + pincode/city.
- No token, no `client_code`, no callback contract, no coverage answer in mail.
  Code keeps Shadowfax **off** (`SHADOWFAX_CONTRACT_VERIFIED=false`) until a human
  contract check — deliberately, per `PRODUCTION_LAUNCH_INPUTS.md`.

### Razorpay — no mail at all
- Zero matches for `Razorpay` / `from:razorpay.com` in this Gmail. TEST mode is
  verified in staging (payment → order, `RELEASE_STATUS_2026-12-09.md`); LIVE keys
  and KYC are company-owned inputs. Razorpay Route / linked accounts are retired
  (owner decision 2026-11-30) and must not be requested.

### Porter — no mail; integration retired in code
- Zero matches. Per CEO timeline, Porter is dormant/retired unless re-armed.

### Others seen in passing
- Firebase: Blaze upgrade notice (1 Nov). reCAPTCHA welcome (unread). No Apple
  Developer / Google Play mail exists — those enrollments are web/KYC flows, not email.

## 2. Gmail drafts created 2026-12-10 (NOT sent — review before sending)

Drafts folder shows **5 drafts**, all created this session:

| # | To | Subject | Purpose / open inputs for reviewer |
|---|---|---|---|
| 1 | <petpooja onboarding team> (Cc <petpooja account manager>) | Re: Burgonomics [135148] … production setup: static IP 34.180.60.7 | Acknowledges 2 Dec answers (Bearer/all outlets, no callback IDs, sandbox approved); supplies the now-verified static IP for whitelisting; restates planned production endpoints; flags numeric outlet IDs still pending owner. **Before sending: confirm owner agrees to share the IP now; numeric IDs follow separately.** |
| 2 | api.in@borzodelivery.com | Fourth follow-up: Production API access for Burgonomics | 4th chase after 1/7/26 Nov silence: production enablement on company cabinet, Callback Secret Key + callback types, Rajkot/Ayodhya coverage, prepaid billing, secure credential channel. |
| 3 | hello@shadowfax.in (Cc website.queries@shadowfax.in) | Re: #VJSF-1005282 — business details for Hyperlocal onboarding | Supplies the details their ticket asked for (Panchtatva Foods, Ahmedabad 380015, city list, prepaid/no-cash model); asks for onboarding contact, staging token + client_code process, callback auth contract, IP-whitelist handling for GCP, rate card. **Verify `hello@` address before sending (thread shows display name "hello").** |
| 4 | support@razorpay.com | Burgonomics … live KYC and production readiness | Asks for live-activation checklist/timeline, webhook event set, confirmation of the 2.36% blended-rate record, RazorpayX prerequisites. **Drop any Route linked-account ask before sending: Route is retired (2026-11-30). Verify address/dashboard route before sending; KYC itself is a company action.** |
| 5 | help@porter.in | Burgonomics — Enterprise API onboarding enquiry | **Conditional** — draft body is marked "send only if Porter is re-armed" (currently retired in code). Delete the marker only on a CEO decision. |

Full draft bodies are in Gmail Drafts (and summarised above); they deliberately ask
for requirements/contracts and a secure credential channel, and state that no paid
activation, rider booking or live change is authorised by the email.

## 3. Code-side finishable work — verified today

The uncommitted diff on `main` (from the triple-verify session) was reviewed and run:

- `functions/src/modules/payments/webhookHandler.ts` — a signed capture event with
  **no numeric amount** now parks for review (`confirm_amount_unstated`) instead of
  confirming blind; +regression test.
- `functions/src/modules/dispatch/providers/borzo.adapter.ts` — only documented
  order-scoped IDs may bind a booking; loose `data.id` echo no longer binds;
  +regression test (parks as ambiguous, zero Shadowfax bookings).
- `functions/src/config/env.ts` + `functions/.env.example` — Borzo/Shadowfax base
  URLs default by declared environment (staging/dev → vendor test hosts, production
  → live hosts); `SHADOWFAX_CONTRACT_VERIFIED=false` documented as the fail-closed gate.
- `functions/src/modules/dispatch/dispatch.webhooks.ts` — comment pinning the
  Shadowfax static-header-only verification.

Verification run 2026-12-10 (this machine): `functions` `tsc --noEmit` exit 0;
`vitest run tests/dispatch.book-ambiguity.f08.test.ts
tests/payment-confirmation-webhook-concurrency.test.ts tests/dispatch.router.test.ts`
→ **3 files, 110 tests passed**; customer `tsc --noEmit` exit 0; partner
`npm run typecheck` exit 0. The diff is **not committed** (working tree also contains
unrelated `playwright-report/` deletions — do not commit those blindly; commit the
six functions files + changelog line on a `fix/…` branch per repo git policy).

## 4. What "finished" still requires (owner/vendor, not code)

1. **Petpooja:** numeric production restaurant IDs per outlet (owner) → then send
   with draft #1 follow-up; production deploy; whitelisting of `34.180.60.7`
   confirmation; one-time-link token exchange after header format confirmed.
2. **Razorpay:** company KYC → live keys. Route linked accounts are retired
   (2026-11-30) and are not an input.
3. **Borzo:** company cabinet + production enablement reply (draft #2); Callback
   Secret Key + callback URL registration **after** production deploy.
4. **Shadowfax:** human onboarding reply with token/`client_code`/callback contract
   (draft #3); keep `SHADOWFAX_CONTRACT_VERIFIED=false` until a live payload per
   status is captured.
5. **Porter:** CEO re-arm decision first (draft #5 stays unsent otherwise).
6. **Apple/Google:** Developer Program + Play Console enrollments (web/KYC, owner);
   no email thread exists. The only legal fact still blocking store submission is
   the per-outlet FSSAI licence **[superseded 2026-12-18: Grievance Officer name/phone
   NOT required (owner decision 2026-12-10); mailbox item operational via
   support@burgonomics.com (owner decision 2026-12-16)]**
   (`RELEASE_STATUS_2026-12-09.md` §2, `CEO_RELEASE_TIMELINE_2026-12-10.md` §4A).
7. **[Dated 2026-12-10 snapshot; superseded 2026-12-18]** Production deploy of functions/rules/hosting (health was 404 on prod at that date, verified in release docs) before any production webhook registration. Current: the old Petpooja-only `api` is deployed; the full API is not (`PRODUCTION_LAUNCH_INPUTS.md`).

## 5. Honest bottom line

Everything code-side that can be finished without vendor credentials or owner
inputs is finished and verified (above). The integrations cannot be made "live"
by code alone: Petpooja is one owner input (numeric IDs) + deploy away, Borzo is
awaiting a vendor reply after three unanswered emails, Shadowfax has only ever
sent automated replies, Razorpay live needs company KYC, and Porter is retired.
The five Gmail drafts are ready for a human to review and send.
