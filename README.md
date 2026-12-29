# blood-stack

Full-stack framework for Bloodlang: BloodUI on web (responsive DPR canvas, IME, accessibility tree) and native, Rivet actors running Blood compiled to wasm, Convex-style reactive queries over `/api/sync`, atomic state + SQL commits (default per-actor SQLite or optional external Postgres/PlanetScale via `STACK_DATABASE_URL`), signed direct-upload/download blob storage (local & S3/R2), interval and 5-field cron schedules, dynamic `[param]` routes, session/user/role/OAuth2 auth with typed `app/env.blood` validation & env separation checks, Cloudflare Containers/Workers + Rivet Cloud deploy, file-watching dev mode with `/_stack` dashboard, and structured JSON diagnostics.

## Run it

You need:

- Blood 0.0.25
- bun and Docker
- `wasm-ld` (the one bundled with rustc is picked up automatically)
- For a native window on Linux: clang 19+, wgpu-native v29 installed where clang finds it (headers in `/usr/local/include/webgpu`, lib in `/usr/local/lib`), and the X11/Wayland dev packages listed in Blood's `pkg/ui` README

```sh
bun install
bun run dev      # engine + host on http://127.0.0.1:8787 with file watching
bun run build    # wasm bundles and gen/native
bun run check    # typecheck Blood + env separation check (pass -- --json for JSON diagnostics)
bun run test     # blood tests (including the headless full-stack one), then bun tests
bun run deploy -- --dry-run  # validate prod config and emit gen/deploy/ artifacts
bun run deploy -- --target cloudflare --dir examples/notes  # deploy to Cloudflare Containers/Workers (via wrangler) + Rivet Cloud, register runner, run live smoke check
bun run deploy -- --target rivet-managed --image <repo:tag>  # build/push image and deploy to Rivet Cloud managed pool
STACK_URL=http://127.0.0.1:8787 ./gen/native
```

`gen/` is generated, so run `bun run build` once before using `blood check` or `blood test` directly. The full-stack Blood test needs a running stack, which `bun run test` sets up for you.

Conventions and primitives are in [AGENTS.md](AGENTS.md). [llms.txt](llms.txt) is the short version for models.
