import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";

/**
 * Hosting header contract for the partner admin console.
 *
 * The partner app is a staff console: it never opens the Razorpay checkout, its
 * only third-party script is reCAPTCHA for Firebase App Check (see below), and
 * it uses no browser geolocation (the Android manifest
 * strips the location permissions; `rg navigator.geolocation` is empty). Its
 * Content-Security-Policy nonetheless allowed `checkout.razorpay.com` /
 * `*.razorpay.com` as script and frame sources and granted itself geolocation —
 * permissions the surface never needs. A CSP is least privilege or it is
 * decoration: any XSS in the console could load a payment script that the app
 * itself never loads.
 *
 * The customer app is NOT covered here: it legitimately loads the Razorpay
 * checkout and requests location for store selection.
 */
function firebaseJson(): any {
  const candidates = [
    path.resolve(process.cwd(), "../firebase.json"),
    path.resolve(process.cwd(), "firebase.json"),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  }
  throw new Error("firebase.json not found from the functions test cwd");
}

function partnerHosting(config: any): any {
  const entry = (config.hosting || []).find(
    (h: any) => h.target === "burgonomics-partner",
  );
  expect(entry, "hosting target burgonomics-partner").toBeTruthy();
  return entry;
}

function header(hosting: any, source: string, key: string): string | undefined {
  const rule = (hosting.headers || []).find((h: any) => h.source === source);
  if (!rule) return undefined;
  return (rule.headers || []).find((h: any) => h.key === key)?.value;
}

/**
 * The customer storefront does load the Razorpay checkout and uses browser
 * geolocation for store selection, so those stay. It has no camera code at all
 * (no `getUserMedia`, no capture input), so granting `camera=(self)` was an
 * unnecessary permission on a page that handles payment.
 */
describe("customer hosting permissions are scoped to what the app uses", () => {
  const config = firebaseJson();
  const hosting = (config.hosting || []).find(
    (h: any) => h.target === "burgonomics-app",
  );

  it("keeps geolocation but denies camera and microphone", () => {
    expect(hosting, "hosting target burgonomics-app").toBeTruthy();
    const policy = header(hosting, "**", "Permissions-Policy");
    expect(policy).toContain("geolocation=(self)");
    expect(policy).toContain("camera=()");
    expect(policy).toContain("microphone=()");
  });

  it("still allows the Razorpay checkout its scripts and frames", () => {
    const csp = header(hosting, "**", "Content-Security-Policy");
    expect(csp).toContain("https://checkout.razorpay.com");
  });
});

describe("partner hosting CSP is least privilege", () => {
  const hosting = partnerHosting(firebaseJson());

  it("loads only reCAPTCHA as a third-party script (App Check)", () => {
    const csp = header(hosting, "**", "Content-Security-Policy");
    expect(csp, "partner CSP").toBeTruthy();
    // Web App Check (ReCaptchaV3Provider) cannot mint a token otherwise:
    // api.js from www.google.com, subresources from www.gstatic.com, and
    // reCAPTCHA may serve the challenge loader/frame from recaptcha.google.com.
    expect(csp).toContain(
      "script-src 'self' https://www.google.com https://recaptcha.google.com https://www.gstatic.com https://apis.google.com;",
    );
    expect(csp).not.toMatch(/script-src[^;]*razorpay/);
    expect(csp).not.toMatch(/script-src[^;]*(unsafe-inline|unsafe-eval)/);
  });

  it("allows no payment frame; frames are Firebase auth + reCAPTCHA and connect is Firebase plus reCAPTCHA only", () => {
    const csp = header(hosting, "**", "Content-Security-Policy")!;
    expect(csp).not.toMatch(/frame-src[^;]*razorpay/);
    expect(csp).not.toMatch(/connect-src[^;]*razorpay/);
    // Web getAuth() starts via the authDomain iframe; the partner meta CSP
    // already sponsors it, so the hosting header must not intersect it away.
    expect(csp).toContain(
      "frame-src 'self' https://www.google.com https://recaptcha.google.com https://*.firebaseapp.com;",
    );
    // The partner console talks to Firebase only, plus reCAPTCHA token calls.
    expect(csp).toContain("connect-src 'self' https://*.googleapis.com");
    expect(csp).toContain("https://www.google.com;");
    // Firebase Auth's iframe loader uses apis.google.com (in BOTH header and
    // partner index.html meta); payment scripts remain excluded.
  });

  it("does not grant geolocation the console never uses", () => {
    const policy = header(hosting, "**", "Permissions-Policy");
    expect(policy).toContain("geolocation=()");
    expect(policy).not.toContain("geolocation=(self)");
  });

  it("keeps the baseline hardening headers", () => {
    for (const key of [
      "X-Content-Type-Options",
      "X-Frame-Options",
      "Strict-Transport-Security",
      "Referrer-Policy",
    ]) {
      expect(header(hosting, "**", key), key).toBeTruthy();
    }
  });
});
