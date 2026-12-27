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
let base = ''
let state = ''
let socket = null

const run = (path, stateJson, click = [], pressed = '') =>
  render({ path, state: stateJson, click, key: pressed })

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

function show(next) {
  state = next
  const rendered = run(currentPath, state)
  if (!rendered.ok) {
    status.textContent = rendered.diagnostic?.message ?? rendered.error
    return
  }
  paint(rendered.draw)
  status.textContent = `connected (${currentPath})`
}

async function request(init) {
  const response = await fetch(base, init)
  const body = await response.json()
  if (!response.ok) {
    status.textContent = body.diagnostic?.message ?? body.error
    return
  }
  show(body.state)
}

async function connectRoute(path) {
  currentPath = path
  state = ''
  if (socket) {
    const prev = socket
    socket = null
    prev.onclose = null
    prev.close()
  }
  const first = run(currentPath, '')
  if (!first.ok) {
    status.textContent = first.diagnostic?.message ?? first.error
    return
  }
  paint(first.draw)
  base = `/api/actors/${first.actor}/${encodeURIComponent(key)}`
  await request({ headers })
  const ws = new WebSocket(
    `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base}/live?token=${encodeURIComponent(token)}`,
  )
  ws.onmessage = (event) => show(JSON.parse(event.data).state)
  ws.onclose = () => {
    if (socket !== ws) return
    status.textContent = 'reconnecting...'
    const retry = async () => {
      if (socket !== ws) return
      try {
        const res = await fetch(`/client.wasm?t=${Date.now()}`)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        render = await loadWasm(await res.arrayBuffer(), 'stack_client')
        await connectRoute(currentPath)
      } catch {
        if (socket === ws) setTimeout(retry, 800)
      }
    }
    setTimeout(retry, 800)
  }
  socket = ws
}

async function input(click, pressed) {
  const res = run(currentPath, state, click, pressed)
  if (!res.ok) return
  if (res.navigate && res.navigate !== currentPath) {
    const nextUrl = `${res.navigate}${location.search}`
    history.pushState(null, '', nextUrl)
    await connectRoute(res.navigate)
    return
  }
  for (const actionJson of res.actions) {
    await request({
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: `{"action":${actionJson}}`,
    })
  }
}

canvas.addEventListener('click', (event) => {
  const rect = canvas.getBoundingClientRect()
  void input([event.clientX - rect.left, event.clientY - rect.top], '')
})

const keys = { ArrowUp: 'up', ArrowDown: 'down' }
window.addEventListener('keydown', (event) => void input([], keys[event.key] ?? event.key))
window.addEventListener('popstate', () => void connectRoute(location.pathname))

await connectRoute(currentPath)
