// The MCP server Claude talks to: one stateless McpServer per request, acting as the signed-in person.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { DbError } from "./db";
import { COLORS, ICONS, Lynx, PRIORITIES, UserError, VIEWS } from "./lynx";

const INSTRUCTIONS = `Lynx Reminders: the person's own reminders and lists, synced to their iPhone, Mac and Android devices.
Changes made here reach their devices within seconds; the devices fire the alerts.
Start with get_overview when you need today's date, the person's time zone or their list names.
Dates you pass are local wall time in the person's zone ("2026-12-14T09:00"; a bare date means all day).
Reminder ids come from list_reminders; lists can be named instead of using ids.`;

const id = z.string().describe("Reminder id from list_reminders or get_reminder");
const zone = z.string().describe("IANA time zone the date is in, e.g. Europe/Bratislava. Defaults to the person's zone (see get_overview).");
const due = z
	.string()
	.describe('Local date "YYYY-MM-DD" (all day) or date and time "YYYY-MM-DDTHH:MM". In update_reminder, null removes the date and any repeat.');

const repeat = z
	.object({
		unit: z.enum(["minute", "hour", "day", "week", "month", "year"]),
		interval: z.number().int().min(1).optional().describe("Every N units, default 1 (every 2 weeks: unit week, interval 2)"),
		weekdays: z.array(z.number().int().min(1).max(7)).optional().describe("ISO weekdays, 1 = Monday … 7 = Sunday. For unit week; for minute/hour with a window, the days it runs"),
		window: z
			.object({ start: z.string(), end: z.string() })
			.optional()
			.describe('minute/hour only: restart each day at start, last alert no later than end, "HH:MM"'),
		end: z
			.union([
				z.object({ type: z.literal("never") }),
				z.object({ type: z.literal("on"), date: z.string().describe("YYYY-MM-DD, last day") }),
				z.object({ type: z.literal("after"), count: z.number().int().min(1).describe("Number of completions") }),
			])
			.optional(),
		from: z.enum(["due", "completion"]).optional().describe('"completion": the next date counts from when it is ticked off (every 3 days after I do it)'),
		advance: z.enum(["complete", "auto"]).optional().describe('"auto": moves on to the next slot by itself without being ticked off (drink water every 45 min)'),
	})
	.describe("Repeat rule; needs a due date, which also anchors the series");

const fields = {
	notes: z.string().nullable().optional(),
	url: z.string().nullable().optional(),
	due: due.nullable().optional(),
	time_zone: zone.optional(),
	priority: z.enum(PRIORITIES).optional(),
	flagged: z.boolean().optional(),
	early_alert_minutes: z.number().int().min(1).nullable().optional().describe("An extra alert this many minutes before the due time"),
	repeat: repeat.nullable().optional(),
	nag: z
		.object({
			every_minutes: z.number().int().min(1),
			max: z.number().int().min(1).nullable().optional().describe("How many times; null: as many as fit in 24 h, at most 48"),
		})
		.nullable()
		.optional()
		.describe("Alert again every N minutes until it is done"),
	location: z
		.object({
			name: z.string().describe('Place name shown on the reminder, e.g. "Home"'),
			address: z.string().optional(),
			lat: z.number(),
			lon: z.number(),
			radius: z.number().optional().describe("Meters, 100–2000, default 150"),
			on: z.enum(["arrive", "leave"]),
		})
		.nullable()
		.optional()
		.describe("Remind when arriving at or leaving a place. Only with real coordinates; ask the person if unsure where it is"),
	bluetooth: z
		.object({ name: z.string().describe('Device name as the phone or Mac shows it, e.g. "AirPods Pro"'), on: z.enum(["connect", "disconnect"]) })
		.nullable()
		.optional()
		.describe("Remind when a Bluetooth device connects or disconnects"),
	app_opened: z
		.object({ name: z.string().describe('App name, e.g. "Slack"') })
		.nullable()
		.optional()
		.describe("Remind when an app is opened (Mac and Android directly, iPhone through a Shortcuts automation)"),
};

type Text = { content: { type: "text"; text: string }[]; isError?: boolean };

async function run(body: () => Promise<unknown>): Promise<Text> {
	try {
		const out = await body();
		return { content: [{ type: "text", text: JSON.stringify(out, null, 1) }] };
	} catch (e) {
		if (e instanceof UserError) return { content: [{ type: "text", text: e.message }], isError: true };
		if (e instanceof DbError) {
			const msg = e.status === 401 ? "The Lynx session expired. Reconnect Lynx Reminders in Claude's connector settings." : `Lynx couldn't do that: ${e.message}`;
			return { content: [{ type: "text", text: msg }], isError: true };
		}
		throw e;
	}
}

