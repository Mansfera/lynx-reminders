// PostgREST calls made as the signed-in user: the user's access token goes along, so Row Level Security
// decides what Claude can see and change, exactly as for the apps (SPEC §3).

export class DbError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code?: string,
	) {
		super(message);
	}
}

export interface DbConfig {
	url: string; // Supabase project URL
	anonKey: string; // publishable key
	token: string; // the user's access token
}

type Query = Record<string, string | number | undefined>;

export class Db {
	constructor(private readonly cfg: DbConfig) {}

	private async request<T>(method: string, path: string, query: Query = {}, body?: unknown, prefer?: string): Promise<T> {
		const url = new URL(`${this.cfg.url}/rest/v1/${path}`);
		for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.append(k, String(v));
		const headers: Record<string, string> = {
			apikey: this.cfg.anonKey,
			Authorization: `Bearer ${this.cfg.token}`,
			Accept: "application/json",
		};
		if (body !== undefined) headers["Content-Type"] = "application/json";
		if (prefer) headers.Prefer = prefer;
		const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
		const text = await res.text();
		const data = text ? JSON.parse(text) : null;
		if (!res.ok) {
			const msg = data?.message || data?.msg || data?.error || `Database error ${res.status}`;
			throw new DbError(msg, res.status, data?.code);
		}
		return data as T;
	}

	select<T>(table: string, query: Query): Promise<T[]> {
		return this.request<T[]>("GET", table, query);
	}

	/** Every matching row, a page at a time: PostgREST returns at most max_rows (1000) per request. */
	async selectAll<T>(table: string, query: Query, page = 1000): Promise<T[]> {
		const order = query.order ? `${query.order},id.asc` : "id.asc"; // a stable order, so pages don't overlap
		const rows: T[] = [];
		for (let offset = 0; ; offset += page) {
			const batch = await this.select<T>(table, { ...query, order, limit: page, offset });
			rows.push(...batch);
			if (batch.length < page) return rows;
		}
	}

	async insert<T>(table: string, rows: unknown): Promise<T[]> {
		return this.request<T[]>("POST", table, {}, rows, "return=representation");
	}

	/** PATCH with filters; returns the rows that changed (none when RLS hides them). */
	update<T>(table: string, filters: Query, patch: unknown): Promise<T[]> {
		return this.request<T[]>("PATCH", table, filters, patch, "return=representation");
	}

	rpc<T>(name: string, args: unknown): Promise<T> {
		return this.request<T>("POST", `rpc/${name}`, {}, args);
	}
}

/** A value for a PostgREST filter, quoted so commas, dots and parentheses in it stay literal. */
export function quote(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export const inList = (ids: string[]) => `in.(${ids.join(",")})`;
