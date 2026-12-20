# BURGONOMICS — Dynamic Multi-Branch Scaling (Layer 3 Constraint)

> **Reference Specification**: Zero-code-change branch onboarding, franchise lead management, and geo-spatial store discovery.

---

## 1. Dynamic Branch Creation

- Branch creation is a brand-owner-gated Firestore write (`branches/{branchId}` from the Partner App), and the create rule is deliberately narrow: `isBrandOwner()` plus `storeStatusMarkerAbsentOnCreate()` and `branchGateFieldsAbsentOnCreate()` (`firestore.rules`). A branch is born inactive; activation goes through the server route `POST /stores/setOperatingStatus`, never a client-set status field.
- Staff scope lives in the `admins/{uid}` registry (`branchIds`), the sole role and scope authority for Firestore rules and the Express API. Custom claims are display mirrors only and never authorize either surface; the ID-token `branchIds` claim is never consulted.
- Franchise bank details are collected out-of-app as an owner input (`PRODUCTION_LAUNCH_INPUTS.md` item 13); nothing in the app stores them. Razorpay Route linked accounts were retired 2026-11-30; see `backend_upgrade_spec.md` §3.1.
- Petpooja credentials configured for automated menu ingestion.

---

## 2. Franchise Lead Pipeline
- Prospective franchise partners submit leads via Customer app (`/profile/franchise` or Home Franchise Banner).
- Leads saved in `franchise_leads/{id}`.
- Partner app provides a dedicated pipeline dashboard for Brand Owners to review, contact, and onboard franchise applicants.
