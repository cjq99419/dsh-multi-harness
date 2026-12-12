/**
 * Local NDJSON IPC client shared between the `dshm` CLI and `dshm mcp` server.
 *
 * @module @deepseek-ai/dsh-harness-mesh/ipc-client
 */

import { connect } from 'node:net'
import type { MeshIpcEnvelope, MeshIpcResponse } from './types.ts'

/**
 * Send one authenticated NDJSON command over the local Mesh socket or Windows pipe.
 * @param socketPath - Host-managed Unix domain socket or Windows named pipe path.
 * @param envelope - Bearer token and parsed Mesh command payload.
 * @returns Parsed IPC response envelope from {@link MeshService}.
 */
export function sendIpc(socketPath: string, envelope: MeshIpcEnvelope): Promise<MeshIpcResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = connect(socketPath)
    let buffer = ''
    let settled = false

    const finishError = (err: Error): void => {
      if (settled) return
      settled = true
      socket.destroy()
      rejectPromise(err)
    }

    socket.setEncoding('utf8')
    socket.setTimeout(30_000, () => {
      finishError(new Error('dshm IPC request timed out after 30s'))
    })

    socket.once('error', (err) => {
      finishError(new Error(`failed to connect to DSH Mesh host (${socketPath}): ${err.message}`))
    })

    socket.once('connect', () => {
      socket.write(`${JSON.stringify(envelope)}\n`)
    })

    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newlineIndex = buffer.indexOf('\n')
      if (newlineIndex < 0) return
      const line = buffer.slice(0, newlineIndex).trim()
      settled = true
      socket.end()
      try {
        resolvePromise(JSON.parse(line) as MeshIpcResponse)
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err)
        rejectPromise(new Error(`invalid response from Mesh host: ${detail}`))
      }
    })

    socket.once('close', () => {
      if (!settled) {
        finishError(new Error('Mesh IPC connection closed before response'))
      }
    })
  })
}
