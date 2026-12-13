// Wall time in IANA zones without a date library (SPEC §5.1).
//
// A "wall" value is milliseconds since 1970 of the local date and time read as if it were UTC:
// 2026-03-01T09:00 in any zone is Date.UTC(2026, 2, 1, 9, 0). Calendar arithmetic on wall values uses
// the UTC getters, so days and months never shift with DST. An "instant" is a real epoch millisecond.

const MINUTE = 60_000;
export const DAY = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
	let f = formatters.get(tz);
	if (!f) {
		f = new Intl.DateTimeFormat("en-US", {
			timeZone: tz,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		});
		formatters.set(tz, f);
	}
	return f;
}

export function isValidZone(tz: string): boolean {
	return canonicalZone(tz) !== undefined;
}

/** The canonical IANA name ("europe/bratislava" → "Europe/Bratislava"), or undefined for anything the apps
 *  can't use: unknown names, offsets like "+01:00" and bare abbreviations Intl knows but the tz database has no zone for. */
export function canonicalZone(tz: string): string | undefined {
	const name = tz.trim();
	if (/^(utc|gmt|etc\/(utc|gmt))$/i.test(name)) return "UTC";
	if (!name || /^[+-]|^(gmt|utc)[+-]/i.test(name)) return undefined;
	let resolved: string;
	try {
		resolved = new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
		formatter(resolved);
	} catch {
		return undefined;
	}
	return resolved.includes("/") ? resolved : undefined;
}

/** The zone's UTC offset at an instant, in ms (Bratislava in winter: +3 600 000). */
export function offsetAt(instant: number, tz: string): number {
	const parts: Record<string, number> = {};
	for (const p of formatter(tz).formatToParts(new Date(instant))) {
		if (p.type !== "literal") parts[p.type] = Number(p.value);
	}
	const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
	return wall - Math.floor(instant / 1000) * 1000;
}

export function toWall(instant: number, tz: string): number {
	return instant + offsetAt(instant, tz);
}

/** Wall time → instant. Gaps resolve forward, overlaps take the earlier instant (java.time, Foundation,
 *  Python fold=0). */
export function toInstant(wall: number, tz: string): number {
	const before = offsetAt(wall - DAY, tz);
	const after = offsetAt(wall + DAY, tz);
	if (before === after) return wall - before;
	if (offsetAt(wall - before, tz) === before) return wall - before;
	if (offsetAt(wall - after, tz) === after) return wall - after;
	return wall - before; // in the gap: the pre-transition offset lands after it
}

// ---------- parsing / formatting ----------

const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]00:?00)$/;

/** "2026-03-01T09:00" → wall ms. */
export function parseLocal(s: string): number {
	const m = LOCAL.exec(s);
	if (!m) throw new Error(`Not a local date-time: ${s}`);
	return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
}

export function fmtLocal(wall: number): string {
	return new Date(wall).toISOString().slice(0, 16);
}

/** "2026-03-01T08:00:00Z" (or with fractional seconds / +00:00, as servers return) → instant ms. */
export function parseInstant(s: string): number {
	if (INSTANT.test(s)) return Date.parse(s.replace(/\+00:?00$/, "Z"));
	const t = Date.parse(s);
	if (Number.isNaN(t)) throw new Error(`Not an instant: ${s}`);
	return t;
}

export function fmtInstant(instant: number): string {
	return new Date(Math.floor(instant / 1000) * 1000).toISOString().replace(".000Z", "Z");
}

/** "09:30" → minutes after midnight. */
export function parseHM(s: string): number {
	const m = /^(\d{1,2}):(\d{2})$/.exec(s);
	if (!m || +m[1] > 23 || +m[2] > 59) throw new Error(`Not a time of day: ${s}`);
	return +m[1] * 60 + +m[2];
}

// ---------- calendar helpers on wall values ----------

export const dayStart = (wall: number) => Math.floor(wall / DAY) * DAY;
export const timeOfDay = (wall: number) => wall - dayStart(wall);
/** ISO weekday, 1 = Monday … 7 = Sunday. */
export const isoWeekday = (wall: number) => ((new Date(wall).getUTCDay() + 6) % 7) + 1;
export const addMinutes = (wall: number, n: number) => wall + n * MINUTE;

function daysInMonth(year: number, month0: number): number {
	return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

/** Adds months to a wall time, putting it on `day` clamped to the month's length (Jan 31 → Feb 28). */
export function addMonths(wall: number, months: number, day: number): number {
	const d = new Date(wall);
	const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + months;
	const year = Math.floor(total / 12);
	const month0 = total - year * 12;
	return Date.UTC(year, month0, Math.min(day, daysInMonth(year, month0))) + timeOfDay(wall);
}

/** "2026-03-01" → wall ms of that midnight. */
export function parseDate(s: string): number {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
	if (!m) throw new Error(`Not a date: ${s}`);
	const wall = Date.UTC(+m[1], +m[2] - 1, +m[3]);
	if (fmtDate(wall) !== s) throw new Error(`Not a date: ${s}`);
	return wall;
}

export const fmtDate = (wall: number) => new Date(wall).toISOString().slice(0, 10);
