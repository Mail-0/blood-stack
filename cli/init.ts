import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

export type InitOptions = {
  targetDir: string
  frameworkRoot: string
  packageName?: string
  bloodStackVersion?: string
  force?: boolean
}

export type InitResult = {
  ok: boolean
  dir: string
  packageName: string
  files: string[]
  error?: string
}

export function sanitizePackageName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '')
  if (!cleaned) return 'stack_app'
  return /^[a-z]/.test(cleaned) ? cleaned : `app_${cleaned}`
}

function buildPackageBlood(frameworkRoot: string, packageName: string): string {
  const templatePath = join(frameworkRoot, 'package.blood')
  if (existsSync(templatePath)) {
    const src = readFileSync(templatePath, 'utf8')
    return src.replace(/name:\s*"[^"]*"/, `name: "${packageName}"`)
  }
  return `Package {
    name: "${packageName}"
    toolchain: "0.0.25"
    entry: "gen.native.main"
    ffi: Ffi { symbols: ["stack_server", "stack_client"] }
    deps: [
        Dep { name: "bloodui", source: .Git { url: "https://github.com/Mail-0/BloodUI.git", rev: "ede8da636bf82c5753f78fe1341bcc9f73e049ab" }, allow_ffi: true, caps: [.Clock, .Fs, .Process, .Scheduler] }
        Dep { name: "http", source: .Blood, caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
    ]
    grants: [
        Grant { via: ["bloodui", "ui"], allow_ffi: true, allow_callbacks: ["blood_ui_live_relayout_cb"] }
        Grant { via: ["http", "schedule"], caps: [.Clock] }
        Grant { via: ["http", "tls"], caps: [.Fs] }
        Grant { via: ["http", "tls.io"], caps: [.Fs, .Net] }
    ]
}
`
}

const ENV_BLOOD = `namespace env

@derive(std.Json)
pub struct Env {
    pub STACK_AUTH_TOKEN: str
    pub STACK_AUTH_SECRET: str = ""
    pub STACK_USERS: str = ""
}
`

const MIDDLEWARE_BLOOD = `namespace middleware

pub fn authorize(env: env.Env, token: str, session: Option<stack.SessionClaims>) -> Option<stack.Auth> {
    if session is .Some(claims) && claims.user != "" {
        return .Some(stack.Auth {
            user: claims.user.clone(),
            user_id: claims.user_id.clone(),
            roles: claims.roles.clone(),
            session_id: claims.session_id.clone(),
        })
    }
    if env.STACK_AUTH_TOKEN != "" && token == env.STACK_AUTH_TOKEN {
        return .Some(stack.Auth {
            user: "token",
            user_id: "service:token",
            roles: ["admin"],
            session_id: "",
        })
    }
    if env.STACK_AUTH_TOKEN == "" && env.STACK_AUTH_SECRET == "" && env.STACK_USERS == "" {
        return .Some(stack.Auth {
            user: "anonymous",
            user_id: "",
            roles: ["dev"],
            session_id: "",
        })
    }
    .None
}
`

const SCHEMA_BLOOD = `namespace db

pub fn schema() -> stack.Schema {
    stack.Schema {
        tables: [
            stack.Table {
                name: "items",
                columns: [
                    stack.Column { name: "id", kind: .Int, primary_key: true, autoincrement: true },
                    stack.Column { name: "title", kind: .Text },
                    stack.Column { name: "done", kind: .Int },
                    stack.Column { name: "created_by", kind: .Text },
                ],
                indexes: [],
            },
        ],
    }
}
`

const MIGRATION_0001 = `CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    done INTEGER NOT NULL,
    created_by TEXT NOT NULL
);
`

const CRONS_BLOOD = `namespace crons

pub fn register(mut _crons: stack.Crons) {}
`

