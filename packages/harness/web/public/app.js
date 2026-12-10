const token = new URL(location.href).searchParams.get('token') ?? ''
const $ = (id) => document.getElementById(id)
const state = {
  harnesses: [],
  manifests: new Map(),
  sessions: [],
  current: null,
  seen: new Set(),
  approvals: new Map(),
  tools: new Map(),
  commands: [],
  stream: null,
}

async function api(path, options = {}) {
  const url = new URL(path, location.origin)
  url.searchParams.set('token', token)
  const response = await fetch(url, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
  })
  if (!response.ok) {
    const text = await response.text()
    throw new Error(`${response.status}: ${text.slice(0, 300)}`)
  }
  return response.json()
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function basename(path) {
  return path.split('/').filter(Boolean).pop() ?? path
}

function setStatus(text, running = false) {
  const node = $('status')
  node.textContent = text
  node.classList.toggle('running', running)
}

function atBottom() {
  const t = $('transcript')
  return t.scrollHeight - t.scrollTop - t.clientHeight < 120
}

function scrollBottom(force = false) {
  const t = $('transcript')
  if (force || atBottom()) t.scrollTop = t.scrollHeight
}

async function loadHarnesses() {
  const data = await api('/api/harnesses')
  state.harnesses = data.harnesses
  state.manifests.clear()
  const select = $('driver')
  select.replaceChildren()
  for (const manifest of data.harnesses) {
    state.manifests.set(manifest.driverId, manifest)
    const option = el('option', '', manifest.displayName)
    option.value = manifest.driverId
    select.append(option)
  }
}

async function loadSessions() {
  const data = await api('/api/sessions')
  state.sessions = data.sessions
  const list = $('sessions')
  list.replaceChildren()
  if (state.sessions.length === 0) {
    list.append(el('div', 'session-meta', '还没有会话'))
    return
  }
  for (const session of state.sessions) {
    const button = el('button', 'session-item')
    if (state.current?.sessionId === session.sessionId) button.classList.add('active')
    const title = el('div', 'session-title', session.title ?? basename(session.cwd))
    const meta = el('div', 'session-meta', `${session.driverId} · ${new Date(session.createdAt).toLocaleString()}`)
    button.append(title, meta)
    button.addEventListener('click', () => { void openSession(session.sessionId) })
    list.append(button)
  }
}

function populateControls(record, manifest) {
  const model = $('model')
  model.replaceChildren()
  const models = manifest?.modelCatalog?.models ?? []
  for (const item of models) {
    const option = el('option', '', item.name)
    option.value = item.id
    if (record.state.model?.model === item.id) option.selected = true
    model.append(option)
  }
  if (models.length === 0) {
    const option = el('option', '', 'driver default')
    option.value = 'default'
    model.append(option)
  }
  const permission = $('permission')
  permission.replaceChildren()
  const modes = manifest?.permissionModes ?? []
  for (const mode of modes) {
    const option = el('option', '', mode.name)
    option.value = mode.id
    if (record.state.permissionMode === mode.id) option.selected = true
    permission.append(option)
  }
  permission.hidden = modes.length === 0
  model.disabled = models.length === 0
}

function renderCommands() {
  const select = $('commands')
  select.replaceChildren()
  if (state.commands.length === 0) { select.hidden = true; return }
  select.hidden = false
  const placeholder = el('option', '', '命令…')
  placeholder.value = ''
  select.append(placeholder)
  for (const command of state.commands) {
    const option = el('option', '', command.name)
    option.value = command.name
    select.append(option)
  }
}

function clearTranscript() {
  $('transcript').replaceChildren()
  state.seen.clear()
  state.approvals.clear()
  state.tools.clear()
  state.commands = []
  renderCommands()
}

function append(node) {
  const t = $('transcript')
  const bottom = atBottom()
  t.append(node)
  if (bottom) scrollBottom(true)
}

