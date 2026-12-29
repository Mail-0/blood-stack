import { loadWasm } from '/abi.js'

const MIN_WIDTH = 320
const MIN_HEIGHT = 240

const stage = document.getElementById('stage')
const canvas = document.getElementById('view')
const imeInput = document.getElementById('ime-input')
const a11yTree = document.getElementById('a11y-tree')
const status = document.getElementById('status')
const context = canvas.getContext('2d')

let viewportWidth = 420
let viewportHeight = 280
let dpr = window.devicePixelRatio || 1
let isComposing = false
let lastA11ySignature = ''
let lastA11yPath = ''

function resizeCanvas() {
  const rect = stage ? stage.getBoundingClientRect() : { width: 420, height: 280 }
  const nextWidth = Math.max(MIN_WIDTH, Math.round(rect.width || 420))
  const nextHeight = Math.max(MIN_HEIGHT, Math.round(rect.height || 280))
  const nextDpr = window.devicePixelRatio || 1
  const targetWidth = Math.round(nextWidth * nextDpr)
  const targetHeight = Math.round(nextHeight * nextDpr)
  const changed =
    nextWidth !== viewportWidth ||
    nextHeight !== viewportHeight ||
    nextDpr !== dpr ||
    canvas.width !== targetWidth ||
    canvas.height !== targetHeight
  if (!changed) return false
  viewportWidth = nextWidth
  viewportHeight = nextHeight
  dpr = nextDpr
  canvas.width = targetWidth
  canvas.height = targetHeight
  canvas.style.width = `${viewportWidth}px`
  canvas.style.height = `${viewportHeight}px`
  context.setTransform(dpr, 0, 0, dpr, 0, 0)
  return true
}

resizeCanvas()

const params = new URLSearchParams(location.search)
const key = params.get('key') ?? 'main'
let token = params.get('token') ?? ''
function authHeaders() {
  return token ? { authorization: `Bearer ${token}` } : {}
}

let render = await loadWasm(await (await fetch('/client.wasm')).arrayBuffer(), 'stack_client')
let currentPath = location.pathname
let currentAuth = null
let socket = null
let syncGen = 0
let localState = []
let nextMutationId = 1
const serverCache = new Map()
const pendingOptimistic = []
const activeSubs = new Map()
const presenceRooms = new Map()
const activePresenceRooms = new Set()
let presenceHeartbeatTimer = null
let presenceHeartbeatMs = 10_000
const imageCache = new Map()

function requestImage(url) {
  let entry = imageCache.get(url)
  if (entry) return entry
  const img = new Image()
  entry = { status: 'loading', img }
  imageCache.set(url, entry)
  img.onload = () => {
    entry.status = 'loaded'
    show()
  }
  img.onerror = () => {
    entry.status = 'error'
    show()
  }
  img.src = url
  return entry
}

function drawFittedImage(img, spec) {
  const nw = img.naturalWidth
  const nh = img.naturalHeight
  if (!nw || !nh || spec.w <= 0 || spec.h <= 0) return
  const scaleX = spec.w / nw
  const scaleY = spec.h / nh
  if (spec.fit === 'cover') {
    const scale = Math.max(scaleX, scaleY)
    const sw = spec.w / scale
    const sh = spec.h / scale
    const sx = (nw - sw) / 2
    const sy = (nh - sh) / 2
    context.drawImage(img, sx, sy, sw, sh, spec.x, spec.y, spec.w, spec.h)
  } else {
    const scale = Math.min(scaleX, scaleY)
    const dw = nw * scale
    const dh = nh * scale
    const dx = spec.x + (spec.w - dw) / 2
    const dy = spec.y + (spec.h - dh) / 2
    context.drawImage(img, dx, dy, dw, dh)
  }
}

function setLocalEntry(k, value) {
  const encoded = JSON.stringify(value)
  const idx = localState.findIndex((entry) => entry.key === k)
  if (idx !== -1) localState[idx] = { key: k, value: encoded }
  else localState.push({ key: k, value: encoded })
}

