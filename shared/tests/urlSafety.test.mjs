/**
 * urlSafety contract pins (W24-R7-F09).
 *
 * Run:  node --test shared/tests/urlSafety.test.mjs
 *   or  npm test --prefix shared
 *
 * The tracking allowlist had drifted: this helper only allowed porter.in while
 * both apps had moved to the live multi-provider set (Borzo, Shadowfax and
 * in-house links alongside legacy Porter). A host missing here means a real
 * rider-tracking link is silently dropped; an extra host means a phishing link
 * can render behind a trusted label. Both directions are pinned.
 *
 * Node 24 strips the TypeScript annotations, so this exercises the REAL
 * shared/src/utils/urlSafety.ts rather than a copied reimplementation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isSafeTrackingUrl,
  isSafeImageUrl,
  isSafeDeepLink,
  isSafeEmail,
} from "../src/utils/urlSafety.ts";

test("tracking: every live courier host (and subdomain) over https is allowed", () => {
  const allowed = [
    "https://porter.in/track/abc",
    "https://track.porter.in/abc",
    "https://borzo.in/track/abc",
    "https://www.borzodelivery.com/track/abc",
    "https://shadowfax.in/track/abc",
    "https://track.shadowfax.in/abc",
  ];
  for (const url of allowed) {
    assert.equal(isSafeTrackingUrl(url), true, url);
  }
});

test("tracking: http, foreign hosts and look-alikes are denied", () => {
  const denied = [
    "http://borzo.in/track/abc",
    "http://shadowfax.in/track/abc",
    "javascript:alert(1)",
    "data:text/html,<a href=track>",
    "https://notporter.in/track",
    "https://porter.in.evil.com/track",
    "https://evil.com/?next=porter.in",
    "https://borzo.in@evil.com/track",
    "https://evil-shadowfax.in/track",
  ];
  for (const url of denied) {
    assert.equal(isSafeTrackingUrl(url), false, url);
  }
});

test("tracking: the configured Porter base host is an explicit override only", () => {
  assert.equal(isSafeTrackingUrl("https://porter-proxy.example.com/track"), false);
  assert.equal(
    isSafeTrackingUrl("https://porter-proxy.example.com/track", "porter-proxy.example.com"),
    true
  );
  assert.equal(
    isSafeTrackingUrl("https://evilporter-proxy.example.com/track", "porter-proxy.example.com"),
    false
  );
});

test("other gates keep their fail-closed shape", () => {
  assert.equal(isSafeImageUrl("https://cdn.burgonomics.com/promo.png"), true);
  assert.equal(isSafeImageUrl("http://cdn.burgonomics.com/promo.png"), false);
  assert.equal(isSafeImageUrl("javascript:alert(1)"), false);
  assert.equal(isSafeDeepLink("burgonomics://menu"), true);
  assert.equal(isSafeDeepLink("https://burgonomics.com/offers"), true);
  assert.equal(isSafeDeepLink("https://evil.com/menu"), false);
  assert.equal(isSafeEmail("ops@burgonomics.com"), true);
  assert.equal(isSafeEmail("ops@example.com"), false);
});
