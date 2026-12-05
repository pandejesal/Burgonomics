# BURGONOMICS — Dynamic Multi-Branch Scaling (Layer 3 Constraint)

> **Reference Specification**: Zero-code-change branch onboarding, franchise lead management, and geo-spatial store discovery.

---

## 1. Dynamic Branch Creation
- New franchise branches are created directly via Firestore writes (`branches/{branchId}`) from the Partner App without rebuilding or redeploying client apps.
- On creation:
  - Branch Manager assigned role claims (`branchId`).
  - Franchise bank details recorded for the manual month-end payout (Razorpay Route linked accounts were retired 2026-11-30; see `backend_upgrade_spec.md` §3.1).
  - Petpooja credentials configured for automated menu ingestion.

---

## 2. Franchise Lead Pipeline
- Prospective franchise partners submit leads via Customer app (`/profile/franchise` or Home Franchise Banner).
- Leads saved in `franchise_leads/{id}`.
- Partner app provides a dedicated pipeline dashboard for Brand Owners to review, contact, and onboard franchise applicants.
