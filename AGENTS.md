# blood-stack

## Layout

```
app/actors/<name>.blood     one Rivet actor per file
app/routes/<name>.blood     one page per file, index is "/", [param].blood is ":param"
app/crons.blood             recurring cron jobs registered via crons.every(...) and crons.cron(...)
app/middleware.blood        session, user, role, and bearer token auth
app/env.blood               typed server env schema (str, i64, u64, f64, bool, Option<T>, defaults)
app/db/schema.blood         typed Blood SQLite schema (tables, columns, indexes, FTS5 virtual tables)
app/db/migrations/*.sql     tracked actor SQL migrations (NNNN_name.sql)
stack/                      framework code in Blood (server, cron, schema, web client, native client)
host/auth.ts                salted password hashing (argon2id/bcrypt/scrypt), HMAC sessions, OAuth2/OIDC PKCE flow
host/cron.ts                5-field UTC cron parser, matcher, next-run scheduler, and compile-time source validator
host/env.ts                 typed app/env.blood parser and runtime/build/deploy env validator
host/sql.ts                 SQL driver interface (default Rivet per-actor SQLite + optional Postgres/PlanetScale adapter via STACK_DATABASE_URL)
host/storage.ts             local disk + S3/R2 blob storage backends with signed direct-upload PUT and signed GET URLs
host/host.ts                TypeScript host: RivetKit, SQLite/Postgres, HTTP, WebSocket, scheduler, crons, blob storage, sessions, /_stack dashboard
host/dashboard.ts           read-only SQL validation and live mutation/invalidation tracker for /_stack
host/invalidation.ts        row-level / key-predicate and FTS5 read-set invalidation for /api/sync
web/                        responsive DPR canvas renderer with images, scroll/clip, clipboard, touch, IME, a11y tree, and /_stack dashboard UI
cli/stack.ts                init, dev (with file watching), build, check, test, deploy, db (diff, generate)
cli/init.ts                 standalone app scaffolding (package.blood, actors, routes, schema, migrations, env, middleware)
cli/deploy.ts               end-to-end deploy pipeline (Cloudflare Containers/Workers, Docker, Railway, Rivet Cloud, live smoke checks)
cli/db.ts                   schema parser, migration differ/generator, typed db helper codegen, SQL checker
gen/                        generated, never edit
```

## Commands

`bun run init <dir>`, `bun run dev`, `bun run build`, `bun run check`, `bun run test`, `bun run deploy`, `bun run db:diff`, `bun run db:generate`. Pass `--dir <path>` to target a standalone scaffolded app, and `--json` (or `STACK_JSON=1`) to `init`, `check`, `build`, `dev`, `deploy`, or `db` for structured JSON diagnostics. Before handing off, run `bun run test`, `bun run build`, `blood check`, and `blood lint`.

`bun run init <dir>` (`bun cli/stack.ts init <dir> [--name <pkg>] [--force]`) scaffolds a standalone blood-stack app with `package.blood`, `app/actors/`, `app/routes/`, `app/db/schema.blood`, `app/db/migrations/`, `app/env.blood`, and `app/middleware.blood` ready for `bun cli/stack.ts dev --dir <dir>` and `build --dir <dir>`.

`bun run dev` watches `app/`, `stack/`, and `host/`, rebuilds WASM, and restarts the host while keeping the Rivet engine alive so actor state persists across reloads. It also exposes the local dev dashboard at `/_stack` (and JSON endpoints under `/_stack/api/*`).

`bun run deploy` validates env separation, builds production WASM, checks auth and target config, writes `gen/deploy/rivet-runner.json`, `gen/deploy/Dockerfile`, and `gen/deploy/deploy.json` (plus `gen/deploy/worker.ts` and `gen/deploy/wrangler.jsonc` for Cloudflare), deploys to Cloudflare Containers / Workers (`--target cloudflare`, auto-detected when `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` are set, via `wrangler`), optionally builds/pushes a container image (`--target docker`, `--image` / `STACK_IMAGE`), or deploys to Railway (`--target railway`) or Rivet Cloud managed pools (`--target rivet-managed`), registers the Rivet serverless runner against the live URL, and runs a live `/health`, web asset, and `/api/sync` WebSocket smoke check (pass `--dry-run` to validate and emit artifacts without external calls, `--skip-smoke` to skip the post-deploy check).

## Actors

`namespace actors.<name>`, exporting:

```blood
@derive(std.Json)
pub struct State { pub count: i64 }

@derive(std.Json)
pub enum Action {
    Add { by: i64 }
    LoadHistory { limit: i64 }
}

pub fn init() -> State { State { count: 0 } }

pub fn handle(mut ctx: stack.Context<State>, action: Action) -> Result<bool, stack.Yield> {
    match action {
        .Add { by } => {
            if by == 0 { return .Ok(false) }
            ctx.state.count += by
            .Ok(true)
        }
        .LoadHistory { limit } => {
            let rows = ctx.db.query<EventRow>("SELECT ... LIMIT ?", ["$limit"])?
            .Ok(true)
        }
    }
}
pub fn query_recent(mut ctx: stack.QueryContext<State>, args: RecentArgs) -> Result<Vec<EventRow>, stack.Yield> {
    ctx.db.query<EventRow>("SELECT ... LIMIT ?", ["${args.limit}"])
}
```

