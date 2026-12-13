// Repeat rules (SPEC §5), a port of shared/reference/recurrence.py. Must pass shared/vectors/recurrence.json
// like the Swift and Kotlin ports (test/recurrence.test.ts).
import {
	DAY,
	addMinutes,
	addMonths,
	dayStart,
	fmtInstant,
	fmtLocal,
	isoWeekday,
	parseDate,
	parseHM,
	parseLocal,
	timeOfDay,
	toInstant,
	toWall,
} from "./time";

export type Unit = "minute" | "hour" | "day" | "week" | "month" | "year";

export interface RepeatRule {
	unit: Unit;
	interval?: number;
	anchor: string;
	weekdays?: number[];
	window?: { start: string; end: string };
	end?: { type: "never" } | { type: "on"; date: string } | { type: "after"; count: number };
	from?: "due" | "completion";
	advance?: "complete" | "auto";
	completed_count?: number;
}

export interface Nag {
	every_minutes: number;
	max?: number | null;
}

/** Stops a malformed rule (a window that never matches, say) from looping forever. */
const MAX_STEPS = 200_000;

/** Every occurrence of the series as an instant, ascending from the anchor. Ignores `end`. */
export function* generate(rule: RepeatRule, tz: string): Generator<number> {
	const anchor = parseLocal(rule.anchor);
	const n = rule.interval ?? 1;
	if (!Number.isInteger(n) || n < 1) throw new Error("interval must be a whole number ≥ 1");
	const weekdays = [...new Set(rule.weekdays ?? [])].sort((a, b) => a - b);
	let steps = 0;
	const guard = () => {
		if (++steps > MAX_STEPS) throw new Error("This repeat rule has no next occurrence");
	};

	switch (rule.unit) {
		case "minute":
		case "hour": {
			const stepMin = n * (rule.unit === "minute" ? 1 : 60);
			if (rule.window) {
				const ws = parseHM(rule.window.start);
				const we = parseHM(rule.window.end);
				for (let d = dayStart(anchor); ; d += DAY) {
					guard();
					if (weekdays.length && !weekdays.includes(isoWeekday(d))) continue;
					for (let t = addMinutes(d, ws); dayStart(t) === d && timeOfDay(t) <= we * 60_000; t = addMinutes(t, stepMin)) {
						guard();
						if (t >= anchor) yield toInstant(t, tz);
					}
				}
			}
			// Absolute durations: DST does not shift the rhythm. Every step is an occurrence, so no guard: a
			// series every minute for a year is long but always moves on.
			const start = toInstant(anchor, tz);
			for (let k = 0; ; k++) yield start + k * stepMin * 60_000;
		}
		case "day":
			for (let k = 0; ; k++) {
				guard();
				yield toInstant(anchor + k * n * DAY, tz);
			}
		case "week": {
			if (!weekdays.length) {
				for (let k = 0; ; k++) {
					guard();
					yield toInstant(anchor + k * n * 7 * DAY, tz);
				}
			}
			const week0 = dayStart(anchor) - (isoWeekday(anchor) - 1) * DAY;
			for (let w = 0; ; w++) {
				for (const wd of weekdays) {
					guard();
					const t = week0 + (w * n * 7 + wd - 1) * DAY + timeOfDay(anchor);
					if (t >= anchor) yield toInstant(t, tz);
				}
			}
		}
		case "month":
		case "year": {
			const months = n * (rule.unit === "year" ? 12 : 1);
			const day = new Date(anchor).getUTCDate();
			for (let k = 0; ; k++) {
				guard();
				yield toInstant(addMonths(anchor, k * months, day), tz);
			}
		}
		default:
			throw new Error(`Unknown repeat unit: ${(rule as RepeatRule).unit}`);
	}
}

function withinEnd(rule: RepeatRule, instant: number, tz: string): boolean {
	if (rule.end?.type === "on") return dayStart(toWall(instant, tz)) <= parseDate(rule.end.date);
	return true; // "never"; "after" is counted in completions
}

