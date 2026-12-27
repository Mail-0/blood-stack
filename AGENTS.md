# blood-stack

## Layout

```
app/actors/<name>.blood     one Rivet actor per file
app/routes/<name>.blood     one page per file, index is "/", [param].blood is ":param"
app/middleware.blood        session, user, role, and bearer token auth
app/env.blood               server env schema
app/db/schema.blood         typed Blood SQLite schema (tables, columns, indexes)
app/db/migrations/*.sql     tracked actor SQLite migrations (NNNN_name.sql)
stack/                      framework code in Blood (server, schema, web client, native client)
host/host.ts                TypeScript host: RivetKit, SQLite, HTTP, WebSocket, sessions, secret store
host/invalidation.ts        row-level / key-predicate read-set invalidation for /api/sync
web/                        responsive DPR canvas renderer with IME and accessibility tree
cli/stack.ts                dev (with file watching), build, check, test, deploy, db (diff, generate)
cli/db.ts                   schema parser, migration differ/generator, typed db helper codegen, SQL checker
gen/                        generated, never edit
```

## Commands

`bun run dev`, `bun run build`, `bun run check`, `bun run test`, `bun run deploy`, `bun run db:diff`, `bun run db:generate`. Pass `--json` (or `STACK_JSON=1`) to `check`, `build`, `dev`, `deploy`, or `db` for structured JSON diagnostics. Before handing off, run `bun run test`, `bun run build`, `blood check`, and `blood lint`.

`bun run dev` watches `app/`, `stack/`, and `host/`, rebuilds WASM, and restarts the host while keeping the Rivet engine alive so actor state persists across reloads.

`bun run deploy` validates env separation, builds production WASM, checks `RIVET_ENDPOINT`, `STACK_RUNNER_URL`, and auth config, writes `gen/deploy/rivet-runner.json`, `gen/deploy/Dockerfile`, and `gen/deploy/deploy.json`, and registers the runner config with Rivet Cloud (pass `--dry-run` to validate and emit artifacts without calling Rivet).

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

Return `.Ok(false)` to reject an action (nothing is saved; host returns HTTP 400 `action_rejected` with a structured diagnostic). Actions are typed `@derive(std.Json)` enums with payloads. Read-only reactive queries are exported as `pub fn query_<name>(mut ctx: stack.QueryContext<State>[, args: Args]) -> Result<T, stack.Yield>` (`QueryContext` exposes read-only `ctx.db.query<Row>`, `ctx.actors.get<S>`, and `ctx.actors.query<R>`, with no write or mutation methods). The actor compiles to WASM with no imports: `ctx.db.query<Row>` and `ctx.actors.call` / `ctx.actors.get` / `ctx.actors.query` yield to the host for deterministic replay, and `ctx.db.exec` writes plus `_stack_state` are committed atomically in a single SQLite `BEGIN`/`COMMIT` transaction after `handle` finishes.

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
| db | `app/db/schema.blood`, `gen/db.blood`, `ctx.db.exec`, `ctx.db.query<Row>`, `app/db/migrations` | Blood-defined schema, CLI migration diff/generate (`db:diff`, `db:generate`), generated typed table/row helpers (`db.tables.*`), compile-time SQL checking, parameterized writes, checksum-tracked `_stack_migrations`, atomic state+SQL commits | |
| auth | `app/middleware.blood` `authorize(env, token, session)` gives `ctx.auth` | HMAC-SHA256 `stack_session` HttpOnly cookies, `/api/auth/{login,logout,me}`, `STACK_USERS` users/roles, `ctx.auth.has_role`, bearer token + anonymous dev fallback | OAuth/OIDC providers |
| secrets/env | `app/env.blood` `Env`, read as `ctx.env` | host injects declared keys from env, `STACK_SECRETS_FILE`, or `STACK_SECRETS_DIR`, server side, with build/deploy env separation check | non-string types |
| context | `stack.Context<S>`: `auth`, `env`, `key`, `state`, `db`, `actors` | actor-to-actor `ctx.actors.call` / `ctx.actors.get` / `ctx.actors.query` with cycle and depth guards | |
| deploy | `bun run deploy` (`cli/stack.ts deploy`) | production validation, Rivet Cloud runner registration, generated `gen/deploy/` Dockerfile and runner config | automated container image push |
| web UI | `web/client.js` + `web/index.html` | responsive `ResizeObserver` + `devicePixelRatio` canvas, IME composition/text input, semantic `#a11y-tree` mirror | images, rich text editing |
| diagnostics | compiler, WASM, and HTTP host | structured JSON `Diagnostic` across `blood check --json`, WASM responses, deploy checks, and Rivet/HTTP errors | |

Rules:

- Never reference `env` or `middleware` from a route. `verifyEnvSeparation` and e2e tests enforce that no server env keys or values end up in `gen/client.wasm`.
- Never put a secret in `State`, because state is sent to clients.
- Never edit an already-applied migration file in `app/db/migrations/`; add a new `NNNN_name.sql` file instead (checksum mismatches fail loudly).
- Configure `STACK_AUTH_SECRET` + `STACK_USERS` (JSON array of `{id, username, password, roles}`) for session auth, or `STACK_AUTH_TOKEN` for service bearer auth. Leave all three unset for anonymous `dev` role fallback in local dev.

## Current limits

- Deploy registers the Rivet runner config and emits `gen/deploy/Dockerfile`, but building/pushing the container image to a registry is left to your CI/platform.
- Text size on web is fixed at 14px and rendering is rectangles/text (no images yet). Native widens text boxes because BloodUI's measurements are narrower than the native font.

## Code rules

- Only add comments that link to an http(s) URL.
- Framework logic goes in Blood under `stack/`. TypeScript is only for what Blood can't host yet (RivetKit, browser).
