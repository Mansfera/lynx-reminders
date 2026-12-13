// What Claude can do with Lynx Reminders, on top of PostgREST. The rules are the apps' (SPEC §2, §5, §7):
// same rows, same repeat logic, same smart lists. Devices pick the changes up through Realtime and
// schedule the alerts themselves (§1: the server stores rules, never fires them).
import { Db, inList, quote } from "./db";
import type { User } from "./auth";
import { anchorFor, complete, effectiveDue, nextAfter, type Nag, type RepeatRule, type Unit } from "./recurrence";
import { canonicalZone, dayStart, fmtDate, fmtInstant, parseDate, parseHM, parseInstant, toInstant, toWall } from "./time";

export class UserError extends Error {}

export const COLORS = ["ink", "slate", "blue", "green", "yellow", "orange", "red", "pink", "brown"] as const;
export const ICONS = ["list", "cart", "house", "briefcase", "book", "heart", "star", "flag", "gift", "plane", "leaf", "bolt"] as const;
export const PRIORITIES = ["none", "low", "medium", "high"] as const;
export const VIEWS = ["today", "scheduled", "all", "flagged", "goals", "completed", "assigned_to_me", "shared_with_me", "everything"] as const;
export type View = (typeof VIEWS)[number];
type Priority = (typeof PRIORITIES)[number];

interface ListRow {
	id: string;
	owner_id: string;
	name: string;
	color: string;
	icon: string;
	sort_order: number;
	created_at: string;
	deleted_at: string | null;
}

interface MemberRow {
	list_id: string;
	user_id: string;
	role: "owner" | "editor";
	profile: { email: string; display_name: string } | null;
}

interface Location {
	name: string;
	address?: string | null;
	lat: number;
	lon: number;
	radius: number;
	on: "arrive" | "leave";
}

export interface ReminderRow {
	id: string;
	list_id: string;
	parent_id: string | null;
	created_by: string | null;
	assignee_id: string | null;
	title: string;
	notes: string | null;
	url: string | null;
	priority: number;
	flagged: boolean;
	completed_at: string | null;
	completed_by: string | null;
	due_at: string | null;
	all_day: boolean;
	time_zone: string;
	early_alert_minutes: number | null;
	repeat: RepeatRule | null;
	nag: Nag | null;
	location: Location | null;
	bluetooth: { name: string; on: "connect" | "disconnect"; ids?: Record<string, string> } | null;
	app_trigger: { name: string; on: "open"; apple?: string; android?: string } | null;
	sort_order: number;
	created_at: string;
	updated_at: string;
	deleted_at: string | null;
}

export interface RepeatInput {
	unit: Unit;
	interval?: number;
	weekdays?: number[];
	window?: { start: string; end: string };
	end?: { type: "never" } | { type: "on"; date: string } | { type: "after"; count: number };
	from?: "due" | "completion";
	advance?: "complete" | "auto";
}

export interface ReminderInput {
	title?: string;
	notes?: string | null;
	url?: string | null;
	list?: string;
	due?: string | null;
	time_zone?: string;
	priority?: Priority;
	flagged?: boolean;
	early_alert_minutes?: number | null;
	repeat?: RepeatInput | null;
	nag?: Nag | null;
	location?: (Omit<Location, "radius"> & { radius?: number }) | null;
	bluetooth?: { name: string; on: "connect" | "disconnect" } | null;
	app_opened?: { name: string } | null;
}

export interface ListQuery {
	view?: View;
	list?: string;
	query?: string;
	due_from?: string;
	due_to?: string;
	limit?: number;
}

const WEEKDAY = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function checkZone(tz: string): string {
	const name = canonicalZone(tz);
	if (!name) throw new UserError(`Unknown time zone: ${tz}. Use an IANA name like Europe/Bratislava, not an offset or abbreviation.`);
	return name;
}

export class Lynx {
	private zoneCache?: string;
	private zoneGuessed = false;
	private listCache?: ListRow[];
	private readonly zoneOverride?: string;

	constructor(
		private readonly db: Db,
		private readonly user: User,
		private readonly now: number = Date.now(),
		zoneOverride?: string,
	) {
		if (zoneOverride) this.zoneOverride = checkZone(zoneOverride);
	}

	// ---------- context ----------

	/** The person's zone: the one Claude passed, else the zone of their latest dated reminder, else UTC. */
	async zone(): Promise<string> {
		if (this.zoneOverride) return this.zoneOverride;
		if (this.zoneCache) return this.zoneCache;
		const rows = await this.db.select<{ time_zone: string }>("reminders", {
			select: "time_zone",
			created_by: `eq.${this.user.id}`,
			due_at: "not.is.null",
			time_zone: "neq.UTC",
			order: "updated_at.desc",
			limit: 1,
		});
		const tz = rows[0] && canonicalZone(rows[0].time_zone);
		this.zoneGuessed = !tz;
		this.zoneCache = tz ?? "UTC";
		return this.zoneCache;
	}

