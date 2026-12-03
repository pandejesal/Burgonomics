import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";

if (!getApps().length) {
  const serviceAccountRaw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (serviceAccountRaw) {
    try {
      const serviceAccount = JSON.parse(serviceAccountRaw);
      initializeApp({
        credential: cert(serviceAccount),
      });
    } catch (e) {
      // Fail-fast: invalid service account must not silently fall back to default init
      // which would run with wrong project/permissions and mask the real config error.
      throw new Error(
        `[Firebase Admin] Invalid FIREBASE_SERVICE_ACCOUNT json: ${e instanceof Error ? e.message : String(e)}`
      );
    }
  } else {
    initializeApp();
  }
}

// Fail-fast: the modular accessors resolve (or throw) against the initialised
// app themselves — `getFirestore()`/`getAuth()`/`getMessaging()` raise
// "The default Firebase app does not exist" when nothing was initialised, so a
// missing SDK can never be reported as an empty client. No extra guard is
// layered on top: any value the accessor returns IS the live client.
export const db = getFirestore();
export const auth = getAuth();
export const messaging = getMessaging();
