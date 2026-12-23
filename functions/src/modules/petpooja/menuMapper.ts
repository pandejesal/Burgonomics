import { itemPackingCharge } from "./packaging";

/**
 * Petpooja Push Menu → `products.customizations` (owner decision 2026-11-01,
 * M2), in the exact shape `menuService.mapToCustomizationGroups` (customer app)
 * and `pricing.engine` already read:
 *
 *   { id, name, kind:"addon"|"variation", minSelections, maxSelections,
 *     posGroupId?, options:[{ id, name, price, absolutePrice?, packingCharge?,
 *     isAvailable, posItemId?, posVariationId? }] }
 *
 * Ids are the vendor's own (addonitemid / variation row id / variationid), so
 * the POS relay can send catalog ids (M3) instead of the client's modifier ids.
 */

const isActive = (value: unknown): boolean =>
  value === 1 ||
  value === true ||
  (typeof value === "string" && value.trim() === "1");

/** Defensive bounds for untrusted vendor collections / strings (#23). */
export const MAX_VARIATION_OPTIONS_PER_ITEM = 500;
export const MAX_ADDON_OPTIONS_PER_GROUP = 500;
export const MAX_ADDON_GROUPS_PER_ITEM = 50;
export const MAX_MAPPED_NAME_CHARS = 256;
export const MAX_MAPPED_ID_CHARS = 256;

/**
 * A vendor id is usable ONLY as a scalar: a non-empty trimmed string, or a
 * finite number. Objects/arrays/booleans are rejected outright — `String({})`
 * would mint the literal id "[object Object]" and poison POS relay lookups.
 */
export function scalarId(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed.slice(0, MAX_MAPPED_ID_CHARS);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value).slice(0, MAX_MAPPED_ID_CHARS);
  }
  return null;
}

/** Bounded display string from a scalar only; objects/arrays/booleans -> "". */
export function boundedScalarString(value: unknown): string {
  if (typeof value === "string") return value.trim().slice(0, MAX_MAPPED_NAME_CHARS);
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value).slice(0, MAX_MAPPED_NAME_CHARS);
  }
  return "";
}

/**
 * Strict finite-number parse for vendor prices: numbers pass when finite;
 * strings pass when trimmed non-empty and wholly numeric. "", whitespace,
 * booleans, arrays/objects, NaN/Infinity are null — never a silent 0.
 */
export function parseStrictFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Strict integer parse for selection limits / group ids: a finite integer
 * number, or a trimmed decimal-integer string. Fractional, boolean,
 * array/object, blank and non-finite shapes are null.
 */