async function fetchAuthMe() {
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin', headers: authHeaders() })
    if (!res.ok) {
      currentAuth = null
      return
    }
    const me = await res.json()
    if (me && (me.authenticated || me.user)) {
      currentAuth = {
        user: me.user ?? '',
        user_id: me.user_id ?? '',
        roles: Array.isArray(me.roles) ? me.roles : [],
        session_id: me.session_id ?? '',
      }
    } else {
      currentAuth = null
    }
  } catch {
    currentAuth = null
  }
}

async function handleAuthAction(action) {
  if (action && typeof action === 'object' && 'Login' in action) {
    const { username, password } = action.Login
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
        const msg = body.diagnostic?.message ?? body.error ?? 'login failed'
        status.textContent = msg
        setLocalEntry('auth_error', msg)
        show()
        return
      }
      const me = await res.json()
      currentAuth = {
        user: me.user ?? '',
        user_id: me.user_id ?? '',
        roles: Array.isArray(me.roles) ? me.roles : [],
        session_id: me.session_id ?? '',
      }
      setLocalEntry('auth_error', '')
      setLocalEntry('login_password', '')
      setLocalEntry('__focus', '')
      serverCache.clear()
      pendingOptimistic.length = 0
      connectSync()
      show()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      status.textContent = msg
      setLocalEntry('auth_error', msg)
      show()
    }
    return
  }
  if (action === 'Logout' || (action && typeof action === 'object' && 'Logout' in action)) {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: authHeaders() })
    } catch {}
    token = ''
    if (params.has('token')) {
      params.delete('token')
      const qs = params.toString()
      history.replaceState(null, '', qs ? `${currentPath}?${qs}` : currentPath)
    }
    currentAuth = null
    localState = []
    serverCache.clear()
    pendingOptimistic.length = 0
    disconnectSync()
    await fetchAuthMe()
    if (currentAuth) connectSync()
    else status.textContent = 'signed out'
    show()
    return
  }
  if (action && typeof action === 'object' && 'OAuth' in action && action.OAuth?.provider) {
    window.location.assign(`/api/auth/oauth/${encodeURIComponent(action.OAuth.provider)}`)
  }
}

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

const run = (
  path,
  click = [],
  pressed = '',
  textInput = '',
  scroll = [],
  copyRequested = false,
  pasteText = '',
  opts = {},
) =>
  render({
    path,
    key,
    cache: effectiveCache(),
    local: localState,
    presence: [...presenceRooms.entries()].map(([room, peers]) => ({ room, peers })),
    click,
    pressed,
    viewport: [viewportWidth, viewportHeight],
    text_input: textInput,
    paste_text: pasteText,
    scroll,
    copy_requested: copyRequested,
    auth: currentAuth,
    shift: Boolean(opts.shift),
    select_all: Boolean(opts.selectAll),
    cut_requested: Boolean(opts.cutRequested),
    drag: Array.isArray(opts.drag) ? opts.drag : [],
  })

const rgba = ([r, g, b, a], opacity = 1) =>
  `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a * opacity})`

function drawRoundedRect(x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2)
  context.beginPath()
  if (typeof context.roundRect === 'function') {
    context.roundRect(x, y, w, h, radius)
  } else {
    context.rect(x, y, w, h)
  }
}

let lastDrawInputs = []

function pointInInput(x, y) {
  return lastDrawInputs.find((inp) => x >= inp.x && x <= inp.x + inp.w && y >= inp.y && y <= inp.y + inp.h) ?? null
}

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

function utf8OffsetToUtf16(str, byteOffset) {
  const bytes = utf8Encoder.encode(str)
  const clamped = Math.max(0, Math.min(byteOffset, bytes.length))
  return utf8Decoder.decode(bytes.subarray(0, clamped)).length
}

let restoringA11yFocus = false

function syncMirroredInput(nextVal) {
  const selAll = run(currentPath, [], '', '', [], false, '', { selectAll: true })
  if (selAll.ok && selAll.local_changed) {
    localState = selAll.local ?? []
  }
  if (nextVal === '') {
    void input([], 'Backspace', '')
  } else {
    void input([], '', nextVal)
  }
}

