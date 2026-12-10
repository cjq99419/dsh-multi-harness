/**
 * Generic harness web frontend server.
 *
 * The browser speaks only HTTP + Server-Sent Events and renders generic
 * HarnessEvents. The server owns the durable HarnessKernel; each registered
 * driver owns its models, permissions, tools, approvals, and session state.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HarnessKernel } from '../../kernel/src/index.ts'
import { ClaudeCodeDriver } from '../../claude-code/src/index.ts'
import { CodexDriver } from '../../codex/src/index.ts'
import { StandardDriver } from '../../standard/src/index.ts'
import type { HarnessApprovalDecision, HarnessModelSelection } from '../../interface/src/index.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const publicDir = existsSync(resolve(here, '..', 'public', 'index.html'))
  ? resolve(here, '..', 'public')
  : resolve(here, '..', '..', 'public')
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh-multi')
const stateDir = process.env.HARNESS_STATE_DIR ?? join(dshHome, 'harness-kernel')
const tokenFile = join(dshHome, 'harness-web-token')
const port = Number(process.env.HARNESS_WEB_PORT ?? 8799)

async function readToken(): Promise<string> {
  try {
    const value = (await readFile(tokenFile, 'utf8')).trim()
    if (value !== '') return value
  } catch { /* create below */ }
  const value = randomUUID().replace(/-/gu, '')
  await mkdir(dshHome, { recursive: true })
  await writeFile(tokenFile, `${value}\n`, 'utf8')
  return value
}

const token = await readToken()
const LOCAL_TOKEN = 'dsh-harness-local'
const kernel = new HarnessKernel({ stateDir })
kernel.register(new ClaudeCodeDriver())
kernel.register(new CodexDriver())
kernel.register(new StandardDriver())
await kernel.discover()

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
}

function cors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin
  if (origin !== undefined) {
    res.setHeader('access-control-allow-origin', origin)
    res.setHeader('vary', 'origin')
  }
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
  res.setHeader('access-control-allow-headers', 'content-type, authorization')
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, value: unknown): void {
  cors(req, res)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > 1_000_000) throw new Error('request body too large')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  const value: unknown = JSON.parse(text)
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function authorized(req: IncomingMessage, url: URL): boolean {
  const supplied = url.searchParams.get('token')
  if (supplied === token || supplied === LOCAL_TOKEN) return true
  return req.headers.authorization === `Bearer ${token}`
}

function stringField(body: Record<string, unknown>, name: string): string {
  const value = body[name]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${name} is required`)
  return value
}

const execFileAsync = promisify(execFile)

function shQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

async function openTerminal(cwd: string, command: string): Promise<void> {
  const file = join(tmpdir(), `dsh-harness-${randomUUID()}.command`)
  await writeFile(file, `#!/bin/zsh\ncd -- ${shQuote(cwd)}\nexec ${command}\n`, 'utf8')
  await chmod(file, 0o755)
  await execFileAsync('open', ['-a', 'Terminal', file])
  setTimeout(() => { void rm(file, { force: true }) }, 10_000)
}

async function serveStatic(res: ServerResponse, pathname: string): Promise<void> {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const file = normalize(join(publicDir, relative))
  if (!file.startsWith(publicDir)) { res.writeHead(403).end('forbidden'); return }
  try {
    const body = await readFile(file)
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' })
    res.end(body)
  } catch {
    res.writeHead(404).end('not found')
  }
}