Return `.Ok(false)` to reject an action (nothing is saved; host returns HTTP 400 `action_rejected` with a structured diagnostic). Actions are typed `@derive(std.Json)` enums with payloads. Read-only reactive queries are exported as `pub fn query_<name>(mut ctx: stack.QueryContext<State>[, args: Args]) -> Result<T, stack.Yield>` (`QueryContext` exposes read-only `ctx.db.query<Row>`, `ctx.actors.get<S>`, `ctx.actors.query<R>`, and `ctx.storage.get` / `get_url` / `get_signed_url`, with no write or mutation methods). External HTTP actions are exported as `pub fn action_<name>(mut ctx: stack.ActionContext[, args: Args]) -> Result<T, stack.Yield>` (`ActionContext` exposes outbound `ctx.http.fetch` / `get` / `post`, `ctx.actors.call` / `get` / `query`, and `ctx.storage`, running outside deterministic pure-WASM actor mutations). The actor compiles to WASM with no imports: `ctx.db.query<Row>`, `ctx.actors.*`, `ctx.http.*`, and `ctx.storage.*` yield to the host for deterministic replay, `ctx.scheduler.run_after(delay_ms, actor, key, action)` persists jobs to `_stack_scheduled_jobs` and schedules Rivet actor alarms, and `ctx.db.exec` writes, scheduled jobs, and `_stack_state` are committed atomically in a single SQL transaction after `handle` finishes. Recurring jobs live in `app/crons.blood` (`pub fn register(mut crons: stack.Crons)` calling `crons.every<Action>(name, interval_ms, actor, key, action)` or `crons.cron<Action>(name, "*/5 * * * *", actor, key, action)`).

## Routes

`namespace routes.<name>`, exporting:

- `view(mut cx: stack.ViewContext) -> bloodui.Div`, subscribing to any number of reactive queries via generated `api.<actor>.<query>(mut cx, key[, args]) -> stack.QueryState<T>`, reading dynamic params via `cx.param("id")` / `cx.param_or("id", fallback)`, and sizing to `cx.viewport_width` / `cx.viewport_height`
- `keymap(key: str, actor_key: str) -> Option<stack.MutationCall>`, key name to typed mutation via `api.<actor>.action(actor_key, action)`

Dynamic routes live under `app/routes/` using bracket segments such as `app/routes/counters/[id].blood` (matched as `/counters/:id` with URL-decoded params on both web and native). Click listeners call `api.<actor>.mutate(mut app, key, action)` or `api.<actor>.mutate_with(mut app, key, action, optimistic_patch)` for typed mutations, `stack.route_param_or(mut app, "id", fallback)` for route params, and `stack.navigate(mut app, "/path")` for route navigation. Both web and native clients maintain a single multiplexed `/api/sync` WebSocket per client: rendering collects `cx.wanted`, diffs active subscriptions via `modify`, and receives atomic `transition` frames when actor state, read SQLite tables, or cross-actor dependencies change. Both web and native clients support all routes in `app/routes/` (native defaults to `STACK_ROUTE` or `"/"`).

## Full-stack primitives

