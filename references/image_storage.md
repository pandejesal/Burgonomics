# BURGONOMICS — Cloud Image Storage & Asset Optimization (Layer 3 Constraint)

> **Reference Specification**: Google Cloud Storage bucket paths, WebP image compression, CDN caching, and food photography guidelines.

---

## 1. Storage Bucket Paths

The bucket name is resolved at runtime, never hardcoded: an explicit
`FIREBASE_STORAGE_BUCKET` env var first, then the Firebase app's storage-bucket
option, then `FIREBASE_CONFIG.storageBucket`
(`functions/src/modules/tickets/evidenceUrls.ts`). In production that is the
`burgonomics-prod` default Storage bucket. The only object path the deployed rules allow is support-ticket evidence
(`storage.rules` is default-deny for everything else):

```
support-evidence/{uid}/{ticketRef}/{file}   (Customer issue proof images: owner-only, images only, max 5 MB, immutable)
```

Catalogue and banner imagery is served from static app/hosting assets rather
than Firebase Storage. The block below is a historical planning sketch of a
proposed layout that was never deployed and is **not in use** (the current
rules deny every one of those paths to clients):

```
products/{productId}.webp      (historical sketch - not in use)
categories/{categoryId}.webp   (historical sketch - not in use)
banners/{bannerId}.webp        (historical sketch - not in use)
avatars/{uid}.webp            (historical sketch - not in use)
tickets/{ticketId}/{imgId}.jpg (historical sketch - superseded by support-evidence/...)
```

---

## 2. Food Photography Guidelines
- 100% Pure Vegetarian gourmet burger presentation with vibrant natural lighting.
- Transparent PNG or clean white/dark background for hero cutout carousel banners.
