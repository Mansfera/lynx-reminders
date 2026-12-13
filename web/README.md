# reminders.etherlynx.xyz

One Cloudflare Worker, `lynx-reminders-web`, in the **etherlynx** account (which holds the `etherlynx.xyz`
zone), with `reminders.etherlynx.xyz` as its custom domain. It serves:

| path | for | what |
|---|---|---|
| `/mcp` (`src/`) | Claude | The Lynx Reminders MCP server (SPEC §7c). People add this URL to Claude as a custom connector. |
| `/.well-known/oauth-protected-resource/mcp` | Claude | Tells Claude to sign in through the Supabase project's OAuth 2.1 server. |
| `/oauth/consent` (`public/oauth/consent/index.html`) | Claude sign-in | Where Supabase Auth sends people to sign in to Lynx and allow Claude. The Worker fills in the project URL and key. |
| `/passkey/` (`public/passkey/index.html`, `public/passkey/etherlynx.svg`) | iOS, iPadOS, macOS | The passkey page. The apps open it in a browser sheet (`ASWebAuthenticationSession`), it runs the passkey prompt and returns the session to `lynxreminders://auth-callback`. |
| `/.well-known/assetlinks.json` (`public/.well-known/assetlinks.json`) | Android | Lets the app `xyz.etherlynx.reminders` (and `com.mansfera.lynxreminders`, the id up to 0.1.1) use passkeys for this domain (Credential Manager). |

Passkeys are bound to `reminders.etherlynx.xyz` (the WebAuthn relying party, `rp_id` in
[`backend/supabase/config.toml`](../backend/supabase/config.toml)), so this domain has to serve the last two.

## The MCP server

`src/index.ts` routes; `src/auth.ts` checks the bearer token (a Supabase access token, ES256 via JWKS);
`src/lynx.ts` is what the tools do, through PostgREST as the signed-in person (`src/db.ts`), so RLS
decides everything; `src/mcp.ts` declares the tools; `src/recurrence.ts` ports
`shared/reference/recurrence.py`. Stateless: one `McpServer` per request, JSON answers, no sessions, no storage.

How Claude connects: `POST /mcp` without a token → `401` + `WWW-Authenticate: Bearer resource_metadata=…` →
the metadata names `https://<project>.supabase.co/auth/v1` → Claude registers itself (dynamic client
registration) → `/auth/v1/oauth/authorize` → Supabase sends the browser to Site URL + `/oauth/consent` →
the person signs in and allows → Claude gets access and refresh tokens. People remove access by removing
the connector in Claude.

Needs, on the Supabase project: `[auth.oauth_server]` enabled with dynamic registration and
`authorization_url_path = "/oauth/consent"`, and the Site URL `https://reminders.etherlynx.xyz`
(`backend/README.md`, Going live).

## Develop

```sh
cd backend && bunx supabase@2 start -x studio,imgproxy,edge-runtime,logflare,vector,supavisor,storage-api,postgres-meta
cd web
bun install
bun run dev          # http://127.0.0.1:8788 against the local stack (mode "dev" in cloudflare.config.ts)
bun run test         # repeat rules against shared/vectors/recurrence.json
bun run test:e2e     # the whole Claude flow against the local stack: registration, consent, tokens, every tool
bun run typecheck
```

The local stack's Site URL is `http://127.0.0.1:8788`, so `/auth/v1/oauth/authorize` lands on the dev
server's consent page. To try it with a real MCP client, point it at `http://127.0.0.1:8788/mcp`.

## Deploy

```sh
bun run deploy       # cf deploy: builds with Vite (src/ + public/) and publishes; needs `cf auth login` (bun add -g cf)
```

Requirements if it ever moves to another host: HTTPS on `reminders.etherlynx.xyz` itself, no
redirect for `/.well-known/assetlinks.json` (Google fetches it directly and doesn't follow
redirects), served as `application/json`, and the headers from `public/_headers`.

Check Android's view of the domain:
`https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://reminders.etherlynx.xyz&relation=delegate_permission/common.get_login_creds`

## Why the Apple apps use a web page for passkeys

A native passkey prompt (`ASAuthorizationPlatformPublicKeyCredentialProvider`) needs the Associated
Domains entitlement `webcredentials:reminders.etherlynx.xyz`, which only a paid Apple developer team
can sign, plus `/.well-known/apple-app-site-association` naming that team. The apps are signed ad hoc,
so they show this page in Safari instead, where `reminders.etherlynx.xyz` is the page's own origin.
The passkeys are the same either way: with a team later, add the entitlement and the AASA file
below and switch the apps to the native prompt; nobody has to create a new passkey.

```json
{ "webcredentials": { "apps": ["<TEAMID>.xyz.etherlynx.reminders"] } }
```

## When something changes

* **Android signing key.** `assetlinks.json` lists the SHA-256 of the key the APK is signed with
  (today the debug key on the build Mac, see `release.sh`). A new key (release key, Play App Signing)
  needs its fingerprint added to `public/.well-known/assetlinks.json` **and** its `android:apk-key-hash:` origin added to `rp_origins`
  in `config.toml`, then `bunx supabase@2 config push` and `bun run deploy`. Get both with
  `keytool -list -v -keystore <keystore>`; the origin is the SHA-256 bytes in unpadded base64url.
* **Supabase project or anon key.** `HOSTED` in `cloudflare.config.ts` (MCP server and consent page),
  `SUPABASE_URL` / `ANON_KEY` at the top of the passkey page script, and `connect-src` in `public/_headers`.
