import { loadWasm } from '/abi.js'

const WIDTH = 420
const HEIGHT = 280

const canvas = document.getElementById('view')
const status = document.getElementById('status')
const context = canvas.getContext('2d')
const scale = window.devicePixelRatio || 1
canvas.width = WIDTH * scale
canvas.height = HEIGHT * scale
canvas.style.width = `${WIDTH}px`
canvas.style.height = `${HEIGHT}px`
context.scale(scale, scale)

const params = new URLSearchParams(location.search)
const key = params.get('key') ?? 'main'
const token = params.get('token') ?? ''
const headers = token ? { authorization: `Bearer ${token}` } : {}

let render = await loadWasm(await (await fetch('/client.wasm')).arrayBuffer(), 'stack_client')
let currentPath = location.pathname
let socket = null
let syncGen = 0
let localState = []
let nextMutationId = 1
const serverCache = new Map()
const pendingOptimistic = []
const activeSubs = new Map()

function effectiveCache() {
  const merged = new Map(serverCache)
  for (const item of pendingOptimistic) {
    for (const entry of item.patches) merged.set(entry.id, entry)
  }
  return [...merged.values()]
}

function removePending(id) {
  const idx = pendingOptimistic.findIndex((item) => item.id === id)
  if (idx === -1) return false
  const [removed] = pendingOptimistic.splice(idx, 1)
  if (removed.timer) clearTimeout(removed.timer)
  return true
}

const run = (path, click = [], pressed = '') =>
  render({ path, key, cache: effectiveCache(), local: localState, click, pressed })

const rgba = ([r, g, b, a]) => `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`

function paint({ quads, texts }) {
  context.clearRect(0, 0, WIDTH, HEIGHT)
  for (const quad of quads) {
    context.fillStyle = rgba(quad.color)
    context.fillRect(quad.x, quad.y, quad.w, quad.h)
  }
  context.textBaseline = 'top'
  for (const label of texts) {
    context.fillStyle = rgba(label.color)
    context.font = `${label.size}px system-ui, sans-serif`
    context.fillText(label.text, label.x, label.y)
  }
  canvas.dataset.text = texts.map((label) => label.text).join(' | ')
}

function syncSubscriptions(wanted) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return
  const wantedById = new Map(wanted.map((sub) => [sub.id, sub]))
  const add = []
  const remove = []
  for (const [id, sub] of wantedById) {
    if (!activeSubs.has(id)) {
      add.push(sub)
      activeSubs.set(id, sub)
    }
  }
  for (const id of [...activeSubs.keys()]) {
    if (!wantedById.has(id)) {
      remove.push(id)
      activeSubs.delete(id)
    }
  }
  if (add.length > 0 || remove.length > 0) {
    socket.send(JSON.stringify({ op: 'modify', add, remove }))
  }
}

function show() {
  const rendered = run(currentPath)
  if (!rendered.ok) {
    status.textContent = rendered.diagnostic?.message ?? rendered.error
    return
  }
  paint(rendered.draw)
  syncSubscriptions(rendered.wanted ?? [])
  if (socket && socket.readyState === WebSocket.OPEN) {
    status.textContent = `connected (${currentPath})`
  }
}

async function postMutation(call, pending) {
  const url = `/api/actors/${call.actor}/${encodeURIComponent(call.key)}`
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: `{"action":${call.action}}`,
    })
    if (!response.ok) {
      const body = await response.json().catch(() => ({ error: `HTTP ${response.status}` }))
      status.textContent = body.diagnostic?.message ?? body.error
      if (pending && removePending(pending.id)) show()
      return
    }
    if (pending) {
      if (pending.seenTransition) {
        if (removePending(pending.id)) show()
      } else {
        pending.committed = true
        pending.timer = setTimeout(() => {
          if (removePending(pending.id)) show()
        }, 1500)
      }
    }
  } catch (err) {
    status.textContent = err instanceof Error ? err.message : String(err)
    if (pending && removePending(pending.id)) show()
  }
}

function connectSync(gen = ++syncGen) {
  if (socket) {
    const prev = socket
    socket = null
    prev.onclose = null
    prev.close()
  }
  activeSubs.clear()
  const ws = new WebSocket(
    `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/sync?token=${encodeURIComponent(token)}`,
  )
  ws.onopen = () => {
    if (socket !== ws || gen !== syncGen) return
    activeSubs.clear()
    show()
  }
  ws.onmessage = (event) => {
    if (socket !== ws || gen !== syncGen) return
    const msg = JSON.parse(event.data)
    if (msg.op === 'transition' && Array.isArray(msg.updates)) {
      const updatedIds = new Set()
      for (const entry of msg.updates) {
        serverCache.set(entry.id, entry)
        updatedIds.add(entry.id)
      }
      for (let i = pendingOptimistic.length - 1; i >= 0; i--) {
        const item = pendingOptimistic[i]
        if (!item.patches.some((patch) => updatedIds.has(patch.id))) continue
        if (item.committed) {
          if (item.timer) clearTimeout(item.timer)
          pendingOptimistic.splice(i, 1)
        } else {
          item.seenTransition = true
        }
      }
      show()
    }
  }
  ws.onclose = () => {
    if (socket !== ws || gen !== syncGen) return
    status.textContent = 'reconnecting...'
    const retry = async () => {
      if (gen !== syncGen) return
      try {
        const res = await fetch(`/client.wasm?t=${Date.now()}`)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        render = await loadWasm(await res.arrayBuffer(), 'stack_client')
        connectSync(gen)
      } catch {
        if (gen === syncGen) setTimeout(retry, 800)
      }
    }
    setTimeout(retry, 800)
  }
  socket = ws
}

function navigateTo(path) {
  currentPath = path
  show()
}

async function input(click, pressed) {
  const res = run(currentPath, click, pressed)
  if (!res.ok) return
  if (res.local_changed) {
    localState = res.local ?? []
    show()
  }
  if (res.navigate && res.navigate !== currentPath) {
    const nextUrl = `${res.navigate}${location.search}`
    history.pushState(null, '', nextUrl)
    navigateTo(res.navigate)
    return
  }
  const calls = res.mutations ?? []
  const staged = []
  let hasOptimistic = false
  for (const call of calls) {
    let pending = null
    if (Array.isArray(call.optimistic) && call.optimistic.length > 0) {
      pending = { id: nextMutationId++, patches: call.optimistic, committed: false, seenTransition: false, timer: null }
      pendingOptimistic.push(pending)
      hasOptimistic = true
    }
    staged.push([call, pending])
  }
  if (hasOptimistic) show()
  for (const [call, pending] of staged) {
    await postMutation(call, pending)
  }
}

canvas.addEventListener('click', (event) => {
  const rect = canvas.getBoundingClientRect()
  void input([event.clientX - rect.left, event.clientY - rect.top], '')
})

const keys = { ArrowUp: 'up', ArrowDown: 'down' }
window.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey) return
  void input([], keys[event.key] ?? event.key)
})
window.addEventListener('popstate', () => navigateTo(location.pathname))

show()
connectSync()