function syncA11yTree(quads, texts, images = [], inputs = []) {
  if (!a11yTree) return
  const signature =
    texts.map((t) => `${t.x}:${t.y}:${t.text}`).join('|') +
    '##' +
    images.map((im) => `${im.x}:${im.y}:${im.url}:${im.alt}`).join('|') +
    '##' +
    inputs.map((inp) => `${inp.field}:${inp.multiline}:${inp.focused}:${inp.sel_start}:${inp.sel_end}:${inp.value}`).join('|')
  if (signature === lastA11ySignature) return
  lastA11ySignature = signature

  const interactiveQuads = quads.filter(
    (q) => q.w >= 24 && q.w < viewportWidth * 0.9 && q.h >= 20 && q.h <= 64,
  )
  const frag = document.createDocumentFragment()
  for (const label of texts) {
    const container = interactiveQuads.find(
      (q) => label.x >= q.x - 4 && label.x <= q.x + q.w + 4 && label.y >= q.y - 4 && label.y <= q.y + q.h + 4,
    )
    if (container) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.textContent = label.text
      const cx = container.x + container.w / 2
      const cy = container.y + container.h / 2
      btn.addEventListener('click', () => {
        void input([cx, cy], '', '')
      })
      frag.appendChild(btn)
    } else {
      const node = document.createElement('p')
      node.textContent = label.text
      frag.appendChild(node)
    }
  }
  for (const inp of inputs) {
    const el = document.createElement(inp.multiline ? 'textarea' : 'input')
    if (!inp.multiline) {
      el.type = inp.field.includes('password') ? 'password' : 'text'
    } else {
      el.setAttribute('aria-multiline', 'true')
    }
    el.value = inp.value ?? ''
    el.placeholder = inp.placeholder ?? ''
    el.setAttribute('aria-label', inp.placeholder || inp.field)
    el.dataset.field = inp.field
    el.dataset.focused = inp.focused ? 'true' : 'false'
    el.dataset.selectionStart = String(inp.sel_start ?? 0)
    el.dataset.selectionEnd = String(inp.sel_end ?? 0)
    const cx = inp.x + Math.min(12, inp.w / 2)
    const cy = inp.y + Math.min(12, inp.h / 2)
    el.addEventListener('focus', () => {
      if (restoringA11yFocus || inp.focused) return
      void input([cx, cy], '', '')
    })
    el.addEventListener('click', () => {
      void input([cx, cy], '', '')
    })
    el.addEventListener('compositionstart', () => {
      isComposing = true
    })
    el.addEventListener('compositionend', () => {
      isComposing = false
      syncMirroredInput(el.value)
    })
    el.addEventListener('input', () => {
      if (isComposing) return
      syncMirroredInput(el.value)
    })
    frag.appendChild(el)
  }
  for (const im of images) {
    const node = document.createElement('img')
    node.src = im.url
    node.alt = im.alt || ''
    frag.appendChild(node)
  }
  const sameRoute = currentPath === lastA11yPath
  lastA11yPath = currentPath
  const active = document.activeElement
  const prevButtons = sameRoute && active && a11yTree.contains(active) ? [...a11yTree.querySelectorAll('button')] : []
  const focusedIndex = sameRoute && active ? prevButtons.indexOf(active) : -1
  const focusedField =
    sameRoute && active && a11yTree.contains(active) && active.dataset && active.dataset.field
      ? active.dataset.field
      : null

  a11yTree.replaceChildren(frag)

  if (focusedIndex !== -1) {
    const nextButtons = a11yTree.querySelectorAll('button')
    const target = nextButtons[Math.min(focusedIndex, nextButtons.length - 1)]
    if (target) target.focus({ preventScroll: true })
  } else if (focusedField) {
    const nextInputs = [...a11yTree.querySelectorAll('input, textarea')]
    const target = nextInputs.find((node) => node.dataset.field === focusedField)
    if (target) {
      restoringA11yFocus = true
      target.focus({ preventScroll: true })
      const s = utf8OffsetToUtf16(target.value, Number(target.dataset.selectionStart ?? 0))
      const e = utf8OffsetToUtf16(target.value, Number(target.dataset.selectionEnd ?? 0))
      if (typeof target.setSelectionRange === 'function') {
        try {
          target.setSelectionRange(s, e)
        } catch {}
      }
      restoringA11yFocus = false
    }
  }
}

