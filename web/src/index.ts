// reminders.etherlynx.xyz: the static files in ./public (passkey page, assetlinks.json, the OAuth consent
// page) and the Lynx Reminders MCP server at /mcp, which Claude connects to as a custom connector.
//
// Sign-in is Supabase Auth's OAuth 2.1 server: Claude finds it through the protected-resource metadata
// below, registers itself, and sends the person to /oauth/consent (Site URL + authorization path).
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { verifyToken } from "./auth";
import { Db } from "./db";
import { Lynx } from "./lynx";
import { buildServer } from "./mcp";

export interface Env {
	ASSETS: Fetcher;
	SUPABASE_URL: string;
	SUPABASE_ANON_KEY: string;
	/** Origin this Worker is served at: https://reminders.etherlynx.xyz, or the local dev server. */
	PUBLIC_URL: string;
	/** "1" where passkeys work (the relying party's own origin). */
	PASSKEYS?: string;
}

const CORS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
	"Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
	"Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version",
	"Access-Control-Max-Age": "86400",
};

function withCors(res: Response): Response {
	const out = new Response(res.body, res);
	for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
	return out;
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return withCors(Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } }));
}

/** RFC 9728: where Claude learns which authorization server issues tokens for /mcp. */
function resourceMetadata(env: Env) {
	return {
		resource: `${env.PUBLIC_URL}/mcp`,
		resource_name: "Lynx Reminders",
		authorization_servers: [`${env.SUPABASE_URL}/auth/v1`],
		bearer_methods_supported: ["header"],
		scopes_supported: ["email"],
		resource_documentation: "https://github.com/Mansfera/lynx-reminders",
	};
}

function unauthorized(env: Env, error?: string): Response {
	let challenge = `Bearer resource_metadata="${env.PUBLIC_URL}/.well-known/oauth-protected-resource/mcp", scope="email"`;
	if (error) challenge += `, error="invalid_token", error_description="${error}"`;
	return json({ error: "unauthorized", error_description: error ?? "Sign in to Lynx Reminders" }, 401, { "WWW-Authenticate": challenge });
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
	const auth = request.headers.get("Authorization") ?? "";
	const token = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim();
	if (!token) return unauthorized(env);
	const user = await verifyToken(token, env.SUPABASE_URL, env.SUPABASE_ANON_KEY);
	if (!user) return unauthorized(env, "The token is invalid or expired");

	const db = new Db({ url: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY, token });
	const now = Date.now();
	const server = buildServer((zone) => new Lynx(db, user, now, zone));
	// Stateless: every POST carries its own JSON-RPC message and gets a JSON answer.
	const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
	await server.connect(transport);
	try {
		return withCors(await transport.handleRequest(request));
	} finally {
		await server.close();
	}
}

/** The consent page with this deployment's Supabase project in it, and a CSP that allows only that. */
async function consentPage(request: Request, env: Env): Promise<Response> {
	const asset = await env.ASSETS.fetch(new URL("/oauth/consent/index.html", request.url));
	if (!asset.ok) return asset;
	const config = JSON.stringify({ supabaseUrl: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY, passkeys: env.PASSKEYS === "1" });
	const html = (await asset.text()).replace("/*CONFIG*/{}", config.replace(/</g, "\\u003c"));
	return new Response(html, {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy":
				"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; " +
				`font-src https://fonts.gstatic.com; img-src 'self'; connect-src ${env.SUPABASE_URL}; ` +
				"frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
			"Referrer-Policy": "no-referrer",
			"Cache-Control": "no-store",
			"X-Frame-Options": "DENY",
		},
	});
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

		if (pathname === "/mcp" || pathname === "/mcp/") return handleMcp(request, env);
		if (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp") {
			return json(resourceMetadata(env), 200, { "Cache-Control": "public, max-age=3600" });
		}
		if (pathname === "/oauth/consent" || pathname === "/oauth/consent/") return consentPage(request, env);
		return env.ASSETS.fetch(request);
	},
} satisfies ExportedHandler<Env>;