/** First occurrence strictly after `after`, or null when the series has ended. */
export function nextAfter(rule: RepeatRule, tz: string, after: number): number | null {
	for (const occ of generate(rule, tz)) {
		if (!withinEnd(rule, occ, tz)) return null;
		if (occ > after) return occ;
	}
	return null;
}

export function upcoming(rule: RepeatRule, tz: string, after: number, limit: number): number[] {
	const out: number[] = [];
	let t = after;
	while (out.length < limit) {
		const next = nextAfter(rule, tz, t);
		if (next === null) break;
		out.push(next);
		t = next;
	}
	return out;
}

/** advance "auto": the latest occurrence ≤ now that is ≥ due_at; otherwise due_at itself (§5.2). */
export function effectiveDue(rule: RepeatRule | null | undefined, tz: string, dueAt: number, now: number): number {
	if (!rule || (rule.advance ?? "complete") !== "auto" || now < dueAt) return dueAt;
	// One pass over the series, like the Swift and Kotlin ports: an auto-advancing reminder keeps its stored
	// due until it is ticked off, so restarting from the anchor for every slot would grow quadratically.
	let cur = dueAt;
	for (const occ of generate(rule, tz)) {
		if (occ <= dueAt) continue;
		if (!withinEnd(rule, occ, tz) || occ > now) return cur;
		cur = occ;
	}
	return cur;
}

export interface Completion {
	completed: boolean;
	due_at: string;
	repeat: RepeatRule;
}

/** What completing a repeating reminder does (§5.3). */
export function complete(input: RepeatRule, tz: string, dueAt: number, completedAt: number): Completion {
	const rule: RepeatRule = structuredClone(input);
	const count = (rule.completed_count ?? 0) + 1;
	rule.completed_count = count;
	const current = effectiveDue(rule, tz, dueAt, completedAt);

	if (rule.end?.type === "after" && count >= rule.end.count) {
		return { completed: true, due_at: fmtInstant(current), repeat: rule };
	}

	if ((rule.from ?? "due") === "completion") {
		const n = rule.interval ?? 1;
		const anchorTime = timeOfDay(parseLocal(rule.anchor));
		let next: number;
		let newAnchor: number;
		if (rule.unit === "minute" || rule.unit === "hour") {
			next = completedAt + n * (rule.unit === "minute" ? 1 : 60) * 60_000;
			newAnchor = toWall(next, tz);
		} else {
			const base = dayStart(toWall(completedAt, tz)) + anchorTime;
			const day = new Date(base).getUTCDate();
			if (rule.unit === "day") newAnchor = base + n * DAY;
			else if (rule.unit === "week") newAnchor = base + n * 7 * DAY;
			else if (rule.unit === "month") newAnchor = addMonths(base, n, day);
			else newAnchor = addMonths(base, n * 12, day);
			next = toInstant(newAnchor, tz);
		}
		rule.anchor = fmtLocal(newAnchor - (newAnchor % 60_000));
		if (!withinEnd(rule, next, tz)) return { completed: true, due_at: fmtInstant(current), repeat: rule };
		return { completed: false, due_at: fmtInstant(next), repeat: rule };
	}

	const next = nextAfter(rule, tz, current);
	if (next === null) return { completed: true, due_at: fmtInstant(current), repeat: rule };
	return { completed: false, due_at: fmtInstant(next), repeat: rule };
}

/** Alert again every N minutes after the first alert, up to `max` times (null: 24 h worth, at most 48). */
export function nagTimes(nag: Nag, firedAt: number): number[] {
	const every = nag.every_minutes;
	const max = nag.max ?? Math.min(48, Math.floor((24 * 60) / every));
	return Array.from({ length: max }, (_, i) => firedAt + every * (i + 1) * 60_000);
}

/** The anchor the apps store for a due date: its wall time in the reminder's zone ("2026-11-14T09:00"). */
export function anchorFor(dueAt: number, tz: string): string {
	const wall = toWall(dueAt, tz);
	return fmtLocal(wall - (wall % 60_000));
}
