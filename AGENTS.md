# blood-stack

## Layout

```
app/actors/<name>.blood     one Rivet actor per file
app/routes/<name>.blood     one page per file, index is "/"
app/middleware.blood        auth
app/env.blood               server env schema
app/db/migrations/*.sql     tracked actor SQLite migrations (NNNN_name.sql)
stack/                      framework code in Blood (server, web client, native client)
host/host.ts                TypeScript host: RivetKit, SQLite, HTTP, WebSocket
web/                        canvas renderer that draws BloodUI paint commands
cli/stack.ts                dev (with file watching), build, check, test
gen/                        generated, never edit
```

## Commands

`bun run dev`, `bun run build`, `bun run check`, `bun run test`. Pass `--json` (or `STACK_JSON=1`) to `check`, `build`, or `dev` for structured JSON diagnostics. Before handing off, run `bun run test`, `bun run build`, `blood check`, and `blood lint`.

`bun run dev` watches `app/`, `stack/`, and `host/`, rebuilds WASM, and restarts the host while keeping the Rivet engine alive so actor state persists across reloads.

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

Return `.Ok(false)` to reject an action (nothing is saved; host returns HTTP 400 `action_rejected` with a structured diagnostic). Actions are typed `@derive(std.Json)` enums with payloads. Read-only reactive queries are exported as `pub fn query_<name>(mut ctx: stack.QueryContext<State>[, args: Args]) -> Result<T, stack.Yield>` (`QueryContext` exposes read-only `ctx.db.query<Row>` and `ctx.actors.get<S>`, with no write or mutation methods). The actor compiles to WASM with no imports: `ctx.db.query<Row>` and `ctx.actors.call` / `ctx.actors.get` yield to the host for deterministic replay, and `ctx.db.exec` writes are committed atomically in SQLite after `handle` finishes.

## Routes

`namespace routes.<name>`, exporting:

- `view(mut cx: stack.ViewContext) -> bloodui.Div`, subscribing to any number of reactive queries via generated `api.<actor>.<query>(mut cx, key[, args]) -> stack.QueryState<T>`
- `keymap(key: str, actor_key: str) -> Option<stack.MutationCall>`, key name to typed mutation via `api.<actor>.action(actor_key, action)`

Click listeners call `api.<actor>.mutate(mut app, key, action)` for typed mutations and `stack.navigate(mut app, "/path")` for route navigation. Both web and native clients maintain a single multiplexed `/api/sync` WebSocket per client: rendering collects `cx.wanted`, diffs active subscriptions via `modify`, and receives atomic `transition` frames when actor state, read SQLite tables, or cross-actor dependencies change. Both web and native clients support all routes in `app/routes/` (native defaults to `STACK_ROUTE` or `"/"`).

## Full-stack primitives

| Primitive | Where | Today | Not yet |
| --- | --- | --- | --- |
| state | `State` in `app/actors` | durable per actor key, survives restarts | |
| queries | `query_<name>` + generated `api.<actor>.<query>` | typed read-only reactive queries over `/api/sync` with automatic state, SQLite table, and cross-actor read-set invalidation + atomic transitions on web and native | optimistic updates, row-level SQL invalidation |
| actions | `Action` enum in `app/actors` | typed JSON payloads via `api.<actor>.mutate` on server, web, and native | |
| db | `ctx.db.exec`, `ctx.db.query<Row>`, `app/db/migrations` | parameterized writes, typed row reads, checksum-tracked `_stack_migrations` | compile-time SQL checking |
| auth | `app/middleware.blood` `authorize(env, token)` gives `ctx.auth` | one shared bearer token, anonymous if unset | sessions, users, roles |
| secrets/env | `app/env.blood` `Env`, read as `ctx.env` | host injects only the declared keys, as strings, server side | non-string types, secret store |
| context | `stack.Context<S>`: `auth`, `env`, `key`, `state`, `db`, `actors` | actor-to-actor `ctx.actors.call` / `ctx.actors.get` with cycle and depth guards | |
| diagnostics | compiler, WASM, and HTTP host | structured JSON `Diagnostic` across `blood check --json`, WASM responses, and Rivet/HTTP errors | |

Rules:

- Never reference `env` or `middleware` from a route. A test checks that `STACK_AUTH_TOKEN` doesn't end up in `gen/client.wasm`.
- Never put a secret in `State`, because state is sent to clients.
- Never edit an already-applied migration file in `app/db/migrations/`; add a new `NNNN_name.sql` file instead (checksum mismatches fail loudly).
- Set `STACK_AUTH_TOKEN` to require auth. Web takes `?token=`, native takes `STACK_TOKEN`.

## Current limits

- Local development only. The engine uses the default dev token and the runner port listens on all interfaces.
- State and SQL writes aren't committed atomically across Rivet KV and SQLite.
- `?token=` can end up in browser history and logs.
- Web rendering is rectangles and text on a canvas: no IME, accessibility, images or resize.
- Text size on web is fixed at 14px. Native widens text boxes because BloodUI's measurements are narrower than the native font.
- BloodUI is pinned to `f0c42118`. From `8b7cda0` on, any package depending on it fails native build and test on `.Unsafe` capability errors in `c_abi.blood`.

## Code rules

- Only add comments that link to an http(s) URL.
- Framework logic goes in Blood under `stack/`. TypeScript is only for what Blood can't host yet (RivetKit, browser).
