# Petpooja IP whitelist email (production)

**To:** `support@petpooja.com`
**Subject:** Whitelist production server IP 34.180.60.7 for Burgonomics (Panchtatva Foods)

> Rewritten 2026-12-18; this supersedes the earlier sandbox-whitelist draft. Do not
> send any staging Cloud Run host or ISP/home IP from older drafts: our production
> callers egress from the single GCP static IP below. Sender identity is
> company/role, not a personal account.

```text
Hi Petpooja Support Team,

We are integrating Burgonomics (Panchtatva Foods) with Petpooja Online Ordering.

Please whitelist our production server's static egress IP:
- 34.180.60.7  (Google Cloud, asia-south1)

This single static IP covers ALL Burgonomics outlets for calls from our server to
your production server (save_order, rider_information, update_order_status).

Our production callback endpoints (Petpooja -> us):
- Order/status webhook: https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/webhook
- Stock (item on/off): https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/stockWebhook
- Menu push: https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/menu-sync

The numeric production outlet IDs (restIDs) will follow separately.

Please do not whitelist any address from our earlier sandbox emails: those
staging/ISP addresses are historical and no longer used.

Thank you,
Burgonomics Engineering
support@burgonomics.com
```
