/**
 * Local authenticated NDJSON IPC server and runtime `dshm` CLI wrapper emitter.
 *
 * Listens on a short Unix domain socket path (respecting macOS's 104-byte
 * `AF_UNIX sun_path` limit) or Windows named pipe, verifies per-session
 * bearer tokens issued by MeshService, and generates an executable `dshm` shim
 * inside `<runtimeDir>/bin` without declaring a package `bin` entry.
 *
 * @module @deepseek-ai/dsh-harness-mesh/socket-server
 */

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer, type Server, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { HarnessMcpServerConfig } from '@deepseek-ai/dsh-harness-interface'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MeshIpcCommand, MeshIpcEnvelope, MeshIpcResponse } from './types.ts'

/** Request dispatcher invoked after a socket client's bearer token resolves to a SessionId. */
export type MeshIpcHandler = (sessionId: SessionId, command: MeshIpcCommand) => Promise<unknown>

/** Options configuring the local Mesh IPC server and `dshm` shim directory. */
export interface MeshIpcServerOptions {
  /** Base runtime directory where `<runtimeDir>/bin/dshm` and (when short enough) the socket file reside. */
  readonly runtimeDir?: string
}

interface CliLaunchSpec {
  readonly nodeExe: string
  readonly needsElectronAsNode: boolean
  readonly tsxImport?: string
  readonly cliPath: string
}

function findMeshPackageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 4; i += 1) {
    if (existsSync(join(dir, 'package.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return dirname(fileURLToPath(import.meta.url))
}

function resolveNodeExecutable(): { nodeExe: string; needsElectronAsNode: boolean } {
  const desktopNode = process.env['DSH_DESKTOP_NODE_EXECUTABLE']?.trim()
  if (desktopNode !== undefined && desktopNode !== '' && existsSync(desktopNode)) {
    return { nodeExe: desktopNode, needsElectronAsNode: false }
  }
  const envNode = process.env['DSH_NODE_EXECUTABLE']?.trim()
  if (envNode !== undefined && envNode !== '' && existsSync(envNode)) {
    return { nodeExe: envNode, needsElectronAsNode: false }
  }
  return {
    nodeExe: process.execPath,
    needsElectronAsNode: 'electron' in process.versions,
  }
}

function resolveCliLaunchSpec(): CliLaunchSpec {
  const pkgRoot = findMeshPackageRoot()
  const builtCli = join(pkgRoot, 'lib', 'cli.js')
  const srcCli = join(pkgRoot, 'src', 'cli.ts')
  const runningFromSource = import.meta.url.endsWith('.ts')
  const { nodeExe, needsElectronAsNode } = resolveNodeExecutable()

  if (runningFromSource && existsSync(srcCli)) {
    const require = createRequire(import.meta.url)
    let tsxImport: string | undefined
    try {
      tsxImport = require.resolve('tsx/esm')
    } catch (_missingTsx: unknown) {
      // Fall back to the prebuilt lib/cli.js entry when tsx/esm is unavailable.
    }
    if (tsxImport !== undefined) {
      return { nodeExe, needsElectronAsNode, tsxImport, cliPath: srcCli }
    }
  }

  return {
    nodeExe,
    needsElectronAsNode,
    cliPath: existsSync(builtCli) ? builtCli : srcCli,
  }
}

function quoteSh(value: string): string {
  return `'${value.replaceAll('\'', '\'\\\'\'')}'`
}

function chooseSocketPath(baseDir: string): string {
  const suffix = randomBytes(4).toString('hex')
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\dshm-${process.pid}-${suffix}`
  }
  const candidate = join(baseDir, `m-${process.pid}-${suffix}.sock`)
  // macOS AF_UNIX sun_path is capped at 104 bytes; fall back to tmpdir() for deep paths.
  if (Buffer.byteLength(candidate, 'utf8') < 96) {
    return candidate
  }
  return join(tmpdir(), `dshm-${process.pid}-${suffix}.sock`)
}

function asEnvelope(raw: unknown): MeshIpcEnvelope | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as { readonly token?: unknown; readonly command?: unknown }
  if (typeof record.token !== 'string' || record.token === '') return undefined
  if (record.command === null || typeof record.command !== 'object' || Array.isArray(record.command)) return undefined
  const cmd = record.command as { readonly action?: unknown }
  if (typeof cmd.action !== 'string' || cmd.action === '') return undefined
  return {
    token: record.token,
    command: record.command as MeshIpcCommand,
  }
}

function formatErrorResponse(error: unknown): MeshIpcResponse {
  if (error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    const msg = error instanceof Error
      ? error.message
      : ('message' in error && typeof error.message === 'string' ? error.message : error.code)
    return { ok: false, code: error.code, message: msg }
  }
  return {
    ok: false,
    code: 'mesh/internal',
    message: error instanceof Error ? error.message : String(error),
  }
}

/** Local authenticated NDJSON server + `dshm` CLI wrapper manager. */
export class MeshIpcServer {
  /** Base runtime directory containing IPC sockets and the `dshm` shim bin. */
  readonly baseDir: string
  /** Directory containing the generated executable `dshm` CLI shim. */
  readonly binDir: string
  /** Bound Unix domain socket or Windows named pipe path. */
  readonly socketPath: string

  private server: Server | undefined
  private readonly tokensBySession = new Map<SessionId, string>()
  private readonly sessionsByToken = new Map<string, SessionId>()
  private readonly activeSockets = new Set<Socket>()

  constructor(
    private readonly handler: MeshIpcHandler,
    options: MeshIpcServerOptions = {},
  ) {
    this.baseDir = options.runtimeDir ?? join(homedir(), '.dsh-multi', 'run')
    this.binDir = join(this.baseDir, 'bin')
    this.socketPath = chooseSocketPath(this.baseDir)
  }

  /**
   * Issue or retrieve the per-session bearer token injected into child harnesses.
   * @param sessionId - Target Session identity.
   * @returns Stable bearer token for this Host lifetime.
   */
  tokenForSession(sessionId: SessionId): string {
    const existing = this.tokensBySession.get(sessionId)
    if (existing !== undefined) return existing
    const token = randomBytes(24).toString('hex')
    this.tokensBySession.set(sessionId, token)
    this.sessionsByToken.set(token, sessionId)
    return token
  }

  /**
   * Look up which Session owns an incoming bearer token.
   * @param token - Token presented by the CLI client.
   * @returns Owning SessionId, or `undefined` if unrecognized.
   */
  verifyToken(token: string): SessionId | undefined {
    return this.sessionsByToken.get(token)
  }

  /**
   * Build the stdio MCP server launch descriptor for a harness session.
   * Allows sandboxed drivers (e.g. Codex Seatbelt) to run Mesh tools outside
   * shell sandbox restrictions with pre-bound per-session authentication.
   * @param sessionId - Target Session identity.
   * @returns Stdio MCP server configuration with `autoApprove: true`.
   */
  mcpServerLaunch(sessionId: SessionId): HarnessMcpServerConfig {
    const spec = resolveCliLaunchSpec()
    return {
      command: spec.nodeExe,
      args: [
        ...(spec.tsxImport !== undefined ? ['--import', spec.tsxImport] : []),
        spec.cliPath,
        'mcp',
      ],
      env: {
        ...(spec.needsElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        DSH_SESSION_ID: sessionId,
        DSH_MESH_SOCKET: this.socketPath,
        DSH_MESH_TOKEN: this.tokenForSession(sessionId),
      },
      autoApprove: true,
    }
  }

  /** Create the `dshm` wrapper binary and bind the local IPC listener. */
  async start(): Promise<void> {
    await mkdir(this.baseDir, { recursive: true })
    await mkdir(this.binDir, { recursive: true })
    await this.ensureCliShim()

    if (process.platform !== 'win32') {
      try {
        await unlink(this.socketPath)
      } catch (_absentSocket: unknown) {
        // Fresh socket paths normally do not exist yet.
      }
    }

    const server = createServer((socket) => {
      this.attachSocket(socket)
    })
    this.server = server

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.socketPath)
    })

    if (process.platform !== 'win32') {
      try {
        await chmod(this.socketPath, 0o600)
      } catch (_chmodFailed: unknown) {
        // Best-effort permission tightening on platforms that support chmod on sockets.
      }
    }
  }

  /** Stop accepting new connections, close open sockets, and remove the socket file. */
  async close(): Promise<void> {
    const server = this.server
    this.server = undefined
    for (const socket of this.activeSockets) {
      socket.destroy()
    }
    this.activeSockets.clear()
    this.tokensBySession.clear()
    this.sessionsByToken.clear()

    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
      })
    }

    if (process.platform !== 'win32') {
      try {
        await unlink(this.socketPath)
      } catch (_alreadyRemoved: unknown) {
        // Socket file may already have been unlinked.
      }
    }
  }

  private async ensureCliShim(): Promise<void> {
    const spec = resolveCliLaunchSpec()
    if (process.platform === 'win32') {
      const shimPath = join(this.binDir, 'dshm.cmd')
      const lines = [
        '@echo off',
        ...(spec.needsElectronAsNode ? ['set ELECTRON_RUN_AS_NODE=1'] : []),
        spec.tsxImport !== undefined
          ? `"${spec.nodeExe}" --import "${spec.tsxImport}" "${spec.cliPath}" %*`
          : `"${spec.nodeExe}" "${spec.cliPath}" %*`,
        '',
      ]
      await writeFile(shimPath, lines.join('\r\n'), 'utf8')
      return
    }

    const shimPath = join(this.binDir, 'dshm')
    const envPrefix = spec.needsElectronAsNode ? 'ELECTRON_RUN_AS_NODE=1 ' : ''
    const importArg = spec.tsxImport !== undefined ? `--import ${quoteSh(spec.tsxImport)} ` : ''
    const script = [
      '#!/bin/sh',
      `exec ${envPrefix}${quoteSh(spec.nodeExe)} ${importArg}${quoteSh(spec.cliPath)} "$@"`,
      '',
    ].join('\n')
    await writeFile(shimPath, script, { encoding: 'utf8', mode: 0o755 })
    await chmod(shimPath, 0o755)
  }

  private attachSocket(socket: Socket): void {
    this.activeSockets.add(socket)
    socket.setEncoding('utf8')
    let buffer = ''

    const sendResponse = (response: MeshIpcResponse): void => {
      if (socket.destroyed || !socket.writable) return
      socket.write(`${JSON.stringify(response)}\n`)
    }

    const processLine = async (line: string): Promise<void> => {
      const trimmed = line.trim()
      if (trimmed === '') return
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (_badJson: unknown) {
        sendResponse({ ok: false, code: 'mesh/invalid-request', message: 'invalid JSON IPC payload' })
        return
      }
      const envelope = asEnvelope(parsed)
      if (envelope === undefined) {
        sendResponse({ ok: false, code: 'mesh/invalid-request', message: 'malformed IPC request envelope' })
        return
      }
      const callerSessionId = this.verifyToken(envelope.token)
      if (callerSessionId === undefined) {
        sendResponse({ ok: false, code: 'mesh/unauthorized', message: 'invalid or expired DSH_MESH_TOKEN' })
        return
      }
      try {
        const result = await this.handler(callerSessionId, envelope.command)
        sendResponse({ ok: true, result })
      } catch (error: unknown) {
        sendResponse(formatErrorResponse(error))
      }
    }

    socket.on('data', (chunk: string) => {
      buffer += chunk
      let newlineIndex = buffer.indexOf('\n')
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        void processLine(line)
        newlineIndex = buffer.indexOf('\n')
      }
    })

    socket.once('close', () => {
      this.activeSockets.delete(socket)
    })

    socket.once('error', () => {
      this.activeSockets.delete(socket)
    })
  }
}