const ITEMS_ACTOR_BLOOD = `namespace actors.items

@derive(std.Json)
pub struct ItemRow {
    pub id: i64
    pub title: str
    pub done: i64
    pub created_by: str
}

@derive(Copy, std.Json)
pub struct State {
    pub count: i64
}

@derive(std.Json)
pub enum Action {
    Add { title: str }
    Toggle { id: i64 }
    Clear
}

pub fn init() -> State {
    State { count: 0 }
}

pub fn handle(mut ctx: stack.Context<State>, action: Action) -> Result<bool, stack.Yield> {
    match action {
        .Add { title } => {
            if title == "" { return .Ok(false) }
            db.tables.insert_items(
                mut ctx.db,
                db.tables.NewItems {
                    title: title.clone(),
                    done: 0,
                    created_by: ctx.auth.user.clone(),
                },
            )
            ctx.state.count += 1
            .Ok(true)
        }
        .Toggle { id } => {
            ctx.db.exec(
                "UPDATE items SET done = CASE WHEN done = 0 THEN 1 ELSE 0 END WHERE id = ?",
                ["$id"],
            )
            .Ok(true)
        }
        .Clear => {
            ctx.db.exec("DELETE FROM items", [])
            ctx.state.count = 0
            .Ok(true)
        }
    }
}

pub fn query_count(mut ctx: stack.QueryContext<State>) -> Result<i64, stack.Yield> {
    .Ok(ctx.state.count)
}

pub fn query_list(mut ctx: stack.QueryContext<State>) -> Result<Vec<ItemRow>, stack.Yield> {
    ctx.db.query<ItemRow>("SELECT id, title, done, created_by FROM items ORDER BY id DESC LIMIT 20", [])
}
`

const ITEMS_ACTOR_TESTS_BLOOD = `namespace actors.items_tests

test "items actor initializes empty" {
    let state = actors.items.init()
    assert state.count == 0
}
`

const INDEX_ROUTE_BLOOD = `namespace routes.index

pub fn keymap(key: str, actor_key: str) -> Option<stack.MutationCall> {
    match key {
        "a" | "+" => .Some(api.items.action(actor_key, actors.items.Action.Add { title: "New item" }))
        "c" => .Some(api.items.action(actor_key, actors.items.Action.Clear))
        _ => .None
    }
}

priv fn add_item(mut app: bloodui.App, _: bloodui.MouseUpEvent) -> bool {
    let key = stack.route_key(mut app)
    api.items.mutate(mut app, key, actors.items.Action.Add { title: "New item" })
}

priv fn clear_items(mut app: bloodui.App, _: bloodui.MouseUpEvent) -> bool {
    let key = stack.route_key(mut app)
    api.items.mutate(mut app, key, actors.items.Action.Clear)
}

priv fn button(
    move id: str, move label: str, width: f32, bg: u32,
    listener: fn(mut bloodui.App, bloodui.MouseUpEvent) -> bool,
) -> bloodui.Div {
    bloodui.div().id(bloodui.ElementId.new(id)).size(.Px(width), .Px(32.0)).bg(bloodui.rgb(bg))
        .flex().items_center().justify_center()
        .on_click(listener).child(bloodui.text(label))
}

pub fn view(mut cx: stack.ViewContext) -> bloodui.Div {
    let key = cx.key.clone()
    let count = api.items.count(mut cx, key)
    let items = api.items.list(mut cx, key)

    let count_label = match count {
        .Loading => "Items: ..."
        .Ready(n) => "Items: $n"
        .Error(msg) => "Error: $msg"
    }

    let list_col = bloodui.div().flex().flex_col().gap(6.0)
    match items {
        .Loading => list_col = list_col.child(bloodui.text("Loading items...")),
        .Error(msg) => list_col = list_col.child(bloodui.text("Error: $msg")),
        .Ready(rows) => {
            if rows.len() == 0 {
                list_col = list_col.child(bloodui.text("No items yet."))
            } else {
                for row in rows {
                    let marker = if row.done == 1 { "[x]" } else { "[ ]" }
                    list_col = list_col.child(bloodui.text("$marker #\${row.id} \${row.title} (\${row.created_by})"))
                }
            }
        }
    }

    let actions = bloodui.div().flex().flex_row().gap(8.0)
        .child(button("add-item", "Add item", 96.0, 0x2563eb, add_item))
        .child(button("clear-items", "Clear", 72.0, 0x4b5563, clear_items))

    bloodui.div()
        .size(.Px(cx.viewport_width), .Px(cx.viewport_height))
        .bg(bloodui.rgb(0x111827))
        .flex().flex_col().gap(16.0).p(24.0)
        .child(bloodui.text(count_label))
        .child(actions)
        .child(list_col)
}
`