	private async lists(): Promise<ListRow[]> {
		this.listCache ??= await this.db.select<ListRow>("lists", {
			select: "id,owner_id,name,color,icon,sort_order,created_at,deleted_at",
			deleted_at: "is.null",
			order: "sort_order.asc,created_at.asc",
		});
		return this.listCache;
	}

	/** A list by id, exact name (any case), or a name that only one list starts with. */
	private async resolveList(ref: string): Promise<ListRow> {
		const lists = await this.lists();
		const key = ref.trim().toLowerCase();
		const hit =
			lists.find((l) => l.id === ref.trim()) ??
			lists.find((l) => l.name.toLowerCase() === key) ??
			unique(lists.filter((l) => l.name.toLowerCase().startsWith(key))) ??
			unique(lists.filter((l) => l.name.toLowerCase().includes(key)));
		if (!hit) {
			const names = lists.map((l) => `"${l.name}"`).join(", ") || "none yet";
			throw new UserError(`No list matches "${ref}". Lists: ${names}.`);
		}
		return hit;
	}

	/** Where a reminder goes when no list is named: "Reminders", else the first list, else a new "Reminders". */
	private async defaultList(): Promise<ListRow> {
		const lists = await this.lists();
		const own = lists.filter((l) => l.owner_id === this.user.id);
		const hit = own.find((l) => l.name.toLowerCase() === "reminders") ?? own[0] ?? lists[0];
		if (hit) return hit;
		const created = await this.insertList({ name: "Reminders", color: "ink", icon: "list" });
		return created;
	}

	// ---------- reading ----------

	async overview() {
		const tz = await this.zone();
		const [lists, members, open] = await Promise.all([
			this.lists(),
			this.members(),
			this.db.selectAll<ReminderRow>("reminders", {
				select: "id,list_id,parent_id,due_at,all_day,time_zone,repeat,flagged,assignee_id",
				deleted_at: "is.null",
				completed_at: "is.null",
			}),
		]);
		const today = dayStart(toWall(this.now, tz));
		let dueToday = 0;
		let overdue = 0;
		for (const r of open) {
			const d = this.dueInfo(r, tz);
			if (d && d.day <= today) dueToday++;
			if (d?.overdue) overdue++;
		}
		const wall = toWall(this.now, tz);
		return {
			account: this.user.email,
			now: `${fmtDate(wall)} ${hm(wall)} (${weekday(wall)})`,
			time_zone: tz,
			time_zone_guessed: this.zoneGuessed
				? "No dated reminders yet, so this is UTC. Ask the person where they are, then pass time_zone on every call."
				: undefined,
			counts: {
				today: dueToday,
				overdue,
				scheduled: open.filter((r) => r.due_at).length,
				all: open.filter((r) => !r.parent_id).length,
				flagged: open.filter((r) => r.flagged).length,
				assigned_to_me: open.filter((r) => r.assignee_id === this.user.id).length,
			},
			lists: lists.map((l) => this.describeList(l, members, open)),
		};
	}

	async listLists() {
		const [lists, members, open] = await Promise.all([
			this.lists(),
			this.members(),
			this.db.selectAll<ReminderRow>("reminders", {
				select: "id,list_id,parent_id",
				deleted_at: "is.null",
				completed_at: "is.null",
				parent_id: "is.null",
			}),
		]);
		return lists.map((l) => this.describeList(l, members, open));
	}

	private members(): Promise<MemberRow[]> {
		return this.db.select<MemberRow>("list_members", { select: "list_id,user_id,role,profile:profiles(email,display_name)" });
	}

	private describeList(l: ListRow, members: MemberRow[], open: ReminderRow[]) {
		const others = members.filter((m) => m.list_id === l.id && m.user_id !== this.user.id);
		return compact({
			id: l.id,
			name: l.name,
			color: l.color,
			icon: l.icon,
			open: open.filter((r) => r.list_id === l.id && !r.parent_id).length,
			mine: l.owner_id === this.user.id ? undefined : false,
			shared_with: others.length ? others.map((m) => m.profile?.email ?? m.user_id) : undefined,
		});
	}