function withClip(clip, drawFn) {
  if (Array.isArray(clip) && clip.length === 4) {
    context.save()
    context.beginPath()
    context.rect(clip[0], clip[1], clip[2], clip[3])
    context.clip()
    drawFn()
    context.restore()
  } else {
    drawFn()
  }
}

function paint({ quads, texts, images = [], inputs = [] }) {
  lastDrawInputs = Array.isArray(inputs) ? inputs : []
  context.setTransform(dpr, 0, 0, dpr, 0, 0)
  context.clearRect(0, 0, viewportWidth, viewportHeight)
  for (const quad of quads) {
    withClip(quad.clip, () => {
      const opacity = typeof quad.opacity === 'number' ? quad.opacity : 1
      const radius = typeof quad.radius === 'number' ? quad.radius : 0
      if (Array.isArray(quad.color) && quad.color.length === 4) {
        context.fillStyle = rgba(quad.color, opacity)
        if (radius > 0) {
          drawRoundedRect(quad.x, quad.y, quad.w, quad.h, radius)
          context.fill()
        } else {
          context.fillRect(quad.x, quad.y, quad.w, quad.h)
        }
      }
      if (quad.border_width > 0 && Array.isArray(quad.border_color) && quad.border_color.length === 4) {
        context.strokeStyle = rgba(quad.border_color, opacity)
        context.lineWidth = quad.border_width
        const inset = quad.border_width / 2
        if (radius > 0) {
          drawRoundedRect(quad.x + inset, quad.y + inset, quad.w - quad.border_width, quad.h - quad.border_width, radius)
          context.stroke()
        } else {
          context.strokeRect(quad.x + inset, quad.y + inset, quad.w - quad.border_width, quad.h - quad.border_width)
        }
      }
    })
  }
  for (const im of images) {
    withClip(im.clip, () => {
      const entry = requestImage(im.url)
      if (entry.status === 'loaded') {
        drawFittedImage(entry.img, im)
      } else {
        context.fillStyle = entry.status === 'error' ? 'rgba(180, 60, 60, 0.25)' : 'rgba(128, 128, 128, 0.15)'
        context.fillRect(im.x, im.y, im.w, im.h)
      }
    })
  }
  context.textBaseline = 'top'
  for (const label of texts) {
    withClip(label.clip, () => {
      const opacity = typeof label.opacity === 'number' ? label.opacity : 1
      context.fillStyle = rgba(label.color, opacity)
      context.font = `${label.size}px system-ui, sans-serif`
      context.fillText(label.text, label.x, label.y)
    })
  }
  canvas.dataset.text = texts.map((label) => label.text).join(' | ')
  canvas.dataset.images = images.map((im) => im.url).join(' | ')
  syncA11yTree(quads, texts, images, lastDrawInputs)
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

function syncPresenceRooms(wantedRooms) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return
  const normalized = [...new Set((wantedRooms ?? []).filter((r) => typeof r === 'string' && r.trim().length > 0))]
  let changed = normalized.length !== activePresenceRooms.size
  if (!changed) {
    for (const room of normalized) {
      if (!activePresenceRooms.has(room)) {
        changed = true
        break
      }
    }
  }
  if (!changed) return
  activePresenceRooms.clear()
  for (const room of normalized) activePresenceRooms.add(room)
  for (const room of [...presenceRooms.keys()]) {
    if (!activePresenceRooms.has(room)) presenceRooms.delete(room)
  }
  socket.send(JSON.stringify({ op: 'presence_sync', rooms: normalized }))
}