function resolveBloodStackSpec(frameworkRoot: string, override?: string): string {
  if (override && override.trim() !== '') return override.trim()
  const envSpec = process.env.STACK_PACKAGE_SPEC?.trim()
  if (envSpec) return envSpec
  const pkgPath = join(frameworkRoot, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
      if (pkg.version) return `^${pkg.version}`
    } catch {}
  }
  return '^0.1.0'
}

function buildPackageJson(frameworkRoot: string, packageName: string, versionOverride?: string): string {
  const npmName = packageName.replace(/_/g, '-')
  const pkg = {
    name: npmName,
    private: true,
    type: 'module',
    scripts: {
      dev: 'blood-stack dev',
      build: 'blood-stack build',
      check: 'blood-stack check',
      test: 'blood-stack test',
      deploy: 'blood-stack deploy',
      'db:diff': 'blood-stack db diff',
      'db:generate': 'blood-stack db generate',
    },
    dependencies: {
      'blood-stack': resolveBloodStackSpec(frameworkRoot, versionOverride),
    },
  }
  return `${JSON.stringify(pkg, null, 2)}\n`
}

const GITIGNORE = `gen/
.stack-storage/
node_modules/
`

export function scaffoldProject(opts: InitOptions): InitResult {
  const dir = resolve(process.cwd(), opts.targetDir)
  const packageName = sanitizePackageName(opts.packageName || basename(dir))
  if (existsSync(dir)) {
    const entries = readdirSync(dir)
    if (entries.length > 0 && !opts.force) {
      return {
        ok: false,
        dir,
        packageName,
        files: [],
        error: `target directory is not empty: ${dir} (pass --force to overwrite)`,
      }
    }
  }

  const dirs = [
    dir,
    join(dir, 'app'),
    join(dir, 'app/actors'),
    join(dir, 'app/routes'),
    join(dir, 'app/db'),
    join(dir, 'app/db/migrations'),
  ]
  for (const d of dirs) mkdirSync(d, { recursive: true })

  const fileMap: Record<string, string> = {
    'package.json': buildPackageJson(opts.frameworkRoot, packageName, opts.bloodStackVersion),
    'package.blood': buildPackageBlood(opts.frameworkRoot, packageName),
    '.gitignore': GITIGNORE,
    'app/env.blood': ENV_BLOOD,
    'app/middleware.blood': MIDDLEWARE_BLOOD,
    'app/crons.blood': CRONS_BLOOD,
    'app/db/schema.blood': SCHEMA_BLOOD,
    'app/db/migrations/0001_init.sql': MIGRATION_0001,
    'app/actors/items.blood': ITEMS_ACTOR_BLOOD,
    'app/actors/items_tests.blood': ITEMS_ACTOR_TESTS_BLOOD,
    'app/routes/index.blood': INDEX_ROUTE_BLOOD,
  }

  const lockSrc = join(opts.frameworkRoot, 'package.lock')
  if (existsSync(lockSrc)) {
    fileMap['package.lock'] = readFileSync(lockSrc, 'utf8')
  }

  const created: string[] = []
  for (const [rel, content] of Object.entries(fileMap)) {
    writeFileSync(join(dir, rel), content)
    created.push(rel)
  }

  return {
    ok: true,
    dir,
    packageName,
    files: created.sort(),
  }
}