function renderEvent(event) {
  const key = JSON.stringify(event)
  if (state.seen.has(key)) return
  state.seen.add(key)
  const t = $('transcript')
  if (event.type === 'user/message') {
    append(el('div', 'msg user', event.text))
  } else if (event.type === 'message/completed') {
    const bubble = el('div', 'msg assistant')
    for (const block of event.content) {
      if (block.type === 'reasoning' && block.text.trim() !== '') {
        bubble.append(el('div', 'reasoning', block.text))
      } else if (block.type === 'text' && block.text !== '') {
        bubble.append(el('div', '', block.text))
      }
    }
    if (bubble.childElementCount > 0) append(bubble)
  } else if (event.type === 'tool/call') {
    const card = el('div', 'tool')
    const head = el('div', 'tool-head')
    head.append(el('div', '', `工具 · ${event.name}`), el('div', 'session-meta', event.callId.slice(0, 12)))
    card.append(head, el('div', 'tool-body', JSON.stringify(event.input, null, 2)))
    state.tools.set(event.callId, card)
    append(card)
  } else if (event.type === 'tool/result') {
    let card = state.tools.get(event.callId)
    if (!card) {
      card = el('div', 'tool')
      card.append(el('div', 'tool-head', `工具结果 · ${event.callId.slice(0, 12)}`))
      state.tools.set(event.callId, card)
      append(card)
    }
    card.append(el('div', `tool-body tool-result${event.isError ? ' error' : ''}`, event.content))
  } else if (event.type === 'approval-request') {
    const card = el('div', 'approval')
    card.append(el('div', 'approval-title', `需要审批 · ${event.name}`))
    card.append(el('div', 'approval-input', JSON.stringify(event.input, null, 2)))
    const actions = el('div', 'approval-actions')
    const buttons = []
    for (const option of event.options) {
      const button = el('button', option.kind === 'deny' ? 'ghost' : 'primary', option.label)
      button.addEventListener('click', async () => {
        for (const item of buttons) item.disabled = true
        try {
          await api(`/api/sessions/${encodeURIComponent(state.current.sessionId)}/approve`, {
            method: 'POST', body: JSON.stringify({ requestId: event.requestId, optionId: option.id }),
          })
          card.append(el('div', 'session-meta', `已选择：${option.label}`))
        } catch (error) {
          card.append(el('div', 'error', String(error)))
        }
      })
      buttons.push(button)
      actions.append(button)
    }
    card.append(actions)
    state.approvals.set(event.requestId, card)
    append(card)
  } else if (event.type === 'approval/resolved') {
    const card = state.approvals.get(event.requestId)
    if (card) card.append(el('div', 'session-meta', '审批已处理'))
  } else if (event.type === 'commands' && Array.isArray(event.commands)) {
    state.commands = event.commands.filter(command => typeof command.name === 'string')
    renderCommands()
  } else if (event.type === 'turn/started') {
    setStatus('running', true)
    $('stop').disabled = false
  } else if (event.type === 'turn/ended') {
    setStatus(event.reason, false)
    $('stop').disabled = true
  } else if (event.type === 'usage') {
    setStatus(`idle · ${event.totalTokens ?? (event.inputTokens ?? 0) + (event.outputTokens ?? 0)} tok`, false)
  } else if (event.type === 'error') {
    append(el('div', 'msg system error', event.message))
  } else if (event.type === 'session/state') {
    if (event.state.model?.model) $('model').value = event.state.model.model
    if (event.state.permissionMode) $('permission').value = event.state.permissionMode
  } else if (event.type === 'session/closed') {
    setStatus('closed', false)
  }
  t.scrollTop = t.scrollHeight
}

async function openSession(sessionId) {
  state.stream?.close()
  clearTranscript()
  const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}`)
  state.current = data.session
  const manifest = state.manifests.get(data.session.driverId)
  $('title').textContent = basename(data.session.cwd)
  $('subtitle').textContent = `${manifest?.displayName ?? data.session.driverId} · ${data.session.cwd}`
  populateControls(data.session, manifest)
  $('empty').hidden = true
  $('transcript').hidden = false
  $('send').disabled = false
  $('terminal').hidden = data.session.driverId !== 'claude-code' && data.session.driverId !== 'codex'
  setStatus(data.session.closed ? 'closed' : 'idle', false)
  for (const event of data.events) renderEvent(event)
  const lastCommands = [...data.events].reverse().find(event => event.type === 'commands')
  if (lastCommands !== undefined) {
    state.commands = lastCommands.commands.filter(command => typeof command.name === 'string')
    renderCommands()
  }
  scrollBottom(true)
  await loadSessions()
  const stream = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/stream?token=${encodeURIComponent(token)}`)
  stream.onmessage = (message) => {
    try { renderEvent(JSON.parse(message.data)) } catch { /* ignore malformed */ }
  }
  stream.onerror = () => { setStatus('reconnecting', true) }
  state.stream = stream
}

