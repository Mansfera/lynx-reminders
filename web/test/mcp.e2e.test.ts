// End to end against the local stack, the way Claude connects (SPEC §7c):
// dynamic client registration → /oauth/authorize → consent (approve, as the consent page does) →
// code + PKCE → token → MCP tools over Streamable HTTP. Needs:
//   cd backend && bunx supabase@2 start …      (OAuth server enabled in config.toml)
//   cd web && bun run dev                      (Worker on http://127.0.0.1:8788)
//   SUPABASE_SECRET_KEY                        (the local stack's, from `bunx supabase@2 status`)
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const SUPABASE = process.env.SUPABASE_URL ?? "http://127.0.0.1:54321";
const ANON = process.env.SUPABASE_ANON_KEY ?? "sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH";
const SECRET = process.env.SUPABASE_SECRET_KEY ?? "";
if (!SECRET) throw new Error("Set SUPABASE_SECRET_KEY to the local stack's secret key (bunx supabase@2 status prints it)");
const WORKER = process.env.WORKER_URL ?? "http://127.0.0.1:8788";
const REDIRECT = "http://127.0.0.1:9/callback";
const TZ = "Europe/Bratislava";

type Json = Record<string, any>;
const users: string[] = [];

async function admin(method: string, path: string, body?: unknown) {
	const res = await fetch(`${SUPABASE}/auth/v1/${path}`, {
		method,
		headers: { apikey: SECRET, Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
		body: body ? JSON.stringify(body) : undefined,
	});
	if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
	return res.status === 204 ? null : res.json();
}

/** Rows straight from PostgREST with the secret key, to check what was stored. */
async function db(path: string): Promise<Json[]> {
	const res = await fetch(`${SUPABASE}/rest/v1/${path}`, { headers: { apikey: SECRET, Authorization: `Bearer ${SECRET}` } });
	if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
	return (await res.json()) as Json[];
}

async function newUser(): Promise<{ email: string; password: string; id: string }> {
	const email = `mcp-${crypto.randomUUID().slice(0, 8)}@example.com`;
	const password = crypto.randomUUID();
	const u = (await admin("POST", "admin/users", { email, password, email_confirm: true })) as Json;
	users.push(u.id);
	return { email, password, id: u.id };
}

const b64u = (b: ArrayBuffer | Uint8Array) =>
	btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Everything Claude does to get a token, with the person's approval given as the consent page would. */
async function connect(email: string, password: string, decision: "approve" | "deny" = "approve") {
	// 1. Discovery, from the 401 on /mcp.
	const probe = await fetch(`${WORKER}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
	expect(probe.status).toBe(401);
	const metaUrl = /resource_metadata="([^"]+)"/.exec(probe.headers.get("www-authenticate") ?? "")?.[1];
	const meta = (await (await fetch(metaUrl!)).json()) as Json;
	const issuer = meta.authorization_servers[0];
	const as = (await (await fetch(`${issuer}/.well-known/openid-configuration`)).json()) as Json;

	// 2. Dynamic client registration.
	const reg = await fetch(as.registration_endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			client_name: "Claude (test)",
			redirect_uris: [REDIRECT],
			token_endpoint_auth_method: "none",
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
		}),
	});
	expect(reg.status).toBeLessThan(300);
	const client = (await reg.json()) as Json;

	// 3. Authorize with PKCE → Supabase sends the browser to our consent page.
	const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
	const challenge = b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
	const authorize = new URL(as.authorization_endpoint);
	for (const [k, v] of Object.entries({
		response_type: "code",
		client_id: client.client_id,
		redirect_uri: REDIRECT,
		code_challenge: challenge,
		code_challenge_method: "S256",
		state: "s123",
		scope: "email",
		resource: meta.resource,
	}))
		authorize.searchParams.set(k, v);
	const toConsent = await fetch(authorize, { redirect: "manual" });
	const consentUrl = new URL(toConsent.headers.get("location")!);
	expect(`${consentUrl.origin}${consentUrl.pathname}`).toBe(`${WORKER}/oauth/consent`);
	const authorizationId = consentUrl.searchParams.get("authorization_id")!;
	const page = await (await fetch(consentUrl)).text();
	expect(page).toContain(`"supabaseUrl":"${SUPABASE}"`);

	// 4. The consent page: sign in, read the request, approve or deny.
	const signIn = (await (
		await fetch(`${SUPABASE}/auth/v1/token?grant_type=password`, {
			method: "POST",
			headers: { apikey: ANON, "Content-Type": "application/json" },
			body: JSON.stringify({ email, password }),
		})
	).json()) as Json;
	const authed = { apikey: ANON, Authorization: `Bearer ${signIn.access_token}`, "Content-Type": "application/json" };
	const details = (await (await fetch(`${SUPABASE}/auth/v1/oauth/authorizations/${authorizationId}`, { headers: authed })).json()) as Json;
	expect(details.client.name).toBe("Claude (test)");
	expect(details.user.email).toBe(email);
	const decided = (await (
		await fetch(`${SUPABASE}/auth/v1/oauth/authorizations/${authorizationId}/consent`, {
			method: "POST",
			headers: authed,
			body: JSON.stringify({ action: decision }),
		})
	).json()) as Json;
	const back = new URL(decided.redirect_url);
	expect(back.searchParams.get("state")).toBe("s123");
	if (decision === "deny") return { denied: back.searchParams.get("error") };
	// The page signs its own session out before going back; the code must still work.
	expect((await fetch(`${SUPABASE}/auth/v1/logout?scope=local`, { method: "POST", headers: authed })).status).toBe(204);

	// 5. Code → tokens.
	const tok = await fetch(as.token_endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code: back.searchParams.get("code")!,
			client_id: client.client_id,
			redirect_uri: REDIRECT,
			code_verifier: verifier,
		}),
	});
	expect(tok.status).toBe(200);
	const tokens = (await tok.json()) as Json;
	return { token: tokens.access_token as string, refresh: tokens.refresh_token as string, clientId: client.client_id as string, tokenEndpoint: as.token_endpoint as string };
}

async function mcp(token: string) {
	const client = new Client({ name: "e2e", version: "1.0.0" });
	await client.connect(new StreamableHTTPClientTransport(new URL(`${WORKER}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
	const call = async (name: string, args: Json = {}) => {
		const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
		const text = r.content[0].text;
		return { isError: !!r.isError, text, data: r.isError ? null : (JSON.parse(text) as Json) };
	};
	return { client, call };
}

let me: Awaited<ReturnType<typeof newUser>>;
let other: Awaited<ReturnType<typeof newUser>>;
let token: string;
let session: Awaited<ReturnType<typeof mcp>>;

beforeAll(async () => {
	me = await newUser();
	other = await newUser();
	const c = (await connect(me.email, me.password)) as { token: string };
	token = c.token;
	session = await mcp(token);
});

afterAll(async () => {
	await session?.client.close();
	for (const id of users) await admin("DELETE", `admin/users/${id}`).catch(() => {});
});

const dateIn = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

describe("connecting", () => {
	test("the access token is a Supabase OAuth token for this client", () => {
		const claims = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
		expect(claims.sub).toBe(me.id);
		expect(claims.client_id).toBeString();
	});

	test("denying sends the client an access_denied error", async () => {
		expect(await connect(me.email, me.password, "deny")).toEqual({ denied: "access_denied" });
	});

	test("bad tokens get 401 with the metadata pointer", async () => {
		const res = await fetch(`${WORKER}/mcp`, { method: "POST", headers: { Authorization: "Bearer nope.nope.nope", "Content-Type": "application/json" }, body: "{}" });
		expect(res.status).toBe(401);
		expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
	});

	test("a refreshed token works too", async () => {
		const c = (await connect(me.email, me.password)) as { refresh: string; clientId: string; tokenEndpoint: string };
		const res = await fetch(c.tokenEndpoint, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId }),
		});
		expect(res.status).toBe(200);
		const s = await mcp(((await res.json()) as Json).access_token);
		expect((await s.call("get_overview")).data!.account).toBe(me.email);
		await s.client.close();
	});

	test("lists the tools", async () => {
		const { tools } = await session.client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual(
			["complete_reminder", "create_list", "create_reminder", "delete_list", "delete_reminder", "get_overview", "get_reminder", "list_reminders", "reopen_reminder", "update_list", "update_reminder"].sort(),
		);
		expect(tools.find((t) => t.name === "delete_list")!.annotations?.destructiveHint).toBe(true);
	});
});

