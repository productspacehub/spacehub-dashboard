import { jakartaToday } from "./snapshots";
import { fetchSites, fetchUnits, fetchUnitTypes, paginate, pickTitle, type StoreganiseUnitType } from "./storeganise";

// Monthly retention cohorts from Storeganise unit rentals: the current month
// plus the 24 before it, each followed for up to 24 months.
export const MAX_OFFSET = 24;
export const COHORT_COUNT = MAX_OFFSET + 1;

// "customer": a customer counts as staying while they rent at least one unit
// (moving units isn't leaving; leaving and coming back counts as active
// again). "unit": every rental is followed on its own.
export type CohortMode = "customer" | "unit";

export type CohortRental = {
  id: string;
  ownerId: string;
  siteId: string;
  unitId?: string;
  state: string;
  startDate?: string;
  endDate?: string;
};

// A rental reduced to what the cohort needs. Dates are Jakarta calendar days
// ("YYYY-MM-DD"); end null = still renting.
export type Stay = { ownerId: string; siteId: string; unitId?: string; start: string; end: string | null };

export type CohortRow = {
  month: string; // "YYYY-MM"
  size: number;
  // Still renting at the end of month +k (today for the current month);
  // null where that month hasn't happened yet.
  active: (number | null)[];
};

export type CurvePoint = { offset: number; rate: number; cohorts: number; size: number };

export type CohortTable = {
  rows: CohortRow[]; // oldest first
  // Size-weighted retention over every cohort that has reached each month.
  curve: CurvePoint[];
  activeNow: number;
  // Customers/rentals whose first month is before the oldest cohort shown.
  before: number;
};

export type CohortReport = {
  generatedAt: string;
  today: string;
  sites: { id: string; name: string }[];
  // Unit types found on rented units (grouped by name), for the type filter;
  // empty when Storeganise's unit-type list couldn't be read.
  unitTypes: { key: string; name: string }[];
  // The unit type the tables below are limited to, or null for all types.
  unitType: string | null;
  // Retention per unit type, by site key ("all" + site ids) and mode — always
  // for every type, whatever `unitType` is.
  typeSummary: Record<string, Record<CohortMode, TypeSummaryRow[]>>;
  // Keyed by site id, plus "all".
  tables: Record<string, Record<CohortMode, CohortTable>>;
  // For the data-quality panel: what Storeganise says is occupied right now,
  // to compare with what the rental dates say.
  occupiedNow: Record<string, { units: number; customers: number }>;
  issues: StayIssues;
  // The rentals behind `issues`, to look up in Storeganise. No customer
  // names — rental id and unit are enough to find them there.
  flagged: FlaggedRentalRow[];
};

export type TypeSummaryRow = {
  key: string;
  name: string;
  // The Storeganise unit-type names grouped under this category.
  variants: string[];
  // Customers/rentals whose first month falls in the cohorts shown.
  size: number;
  // The average retention curve at the headline months.
  points: { offset: number; rate: number; cohorts: number }[];
};

export type FlaggedRentalRow = {
  kind: IssueKind;
  rentalId: string;
  siteName: string;
  unitName: string;
  startDate: string | null;
  endDate: string | null;
  // Days the end date has passed / is still ahead / the start is ahead.
  days: number | null;
};

const monthOf = (date: string) => date.slice(0, 7);

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const total = y * 12 + (m - 1) + n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

