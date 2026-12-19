# Burgonomics — FINAL WhatsApp message (ready to paste)

> Paste the block below into the Burgonomics group. Client-facing only.
> Status as of 2026-12-19. The partner production build is ready; the customer
> production build is still blocked on the live Razorpay publishable key and the
> per-outlet FSSAI licences, so no production customer artifact exists yet.

---

BURGONOMICS — FINAL iOS + ANDROID BUILD REQUIREMENTS

Status: the partner (POS/KDS) production Android build is ready — version 1.0.1,
versionCode 3, rebuilt 19 December 2026 from the final fix head. The customer app's production Android
build is NOT ready yet: it needs the live Razorpay publishable key and your
per-outlet FSSAI licence numbers before we can produce and upload a production
customer build. The customer build we can show you today is a staging test
build only and must not be uploaded to Google Play.

Please share the items below so we can publish both apps.

HOW TO SEND: Do not paste secret values into this WhatsApp chat (or email).
Send non-secret status here (which item is ready); pass each secret through a password-manager share or the provider console.
This message lists what we need; it contains no secret value.

1. Razorpay (live)
• Live key ID (publishable key — required to build the production customer app; not a secret)
• Live key secret (password-manager share only)
• Live webhook secret (password-manager share only)

Settlement note: Razorpay Route per-order splits are retired (Route is not used). Online money is
collected centrally and each outlet is paid through the month-end statement
(the outlet's 5% brand commission + 18% GST on that commission and courier
charges are itemised there). No Route linked account is needed — Route is retired.

2. Petpooja
• App key, app secret and access token (live; app secret and access token via password-manager share)
• restID for each outlet
• Outlet menu: Petpooja stays the menu source. When the outlet menu changes,
  Petpooja notifies us and we re-pull your outlet menu into the app (menu sync).
• Numeric Petpooja item IDs for each menu item. We still need them to map your POS
  items to our catalogue for KOT (kitchen ticket) printing; without them a KOT line
  cannot be emitted. Send them unless your team can confirm a proven mapping.

3. Apple (customer app + partner app)
• Apple Developer Program account access and Team ID
• App Store Connect API key — Issuer ID, Key ID and private key (private key via password-manager share)
• Distribution certificate and provisioning profiles (password-manager share)
• APNs auth key (.p8) with Key ID (password-manager share)
• TestFlight access for reviewers

4. Google Play (customer app + partner app)
• Play Console access for both apps
• Production signing / upload key details (password-manager share)

5. Borzo
• Production API token (password-manager share)
• Customer ID
• Callback secret key (password-manager share)

6. Shadowfax
• API token (password-manager share)
• Client code
• Callback secret (password-manager share)

7. Store listing
• FSSAI licence number for each live outlet

Once these are in place, we will deliver the final signed iOS IPAs, TestFlight
builds, the production customer Android build and the Play Store uploads for
both apps.
