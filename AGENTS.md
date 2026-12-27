# blood-stack

## Layout

```
app/actors/<name>.blood     one Rivet actor per file
app/routes/<name>.blood     one page per file, index is "/"
app/middleware.blood        auth
app/env.blood               server env schema
app/db/migrations/*.sql     actor SQLite migrations, applied in filename order
stack/                      framework code in Blood (server, web client, native client)
host/host.ts                TypeScript host: RivetKit, SQLite, HTTP, WebSocket
web/                        canvas renderer that draws BloodUI paint commands
cli/stack.ts                dev, build, test
gen/                        generated, never edit
```

## Commands

`bun run dev`, `bun run build`, `bun run test`. Before handing off, run `bun run test`, then `blood check` and `blood lint`.

There's no file watching yet. Restart `dev` after editing Blood.

## Actors

`namespace actors.<name>`, exporting:

```blood
@derive(std.Json)
pub struct State { pub count: i64 }

pub fn init() -> State { State { count: 0 } }

pub fn handle(mut ctx: stack.Context<State>, action: str) -> bool {
    match action {
        "increment" => ctx.state.count += 1
        _ => return false
    }
    true
}
```

Return `false` for an unknown action. Nothing is saved in that case. Actions are plain strings with no payload yet. The actor is wasm with no imports, so it can't do I/O: it returns new state and SQL writes, and the host applies them.

## Routes

`namespace routes.<name>`, exporting:

- `actor() -> str`, written on one line as `{ "counter" }` because the CLI reads it
- `view(state: actors.<actor>.State) -> bloodui.Div`
- `keymap(key: str) -> Option<str>`, key name to action (`"up"`, `"down"`, or the typed character)

Click listeners call `stack.send(mut app, "action")`. The web client serves every route, the native client only opens `index`.

## Full-stack primitives

| Primitive | Where | Today | Not yet |
| --- | --- | --- | --- |
| state | `State` in `app/actors` | durable per actor key, survives restarts, pushed to live clients | |
| db | `ctx.db.exec(sql, params)`, `app/db/migrations` | parameterized writes to the actor's SQLite after `handle` | reads, typed rows, query checking |
| auth | `app/middleware.blood` `authorize(env, token)` gives `ctx.auth` | one shared bearer token, anonymous if unset | sessions, users, roles |
| secrets/env | `app/env.blood` `Env`, read as `ctx.env` | host injects only the declared keys, as strings, server side | non-string types, secret store |
| context | `stack.Context<S>`: `auth`, `env`, `key`, `state`, `db` | | actor-to-actor calls |

Rules:

- Never reference `env` or `middleware` from a route. A test checks that `STACK_AUTH_TOKEN` doesn't end up in `gen/client.wasm`.
- Never put a secret in `State`, because state is sent to clients.
- Migrations run when an actor wakes, so write them to be safe to rerun (`IF NOT EXISTS`).
- Set `STACK_AUTH_TOKEN` to require auth. Web takes `?token=`, native takes `STACK_TOKEN`.

## Phase 0 limits

- Local development only. The engine uses the default dev token and the runner port listens on all interfaces.
- State and SQL writes aren't committed atomically. A crash between them can leave a row without the state change.
- `?token=` can end up in browser history and logs.
- Web rendering is rectangles and text on a canvas: no IME, accessibility, images or resize.
- Text size on web is fixed at 14px. Native widens text boxes because BloodUI's measurements are narrower than the native font.
- BloodUI is pinned to `f0c42118`. From `8b7cda0` on, any package depending on it fails native build and test on `.Unsafe` capability errors in `c_abi.blood`.

## Code rules

- Only add comments that link to an http(s) URL.
- Framework logic goes in Blood under `stack/`. TypeScript is only for what Blood can't host yet (RivetKit, browser).
