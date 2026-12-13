// Bearer tokens on /mcp are Supabase Auth access tokens, issued to Claude by Supabase's OAuth 2.1 server
// after the person approves on /oauth/consent. Checked against the project's JWKS; projects still
// signing with the shared secret (HS256) are checked by asking Auth itself.
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

export interface User {
	id: string;
	email?: string;
	token: string;
}

const jwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function keySet(supabaseUrl: string) {
	let set = jwks.get(supabaseUrl);
	if (!set) {
		set = createRemoteJWKSet(new URL(`${supabaseUrl}/auth/v1/.well-known/jwks.json`), { cacheMaxAge: 10 * 60_000 });
		jwks.set(supabaseUrl, set);
	}
	return set;
}

function algOf(token: string): string | undefined {
	try {
		const header = JSON.parse(atob(token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/")));
		return header.alg;
	} catch {
		return undefined;
	}
}

export async function verifyToken(token: string, supabaseUrl: string, anonKey: string): Promise<User | null> {
	if (token.split(".").length !== 3) return null;
	if (algOf(token) !== "HS256") {
		try {
			const { payload } = await jwtVerify(token, keySet(supabaseUrl), {
				issuer: `${supabaseUrl}/auth/v1`,
				audience: "authenticated",
			});
			return fromClaims(payload, token);
		} catch {
			return null;
		}
	}
	const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
		headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
	});
	if (!res.ok) return null;
	const user = (await res.json()) as { id?: string; email?: string };
	return user.id ? { id: user.id, email: user.email, token } : null;
}

function fromClaims(p: JWTPayload, token: string): User | null {
	if (typeof p.sub !== "string" || p.role !== "authenticated") return null;
	return { id: p.sub, email: typeof p.email === "string" ? p.email : undefined, token };
}
