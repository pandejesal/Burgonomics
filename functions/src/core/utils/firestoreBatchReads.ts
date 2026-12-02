/**
 * Batched Firestore document reads.
 *
 * A checkout loop that awaits one `tx.get()` per cart line pays a full round
 * trip per line, and pays it AGAIN for every duplicate line of the same product
 * (a cart with two customisations of one burger read that burger twice). On a
 * phone network that is seconds of dead time inside the create transaction,
 * which widens the window in which the transaction can be invalidated and
 * retried. Cart size is bounded (100 lines) but latency is not.
 *
 * `getAll` collapses the whole set into one request, and it preserves the
 * order of the refs it was given, which is what lets callers zip the results
 * back onto their id list.
 *
 * Every entry point degrades to the per-document reads the callers used
 * before batching. That is deliberate, not defensive noise:
 *   - the unit-test transaction shims expose only `get`, so `getAll` is
 *     genuinely absent there;
 *   - a batched `getAll` rejects as a WHOLE if any single document read fails,
 *     so falling back preserves the previous per-item error granularity
 *     instead of turning one bad document into a failed checkout.
 * If the fallback also fails, that error propagates — nothing here swallows it.
 */

/**
 * Structural subset of a Firestore `DocumentSnapshot` that these helpers and
 * their callers rely on. Narrower than the SDK type on purpose: it also has to
 * describe the plain objects the test shims hand back.
 */
export interface DocumentSnapshotLike {
  readonly exists: boolean;
  readonly id?: string;
  /**
   * Firestore `Timestamp` of the last write, used by callers as a transaction
   * version precondition. Typed loosely because the test shims model it with
   * plain comparable values; callers only compare it or hand it to
   * `lastUpdateTime`.
   */
  readonly updateTime?: any;
  data(): Record<string, any> | undefined;
}

/**
 * First-seen-order de-duplication of document ids.
 *
 * Repeated ids are common and legal in a cart (one product, two sets of
 * customisations), so the read set is deduped while the LINE set is left
 * untouched — every line still gets its own validation and its own priced row.
 * Blank ids are dropped: they cannot name a document, and the per-line lookup
 * afterwards still fails closed on them.
 */
export function dedupeDocIds(
  ids: readonly (string | null | undefined)[]
): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of ids) {
    const id = typeof raw === "string" ? raw : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  return unique;
}

/**
 * Zips a `getAll` result back onto the ids it was requested with.
 *
 * Both read paths above guarantee index alignment with the request order
 * (`getAll` by contract, `Promise.all` by construction), so this is a plain
 * positional zip. A missing entry stays absent from the map, and callers treat
 * an absent snapshot as "unavailable" rather than as "exists".
 */
export function snapshotsById(
  ids: readonly string[],
  snapshots: readonly DocumentSnapshotLike[]
): Map<string, DocumentSnapshotLike> {
  const byId = new Map<string, DocumentSnapshotLike>();
  for (let index = 0; index < ids.length; index += 1) {
    const snapshot = snapshots[index];
    if (snapshot) byId.set(ids[index], snapshot);
  }
  return byId;
}

function supportsBatchGet(target: any): boolean {
  return !!target && typeof target.getAll === "function";
}

/**
 * Reads many refs inside an open transaction.
 *
 * All reads still happen before the first write, which is the constraint a
 * Firestore transaction actually imposes; concurrency among reads is fine.
 */
export async function getAllInTx(
  tx: any,
  refs: any[]
): Promise<DocumentSnapshotLike[]> {
  if (!refs || refs.length === 0) return [];
  if (supportsBatchGet(tx)) {
    try {
      return (await tx.getAll(...refs)) as DocumentSnapshotLike[];
    } catch {
      // Degrade to per-ref reads: keeps the previous error granularity.
    }
  }
  return (await Promise.all(refs.map((ref) => tx.get(ref)))) as DocumentSnapshotLike[];
}

/**
 * Reads many refs outside a transaction (read-only previews, webhook fan-out).
 * Same contract and same degradation as {@link getAllInTx}.
 */
export async function getAllDocs(
  db: any,
  refs: any[]
): Promise<DocumentSnapshotLike[]> {
  if (!refs || refs.length === 0) return [];
  if (supportsBatchGet(db)) {
    try {
      return (await db.getAll(...refs)) as DocumentSnapshotLike[];
    } catch {
      // Degrade to per-ref reads: keeps the previous error granularity.
    }
  }
  return (await Promise.all(
    refs.map((ref) => ref.get())
  )) as DocumentSnapshotLike[];
}
