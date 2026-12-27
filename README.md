# blood-stack

Full-stack framework for Bloodlang: BloodUI on web and native, Rivet actors running Blood compiled to wasm, typed actions, tracked SQLite migrations with typed reads, actor-to-actor calls, multi-route navigation, file-watching dev mode, and structured JSON diagnostics.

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
bun run check    # typecheck Blood (pass -- --json for JSON diagnostics)
bun run test     # blood tests (including the headless full-stack one), then bun tests
STACK_URL=http://127.0.0.1:8787 ./gen/native
```

`gen/` is generated, so run `bun run build` once before using `blood check` or `blood test` directly. The full-stack Blood test needs a running stack, which `bun run test` sets up for you.

Conventions and primitives are in [AGENTS.md](AGENTS.md). [llms.txt](llms.txt) is the short version for models.
