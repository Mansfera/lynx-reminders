// The Cloudflare Vite plugin builds src/index.ts as the Worker and ./public as its static assets;
// `cf dev` / `cf deploy` drive it with cloudflare.config.ts.
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [cloudflare()],
	server: { host: "127.0.0.1", port: 8788, strictPort: true },
});