describe("tools", () => {
	let groceries: string;
	let milk: string;
	let gym: string;
	let trip: string;

	test("overview of an empty account", async () => {
		const { data } = await session.call("get_overview", { time_zone: TZ });
		expect(data!.account).toBe(me.email);
		expect(data!.time_zone).toBe(TZ);
		expect(data!.time_zone_guessed).toBeUndefined();
		expect(data!.lists).toEqual([]);
		// With no dated reminders and no time_zone, the zone is a guess and says so.
		const guessed = (await session.call("get_overview")).data!;
		expect(guessed.time_zone).toBe("UTC");
		expect(guessed.time_zone_guessed).toContain("Ask the person");
	});

	test("without any list it makes Reminders", async () => {
		const { data } = await session.call("create_reminder", { title: "Call mum", due: dateIn(0), time_zone: TZ });
		expect(data!.reminder.list).toBe("Reminders");
		expect(data!.reminder.due).toContain("all day");
		// The zone of their latest dated reminder becomes the default.
		expect((await session.call("get_overview")).data!.time_zone).toBe(TZ);
	});

	test("create_list", async () => {
		const { data } = await session.call("create_list", { name: "Groceries", color: "green", icon: "cart" });
		groceries = data!.list.id;
		expect(data!.list).toMatchObject({ name: "Groceries", color: "green", icon: "cart" });
	});

	test("create_reminder in a list named loosely, at a local time", async () => {
		const day = dateIn(1);
		const { data } = await session.call("create_reminder", { title: "Buy milk", list: "groc", due: `${day}T09:00`, time_zone: TZ, priority: "high", flagged: true });
		milk = data!.reminder.id;
		expect(data!.reminder).toMatchObject({ title: "Buy milk", list: "Groceries", priority: "high", flagged: true });
		expect(data!.reminder.due).toStartWith(`${day} 09:00`);
	});

	test("the row is what the apps write", async () => {
		const res = await fetch(`${SUPABASE}/rest/v1/reminders?id=eq.${milk}`, { headers: { apikey: ANON, Authorization: `Bearer ${token}` } });
		const [row] = (await res.json()) as Json[];
		expect(row).toMatchObject({ list_id: groceries, created_by: me.id, time_zone: TZ, all_day: false, priority: 3, flagged: true });
		expect(row.version).toBeGreaterThan(0);
		// 09:00 in Bratislava is 08:00Z in winter, 07:00Z in summer.
		expect(row.due_at).toMatch(/T0[78]:00:00(\+00:00|Z)$/);
	});

	test("a weekly repeat on Mon and Thu starts on its first such day", async () => {
		const { data } = await session.call("create_reminder", {
			title: "Gym",
			list: "Reminders",
			due: "2030-01-01T18:00", // a Tuesday
			time_zone: TZ,
			repeat: { unit: "week", weekdays: [1, 4] },
		});
		gym = data!.reminder.id;
		expect(data!.reminder.due).toBe("2030-01-03 18:00 (Thu)");
		expect(data!.reminder.repeat).toBe("weekly on Mon, Thu");
	});

	test("completing a repeating reminder moves it to the next date", async () => {
		const { data } = await session.call("complete_reminder", { id: gym });
		expect(data!.result).toContain("2030-01-07 18:00 (Mon)");
		expect(data!.reminder.completed).toBeUndefined();
		expect(data!.reminder.repeat_rule.completed_count).toBe(1);
	});

	test("goals: subtasks, progress, completing with subtasks", async () => {
		trip = (await session.call("create_reminder", { title: "Pack for Vienna", list: "Reminders", due: dateIn(3) })).data!.reminder.id;
		const a = await session.call("create_reminder", { title: "Passport", goal_id: trip });
		await session.call("create_reminder", { title: "Charger", goal_id: trip });
		expect(a.data!.reminder.goal).toEqual({ id: trip, title: "Pack for Vienna" });
		const nested = await session.call("create_reminder", { title: "Nope", goal_id: a.data!.reminder.id });
		expect(nested.isError).toBe(true);

		await session.call("complete_reminder", { id: a.data!.reminder.id });
		const goals = await session.call("list_reminders", { view: "goals" });
		expect(goals.data!.reminders).toHaveLength(1);
		expect(goals.data!.reminders[0].subtasks).toBe("1/2");

		const done = await session.call("complete_reminder", { id: trip, include_subtasks: true });
		expect(done.data!.reminder.subtasks).toEqual([
			{ id: a.data!.reminder.id, title: "Passport", done: true },
			expect.objectContaining({ title: "Charger", done: true }),
		]);
		expect((await session.call("list_reminders", { view: "completed" })).data!.total).toBe(3);
	});

	test("views and search", async () => {
		const today = await session.call("list_reminders", { view: "today" });
		expect(today.data!.reminders.map((r: Json) => r.title)).toEqual(["Call mum"]);
		const scheduled = await session.call("list_reminders", { view: "scheduled" });
		expect(scheduled.data!.reminders.map((r: Json) => r.title)).toEqual(["Call mum", "Buy milk", "Gym"]);
		const flagged = await session.call("list_reminders", { view: "flagged" });
		expect(flagged.data!.reminders.map((r: Json) => r.title)).toEqual(["Buy milk"]);
		const found = await session.call("list_reminders", { query: "pass" });
		expect(found.data!.view).toBe("everything");
		expect(found.data!.reminders.map((r: Json) => r.title)).toEqual(["Passport"]);
		const range = await session.call("list_reminders", { due_from: "2030-01-01", due_to: "2030-01-31" });
		expect(range.data!.reminders.map((r: Json) => r.title)).toEqual(["Gym"]);
		const inList = await session.call("list_reminders", { list: "Groceries" });
		expect(inList.data!.reminders.map((r: Json) => r.title)).toEqual(["Buy milk"]);
	});

	test("update_reminder: move, notes, nag, triggers, clear the date", async () => {
		const { data } = await session.call("update_reminder", {
			id: milk,
			list: "Reminders",
			notes: "oat",
			nag: { every_minutes: 10, max: 3 },
			bluetooth: { name: "Car", on: "connect" },
			app_opened: { name: "Slack" },
			location: { name: "Billa", lat: 48.1486, lon: 17.1077, on: "arrive" },
		});
		expect(data!.reminder).toMatchObject({
			list: "Reminders",
			notes: "oat",
			alert_again: "every 10 min until done, up to 3 times",
			triggers: ["arriving at Billa (150 m)", "Car connects", "Slack is opened"],
		});
		await session.call("update_reminder", { id: milk, early_alert_minutes: 15 });
		const cleared = await session.call("update_reminder", { id: milk, due: null, flagged: false, time_zone: "Asia/Tokyo" });
		expect(cleared.isError).toBe(false);
		expect(cleared.data!.reminder.due).toBeUndefined();
		expect(cleared.data!.reminder.flagged).toBeUndefined();
		const [row] = await db(`reminders?id=eq.${milk}&select=early_alert_minutes`);
		expect(row.early_alert_minutes).toBeNull();
	});

	test("a new date is in the person's zone, not the one stored with the reminder", async () => {
		const { data } = await session.call("create_reminder", { title: "Tokyo call", due: "2030-03-01T10:00", time_zone: "asia/tokyo" });
		const id = data!.reminder.id;
		const [stored] = await db(`reminders?id=eq.${id}&select=time_zone,due_at`);
		expect(stored.time_zone).toBe("Asia/Tokyo"); // canonical spelling
		await session.call("update_reminder", { id, due: "2030-03-02T10:00", time_zone: TZ });
		const [moved] = await db(`reminders?id=eq.${id}&select=time_zone`);
		expect(moved.time_zone).toBe(TZ);
		await session.call("delete_reminder", { id });
	});

	test("changing a repeating reminder's date re-anchors it and keeps the count", async () => {
		const { data } = await session.call("update_reminder", { id: gym, due: "2030-02-04T07:30" });
		expect(data!.reminder.due).toBe("2030-02-04 07:30 (Mon)");
		const full = await session.call("get_reminder", { id: gym });
		expect(full.data!.repeat_rule).toMatchObject({ anchor: "2030-02-04T07:30", completed_count: 1, weekdays: [1, 4] });
	});

	test("reopen and delete", async () => {
		expect((await session.call("reopen_reminder", { id: trip })).data!.reminder.completed).toBeUndefined();
		expect((await session.call("delete_reminder", { id: trip })).data!.result).toContain("and its subtasks");
		expect((await session.call("get_reminder", { id: trip })).isError).toBe(true);
		expect((await session.call("list_reminders", { query: "passport" })).data!.total).toBe(0);
	});

	test("helpful errors", async () => {
		const noList = await session.call("create_reminder", { title: "x", list: "Work" });
		expect(noList.isError).toBe(true);
		expect(noList.text).toContain('"Groceries"');
		expect((await session.call("create_reminder", { title: "x", repeat: { unit: "day" } })).text).toContain("needs a due date");
		expect((await session.call("create_reminder", { title: "x", due: "tomorrow" })).isError).toBe(true);
		expect((await session.call("get_overview", { time_zone: "Mars/Olympus" })).isError).toBe(true);
		expect((await session.call("get_overview", { time_zone: "+01:00" })).isError).toBe(true);
	});

	test("lists: rename, delete", async () => {
		expect((await session.call("update_list", { list: "Groceries", name: "Shopping", color: "orange" })).data!.list).toMatchObject({ name: "Shopping", color: "orange" });
		const partial = await session.call("delete_list", { list: "Shop" });
		expect(partial.isError).toBe(true);
		expect(partial.text).toContain("exactly");
		expect((await session.call("delete_list", { list: "shopping" })).data!.result).toContain("Shopping");
		const lists = (await session.call("get_overview")).data!.lists.map((l: Json) => l.name);
		expect(lists).toEqual(["Reminders"]);
	});

	test("another account sees none of it", async () => {
		const c = (await connect(other.email, other.password)) as { token: string };
		const s = await mcp(c.token);
		expect((await s.call("get_overview")).data!.lists).toEqual([]);
		expect((await s.call("get_reminder", { id: gym })).isError).toBe(true);
		expect((await s.call("complete_reminder", { id: gym })).isError).toBe(true);
		await s.client.close();
	});
});