| Primitive | Where | Today | Not yet |
| --- | --- | --- | --- |
| state | `State` in `app/actors` | durable per actor key in `_stack_state`, committed atomically with SQLite writes | |
| queries | `query_<name>` + generated `api.<actor>.<query>` | typed read-only reactive queries over `/api/sync` with state, row-level/key-predicate SQLite, and cross-actor invalidation, local UI state, and optimistic mutations | |
| actions | `Action` enum in `app/actors` | typed JSON payloads via `api.<actor>.mutate` / `mutate_with` on server, web, and native | |
| routes | `app/routes/**` | static and dynamic `[param].blood` routes on web and native with `cx.param` / `cx.param_or` | |
| db | `app/db/schema.blood`, `gen/db.blood`, `ctx.db.exec`, `ctx.db.query<Row>`, `app/db/migrations`, `host/sql.ts` | Blood-defined schema (`tables` + `fts_tables` FTS5 virtual tables & sync triggers), CLI migration diff/generate (`db:diff`, `db:generate`), generated typed table/row/FTS5 search helpers (`db.tables.*`), compile-time SQL & `MATCH` checking, parameterized writes, checksum-tracked `_stack_migrations`, atomic state+SQL commits; defaults to Rivet per-actor SQLite with optional external Postgres/PlanetScale adapter via `STACK_DATABASE_URL` (`STACK_DATABASE_SCHEMA` optional) | |
| auth | `app/middleware.blood` `authorize(env, token, session)` + `host/auth.ts` | HMAC-SHA256 `stack_session` HttpOnly cookies, `/api/auth/{login,logout,me,providers}`, salted `password_hash` (argon2id/bcrypt/scrypt) + backwards-compatible plaintext `STACK_USERS`, OAuth2/OIDC PKCE (`/api/auth/oauth/:provider` + callback for GitHub, Google, generic OIDC), `ctx.auth.has_role`, bearer token + anonymous dev fallback | |
| secrets/env | `app/env.blood` `Env`, read as `ctx.env`, `host/env.ts` | typed fields (`str`, `i64`, `u64`, `f64`, `bool`, `Option<T>`) with defaults, parsed & validated at host startup and build/check/deploy time from env, `STACK_SECRETS_FILE`, or `STACK_SECRETS_DIR`, with strict server/client env separation check | |
| context | `stack.Context<S>`: `auth`, `env`, `key`, `state`, `db`, `actors`, `scheduler`, `storage` | actor-to-actor `ctx.actors.call` / `get` / `query` with cycle and depth guards | |
| scheduling | `ctx.scheduler.run_after(delay_ms, actor, key, action)` + `app/crons.blood`, `stack/cron.blood`, `host/cron.ts` | SQLite/Postgres `_stack_scheduled_jobs` + Rivet actor alarms (`c.schedule.after`), interval `crons.every(...)`, and 5-field UTC `crons.cron(name, "*/5 * * * *", ...)` with compile/startup validation and `/_stack` schedule/next-run visibility | |
| http actions | `action_<name>(mut ctx: stack.ActionContext[, args])` | outbound `ctx.http.fetch` / `get` / `post` outside deterministic mutations, with `ctx.actors` and `ctx.storage` via `POST /api/action/{actor}/{key}/{action}` | |
| storage | `ctx.storage` + `/api/storage`, `host/storage.ts` | local disk (`.stack-storage/` / `STACK_STORAGE_DIR`) in dev, S3/R2-compatible (`STACK_S3_BUCKET` / `S3_BUCKET`) in prod, signed direct-upload PUT & signed GET URLs (`ctx.storage.generate_upload_url`, `ctx.storage.get_signed_url`, `/api/storage/upload-url`, `/api/storage/upload/:id`, `/api/storage/:id/signed-url`, `STACK_STORAGE_SIGNING_SECRET`, `STACK_STORAGE_SIGNED_URL_TTL_SECS`, `STACK_STORAGE_REQUIRE_SIGNED_GET`) | |
| deploy | `bun run deploy` (`cli/deploy.ts`) | production validation, Cloudflare Containers/Workers (`wrangler`) deploy, Docker build/push, Railway and Rivet Cloud managed-pool deploys, Rivet runner registration, live `/health` + `/api/sync` smoke checks, `--dry-run` and `--json` | |
| web UI | `web/client.js` + `web/index.html` | responsive `ResizeObserver` + `devicePixelRatio` canvas, `cx.image(url, w, h, alt)` image rendering on web and native BloodUI, `cx.scrollable` / `scrollable_xy` containers with clip masks and wheel/touch scroll sync, clipboard copy/paste on web + native inputs, mobile touch tap/scroll gestures, IME composition/text input, semantic `#a11y-tree` mirror | rich text editing |
| dashboard | `/_stack` + `/_stack/api/*` (`host/dashboard.ts`, `web/dashboard.html`) | live actors, routes, migrations, SQLite table browser + read-only query runner per actor key, scheduled jobs + crons, active `/api/sync` subscriptions/read-sets/invalidations/mutations; disabled in `STACK_PROD=1` unless `STACK_DASHBOARD=1` with admin auth | |
| scaffolding | `bun run init <dir>` (`cli/init.ts`) | scaffolds standalone blood-stack app directory runnable via `dev --dir` and `build --dir` | |
| diagnostics | compiler, WASM, and HTTP host | structured JSON `Diagnostic` across `blood check --json`, WASM responses, deploy checks, and Rivet/HTTP errors | |

Rules:

- Never reference `env` or `middleware` from a route. `verifyEnvSeparation` and e2e tests enforce that no server env keys or values end up in `gen/client.wasm`.
- Never put a secret in `State`, because state is sent to clients.
- Never edit an already-applied migration file in `app/db/migrations/`; add a new `NNNN_name.sql` file instead (checksum mismatches fail loudly).
- Configure `STACK_AUTH_SECRET` + `STACK_USERS` (JSON array of `{id, username, password_hash|password, roles}`, supporting `argon2id`/`bcrypt`/`scrypt` hashes or legacy plaintext) and/or OAuth2/OIDC providers (`STACK_OAUTH_GITHUB_CLIENT_ID`/`SECRET`, `STACK_OAUTH_GOOGLE_CLIENT_ID`/`SECRET`, or `STACK_OAUTH_OIDC_ISSUER`/`CLIENT_ID`/`CLIENT_SECRET`) for session auth, or `STACK_AUTH_TOKEN` for service bearer auth. Leave all unset for anonymous `dev` role fallback in local dev.

## Current limits

- Text size on web is fixed at 14px. Native widens text boxes because BloodUI's measurements are narrower than the native font.

## Code rules

- Only add comments that link to an http(s) URL.
- Framework logic goes in Blood under `stack/`. TypeScript is only for what Blood can't host yet (RivetKit, browser).
