# BURGONOMICS — Cloud Image Storage & Asset Optimization (Layer 3 Constraint)

> **Reference Specification**: Google Cloud Storage bucket paths, WebP image compression, CDN caching, and food photography guidelines.

---

## 1. Storage Bucket Paths

The bucket name is resolved at runtime, never hardcoded: an explicit
`FIREBASE_STORAGE_BUCKET` env var first, then the Firebase app's storage-bucket
option, then `FIREBASE_CONFIG.storageBucket`
(`functions/src/modules/tickets/evidenceUrls.ts`). In production that is the
`burgonomics-prod` default Storage bucket. The keys below are the object layout
inside it (no literal bucket name):

```
products/{productId}.webp      (Food photography, 800x800, WebP)
categories/{categoryId}.webp   (Circular category icons, 256x256)
banners/{bannerId}.webp        (Promotional banners, 1200x600)
avatars/{uid}.webp            (User profile photos)
tickets/{ticketId}/{imgId}.jpg (Customer issue proof images)
```

---

## 2. Food Photography Guidelines
- 100% Pure Vegetarian gourmet burger presentation with vibrant natural lighting.
- Transparent PNG or clean white/dark background for hero cutout carousel banners.