function sendPresenceEvents(updates, leaves) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return
  for (const item of updates ?? []) {
    if (item && typeof item.room === 'string' && item.room.trim()) {
      socket.send(JSON.stringify({ op: 'presence_update', room: item.room, data: item.data ?? '{}' }))
    }
  }
  for (const room of leaves ?? []) {
    if (typeof room === 'string' && room.trim()) {
      socket.send(JSON.stringify({ op: 'presence_leave', room }))
    }
  }
}

function stopPresenceHeartbeat() {
  if (presenceHeartbeatTimer) {
    clearInterval(presenceHeartbeatTimer)
    presenceHeartbeatTimer = null
  }
}

function startPresenceHeartbeat() {
  stopPresenceHeartbeat()
  presenceHeartbeatTimer = setInterval(() => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    if (activePresenceRooms.size === 0) return
    socket.send(JSON.stringify({ op: 'presence_heartbeat', rooms: [...activePresenceRooms] }))
  }, presenceHeartbeatMs)
}

function show() {
  const rendered = run(currentPath)
  if (!rendered.ok) {
    status.textContent = rendered.diagnostic?.message ?? rendered.error
    return
  }
  paint(rendered.draw)
  syncSubscriptions(rendered.wanted ?? [])
  syncPresenceRooms(rendered.wanted_presence ?? [])
  if (socket && socket.readyState === WebSocket.OPEN) {
    status.textContent = `connected (${currentPath})`
  }
}

