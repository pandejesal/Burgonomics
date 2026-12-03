/**
 * Modular `firebase-admin` doubles for the test suite.
 *
 * Every suite in this directory installs a `vi.mock("firebase-admin", ...)`
 * factory that returns the SDK's LEGACY root namespace shape — a `firestore`
 * callable carrying `FieldValue`/`FieldPath`/`Timestamp`, an `auth` callable,
 * a `messaging` callable, `apps`, `initializeApp`, `credential`, and whatever
 * else that particular suite needs. Sources now import the modular subpath
 * entrypoints instead, so each suite projects the same fixture onto the modules
 * the source actually imports:
 *
 *     vi.mock("firebase-admin/firestore", () => firestore(legacyNamespace))
 *
 * The projection is a pass-through: every export resolves to the value the
 * legacy fixture supplied, or `undefined` when it supplied none. Nothing is
 * invented here — a fixture that did not provide `FieldPath` still yields
 * `undefined`, so a suite that relied on its absence still sees it absent.
 * Callables keep the legacy call semantics (`getFirestore()` is the fixture's
 * `firestore()`), and a fixture whose `firestore` was a plain object throws a
 * `TypeError` when called, exactly as `admin.firestore()` did.
 *
 * The mocked namespace is a proxy that throws on a key its factory did not
 * return, so every read goes through `pick()`.
 */

type Namespace = Record<string, unknown>;

function pick(source: unknown, key: string): unknown {
  try {
    return (source as Namespace | undefined)?.[key];
  } catch {
    // vitest throws "No <key> export is defined on the mock" for the keys the
    // factory omitted; for us that is simply "the fixture had no such value".
    return undefined;
  }
}

/** First value that is not `undefined` (a fixture may set a key to `null`). */
function firstDefined(...values: unknown[]): unknown {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

/** `ns.a`, then `ns.default.a` — factories mirror their exports under `default`. */
function lookup(namespace: unknown, key: string): unknown {
  return firstDefined(pick(namespace, key), pick(pick(namespace, "default"), key));
}

/**
 * A property the legacy SDK hung off a namespace callable (`firestore.FieldValue`),
 * falling back to the same name at the namespace root — some fixtures hoist it
 * there, and `FieldPath`/`Timestamp` were reachable both ways in v13.
 */
function nested(namespace: unknown, parent: string, key: string): unknown {
  return firstDefined(pick(lookup(namespace, parent), key), pick(namespace, key));
}

/**
 * The legacy accessor as a modular accessor. Preserves the old failure mode: a
 * fixture that never provided the namespace throws `TypeError` when called.
 */
function accessor(value: unknown, label: string): () => any {
  return (...args: unknown[]) => {
    if (typeof value !== "function") {
      throw new TypeError(`${label} is not a function`);
    }
    return (value as (...a: unknown[]) => any)(...args);
  };
}

export function app(namespace: unknown): Record<string, unknown> {
  const apps = firstDefined(pick(namespace, "apps"), []) as unknown[];
  return {
    initializeApp: firstDefined(pick(namespace, "initializeApp"), () => undefined),
    getApps: () => apps,
    getApp: firstDefined(pick(namespace, "app"), () => apps[0]),
    cert: nested(namespace, "credential", "cert"),
    deleteApp: () => undefined,
  };
}

export function firestore(namespace: unknown): Record<string, unknown> {
  return {
    getFirestore: accessor(lookup(namespace, "firestore"), "firebase-admin: firestore"),
    // FieldValue / FieldPath / Timestamp were properties of the `firestore`
    // callable; some fixtures also hoist them to the namespace root.
    FieldValue: nested(namespace, "firestore", "FieldValue"),
    FieldPath: nested(namespace, "firestore", "FieldPath"),
    Timestamp: nested(namespace, "firestore", "Timestamp"),
  };
}

export function auth(namespace: unknown): Record<string, unknown> {
  return {
    getAuth: accessor(lookup(namespace, "auth"), "firebase-admin: auth"),
  };
}

export function messaging(namespace: unknown): Record<string, unknown> {
  return {
    getMessaging: accessor(lookup(namespace, "messaging"), "firebase-admin: messaging"),
  };
}

/**
 * Deliberately NOT wrapped as an accessor: production code probes
 * `typeof getStorage !== "function"` to report an honest `storage_unavailable`
 * outcome, so a fixture without a Storage client must keep yielding `undefined`.
 */
export function storage(namespace: unknown): Record<string, unknown> {
  return {
    getStorage: lookup(namespace, "storage"),
  };
}

export function appCheck(namespace: unknown): Record<string, unknown> {
  return {
    getAppCheck: lookup(namespace, "appCheck"),
  };
}

/** All six module doubles, so a suite registers them from one call site. */
export function moduleMocks(namespace: unknown) {
  return {
    app: app(namespace),
    firestore: firestore(namespace),
    auth: auth(namespace),
    messaging: messaging(namespace),
    storage: storage(namespace),
    appCheck: appCheck(namespace),
  };
}
