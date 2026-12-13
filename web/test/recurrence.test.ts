// Every client must pass shared/vectors/recurrence.json (SPEC §11).
import { describe, expect, test } from "bun:test";
import vectors from "../../shared/vectors/recurrence.json";
import { complete, effectiveDue, nagTimes, upcoming, type Nag, type RepeatRule } from "../src/recurrence";
import { fmtInstant, parseInstant, toInstant, parseLocal } from "../src/time";

describe("next", () => {
	for (const c of vectors.next) {
		test(c.name, () => {
			const got = upcoming(c.repeat as RepeatRule, c.time_zone, parseInstant(c.after), 6).map(fmtInstant);
			expect(got).toEqual(c.expect);
		});
	}
});

describe("effective_due", () => {
	for (const c of vectors.effective_due) {
		test(c.name, () => {
			const got = effectiveDue(c.repeat as RepeatRule, c.time_zone, parseInstant(c.due_at), parseInstant(c.now));
			expect(fmtInstant(got)).toBe(c.expect);
		});
	}
});

describe("complete", () => {
	for (const c of vectors.complete) {
		test(c.name, () => {
			const got = complete(c.repeat as RepeatRule, c.time_zone, parseInstant(c.due_at), parseInstant(c.completed_at));
			expect(got).toEqual(c.expect as typeof got);
		});
	}
});

describe("nag", () => {
	for (const c of vectors.nag) {
		test(c.name, () => {
			expect(nagTimes(c.nag as Nag, parseInstant(c.fired_at)).map(fmtInstant)).toEqual(c.expect);
		});
	}
});

describe("wall time", () => {
	test("spring gap resolves forward", () => {
		// 02:30 doesn't exist in Bratislava on 2026-03-29; it becomes 03:30 CEST = 01:30Z.
		expect(fmtInstant(toInstant(parseLocal("2026-03-29T02:30"), "Europe/Bratislava"))).toBe("2026-03-29T01:30:00Z");
	});
	test("autumn overlap takes the earlier instant", () => {
		expect(fmtInstant(toInstant(parseLocal("2026-10-25T02:30"), "Europe/Bratislava"))).toBe("2026-10-25T00:30:00Z");
	});
});