const read = { readOnlyHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const destroy = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

export function buildServer(make: (zone?: string) => Lynx): McpServer {
	const server = new McpServer({ name: "lynx-reminders", title: "Lynx Reminders", version: "1.0.0" }, { instructions: INSTRUCTIONS });

	server.registerTool(
		"get_overview",
		{
			title: "Overview",
			description: "The account, the current local date and time, the time zone, counts (today, overdue, scheduled, flagged) and every list with its open count.",
			inputSchema: { time_zone: zone.optional() },
			annotations: read,
		},
		({ time_zone }) => run(() => make(time_zone).overview()),
	);

	server.registerTool(
		"list_reminders",
		{
			title: "List reminders",
			description:
				"Reminders in one of the app's views, optionally in one list, matching a search, or due in a date range. " +
				"Views: today (due today or overdue), scheduled (open with a date), all (open, top level), flagged, goals (with subtasks), " +
				"completed (newest first), assigned_to_me, shared_with_me, everything (open and completed). Default: all, or everything when searching.",
			inputSchema: {
				view: z.enum(VIEWS).optional(),
				list: z.string().optional().describe("List name or id"),
				query: z.string().optional().describe("Search in titles and notes"),
				due_from: z.string().optional().describe("YYYY-MM-DD: only reminders due on or after this day"),
				due_to: z.string().optional().describe("YYYY-MM-DD: only reminders due on or before this day"),
				limit: z.number().int().min(1).max(200).optional().describe("Default 50"),
				time_zone: zone.optional(),
			},
			annotations: read,
		},
		({ time_zone, ...q }) => run(() => make(time_zone).listReminders(q)),
	);

	server.registerTool(
		"get_reminder",
		{
			title: "Get a reminder",
			description: "Everything about one reminder: dates, repeat rule, alerts, triggers, notes, its subtasks and who it is shared with.",
			inputSchema: { id, time_zone: zone.optional() },
			annotations: read,
		},
		({ id, time_zone }) => run(() => make(time_zone).getReminder(id)),
	);

	server.registerTool(
		"create_reminder",
		{
			title: "Add a reminder",
			description: 'Adds a reminder. Without a list it goes to "Reminders" (or the first list). Pass goal_id to add a subtask to a reminder, which makes that reminder a goal.',
			inputSchema: {
				title: z.string(),
				list: z.string().optional().describe("List name or id"),
				goal_id: z.string().optional().describe("Add as a subtask of this reminder (one level deep)"),
				...fields,
			},
			annotations: write,
		},
		({ time_zone, ...input }) => run(() => make(time_zone).createReminder({ ...input, time_zone })),
	);

	server.registerTool(
		"update_reminder",
		{
			title: "Change a reminder",
			description: "Changes only the fields given; null clears a field. Moving to another list: pass list. To tick it off use complete_reminder.",
			inputSchema: { id, title: z.string().optional(), list: z.string().optional().describe("Move to this list (name or id)"), ...fields },
			annotations: write,
		},
		({ id, time_zone, ...input }) => run(() => make(time_zone).updateReminder(id, { ...input, time_zone })),
	);

	server.registerTool(
		"complete_reminder",
		{
			title: "Complete a reminder",
			description:
				"Ticks a reminder off. A repeating one moves to its next date instead (and a repeating goal's subtasks reopen). " +
				"Completing a goal leaves its open subtasks open unless include_subtasks is true.",
			inputSchema: { id, include_subtasks: z.boolean().optional() },
			annotations: write,
		},
		({ id, include_subtasks }) => run(() => make().completeReminder(id, include_subtasks ?? false)),
	);

	server.registerTool(
		"reopen_reminder",
		{ title: "Reopen a reminder", description: "Marks a completed reminder as not done.", inputSchema: { id }, annotations: write },
		({ id }) => run(() => make().reopenReminder(id)),
	);

	server.registerTool(
		"delete_reminder",
		{
			title: "Delete a reminder",
			description: "Deletes a reminder and its subtasks from every device, and for everyone it is shared with.",
			inputSchema: { id },
			annotations: destroy,
		},
		({ id }) => run(() => make().deleteReminder(id)),
	);

	server.registerTool(
		"create_list",
		{
			title: "Create a list",
			description: "Creates a list.",
			inputSchema: { name: z.string(), color: z.enum(COLORS).optional(), icon: z.enum(ICONS).optional() },
			annotations: write,
		},
		(input) => run(() => make().createList(input)),
	);

	server.registerTool(
		"update_list",
		{
			title: "Change a list",
			description: "Renames a list or changes its color or icon.",
			inputSchema: { list: z.string().describe("List name or id"), name: z.string().optional(), color: z.enum(COLORS).optional(), icon: z.enum(ICONS).optional() },
			annotations: write,
		},
		({ list, ...input }) => run(() => make().updateList(list, input)),
	);

	server.registerTool(
		"delete_list",
		{
			title: "Delete a list",
			description: "Deletes a list and every reminder in it, on all devices and for everyone it is shared with. Only the owner can.",
			inputSchema: { list: z.string().describe("List name or id") },
			annotations: destroy,
		},
		({ list }) => run(() => make().deleteList(list)),
	);

	return server;
}