	async listReminders(q: ListQuery) {
		const tz = await this.zone();
		const view: View = q.view ?? (q.query ? "everything" : "all");
		const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
		const filters: Record<string, string | number> = { select: "*", deleted_at: "is.null" };
		let rows: ReminderRow[];

		if (q.list) filters.list_id = `eq.${(await this.resolveList(q.list)).id}`;
		if (q.query?.trim()) {
			const p = quote(`*${q.query.trim()}*`);
			filters.or = `(title.ilike.${p},notes.ilike.${p})`;
		}
		const open = () => (filters.completed_at = "is.null");
		switch (view) {
			case "today":
			case "scheduled":
				open();
				filters.due_at = "not.is.null";
				break;
			case "all":
			case "goals":
				open();
				filters.parent_id = "is.null";
				break;
			case "flagged":
				open();
				filters.flagged = "is.true";
				break;
			case "completed":
				filters.completed_at = "not.is.null";
				filters.order = "completed_at.desc";
				break;
			case "assigned_to_me":
				open();
				filters.assignee_id = `eq.${this.user.id}`;
				break;
			case "shared_with_me":
				filters.parent_id = "is.null";
				break;
			case "everything":
				break;
		}

		if (view === "shared_with_me") {
			const [shares, members] = await Promise.all([
				this.db.select<{ reminder_id: string }>("reminder_shares", { select: "reminder_id", user_id: `eq.${this.user.id}` }),
				this.members(),
			]);
			const ids = shares.map((s) => s.reminder_id);
			const myLists = new Set(members.filter((m) => m.user_id === this.user.id).map((m) => m.list_id));
			rows = ids.length ? await this.db.select<ReminderRow>("reminders", { ...filters, id: inList(ids) }) : [];
			rows = rows.filter((r) => r.created_by !== this.user.id && !myLists.has(r.list_id));
		} else {
			rows = await this.db.selectAll<ReminderRow>("reminders", filters);
		}

		const dueCache = new Map<string, ReturnType<Lynx["dueInfo"]>>();
		const due = (r: ReminderRow) => {
			if (!dueCache.has(r.id)) dueCache.set(r.id, this.dueInfo(r, tz));
			return dueCache.get(r.id);
		};
		const today = dayStart(toWall(this.now, tz));
		const from = q.due_from ? parseDateInput(q.due_from, "due_from") : undefined;
		const to = q.due_to ? parseDateInput(q.due_to, "due_to") : undefined;
		if (from !== undefined || to !== undefined) {
			rows = rows.filter((r) => {
				const d = due(r);
				return d && (from === undefined || d.day >= from) && (to === undefined || d.day <= to);
			});
		}
		if (view === "today") rows = rows.filter((r) => (due(r)?.day ?? Infinity) <= today);

		const progress = await this.subtaskProgress(rows.filter((r) => !r.parent_id).map((r) => r.id));
		if (view === "goals") rows = rows.filter((r) => progress.has(r.id));

		const lists = await this.lists();
		const listOrder = new Map(lists.map((l, i) => [l.id, i]));
		const byOrder = (a: ReminderRow, b: ReminderRow) =>
			(listOrder.get(a.list_id) ?? 1e9) - (listOrder.get(b.list_id) ?? 1e9) || a.sort_order - b.sort_order || a.created_at.localeCompare(b.created_at);
		const byDue = (a: ReminderRow, b: ReminderRow) =>
			(due(a)?.at ?? Infinity) - (due(b)?.at ?? Infinity) || byOrder(a, b);
		if (view === "today" || view === "scheduled" || view === "assigned_to_me" || from !== undefined || to !== undefined) rows.sort(byDue);
		else if (view !== "completed") rows.sort((a, b) => Number(!!a.completed_at) - Number(!!b.completed_at) || byOrder(a, b));

		const total = rows.length;
		const shown = rows.slice(0, limit);
		const titles = await this.goalTitles(shown);
		return compact({
			view,
			time_zone: tz,
			total,
			truncated: total > shown.length ? `showing the first ${shown.length}; raise limit or narrow the search` : undefined,
			reminders: shown.map((r) => this.describe(r, tz, lists, progress, titles)),
		});
	}

	async getReminder(id: string) {
		const tz = await this.zone();
		const r = await this.load(id);
		const [subs, shares, lists] = await Promise.all([
			this.db.select<ReminderRow>("reminders", {
				select: "id,title,completed_at,due_at,all_day,time_zone,repeat,sort_order,created_at,parent_id,list_id,flagged,priority",
				parent_id: `eq.${r.id}`,
				deleted_at: "is.null",
				order: "sort_order.asc,created_at.asc",
			}),
			this.db.select<{ user_id: string; profile: { email: string } | null }>("reminder_shares", {
				select: "user_id,profile:profiles(email)",
				reminder_id: `eq.${r.parent_id ?? r.id}`,
			}),
			this.lists(),
		]);
		const progress = new Map(subs.length ? [[r.id, `${subs.filter((s) => s.completed_at).length}/${subs.length}`]] : []);
		const titles = await this.goalTitles([r]);
		return compact({
			...this.describe(r, tz, lists, progress, titles),
			list_id: r.list_id,
			time_zone: r.time_zone,
			repeat_rule: r.repeat ?? undefined,
			subtasks: subs.length ? subs.map((s) => compact({ id: s.id, title: s.title, done: !!s.completed_at, due: this.dueInfo(s, tz)?.text })) : undefined,
			shared_with: shares.length ? shares.map((s) => s.profile?.email ?? s.user_id) : undefined,
			created_at: this.localTime(r.created_at, tz),
			updated_at: this.localTime(r.updated_at, tz),
		});
	}

