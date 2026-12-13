// reminders.etherlynx.xyz: the passkey page and assetlinks.json (SPEC §9), the OAuth consent page, and the
// Lynx Reminders MCP server at /mcp (SPEC §7c). Static files are ./public (Vite's publicDir); the Worker
// (src/index.ts) runs for /mcp, /.well-known/oauth-protected-resource* and /oauth/consent.
//
// `bun run dev` serves it at http://127.0.0.1:8788 against the local Supabase stack (mode "dev");
// `bun run deploy` publishes it against the hosted project.
import { bindings, defineConfig } from "cf/config";

const HOSTED = {
	SUPABASE_URL: "https://tjpgpuhkxiqkwanulvmt.supabase.co",
	SUPABASE_ANON_KEY: "sb_publishable_2txNQapWrzJJ51p7hyesaw_2ZHDtprQ", // public, the apps ship it too
	PUBLIC_URL: "https://reminders.etherlynx.xyz",
	PASSKEYS: "1",
};

// The local stack's publishable key is the same on every machine (`bunx supabase@2 status`).
const LOCAL = {
	SUPABASE_URL: "http://127.0.0.1:54321",
	SUPABASE_ANON_KEY: process.env.LOCAL_SUPABASE_ANON_KEY ?? "sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH",
	PUBLIC_URL: "http://127.0.0.1:8788",
	PASSKEYS: "0",
};

export default defineConfig(({ mode }) => {
	const v = mode === "dev" ? LOCAL : HOSTED;
	return {
		accountId: "8eb17a298fa81dbdc7ce60965e560962", // the "etherlynx" account, which holds etherlynx.xyz
		worker: {
			name: "lynx-reminders-web",
			compatibilityDate: "2026-11-21",
			entrypoint: "./src/index.ts",
			domains: ["reminders.etherlynx.xyz"],
			assets: {
				htmlHandling: "auto-trailing-slash",
				runWorkerFirst: ["/mcp", "/mcp/*", "/.well-known/oauth-protected-resource*", "/oauth/consent*"],
			},
			env: {
				ASSETS: bindings.assets(),
				SUPABASE_URL: bindings.text(v.SUPABASE_URL),
				SUPABASE_ANON_KEY: bindings.text(v.SUPABASE_ANON_KEY),
				PUBLIC_URL: bindings.text(v.PUBLIC_URL),
				PASSKEYS: bindings.text(v.PASSKEYS),
			},
		},
	};
});