async function postMutation(call, pending) {
  const url = `/api/actors/${call.actor}/${encodeURIComponent(call.key)}`
  try {
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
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

function disconnectSync() {
  syncGen++
  stopPresenceHeartbeat()
  if (socket) {
    const prev = socket
    socket = null
    prev.onclose = null
    prev.close()
  }
  activeSubs.clear()
  activePresenceRooms.clear()
  presenceRooms.clear()
}

function connectSync(gen = ++syncGen) {
  stopPresenceHeartbeat()
  if (socket) {
    const prev = socket
    socket = null
    prev.onclose = null
    prev.close()
  }
  activeSubs.clear()
  activePresenceRooms.clear()
  presenceRooms.clear()
  if (!currentAuth && !token) return
  const wsProto = location.protocol === 'https:' ? 'wss' : 'ws'
  const wsQuery = token ? `?token=${encodeURIComponent(token)}` : ''
  const ws = new WebSocket(`${wsProto}://${location.host}/api/sync${wsQuery}`)
  ws.onopen = () => {
    if (socket !== ws || gen !== syncGen) return
    activeSubs.clear()
    activePresenceRooms.clear()
    startPresenceHeartbeat()
    show()
  }
  ws.onmessage = (event) => {
    if (socket !== ws || gen !== syncGen) return
    const msg = JSON.parse(event.data)
    if (msg.op === 'presence' && typeof msg.room === 'string' && Array.isArray(msg.peers)) {
      if (typeof msg.heartbeat_ms === 'number' && msg.heartbeat_ms >= 50 && msg.heartbeat_ms !== presenceHeartbeatMs) {
        presenceHeartbeatMs = msg.heartbeat_ms
        startPresenceHeartbeat()
      }
      presenceRooms.set(msg.room, msg.peers)
      show()
      return
    }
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

async function writeClipboardText(text) {
  if (typeof text !== 'string') return false
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {}
  return false
}

async function input(
  click,
  pressed,
  textInput = '',
  scroll = [],
  copyRequested = false,
  pasteText = '',
  opts = {},
) {
  const res = run(currentPath, click, pressed, textInput, scroll, copyRequested, pasteText, opts)
  if (!res.ok) return
  if (typeof res.clipboard_copy === 'string') {
    void writeClipboardText(res.clipboard_copy)
  }
  if (res.local_changed) {
    localState = res.local ?? []
    show()
  }
  sendPresenceEvents(res.presence_updates, res.presence_leaves)
  if (res.auth_action) {
    await handleAuthAction(res.auth_action)
    return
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

let activeTouch = null
let lastTouchEndAt = 0
let pointerDrag = null
let skipNextClick = false

canvas.addEventListener('mousedown', (event) => {
  if (event.button !== 0 || Date.now() - lastTouchEndAt < 400) return
  const rect = canvas.getBoundingClientRect()
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  const hit = pointInInput(x, y)
  pointerDrag = { startX: x, startY: y, active: Boolean(hit), moved: false }
  if (hit) {
    event.preventDefault()
    skipNextClick = true
    if (imeInput) imeInput.focus({ preventScroll: true })
    void input([x, y], '', '', [], false, '', { shift: event.shiftKey })
  } else {
    skipNextClick = false
  }
})

window.addEventListener('mousemove', (event) => {
  if (!pointerDrag || !pointerDrag.active) return
  const rect = canvas.getBoundingClientRect()
  const curX = event.clientX - rect.left
  const curY = event.clientY - rect.top
  if (!pointerDrag.moved && Math.hypot(curX - pointerDrag.startX, curY - pointerDrag.startY) >= 3) {
    pointerDrag.moved = true
  }
  if (pointerDrag.moved) {
    void input([], '', '', [], false, '', {
      shift: true,
      drag: [pointerDrag.startX, pointerDrag.startY, curX, curY],
    })
  }
})

window.addEventListener('mouseup', () => {
  if (pointerDrag) {
    pointerDrag = null
  }
})

canvas.addEventListener('click', (event) => {
  if (Date.now() - lastTouchEndAt < 400) return
  if (skipNextClick) {
    skipNextClick = false
    return
  }
  const rect = canvas.getBoundingClientRect()
  if (imeInput) imeInput.focus({ preventScroll: true })
  void input([event.clientX - rect.left, event.clientY - rect.top], '', '', [], false, '', {
    shift: event.shiftKey,
  })
})

canvas.addEventListener(
  'wheel',
  (event) => {
    const rect = canvas.getBoundingClientRect()
    const x = event.clientX - rect.left
    const y = event.clientY - rect.top
    if (event.deltaX !== 0 || event.deltaY !== 0) {
      event.preventDefault()
      void input([], '', '', [x, y, event.deltaX, event.deltaY])
    }
  },
  { passive: false },
)

canvas.addEventListener(
  'touchstart',
  (event) => {
    if (event.touches.length !== 1) {
      activeTouch = null
      return
    }
    const t = event.touches[0]
    const rect = canvas.getBoundingClientRect()
    activeTouch = {
      id: t.identifier,
      startX: t.clientX - rect.left,
      startY: t.clientY - rect.top,
      lastX: t.clientX - rect.left,
      lastY: t.clientY - rect.top,
      moved: false,
    }
  },
  { passive: true },
)

canvas.addEventListener(
  'touchmove',
  (event) => {
    if (!activeTouch) return
    const t = [...event.touches].find((item) => item.identifier === activeTouch.id)
    if (!t) return
    const rect = canvas.getBoundingClientRect()
    const curX = t.clientX - rect.left
    const curY = t.clientY - rect.top
    const totalDx = curX - activeTouch.startX
    const totalDy = curY - activeTouch.startY
    if (!activeTouch.moved && Math.hypot(totalDx, totalDy) > 6) {
      activeTouch.moved = true
    }
    if (activeTouch.moved) {
      event.preventDefault()
      const dx = activeTouch.lastX - curX
      const dy = activeTouch.lastY - curY
      activeTouch.lastX = curX
      activeTouch.lastY = curY
      if (dx !== 0 || dy !== 0) {
        void input([], '', '', [curX, curY, dx, dy])
      }
    }
  },
  { passive: false },
)

canvas.addEventListener(
  'touchend',
  (event) => {
    if (!activeTouch) return
    const t = [...event.changedTouches].find((item) => item.identifier === activeTouch.id)
    if (!t) return
    const wasMoved = activeTouch.moved
    const rect = canvas.getBoundingClientRect()
    const endX = t.clientX - rect.left
    const endY = t.clientY - rect.top
    activeTouch = null
    lastTouchEndAt = Date.now()
    if (!wasMoved) {
      event.preventDefault()
      if (imeInput) imeInput.focus({ preventScroll: true })
      void input([endX, endY], '', '')
    }
  },
  { passive: false },
)

canvas.addEventListener('touchcancel', () => {
  activeTouch = null
})

window.addEventListener('paste', (event) => {
  const pasted = event.clipboardData?.getData('text/plain') ?? ''
  if (!pasted) return
  event.preventDefault()
  void input([], '', '', [], false, pasted)
})

window.addEventListener('copy', (event) => {
  const res = run(currentPath, [], '', '', [], true)
  if (res.ok && typeof res.clipboard_copy === 'string') {
    event.preventDefault()
    if (event.clipboardData) {
      event.clipboardData.setData('text/plain', res.clipboard_copy)
    } else {
      void writeClipboardText(res.clipboard_copy)
    }
  }
})

window.addEventListener('cut', (event) => {
  const res = run(currentPath, [], '', '', [], false, '', { cutRequested: true })
  if (res.ok && typeof res.clipboard_copy === 'string') {
    event.preventDefault()
    if (event.clipboardData) {
      event.clipboardData.setData('text/plain', res.clipboard_copy)
      if (res.local_changed) {
        localState = res.local ?? []
        show()
      }
    } else {
      void writeClipboardText(res.clipboard_copy).then((ok) => {
        if (ok && res.local_changed) {
          localState = res.local ?? []
          show()
        }
      })
    }
  }
})

const keys = { ArrowUp: 'up', ArrowDown: 'down' }
const navKeys = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Backspace', 'Delete', 'Enter'])
window.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey) {
    const lower = event.key.toLowerCase()
    if (lower === 'a') {
      event.preventDefault()
      void input([], '', '', [], false, '', { selectAll: true })
      return
    }
    if (lower === 'c') {
      void input([], '', '', [], true)
      return
    }
    if (lower === 'x') {
      event.preventDefault()
      const res = run(currentPath, [], '', '', [], false, '', { cutRequested: true })
      if (res.ok && typeof res.clipboard_copy === 'string') {
        void writeClipboardText(res.clipboard_copy).then((ok) => {
          if (ok && res.local_changed) {
            localState = res.local ?? []
            show()
          }
        })
      }
      return
    }
    return
  }
  if (event.altKey) return
  if (event.isComposing || isComposing) return
  const activeA11yInput = Boolean(
    a11yTree &&
      document.activeElement &&
      a11yTree.contains(document.activeElement) &&
      document.activeElement.dataset &&
      document.activeElement.dataset.field,
  )
  if ((document.activeElement === imeInput || activeA11yInput) && event.key.length === 1) return
  if (
    navKeys.has(event.key) &&
    (document.activeElement === imeInput || activeA11yInput || lastDrawInputs.some((inp) => inp.focused))
  ) {
    event.preventDefault()
  }
  void input([], keys[event.key] ?? event.key, '', [], false, '', { shift: event.shiftKey })
})

if (imeInput) {
  imeInput.addEventListener('compositionstart', () => {
    isComposing = true
  })
  imeInput.addEventListener('compositionend', (event) => {
    isComposing = false
    const committed = event.data ?? imeInput.value
    imeInput.value = ''
    if (committed) void input([], '', committed)
  })
  imeInput.addEventListener('input', () => {
    if (isComposing) return
    const text = imeInput.value
    imeInput.value = ''
    if (text) void input([], '', text)
  })
}

if (typeof ResizeObserver !== 'undefined' && stage) {
  const observer = new ResizeObserver(() => {
    if (resizeCanvas()) show()
  })
  observer.observe(stage)
}

window.addEventListener('resize', () => {
  if (resizeCanvas()) show()
})

function watchDpr() {
  const query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
  query.addEventListener(
    'change',
    () => {
      if (resizeCanvas()) show()
      watchDpr()
    },
    { once: true },
  )
}
if (typeof window.matchMedia === 'function') watchDpr()

window.addEventListener('popstate', () => navigateTo(location.pathname))

await fetchAuthMe()
show()
if (currentAuth || token) connectSync()
else status.textContent = 'signed out'