	private async load(id: string): Promise<ReminderRow> {
		if (!isUuid(id)) throw new UserError(`Not a reminder id: ${id}. Find ids with list_reminders.`);
		const [r] = await this.db.select<ReminderRow>("reminders", { select: "*", id: `eq.${id}`, deleted_at: "is.null" });
		if (!r) throw new UserError(`No reminder with id ${id} (deleted, or not shared with this account).`);
		return r;
	}

	private async subtaskProgress(ids: string[]): Promise<Map<string, string>> {
		const out = new Map<string, string>();
		if (!ids.length) return out;
		const subs: { parent_id: string; completed_at: string | null }[] = [];
		for (let i = 0; i < ids.length; i += 150) {
			subs.push(
				...(await this.db.select<{ parent_id: string; completed_at: string | null }>("reminders", {
					select: "parent_id,completed_at",
					parent_id: inList(ids.slice(i, i + 150)),
					deleted_at: "is.null",
				})),
			);
		}
		const by = new Map<string, { done: number; all: number }>();
		for (const s of subs) {
			const c = by.get(s.parent_id) ?? { done: 0, all: 0 };
			c.all++;
			if (s.completed_at) c.done++;
			by.set(s.parent_id, c);
		}
		for (const [id, c] of by) out.set(id, `${c.done}/${c.all}`);
		return out;
	}

	private async goalTitles(rows: ReminderRow[]): Promise<Map<string, string>> {
		const ids = [...new Set(rows.map((r) => r.parent_id).filter((x): x is string => !!x))];
		if (!ids.length) return new Map();
		const goals = await this.db.select<{ id: string; title: string }>("reminders", { select: "id,title", id: inList(ids) });
		return new Map(goals.map((g) => [g.id, g.title]));
	}

	// ---------- describing ----------

	/** The effective due (§5.2) as an instant, its local day (all-day dates in their own zone, timed ones
	 *  in the person's zone, like the apps), a readable text and whether it is overdue (§7). */
	private dueInfo(r: Pick<ReminderRow, "due_at" | "all_day" | "time_zone" | "repeat" | "completed_at">, tz: string) {
		if (!r.due_at) return undefined;
		const due = parseInstant(r.due_at);
		let at = due;
		try {
			at = effectiveDue(r.repeat, r.time_zone, due, this.now);
		} catch {
			/* a malformed rule reads as its stored due */
		}
		const zone = r.all_day ? r.time_zone : tz;
		const wall = toWall(at, zone);
		const day = dayStart(wall);
		const today = dayStart(toWall(this.now, tz));
		const auto = r.repeat?.advance === "auto" && at >= due && at <= this.now;
		const overdue = !r.completed_at && !auto && (r.all_day ? day < today : at < this.now);
		let text = `${fmtDate(wall)} ${r.all_day ? "all day" : hm(wall)} (${weekday(wall)})`;
		if (!r.all_day && r.time_zone !== tz && r.time_zone !== "UTC") text += `, set in ${r.time_zone}`;
		return { at, day, overdue, text };
	}

	private describe(r: ReminderRow, tz: string, lists: ListRow[], progress: Map<string, string>, goalTitles: Map<string, string>) {
		const due = this.dueInfo(r, tz);
		const triggers: string[] = [];
		if (r.location) triggers.push(`${r.location.on === "leave" ? "leaving" : "arriving at"} ${r.location.name} (${r.location.radius} m)`);
		if (r.bluetooth) triggers.push(`${r.bluetooth.name} ${r.bluetooth.on === "disconnect" ? "disconnects" : "connects"}`);
		if (r.app_trigger) triggers.push(`${r.app_trigger.name} is opened`);
		return compact({
			id: r.id,
			title: r.title,
			list: lists.find((l) => l.id === r.list_id)?.name ?? "Shared with me",
			goal: r.parent_id ? compact({ id: r.parent_id, title: goalTitles.get(r.parent_id) }) : undefined,
			subtasks: progress.get(r.id),
			due: due?.text,
			overdue: due?.overdue || undefined,
			repeat: r.repeat ? describeRepeat(r.repeat) : undefined,
			early_alert: r.early_alert_minutes ? `${r.early_alert_minutes} min before` : undefined,
			alert_again: r.nag ? `every ${r.nag.every_minutes} min until done${r.nag.max ? `, up to ${r.nag.max} times` : ""}` : undefined,
			triggers: triggers.length ? triggers : undefined,
			priority: r.priority ? PRIORITIES[r.priority] : undefined,
			flagged: r.flagged || undefined,
			assigned_to_me: r.assignee_id === this.user.id || undefined,
			completed: r.completed_at ? this.localTime(r.completed_at, tz) : undefined,
			notes: r.notes || undefined,
			url: r.url || undefined,
		});
	}