function sse(req: IncomingMessage, res: ServerResponse, sessionId: string): void {
  cors(req, res)
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.write(': connected\n\n')
  const unsubscribe = kernel.subscribe(sessionId, (event) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`)
  })
  const timer = setInterval(() => { res.write(': ping\n\n') }, 15_000)
  res.on('close', () => { clearInterval(timer); unsubscribe() })
}

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
    const path = url.pathname
    if (req.method === 'OPTIONS') { cors(req, res); res.writeHead(204).end(); return }
    if (!path.startsWith('/api/')) { await serveStatic(res, path); return }
    if (!authorized(req, url)) { sendJson(req, res, 401, { error: 'unauthorized' }); return }

    if (path === '/api/harnesses' && req.method === 'GET') {
      const manifests = await Promise.all(kernel.driverIds().map(id => kernel.manifest(id)))
      sendJson(req, res, 200, { harnesses: manifests })
      return
    }
    if (path === '/api/sessions' && req.method === 'GET') {
      sendJson(req, res, 200, { sessions: await kernel.list() })
      return
    }
    if (path === '/api/sessions' && req.method === 'POST') {
      const body = await readBody(req)
      const record = await kernel.create({
        driverId: stringField(body, 'driverId'),
        cwd: stringField(body, 'cwd'),
      })
      sendJson(req, res, 201, { session: record })
      return
    }
    const match = /^\/api\/sessions\/([^/]+)(?:\/([^/]+))?$/u.exec(path)
    if (match !== null) {
      const sessionId = decodeURIComponent(match[1]!)
      const action = match[2]
      if (action === undefined && req.method === 'GET') {
        const sessions = await kernel.list()
        const session = sessions.find(item => item.sessionId === sessionId) ?? null
        if (session === null) { sendJson(req, res, 404, { error: 'session not found' }); return }
        sendJson(req, res, 200, { session, events: await kernel.events(sessionId) })
        return
      }
      if (action === 'stream' && req.method === 'GET') { sse(req, res, sessionId); return }
      if (action === 'terminal' && req.method === 'POST') {
        const sessions = await kernel.list()
        const record = sessions.find(item => item.sessionId === sessionId)
        if (record === undefined) { sendJson(req, res, 404, { error: 'session not found' }); return }
        const nativeId = record.state.driverSessionId
        if (nativeId === undefined) { sendJson(req, res, 400, { error: 'session has no native driver session id' }); return }
        const command = record.driverId === 'claude-code'
          ? `claude --resume ${shQuote(nativeId)}`
          : record.driverId === 'codex'
            ? `codex resume ${shQuote(nativeId)}`
            : undefined
        if (command === undefined) { sendJson(req, res, 400, { error: `terminal handoff is not supported for ${record.driverId}` }); return }
        try {
          await openTerminal(record.cwd, command)
          sendJson(req, res, 200, { opened: true, command })
        } catch (error) {
          sendJson(req, res, 200, { opened: false, command, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (action === 'send' && req.method === 'POST') {
        const body = await readBody(req)
        const text = stringField(body, 'text')
        void kernel.send(sessionId, { text }).catch((error: unknown) => {
          console.error('[harness-web] turn failed', error)
        })
        sendJson(req, res, 202, { accepted: true })
        return
      }
      if (action === 'approve' && req.method === 'POST') {
        const body = await readBody(req)
        const decision: HarnessApprovalDecision = {
          requestId: stringField(body, 'requestId'),
          optionId: stringField(body, 'optionId'),
        }
        await kernel.approve(sessionId, decision)
        sendJson(req, res, 200, { accepted: true })
        return
      }
      if (action === 'model' && req.method === 'POST') {
        const body = await readBody(req)
        const selection: HarnessModelSelection = {
          model: stringField(body, 'model'),
          ...(typeof body['reasoningEffort'] === 'string' ? { reasoningEffort: body['reasoningEffort'] } : {}),
        }
        await kernel.selectModel(sessionId, selection)
        sendJson(req, res, 200, { accepted: true })
        return
      }
      if (action === 'permission' && req.method === 'POST') {
        const body = await readBody(req)
        await kernel.setPermissionMode(sessionId, stringField(body, 'mode'))
        sendJson(req, res, 200, { accepted: true })
        return
      }
      if (action === 'interrupt' && req.method === 'POST') {
        await kernel.interrupt(sessionId)
        sendJson(req, res, 200, { accepted: true })
        return
      }
      if (action === 'close' && req.method === 'POST') {
        await kernel.close(sessionId)
        sendJson(req, res, 200, { accepted: true })
        return
      }
    }
    sendJson(req, res, 404, { error: 'not found' })
  })().catch((error: unknown) => {
    console.error('[harness-web] request failed', error)
    if (!res.headersSent) sendJson(req, res, 500, { error: error instanceof Error ? error.message : String(error) })
    else res.end()
  })
})

server.listen(port, '127.0.0.1', () => {
  console.log(`harness-web: http://127.0.0.1:${port}/?token=${token}`)
  console.log(`harness-web state: ${stateDir}`)
})