function lastDayOf(month: string): string {
  const [y, m] = month.split("-").map(Number);
  const day = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(day).padStart(2, "0")}`;
}

// Renting at the end of `point`: started on or before it and not yet ended.
// A rental ending on the last day of the month is gone by month end.
const activeAt = (stays: Stay[], point: string) => stays.some((s) => s.start <= point && (s.end === null || s.end > point));

export function buildCohortTable(stays: Stay[], mode: CohortMode, today: string): CohortTable {
  const groups =
    mode === "unit"
      ? stays.map((s) => [s])
      : Array.from(
          stays.reduce((m, s) => m.set(s.ownerId, [...(m.get(s.ownerId) ?? []), s]), new Map<string, Stay[]>()).values()
        );

  const current = monthOf(today);
  const oldest = addMonths(current, -MAX_OFFSET);
  const rowsByMonth = new Map<string, CohortRow>();
  for (let i = 0; i < COHORT_COUNT; i++) {
    const month = addMonths(oldest, i);
    const reached = MAX_OFFSET - i; // offsets that have happened (current month included)
    rowsByMonth.set(month, { month, size: 0, active: Array.from({ length: MAX_OFFSET + 1 }, (_, k) => (k <= reached ? 0 : null)) });
  }

  let activeNow = 0;
  let before = 0;
  for (const group of groups) {
    if (activeAt(group, today)) activeNow += 1;
    const first = group.reduce((min, s) => (s.start < min ? s.start : min), group[0].start);
    // A start date in the future (a booked move-in recorded as occupied) has
    // no cohort yet.
    if (first > today) continue;
    const cohort = monthOf(first);
    if (cohort < oldest) {
      before += 1;
      continue;
    }
    const row = rowsByMonth.get(cohort)!;
    row.size += 1;
    row.active.forEach((v, k) => {
      if (v === null) return;
      const month = addMonths(cohort, k);
      if (activeAt(group, month === current ? today : lastDayOf(month))) row.active[k] = v + 1;
    });
  }

  const rows = Array.from(rowsByMonth.values());
  const curve: CurvePoint[] = [];
  for (let k = 0; k <= MAX_OFFSET; k++) {
    let active = 0;
    let size = 0;
    let cohorts = 0;
    for (const r of rows) {
      if (r.active[k] === null || r.size === 0) continue;
      active += r.active[k]!;
      size += r.size;
      cohorts += 1;
    }
    if (size > 0) curve.push({ offset: k, rate: active / size, cohorts, size });
  }
  return { rows, curve, activeNow, before };
}

export type IssueKind = "occupiedPastEnd" | "endedFutureEnd" | "occupiedFutureStart" | "withoutStartDate" | "endedWithoutEndDate";

export type StayIssues = {
  // Left out: can't be placed in time.
  endedWithoutEndDate: number;
  withoutStartDate: number;
  occupiedWithoutStartDate: number; // of withoutStartDate
  // Occupied but starting after today: no cohort yet, not counted as renting.
  occupiedFutureStart: number;
  // Status and end date disagree; the status wins. Occupied although the end
  // date has passed: still renting. Ended although the end date is ahead:
  // gone as of today.
  occupiedPastEnd: number;
  endedFutureEnd: number;
};

export type FlaggedRental = { kind: IssueKind; rental: CohortRental };

// Only rentals that actually moved in: occupied now, or ended. Where status
// and dates disagree, Storeganise's status is the truth about now: an
// occupied rental counts up to today whatever its end date says, an ended
// one is gone by today at the latest. A rental without a start date can't be
// placed; an ended one without an end date can't say when it ended — both
// are left out. Every such rental is returned in `flagged`.
export function toStays(rentals: CohortRental[], today: string): { stays: Stay[]; issues: StayIssues; flagged: FlaggedRental[] } {
  const stays: Stay[] = [];
  const flagged: FlaggedRental[] = [];
  const issues: StayIssues = {
    endedWithoutEndDate: 0,
    withoutStartDate: 0,
    occupiedWithoutStartDate: 0,
    occupiedFutureStart: 0,
    occupiedPastEnd: 0,
    endedFutureEnd: 0,
  };
  const flag = (kind: IssueKind, rental: CohortRental) => {
    flagged.push({ kind, rental });
    if (kind !== "withoutStartDate") issues[kind] += 1;
  };
  for (const r of rentals) {
    if (!r.startDate) {
      issues.withoutStartDate += 1;
      if (r.state !== "ended") issues.occupiedWithoutStartDate += 1;
      flagged.push({ kind: "withoutStartDate", rental: r });
      continue;
    }
    const start = r.startDate.slice(0, 10);
    const end = r.endDate ? r.endDate.slice(0, 10) : null;
    if (r.state === "ended") {
      if (!end) {
        flag("endedWithoutEndDate", r);
        continue;
      }
      if (end > today) flag("endedFutureEnd", r);
      stays.push({ ownerId: r.ownerId, siteId: r.siteId, unitId: r.unitId, start, end: end > today ? today : end });
      continue;
    }
    if (start > today) flag("occupiedFutureStart", r);
    if (end && end <= today) flag("occupiedPastEnd", r);
    stays.push({ ownerId: r.ownerId, siteId: r.siteId, unitId: r.unitId, start, end: null });
  }
  return { stays, issues, flagged };
}

function daysBetween(from: string, to: string): number {
  const d = (s: string) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  return Math.round((d(to) - d(from)) / 86_400_000);
}

function toFlaggedRow(
  { kind, rental: r }: FlaggedRental,
  today: string,
  siteNames: Map<string, string>,
  unitNames: Map<string, string>
): FlaggedRentalRow {
  const start = r.startDate?.slice(0, 10) ?? null;
  const end = r.endDate?.slice(0, 10) ?? null;
  let days: number | null = null;
  if (kind === "occupiedPastEnd" && end) days = daysBetween(end, today);
  else if (kind === "endedFutureEnd" && end) days = daysBetween(today, end);
  else if (kind === "occupiedFutureStart" && start) days = daysBetween(today, start);
  return {
    kind,
    rentalId: r.id,
    siteName: siteNames.get(r.siteId) ?? r.siteId,
    unitName: (r.unitId && unitNames.get(r.unitId)) || r.unitId || "–",
    startDate: start,
    endDate: end,
    days,
  };
}

const FLAGGED_LIMIT = 500;
const KIND_ORDER: IssueKind[] = ["occupiedPastEnd", "endedFutureEnd", "occupiedFutureStart", "withoutStartDate", "endedWithoutEndDate"];

export const NO_TYPE_KEY = "__none__";
const NO_TYPE_NAME = "Tanpa tipe";
const SUMMARY_OFFSETS = [1, 3, 6, 12];

// Storeganise unit types are named "Category (size)", e.g. "Midi (2,86 m²)";
// the cohort groups them by category ("Midi"). A name without a parenthesis
// is its own category.
export function typeCategory(name: string): string {
  const clean = name.replace(/\s+/g, " ").trim();
  return clean.split("(")[0].trim() || clean;
}

export type UnitTypeGroup = { key: string; name: string; full: string };

const capitalised = (s: string) => (s[0] !== undefined && s[0] !== s[0].toLowerCase() ? 1 : 0);

// Unit type category of a rented unit. Categories match case-insensitively
// and show their most common spelling. Uses the unit's type today — a rental
// doesn't record the type it was rented as.
export function unitTypeResolver(
  units: { id: string; typeId?: string }[],
  unitTypes: StoreganiseUnitType[]
): (unitId: string | undefined) => UnitTypeGroup {
  const fullByTypeId = new Map(unitTypes.map((t) => [t.id, pickTitle(t.title, t.name ?? "").replace(/\s+/g, " ").trim()]));
  const spellings = new Map<string, Map<string, number>>();
  for (const full of fullByTypeId.values()) {
    if (!full) continue;
    const category = typeCategory(full);
    const counts = spellings.get(category.toLowerCase()) ?? new Map<string, number>();
    counts.set(category, (counts.get(category) ?? 0) + 1);
    spellings.set(category.toLowerCase(), counts);
  }
  const displayByKey = new Map(
    Array.from(spellings.entries()).map(([key, counts]) => [
      key,
      // Most used; on a tie, the capitalised one ("Midi" over "midi").
      Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || capitalised(b[0]) - capitalised(a[0]) || a[0].localeCompare(b[0]))[0][0],
    ])
  );
  const typeIdByUnit = new Map(units.map((u) => [u.id, u.typeId]));
  return (unitId) => {
    const typeId = unitId ? typeIdByUnit.get(unitId) : undefined;
    const full = typeId ? fullByTypeId.get(typeId) : undefined;
    if (!full) return { key: NO_TYPE_KEY, name: NO_TYPE_NAME, full: NO_TYPE_NAME };
    const key = typeCategory(full).toLowerCase();
    return { key, name: displayByKey.get(key) ?? typeCategory(full), full };
  };
}

export function summarizeByType(
  stays: Stay[],
  typeOf: (unitId: string | undefined) => UnitTypeGroup,
  mode: CohortMode,
  today: string
): TypeSummaryRow[] {
  const groups = new Map<string, { name: string; variants: Set<string>; stays: Stay[] }>();
  for (const stay of stays) {
    const t = typeOf(stay.unitId);
    const g = groups.get(t.key) ?? { name: t.name, variants: new Set<string>(), stays: [] };
    g.stays.push(stay);
    g.variants.add(t.full);
    groups.set(t.key, g);
  }
  return Array.from(groups.entries()).map(([key, g]) => {
    const table = buildCohortTable(g.stays, mode, today);
    return {
      key,
      name: g.name,
      variants: Array.from(g.variants).sort((a, b) => a.localeCompare(b, "id", { numeric: true })),
      size: table.rows.reduce((sum, r) => sum + r.size, 0),
      points: table.curve
        .filter((c) => SUMMARY_OFFSETS.includes(c.offset))
        .map((c) => ({ offset: c.offset, rate: c.rate, cohorts: c.cohorts })),
    };
  });
}

export async function getCohortReport(unitTypeKey: string | null = null): Promise<CohortReport> {
  const [allOccupied, allEnded, units, sites, unitTypes] = await Promise.all([
    paginate<CohortRental>("/v1/admin/unit-rentals?state=occupied"),
    paginate<CohortRental>("/v1/admin/unit-rentals?state=ended"),
    fetchUnits(),
    fetchSites(),
    // Fails soft: without type names the rest of the page still works.
    fetchUnitTypes().catch(() => [] as StoreganiseUnitType[]),
  ]);
  const today = jakartaToday();
  const typeOf = unitTypeResolver(units, unitTypes);
  const typesKnown = unitTypes.length > 0;

  // Every site and type found across all rentals, whatever the filter — so
  // the dropdowns don't change when a type is picked.
  const all = toStays([...allOccupied, ...allEnded], today);
  const siteIds = Array.from(new Set(all.stays.map((s) => s.siteId)));
  const typeSummary: CohortReport["typeSummary"] = {};
  const typeNames = new Map<string, string>();
  if (typesKnown) {
    for (const key of ["all", ...siteIds]) {
      const subset = key === "all" ? all.stays : all.stays.filter((s) => s.siteId === key);
      typeSummary[key] = {
        customer: summarizeByType(subset, typeOf, "customer", today),
        unit: summarizeByType(subset, typeOf, "unit", today),
      };
    }
    for (const s of all.stays) {
      const t = typeOf(s.unitId);
      typeNames.set(t.key, t.name);
    }
  }
  const unitType = typesKnown && unitTypeKey && typeNames.has(unitTypeKey) ? unitTypeKey : null;

  const inType = (unitId: string | undefined) => unitType === null || typeOf(unitId).key === unitType;
  const occupied = allOccupied.filter((r) => inType(r.unitId));
  const ended = allEnded.filter((r) => inType(r.unitId));
  const { stays, issues, flagged } = unitType === null ? all : toStays([...occupied, ...ended], today);

  const nameById = new Map(sites.map((s) => [s.id, pickTitle(s.title, s.code ?? s.id)]));
  const unitNameById = new Map(units.map((u) => [u.id, u.name ?? ""]));
  const tables: CohortReport["tables"] = {};
  const occupiedNow: CohortReport["occupiedNow"] = {};
  for (const key of ["all", ...siteIds]) {
    const subset = key === "all" ? stays : stays.filter((s) => s.siteId === key);
    tables[key] = { customer: buildCohortTable(subset, "customer", today), unit: buildCohortTable(subset, "unit", today) };
    const occ = key === "all" ? occupied : occupied.filter((r) => r.siteId === key);
    occupiedNow[key] = {
      units: units.filter((u) => u.state === "occupied" && (key === "all" || u.siteId === key) && inType(u.id)).length,
      customers: new Set(occ.map((r) => r.ownerId)).size,
    };
  }

  return {
    generatedAt: new Date().toISOString(),
    today,
    sites: siteIds.map((id) => ({ id, name: nameById.get(id) ?? id })).sort((a, b) => a.name.localeCompare(b.name)),
    unitTypes: Array.from(typeNames.entries())
      .map(([key, name]) => ({ key, name }))
      .sort((a, b) => (a.key === NO_TYPE_KEY ? 1 : b.key === NO_TYPE_KEY ? -1 : a.name.localeCompare(b.name))),
    unitType,
    typeSummary,
    tables,
    occupiedNow,
    issues,
    flagged: flagged
      .map((f) => toFlaggedRow(f, today, nameById, unitNameById))
      .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || (b.days ?? 0) - (a.days ?? 0))
      .slice(0, FLAGGED_LIMIT),
  };
}