	private localTime(iso: string, tz: string): string {
		const wall = toWall(parseInstant(iso), tz);
		return `${fmtDate(wall)} ${hm(wall)}`;
	}

	// ---------- writing ----------

	async createReminder(input: ReminderInput & { title: string; goal_id?: string }) {
		const nowIso = new Date(this.now).toISOString();
		let listId: string;
		let parentId: string | null = null;
		if (input.goal_id) {
			const goal = await this.load(input.goal_id);
			if (goal.parent_id) throw new UserError("That reminder is itself a subtask; subtasks can't have subtasks.");
			parentId = goal.id;
			listId = goal.list_id;
		} else {
			listId = (input.list ? await this.resolveList(input.list) : await this.defaultList()).id;
		}
		const title = input.title.trim();
		if (!title) throw new UserError("A reminder needs a title.");
		const zone = await this.inputZone(input.time_zone);
		const row: Partial<ReminderRow> & Record<string, unknown> = {
			id: crypto.randomUUID(),
			list_id: listId,
			parent_id: parentId,
			created_by: this.user.id,
			assignee_id: null,
			title,
			notes: input.notes?.trim() || null,
			url: input.url?.trim() || null,
			priority: PRIORITIES.indexOf(input.priority ?? "none"),
			flagged: input.flagged ?? false,
			completed_at: null,
			completed_by: null,
			due_at: null,
			all_day: false,
			time_zone: zone,
			early_alert_minutes: input.early_alert_minutes ?? null,
			repeat: null,
			nag: input.nag ? checkNag(input.nag) : null,
			location: input.location ? checkLocation(input.location) : null,
			bluetooth: input.bluetooth ? { name: required(input.bluetooth.name, "bluetooth.name"), on: input.bluetooth.on } : null,
			app_trigger: input.app_opened ? { name: required(input.app_opened.name, "app_opened.name"), on: "open" } : null,
			sort_order: await this.nextSortOrder(listId, parentId),
			created_at: nowIso,
			updated_at: nowIso,
			deleted_at: null,
		};
		if (input.due) Object.assign(row, parseDue(input.due, zone));
		if (input.repeat) {
			if (!row.due_at) throw new UserError("A repeating reminder needs a due date: pass due as well.");
			const { rule, firstDue } = buildRule(input.repeat, parseInstant(row.due_at), zone);
			row.repeat = rule;
			row.due_at = firstDue;
		}
		const [saved] = await this.db.insert<ReminderRow>("reminders", row);
		return this.summary(saved ?? (row as ReminderRow), "Added");
	}

	async updateReminder(id: string, input: ReminderInput) {
		const r = await this.load(id);
		const patch: Record<string, unknown> = { updated_at: new Date(this.now).toISOString() };
		if (input.title !== undefined) patch.title = required(input.title, "title");
		if (input.notes !== undefined) patch.notes = input.notes?.trim() || null;
		if (input.url !== undefined) patch.url = input.url?.trim() || null;
		if (input.priority !== undefined) patch.priority = PRIORITIES.indexOf(input.priority);
		if (input.flagged !== undefined) patch.flagged = input.flagged;
		if (input.early_alert_minutes !== undefined) patch.early_alert_minutes = input.early_alert_minutes;
		if (input.nag !== undefined) patch.nag = input.nag ? checkNag(input.nag) : null;
		if (input.location !== undefined) patch.location = input.location ? checkLocation(input.location) : null;
		if (input.bluetooth !== undefined) patch.bluetooth = input.bluetooth ? { name: required(input.bluetooth.name, "bluetooth.name"), on: input.bluetooth.on } : null;
		if (input.app_opened !== undefined) patch.app_trigger = input.app_opened ? { name: required(input.app_opened.name, "app_opened.name"), on: "open" } : null;
		if (input.list !== undefined) {
			if (r.parent_id) throw new UserError("Subtasks stay in their goal's list; move the goal instead.");
			const list = await this.resolveList(input.list);
			if (list.id !== r.list_id) {
				patch.list_id = list.id;
				patch.sort_order = await this.nextSortOrder(list.id, null);
			}
		}

		let dueAt = r.due_at ? parseInstant(r.due_at) : null;
		let zone = r.time_zone;
		if (input.due !== undefined) {
			if (input.due === null) {
				Object.assign(patch, { due_at: null, all_day: false, repeat: null, early_alert_minutes: null });
				dueAt = null;
			} else {
				// The new date is wall time where the person is now, like a date picked in the apps.
				zone = await this.inputZone(input.time_zone);
				const due = parseDue(input.due, zone);
				Object.assign(patch, due, { time_zone: zone });
				dueAt = parseInstant(due.due_at);
				// The apps re-anchor a repeat on the new date, keeping its count (SPEC §5).
				if (r.repeat && input.repeat === undefined) patch.repeat = { ...r.repeat, anchor: anchorFor(dueAt, zone) };
			}
		}
		if (input.repeat !== undefined) {
			if (input.repeat === null) patch.repeat = null;
			else {
				if (dueAt === null) throw new UserError("A repeating reminder needs a due date: pass due as well.");
				const { rule, firstDue } = buildRule(input.repeat, dueAt, zone);
				Object.assign(patch, { repeat: rule, due_at: firstDue, time_zone: zone });
			}
		}

		const [saved] = await this.db.update<ReminderRow>("reminders", { id: `eq.${r.id}` }, patch);
		if (!saved) throw new UserError("The reminder couldn't be changed (no access, or it changed on another device just now).");
		return this.summary(saved, "Updated");
	}

