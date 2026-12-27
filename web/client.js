import { loadWasm } from '/abi.js'

const canvas = document.getElementById('view')
const status = document.getElementById('status')
const context = canvas.getContext('2d')
const scale = window.devicePixelRatio || 1
canvas.width = 320 * scale
canvas.height = 200 * scale
canvas.style.width = '320px'
canvas.style.height = '200px'
context.scale(scale, scale)

const params = new URLSearchParams(location.search)
const key = params.get('key') ?? 'main'
const token = params.get('token') ?? ''

const render = await loadWasm(await (await fetch('/client.wasm')).arrayBuffer(), 'stack_client')
const run = (state, click = [], pressed = '') => render({ path: location.pathname, state, click, key: pressed })

const rgba = ([r, g, b, a]) => `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`

function paint({ quads, texts }) {
  context.clearRect(0, 0, 320, 200)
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

const first = run('')
if (!first.ok) throw new Error(first.error)
const base = `/api/actors/${first.actor}/${encodeURIComponent(key)}`
const headers = token ? { authorization: `Bearer ${token}` } : {}
let state = ''

function show(next) {
  state = next
  paint(run(state).draw)
  status.textContent = 'connected'
}

async function request(init) {
  const response = await fetch(base, init)
  const body = await response.json()
  if (!response.ok) {
    status.textContent = body.error
    return
  }
  show(body.state)
}

async function input(click, pressed) {
  for (const action of run(state, click, pressed).actions) {
    await request({ method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ action }) })
  }
}

canvas.addEventListener('click', (event) => {
  const rect = canvas.getBoundingClientRect()
  void input([event.clientX - rect.left, event.clientY - rect.top], '')
})

const keys = { ArrowUp: 'up', ArrowDown: 'down' }
window.addEventListener('keydown', (event) => void input([], keys[event.key] ?? event.key))

await request({ headers })
const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${base}/live?token=${encodeURIComponent(token)}`)
socket.onmessage = (event) => show(JSON.parse(event.data).state)
socket.onclose = () => (status.textContent = 'disconnected')
