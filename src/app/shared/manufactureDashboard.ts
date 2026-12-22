/**
 * The Manufacture Dashboard's worked-out figures.
 *
 * Kept free of the database and of env.ts so the tests run in CI, which has no
 * .env (see CLAUDE.md). The service reads the rows; everything here decides
 * what they mean.
 */

/** Bangladesh is UTC+6 all year - no daylight saving - and the VPS runs on UTC. */
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Today's date in Bangladesh as YYYY-MM-DD. At 01:00 in Dhaka it is still yesterday in UTC. */
export function dhakaToday(now: Date = new Date()): string {
    return new Date(now.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
}

/** A real calendar day written YYYY-MM-DD: 2026-02-30 is not one. */
export function isDay(value: unknown): value is string {
    if (typeof value !== "string" || !DAY.test(value)) return false;
    // Month 13 is an Invalid Date, whose toISOString throws rather than differs.
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** The day `days` after `day` (before, when negative). */
export function addDays(day: string, days: number): string {
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

export type DayRange = { from: string | null; to: string | null };

/**
 * Read the dashboard's ?from=&to= into a range, or say what is wrong with it.
 * Either end may be left out: no from is "since the first build", no to is "up
 * to now", neither is all time.
 */
export function parseDayRange(from: unknown, to: unknown): DayRange | { error: string } {
    const blank = (value: unknown) => value === undefined || value === null || value === "";
    if (!blank(from) && !isDay(from)) return { error: "from must be a date written YYYY-MM-DD" };
    if (!blank(to) && !isDay(to)) return { error: "to must be a date written YYYY-MM-DD" };
    const range: DayRange = { from: blank(from) ? null : (from as string), to: blank(to) ? null : (to as string) };
    if (range.from && range.to && range.from > range.to) return { error: "from must not be after to" };
    return range;
}

/** The `count` months ending with the one `day` falls in, oldest first, as YYYY-MM. */
export function lastMonths(day: string, count: number): string[] {
    const [year, month] = day.split("-").map(Number);
    const months: string[] = [];
    for (let back = count - 1; back >= 0; back--) {
        months.push(new Date(Date.UTC(year, month - 1 - back, 1)).toISOString().slice(0, 7));
    }
    return months;
}

/** The first day of the month after `month` (YYYY-MM), as YYYY-MM-DD: the open end of a month range. */
export function monthAfter(month: string): string {
    const [year, number] = month.split("-").map(Number);
    return new Date(Date.UTC(year, number, 1)).toISOString().slice(0, 10);
}

export type MonthRow = {
    month: string;
    builds: number;
    units: number;
    material_cost: number;
    extra_cost: number;
};

/**
 * One row per month, in order, with a month that had no builds as zeros.
 *
 * The query only returns months that had a build; without this a quiet month
 * would vanish from the chart and the bars either side of it would read as
 * consecutive.
 */
export function fillMonths(months: string[], rows: MonthRow[]): MonthRow[] {
    const byMonth = new Map(rows.map((row) => [row.month, row]));
    return months.map((month) => byMonth.get(month) ?? { month, builds: 0, units: 0, material_cost: 0, extra_cost: 0 });
}

/** How far back the use of a material is measured. */
export const USAGE_WINDOW_DAYS = 30;
/** Fewer days of stock than this, at that rate of use, is "running low". */
export const LOW_COVER_DAYS = 14;

export type MaterialStock = {
    product_id: string;
    product_code: string;
    product_name: string;
    unit: string;
    available_qty: number;
    /** Used by builds in the last USAGE_WINDOW_DAYS. */
    used_qty: number;
};

/** days_left is 0 for a material that has run out. */
export type RunningLow = MaterialStock & { days_left: number };

/**
 * Raw materials that have run out, or will within LOW_COVER_DAYS at the rate
 * builds used them over the last USAGE_WINDOW_DAYS.
 *
 * A product has no reorder level, so "low" is measured by use: 20 cft of wood
 * lasts months in a shop that uses 5 a month and three days in one that uses 5
 * a day. A material with stock that no build has used lately is therefore
 * never low. Run out comes first, then the fewest days left, then the busiest.
 */
export function runningLow(
    materials: MaterialStock[],
    { windowDays = USAGE_WINDOW_DAYS, coverDays = LOW_COVER_DAYS }: { windowDays?: number; coverDays?: number } = {},
): RunningLow[] {
    const low: RunningLow[] = [];
    for (const material of materials) {
        if (material.available_qty <= 0) {
            low.push({ ...material, days_left: 0 });
            continue;
        }
        if (material.used_qty <= 0) continue;
        const daysLeft = Math.floor((material.available_qty * windowDays) / material.used_qty);
        if (daysLeft < coverDays) low.push({ ...material, days_left: daysLeft });
    }
    return low.sort((a, b) =>
        a.days_left - b.days_left
        || b.used_qty - a.used_qty
        || a.product_name.localeCompare(b.product_name));
}