	/** Completes a reminder (SPEC §2 goals, §5.3 repeats): a repeating one moves to its next date instead. */
	async completeReminder(id: string, includeSubtasks = false) {
		const r = await this.load(id);
		if (r.completed_at) return { result: "Already completed.", reminder: await this.getReminder(r.id) };
		const nowIso = new Date(this.now).toISOString();
		const done = { completed_at: nowIso, completed_by: this.user.id, updated_at: nowIso };
		const openSubs = await this.db.select<{ id: string }>("reminders", {
			select: "id",
			parent_id: `eq.${r.id}`,
			deleted_at: "is.null",
			completed_at: "is.null",
		});
		if (includeSubtasks && openSubs.length) await this.db.update("reminders", { id: inList(openSubs.map((s) => s.id)) }, done);

		if (r.repeat && r.due_at) {
			const c = complete(r.repeat, r.time_zone, parseInstant(r.due_at), this.now);
			const patch: Record<string, unknown> = { repeat: c.repeat, due_at: c.due_at, updated_at: nowIso };
			if (c.completed) Object.assign(patch, done);
			const [saved] = await this.db.update<ReminderRow>("reminders", { id: `eq.${r.id}` }, patch);
			if (!saved) throw new UserError("The reminder couldn't be changed (no access, or it changed on another device just now).");
			if (c.completed) return { result: "Completed. That was the last time in this series.", reminder: await this.getReminder(r.id) };
			// A goal that repeats starts over: its subtasks reopen with the next occurrence.
			await this.db.update(
				"reminders",
				{ parent_id: `eq.${r.id}`, deleted_at: "is.null", completed_at: "not.is.null" },
				{ completed_at: null, completed_by: null, updated_at: nowIso },
			);
			const tz = await this.zone();
			return { result: `Done for this time. Next: ${this.dueInfo(saved, tz)?.text}.`, reminder: await this.getReminder(r.id) };
		}

		const [saved] = await this.db.update<ReminderRow>("reminders", { id: `eq.${r.id}` }, done);
		if (!saved) throw new UserError("The reminder couldn't be changed (no access, or it changed on another device just now).");
		const left = includeSubtasks ? 0 : openSubs.length;
		return {
			result: left ? `Completed. Its ${left} open subtask${left === 1 ? "" : "s"} stayed open (pass include_subtasks to complete them too).` : "Completed.",
			reminder: await this.getReminder(r.id),
		};
	}

	async reopenReminder(id: string) {
		const r = await this.load(id);
		if (!r.completed_at) return { result: "It wasn't completed.", reminder: await this.getReminder(r.id) };
		const [saved] = await this.db.update<ReminderRow>(
			"reminders",
			{ id: `eq.${r.id}` },
			{ completed_at: null, completed_by: null, updated_at: new Date(this.now).toISOString() },
		);
		if (!saved) throw new UserError("The reminder couldn't be changed.");
		return { result: "Reopened.", reminder: await this.getReminder(r.id) };
	}

	async deleteReminder(id: string) {
		const r = await this.load(id);
		const nowIso = new Date(this.now).toISOString();
		const [saved] = await this.db.update<ReminderRow>("reminders", { id: `eq.${r.id}` }, { deleted_at: nowIso, updated_at: nowIso });
		if (!saved) throw new UserError("The reminder couldn't be deleted.");
		return { result: `Deleted "${r.title}"${r.parent_id ? "" : " and its subtasks"}.` };
	}