export function parseStrictInteger(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && Number.isInteger(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** An `active` flag that is present (non-blank) and NOT active. Absent = no assertion. */
function isPresentInactive(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string" && value.trim() === "") return false;
  return !isActive(value);
}

export interface MappedOption {
  id: string;
  name: string;
  /** Delta over the product's effective base price (>= 0). */
  price: number;
  /** Absolute catalog price (variations only; the POS line price, M3). */
  absolutePrice?: number;
  /** Variation-level `item_packingcharges` (stored only for now). */
  packingCharge?: number | null;
  isAvailable: boolean;
  posItemId?: string;
  posVariationId?: string;
}

export interface MappedGroup {
  id: string;
  name: string;
  kind: "addon" | "variation";
  minSelections: number;
  maxSelections: number;
  posGroupId?: number;
  options: MappedOption[];
}

/**
 * Per-item mapping census + fail-closed verdicts (#23). Counters are additive
 * and record-only except `forceItemUnsellable`, which the webhook honours by
 * writing no stock-true verdict (and no new customizations) for the item.
 */
export interface CustomizationMappingCensus {
  variationDeclaredRows: number;
  variationUsableOptions: number;
  variationDroppedInactive: number;
  variationDroppedInvalidId: number;
  variationDroppedInvalidPrice: number;
  variationDuplicateOptionIdsDropped: number;
  /** Declared variation rows exist but NONE is usable — no group is emitted. */
  variationDeclaredButUnusable: boolean;
  addonGroupsDeclared: number;
  addonGroupsEmitted: number;
  addonGroupsSkippedInactive: number;
  addonGroupsSkippedNoUsableOptions: number;
  addonDuplicateGroupAttachmentsDropped: number;
  addonAttachmentsUnresolved: number;
  addonOptionsDroppedInvalidId: number;
  addonOptionsDroppedInvalidPrice: number;
  addonDuplicateOptionIdsDropped: number;
  addonGroupsDroppedInvalidLimits: number;
  addonLimitValuesClamped: number;
  requiredAddonUnsatisfiableGroups: number;
  truncatedCollections: number;
  forceItemUnsellable: boolean;
}

export function emptyCustomizationCensus(): CustomizationMappingCensus {
  return {
    variationDeclaredRows: 0,
    variationUsableOptions: 0,
    variationDroppedInactive: 0,
    variationDroppedInvalidId: 0,
    variationDroppedInvalidPrice: 0,
    variationDuplicateOptionIdsDropped: 0,
    variationDeclaredButUnusable: false,
    addonGroupsDeclared: 0,
    addonGroupsEmitted: 0,
    addonGroupsSkippedInactive: 0,
    addonGroupsSkippedNoUsableOptions: 0,
    addonDuplicateGroupAttachmentsDropped: 0,
    addonAttachmentsUnresolved: 0,
    addonOptionsDroppedInvalidId: 0,
    addonOptionsDroppedInvalidPrice: 0,
    addonDuplicateOptionIdsDropped: 0,
    addonGroupsDroppedInvalidLimits: 0,
    addonLimitValuesClamped: 0,
    requiredAddonUnsatisfiableGroups: 0,
    truncatedCollections: 0,
    forceItemUnsellable: false,
  };
}

interface UsableVariation {
  id: string;
  raw: any;
  absolutePrice: number;
}

/**
 * Usable variation rows: ACTIVE, scalar non-empty id, finite positive price,
 * duplicate ids dropped FIRST-wins. The minimum is a loop (a huge row set
 * must never hit the `Math.min(...rows)` RangeError).
 */
function usableVariationRows(item: any, census: CustomizationMappingCensus): UsableVariation[] {
  const variations = Array.isArray(item?.variation) ? item.variation : [];
  census.variationDeclaredRows += variations.length;
  const seen = new Set<string>();
  const usable: UsableVariation[] = [];
  for (const variation of variations) {
    if (!isActive(variation?.active)) {
      census.variationDroppedInactive++;
      continue;
    }
    const id = scalarId(variation?.id);
    if (id === null) {
      census.variationDroppedInvalidId++;
      continue;
    }
    const absolute = parseStrictFiniteNumber(variation?.price);
    if (absolute === null || absolute <= 0) {
      census.variationDroppedInvalidPrice++;
      continue;
    }
    if (seen.has(id)) {
      // First valid row for an option id wins; a later duplicate can never
      // overwrite the price/name the first row established.
      census.variationDuplicateOptionIdsDropped++;
      continue;
    }
    seen.add(id);
    usable.push({ id, raw: variation, absolutePrice: absolute });
  }
  census.variationUsableOptions += usable.length;
  return usable;
}

/** Lowest usable ACTIVE priced variation, or null when there is none. */
export function lowestActiveVariationPrice(item: any): number | null {
  const usable = usableVariationRows(item, emptyCustomizationCensus());
  let lowest: number | null = null;
  for (const row of usable) {
    if (lowest === null || row.absolutePrice < lowest) lowest = row.absolutePrice;
  }
  return lowest;
}

/**
 * The price every variation delta is measured against — and the price the stock
 * rule sees. Computed BEFORE resolvePushStock so a variation item with real
 * prices is not left unsellable by its raw item-level 0.
 *
 * Declared-but-unusable variations (#23): when the item DECLARES variation
 * rows but none is usable, the effective price is 0 — never the raw item
 * price. Falling back to the raw base price left the item sellable while its
 * required (min=1) variation group could not be satisfied by any option.
 */
export function effectiveItemPrice(item: any): number {
  const declared =
    Array.isArray(item?.variation) ? item.variation.length : 0;
  if (declared > 0) return lowestActiveVariationPrice(item) ?? 0;
  const raw = parseStrictFiniteNumber(item?.price);
  return raw !== null && raw > 0 ? raw : 0;
}

/** True when the item has at least one usable active priced variation. */
export function hasPricedVariation(item: any): boolean {
  return lowestActiveVariationPrice(item) !== null;
}

function variationGroupDetailed(
  item: any,
  census: CustomizationMappingCensus
): MappedGroup | null {
  const usable = usableVariationRows(item, census);
  if (usable.length === 0) {
    // Declared rows with no usable option: emit NOTHING. An emitted min=1
    // group with no selectable option is unsatisfiable, and the webhook's
    // unpriced/unsellable handling (effective price 0 / forceItemUnsellable)
    // keeps the item off sale instead.
    census.variationDeclaredButUnusable = census.variationDeclaredRows > 0;
    return null;
  }
  let base: number | null = null;
  for (const row of usable) {
    if (base === null || row.absolutePrice < base) base = row.absolutePrice;
  }
  const options: MappedOption[] = [];
  for (const row of usable) {
    if (options.length >= MAX_VARIATION_OPTIONS_PER_ITEM) {
      census.truncatedCollections++;
      continue;
    }
    options.push({
      id: row.id,
      name: boundedScalarString(row.raw?.name),
      price: Math.max(0, Math.round((row.absolutePrice - (base as number)) * 100) / 100),
      absolutePrice: row.absolutePrice,
      packingCharge: itemPackingCharge(row.raw?.item_packingcharges),
      isAvailable: true,
      posItemId: row.id,
      posVariationId: scalarId(row.raw?.variationid) ?? "",
    });
  }

  const name =
    boundedScalarString(item?.variation_groupname) ||
    boundedScalarString(usable[0]?.raw?.groupname) ||
    "Variation";

  return {
    id: "variation",
    name,
    kind: "variation",
    minSelections: 1,
    maxSelections: 1,
    options,
  };
}

function variationGroup(item: any): MappedGroup | null {
  return variationGroupDetailed(item, emptyCustomizationCensus());
}

/**
 * One addon option row is usable only with a scalar id and a strict finite
 * price >= 0. Corrupt prices are DROPPED (never coerced to a free option),
 * duplicate ids are dropped first-wins, and the option's `active` flag is
 * kept as `isAvailable` (inactive options stay listed, unselectable).
 */
function mapAddonOptions(source: any, census: CustomizationMappingCensus): MappedOption[] {
  const rows = Array.isArray(source?.addongroupitems) ? source.addongroupitems : [];
  const seen = new Set<string>();
  const options: MappedOption[] = [];
  for (const option of rows) {
    const id = scalarId(option?.addonitemid);
    if (id === null) {
      census.addonOptionsDroppedInvalidId++;
      continue;
    }
    const price = parseStrictFiniteNumber(option?.addonitem_price);
    if (price === null || price < 0) {
      census.addonOptionsDroppedInvalidPrice++;
      continue;
    }
    if (seen.has(id)) {
      census.addonDuplicateOptionIdsDropped++;
      continue;
    }
    seen.add(id);
    if (options.length >= MAX_ADDON_OPTIONS_PER_GROUP) {
      census.truncatedCollections++;
      continue;
    }
    options.push({
      id,
      name: boundedScalarString(option?.addonitem_name),
      price,
      // Absent `active` on an add-on option means "not marked inactive" - the
      // same reading the GROUP gets. Treating absent as unavailable made every
      // option unselectable and forced the whole ITEM unsellable on a feed
      // that omitted the flag.
      isAvailable: !isPresentInactive(option?.active),
    });
  }
  return options;
}

/**
 * Usable add-on rows in a vendor group: scalar id + valid price, deduped
 * first-wins. A truncated/partial feed can send the group shell with an empty
 * (or id-less) `addongroupitems`; emitting that group would make a REQUIRED
 * attachment unsatisfiable and block every order of the item in pricing.
 */
export function usableAddonOptions(group: any): any[] {
  const census = emptyCustomizationCensus();
  // Reuse the mapper's validity rules without a group object identity change:
  // rows are returned raw (callers only count them), filtered exactly as
  // `mapAddonOptions` filters them.
  const rows = Array.isArray(group?.addongroupitems) ? group.addongroupitems : [];
  const seen = new Set<string>();
  const usable: any[] = [];
  for (const option of rows) {
    const id = scalarId(option?.addonitemid);
    if (id === null) {
      census.addonOptionsDroppedInvalidId++;
      continue;
    }
    const price = parseStrictFiniteNumber(option?.addonitem_price);
    if (price === null || price < 0) {
      census.addonOptionsDroppedInvalidPrice++;
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    usable.push(option);
  }
  return usable;
}

function addonGroupsDetailed(
  item: any,
  addonGroupsById: Map<string, any>,
  census: CustomizationMappingCensus
): MappedGroup[] {
  const attached = Array.isArray(item?.addon) ? item.addon : [];
  census.addonGroupsDeclared += attached.length;
  const groups: MappedGroup[] = [];
  const seenGroupIds = new Set<string>();
  let processed = 0;
  for (const attachment of attached) {
    if (processed >= MAX_ADDON_GROUPS_PER_ITEM) {
      census.truncatedCollections++;
      census.addonAttachmentsUnresolved++;
      continue;
    }
    processed++;
    const groupId = scalarId(attachment?.addon_group_id);
    if (groupId === null) {
      census.addonAttachmentsUnresolved++;
      continue;
    }
    if (seenGroupIds.has(groupId)) {
      census.addonDuplicateGroupAttachmentsDropped++;
      continue;
    }
    seenGroupIds.add(groupId);
    const source = addonGroupsById.get(groupId);
    if (!source) {
      census.addonAttachmentsUnresolved++;
      continue;
    }
    const posGroupId = parseStrictInteger(source.addongroupid ?? groupId);
    if (posGroupId === null) {
      census.addonAttachmentsUnresolved++;
      continue; // never fabricate a group id
    }
    // Honour the group's own active flag (both vendor fixtures carry it).
    // An absent/blank flag asserts nothing (legacy feeds), a present
    // non-active flag disables the group deliberately — that skip is
    // RESOLVED (the item may sell without the group), not a partial feed.
    if (isPresentInactive(source.active)) {
      census.addonGroupsSkippedInactive++;
      continue;
    }

    const options = mapAddonOptions(source, census);
    // No usable option: the group would be empty on the item. A required group
    // with zero options makes the item unorderable, and the same group on a
    // complete feed maps normally on the next push. Skipped + unresolved so
    // the webhook's partial-feed fence writes no customizations this run.
    if (options.length === 0) {
      census.addonGroupsSkippedNoUsableOptions++;
      census.addonAttachmentsUnresolved++;
      continue;
    }

    // Selection limits, strict (#23):
    //  - absent (undefined/null) min defaults 0, absent max defaults to the
    //    emitted option count;
    //  - PRESENT but invalid (blank, fractional, boolean, array/object,
    //    non-finite), negative min, max <= 0, or max < min DISCARD the group
    //    fail-closed (censused; webhook forces the item unsellable);
    //  - max above the option count CLAMPS to the option count;
    //  - min above the AVAILABLE (selectable) options is a required group
    //    nobody can satisfy: discard + censused unsatisfiable.
    const minRaw = attachment?.addon_item_selection_min;
    const maxRaw = attachment?.addon_item_selection_max;
    const minPresent = minRaw !== undefined && minRaw !== null;
    const maxPresent = maxRaw !== undefined && maxRaw !== null;
    const minParsed = minPresent ? parseStrictInteger(minRaw) : 0;
    const maxParsed = maxPresent ? parseStrictInteger(maxRaw) : null;
    let invalidLimits = false;
    if (minPresent && minParsed === null) invalidLimits = true;
    else if (minParsed !== null && minParsed < 0) invalidLimits = true;
    if (maxPresent && maxParsed === null) invalidLimits = true;
    else if (maxParsed !== null && maxParsed <= 0) invalidLimits = true;
    if (!invalidLimits && maxParsed !== null && maxParsed < (minParsed as number)) {
      invalidLimits = true;
    }
    if (invalidLimits) {
      census.addonGroupsDroppedInvalidLimits++;
      census.addonAttachmentsUnresolved++;
      if ((minParsed as number | null) !== null && (minParsed as number) > 0) {
        census.requiredAddonUnsatisfiableGroups++;
      }
      continue;
    }
    const minSelections = minParsed as number;
    const availableCount = options.filter((o) => o.isAvailable).length;
    if (minSelections > availableCount) {
      census.requiredAddonUnsatisfiableGroups++;
      census.addonAttachmentsUnresolved++;
      continue;
    }
    let maxSelections = maxParsed ?? options.length;
    if (maxSelections > options.length) {
      maxSelections = options.length;
      census.addonLimitValuesClamped++;
    }

    groups.push({
      id: scalarId(source.addongroupid) ?? groupId,
      name:
        boundedScalarString(source.addongroup_name) ||
        boundedScalarString(attachment?.addon_group_name),
      kind: "addon",
      minSelections,
      maxSelections,
      posGroupId,
      options,
    });
    census.addonGroupsEmitted++;
  }
  return groups;
}

function addonGroups(item: any, addonGroupsById: Map<string, any>): MappedGroup[] {
  return addonGroupsDetailed(item, addonGroupsById, emptyCustomizationCensus());
}

/** Index of the payload's top-level `addongroups` by id (string keys). First duplicate wins. */
export function addonGroupIndex(menuData: any): Map<string, any> {
  const groups = Array.isArray(menuData?.addongroups) ? menuData.addongroups : [];
  const index = new Map<string, any>();
  for (const group of groups) {
    const id = scalarId(group?.addongroupid);
    if (id !== null && !index.has(id)) index.set(id, group);
  }
  return index;
}

/** Lift only identical active-variation contracts; never discard a required group. */
export function variationAddonContract(item: any): { attachments: any[]; unsupported: boolean } {
  const active = (Array.isArray(item?.variation) ? item.variation : []).filter((v: any) => isActive(v?.active));
  // Absent min normalizes to its 0 default (absent == explicit "0" for min);
  // absent max stays null (its default is the option count, NOT 0).
  // Present-but-invalid limits become a sentinel string so two variations
  // agreeing on a CORRUPT limit still compare equal here and are then
  // discarded strictly in the addon mapping — while absent-vs-corrupt
  // disagreements fail closed unsupported.
  const normalizeLimit = (raw: unknown, absentValue: number | null): number | string | null => {
    if (raw === undefined || raw === null) return absentValue;
    return parseStrictInteger(raw) ?? "__invalid__";
  };
  const normalize = (v: any) => (Array.isArray(v?.addon) ? v.addon : []).map((a: any) => ({
    addon_group_id: scalarId(a?.addon_group_id) ?? "",
    addon_item_selection_min: normalizeLimit(a?.addon_item_selection_min, 0),
    addon_item_selection_max: normalizeLimit(a?.addon_item_selection_max, null),
  })).sort((a: any, b: any) => a.addon_group_id.localeCompare(b.addon_group_id));
  if (!active.length) return { attachments: [], unsupported: false };
  const attachments = normalize(active[0]);
  const same = active.every((v: any) => JSON.stringify(normalize(v)) === JSON.stringify(attachments));
  return { attachments: same ? attachments : [], unsupported: !same };
}

export interface DetailedCustomizations {
  groups: MappedGroup[] | null;
  census: CustomizationMappingCensus;
}

/**
 * The item's `customizations` array, or null when it has neither add-ons nor
 * variations. Null means "write nothing": a doc the push does not enrich must
 * keep whatever a partner set on it. The detailed form also returns the
 * hazard census the webhook writes to the sync log and honours via
 * `census.forceItemUnsellable`.
 */
export function buildItemCustomizationsDetailed(
  item: any,
  addonGroupsById: Map<string, any>
): DetailedCustomizations {
  const census = emptyCustomizationCensus();
  const scoped = variationAddonContract(item);
  const itemAttachments = Array.isArray(item?.addon) ? item.addon : [];
  const groups = scoped.unsupported ? [] : addonGroupsDetailed({ addon: [
    ...itemAttachments,
    ...scoped.attachments.filter(a => !itemAttachments.some((existing: any) => (scalarId(existing?.addon_group_id) ?? "") === a.addon_group_id)),
  ] }, addonGroupsById, census);
  const variation = variationGroupDetailed(item, census);
  if (variation) groups.unshift(variation);
  census.forceItemUnsellable =
    census.variationDeclaredButUnusable ||
    census.requiredAddonUnsatisfiableGroups > 0 ||
    census.addonGroupsDroppedInvalidLimits > 0;
  return { groups: groups.length > 0 ? groups : null, census };
}

export function buildItemCustomizations(
  item: any,
  addonGroupsById: Map<string, any>
): MappedGroup[] | null {
  return buildItemCustomizationsDetailed(item, addonGroupsById).groups;
}