async function createSession() {
  const driverId = $('driver').value
  const cwd = $('cwd').value.trim()
  if (!driverId || !cwd) return
  const data = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ driverId, cwd }) })
  await loadSessions()
  await openSession(data.session.sessionId)
}

async function send() {
  const text = $('input').value.trim()
  if (!state.current || text === '') return
  $('input').value = ''
  setStatus('running', true)
  $('stop').disabled = false
  try {
    await api(`/api/sessions/${encodeURIComponent(state.current.sessionId)}/send`, {
      method: 'POST', body: JSON.stringify({ text }),
    })
  } catch (error) {
    append(el('div', 'msg system error', String(error)))
    setStatus('error', false)
  }
}

$('create').addEventListener('click', () => { void createSession().catch((error) => { alert(String(error)) }) })
$('send').addEventListener('click', () => { void send() })
$('terminal').addEventListener('click', async () => {
  if (!state.current) return
  const nativeId = state.current.state?.driverSessionId
  if (!nativeId) { alert('这个会话没有原生 driver session id'); return }
  const command = state.current.driverId === 'claude-code'
    ? `claude --resume ${nativeId}`
    : state.current.driverId === 'codex'
      ? `codex resume ${nativeId}`
      : undefined
  if (command === undefined) { alert(`终端切换不支持 ${state.current.driverId}`); return }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)
  if (!local) {
    const line = `cd ${JSON.stringify(state.current.cwd)} && ${command}`
    try {
      await navigator.clipboard.writeText(line)
      setStatus('终端命令已复制', false)
      alert(`终端命令已复制：\n${line}\n\n在 Host 机器的终端中粘贴即可继续同一个 Claude Code 会话。`)
    } catch {
      alert(`在 Host 机器的终端中运行：\n${line}`)
    }
    return
  }
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(state.current.sessionId)}/terminal`, { method: 'POST' })
    setStatus(result.opened ? '终端已打开' : `命令: ${result.command}`, false)
    if (!result.opened) alert(result.command)
  } catch (error) { alert(String(error)) }
})
$('stop').addEventListener('click', async () => {
  if (!state.current) return
  await api(`/api/sessions/${encodeURIComponent(state.current.sessionId)}/interrupt`, { method: 'POST' })
})
$('input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void send() }
})
$('model').addEventListener('change', async () => {
  if (!state.current) return
  await api(`/api/sessions/${encodeURIComponent(state.current.sessionId)}/model`, {
    method: 'POST', body: JSON.stringify({ model: $('model').value }),
  }).catch((error) => { alert(String(error)) })
})
$('commands').addEventListener('change', () => {
  const value = $('commands').value
  if (value !== '') $('input').value = `/${value} ${$('input').value}`
  $('commands').value = ''
})
$('permission').addEventListener('change', async () => {
  if (!state.current) return
  await api(`/api/sessions/${encodeURIComponent(state.current.sessionId)}/permission`, {
    method: 'POST', body: JSON.stringify({ mode: $('permission').value }),
  }).catch((error) => { alert(String(error)) })
})

async function boot() {
  try {
    if (!token) throw new Error('missing ?token= in URL')
    await loadHarnesses()
    await loadSessions()
    if (state.sessions.length > 0) await openSession(state.sessions[0].sessionId)
  } catch (error) {
    $('empty').hidden = false
    $('empty').replaceChildren(el('div', 'empty-mark', '!'), el('h1', '', '无法连接'), el('p', 'error', String(error)))
  }
}

void boot()