	async createList(input: { name: string; color?: string; icon?: string }) {
		const list = await this.insertList({ name: required(input.name, "name"), color: input.color ?? "ink", icon: input.icon ?? "list" });
		return { result: `Created the list "${list.name}".`, list: { id: list.id, name: list.name, color: list.color, icon: list.icon } };
	}

	private async insertList(input: { name: string; color: string; icon: string }): Promise<ListRow> {
		const lists = await this.lists();
		const nowIso = new Date(this.now).toISOString();
		const row = {
			id: crypto.randomUUID(),
			owner_id: this.user.id,
			name: input.name.trim(),
			color: input.color,
			icon: input.icon,
			sort_order: Math.max(0, ...lists.map((l) => l.sort_order)) + 1,
			created_at: nowIso,
			updated_at: nowIso,
			deleted_at: null,
		};
		const [saved] = await this.db.insert<ListRow>("lists", row);
		this.listCache = undefined;
		return saved ?? row;
	}

	async updateList(ref: string, input: { name?: string; color?: string; icon?: string }) {
		const list = await this.resolveList(ref);
		const patch: Record<string, unknown> = { updated_at: new Date(this.now).toISOString() };
		if (input.name !== undefined) patch.name = required(input.name, "name");
		if (input.color !== undefined) patch.color = input.color;
		if (input.icon !== undefined) patch.icon = input.icon;
		const [saved] = await this.db.update<ListRow>("lists", { id: `eq.${list.id}` }, patch);
		if (!saved) throw new UserError("The list couldn't be changed.");
		this.listCache = undefined;
		return { result: "Updated.", list: { id: saved.id, name: saved.name, color: saved.color, icon: saved.icon } };
	}

	async deleteList(ref: string) {
		// Deleting takes every reminder in the list with it, so no guessing from part of a name.
		const lists = await this.lists();
		const key = ref.trim().toLowerCase();
		const named = lists.filter((l) => l.name.toLowerCase() === key);
		if (named.length > 1) throw new UserError(`Several lists are named "${ref}". Pass the id of the one to delete (see get_overview).`);
		const list = lists.find((l) => l.id === ref.trim()) ?? named[0];
		if (!list) {
			const names = lists.map((l) => `"${l.name}"`).join(", ") || "none yet";
			throw new UserError(`No list is named exactly "${ref}". Give its full name or id. Lists: ${names}.`);
		}
		if (list.owner_id !== this.user.id) throw new UserError(`Only the owner can delete "${list.name}". It was shared with this account.`);
		const nowIso = new Date(this.now).toISOString();
		const [saved] = await this.db.update<ListRow>("lists", { id: `eq.${list.id}` }, { deleted_at: nowIso, updated_at: nowIso });
		if (!saved) throw new UserError("The list couldn't be deleted.");
		this.listCache = undefined;
		return { result: `Deleted the list "${list.name}" and the reminders in it.` };
	}

	// ---------- helpers ----------

	private async inputZone(tz?: string): Promise<string> {
		return tz ? checkZone(tz) : this.zone();
	}

	private async nextSortOrder(listId: string, parentId: string | null): Promise<number> {
		const [last] = await this.db.select<{ sort_order: number }>("reminders", {
			select: "sort_order",
			list_id: `eq.${listId}`,
			parent_id: parentId ? `eq.${parentId}` : "is.null",
			deleted_at: "is.null",
			order: "sort_order.desc",
			limit: 1,
		});
		return (last?.sort_order ?? 0) + 1;
	}

	private async summary(r: ReminderRow, verb: string) {
		const tz = await this.zone();
		const lists = await this.lists();
		const titles = await this.goalTitles([r]);
		return { result: `${verb}.`, reminder: this.describe(r, tz, lists, new Map(), titles) };
	}
}

// ---------- input parsing ----------

/** "2026-12-14" (all day) or "2026-12-14T09:00" / "2026-12-14 09:00" in `zone`. */
export function parseDue(due: string, zone: string): { due_at: string; all_day: boolean } {
	const s = due.trim().replace(" ", "T");
	if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { due_at: fmtInstant(toInstant(parseDateInput(s, "due"), zone)), all_day: true };
	const m = /^(\d{4}-\d{2}-\d{2})T(\d{1,2}:\d{2})(?::00)?$/.exec(s);
	if (!m) throw new UserError(`due must be "YYYY-MM-DD" (all day) or "YYYY-MM-DDTHH:MM" in local time, not "${due}".`);
	const wall = parseDateInput(m[1], "due") + parseHM(m[2].padStart(5, "0")) * 60_000;
	return { due_at: fmtInstant(toInstant(wall, zone)), all_day: false };
}

function parseDateInput(s: string, field: string): number {
	try {
		return parseDate(s);
	} catch {
		throw new UserError(`${field} must be a date like 2026-12-14, not "${s}".`);
	}
}

function buildRule(input: RepeatInput, dueAt: number, zone: string): { rule: RepeatRule; firstDue: string } {
	const rule: RepeatRule = { unit: input.unit, interval: input.interval ?? 1, anchor: anchorFor(dueAt, zone) };
	if (input.weekdays?.length) {
		if (input.weekdays.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) throw new UserError("weekdays are 1 (Monday) to 7 (Sunday).");
		if (!["week", "minute", "hour"].includes(input.unit)) throw new UserError("weekdays only go with unit week, or minute/hour with a window.");
		rule.weekdays = [...new Set(input.weekdays)].sort((a, b) => a - b);
	}
	if (input.window) {
		if (input.unit !== "minute" && input.unit !== "hour") throw new UserError("A window only goes with unit minute or hour.");
		try {
			if (parseHM(input.window.start) > parseHM(input.window.end)) throw new Error();
		} catch {
			throw new UserError('window needs start ≤ end, as "HH:MM".');
		}
		rule.window = { start: input.window.start.padStart(5, "0"), end: input.window.end.padStart(5, "0") };
	}
	if (input.end && input.end.type !== "never") {
		if (input.end.type === "on") parseDateInput(input.end.date, "end.date");
		if (input.end.type === "after" && !(Number.isInteger(input.end.count) && input.end.count >= 1)) throw new UserError("end.count must be 1 or more.");
		rule.end = input.end;
	}
	if (input.from === "completion") rule.from = "completion";
	if (input.advance === "auto") rule.advance = "auto";
	let first: number | null;
	try {
		first = nextAfter(rule, zone, dueAt - 1);
	} catch (e) {
		throw new UserError(`That repeat rule doesn't work: ${(e as Error).message}`);
	}
	if (first === null) throw new UserError("That repeat rule has no occurrence on or after the due date.");
	// "Every Monday" starting on a Thursday is first due on the next Monday.
	return { rule, firstDue: fmtInstant(first) };
}

function checkNag(n: Nag): Nag {
	if (!Number.isInteger(n.every_minutes) || n.every_minutes < 1) throw new UserError("nag.every_minutes must be 1 or more.");
	if (n.max != null && !(Number.isInteger(n.max) && n.max >= 1)) throw new UserError("nag.max must be 1 or more, or null.");
	return { every_minutes: n.every_minutes, max: n.max ?? null };
}

function checkLocation(l: NonNullable<ReminderInput["location"]>): Location {
	if (Math.abs(l.lat) > 90 || Math.abs(l.lon) > 180) throw new UserError("location needs a valid lat and lon.");
	return {
		name: required(l.name, "location.name"),
		address: l.address?.trim() || null,
		lat: l.lat,
		lon: l.lon,
		radius: Math.min(2000, Math.max(100, l.radius ?? 150)),
		on: l.on,
	};
}

// ---------- small things ----------

function describeRepeat(r: RepeatRule): string {
	const n = r.interval ?? 1;
	const names: Record<Unit, string> = { minute: "minute", hour: "hour", day: "day", week: "week", month: "month", year: "year" };
	const plain: Partial<Record<Unit, string>> = { day: "daily", week: "weekly", month: "monthly", year: "yearly" };
	let s = n === 1 && plain[r.unit] ? plain[r.unit]! : `every ${n === 1 ? "" : `${n} `}${names[r.unit]}${n === 1 ? "" : "s"}`;
	if (r.weekdays?.length) s += ` on ${r.weekdays.map((d) => WEEKDAY[d - 1]).join(", ")}`;
	if (r.window) s += ` between ${r.window.start} and ${r.window.end}`;
	if (r.from === "completion") s += ", counted from completion";
	if (r.advance === "auto") s += ", moves on by itself";
	if (r.end?.type === "on") s += `, until ${r.end.date}`;
	if (r.end?.type === "after") s += `, ${r.end.count} times (${r.completed_count ?? 0} done)`;
	return s;
}

const hm = (wall: number) => new Date(wall).toISOString().slice(11, 16);
const weekday = (wall: number) => WEEKDAY[(new Date(wall).getUTCDay() + 6) % 7];
const unique = <T>(xs: T[]) => (xs.length === 1 ? xs[0] : undefined);
const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

function required(s: string, field: string): string {
	const t = s.trim();
	if (!t) throw new UserError(`${field} can't be empty.`);
	return t;
}

/** Drops undefined fields so answers stay short. */
function compact<T extends Record<string, unknown>>(o: T): T {
	for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
	return o;
}

