import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { client as createClient, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'

const child = spawn(process.execPath, ['--import', 'tsx', 'apps/cli/src/bin.ts', '--profile', 'acp'], {
  cwd: process.env.DSH_CHECKOUT ?? process.cwd(),
  env: { ...process.env, DSH_HOME: process.env.DSH_HOME ?? `${process.env.HOME}/.dsh-multi` },
  stdio: ['pipe', 'pipe', 'pipe'],
})
child.stderr.on('data', d => process.stderr.write('[acp stderr] ' + d.toString()))
let text = ''
const app = createClient({ name: 'test-client' })
  .onNotification(methods.client.session.update, ({ params }) => {
    const update = params.update
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') text += update.content.text
    console.log('UPDATE', update.sessionUpdate, JSON.stringify(update).slice(0, 160))
    return Promise.resolve()
  })
  .onRequest(methods.client.session.requestPermission, () => Promise.resolve({ outcome: { outcome: 'allow' } }))
const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))
const connection = app.connect(stream)
const agent = connection.agent
const init = await agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
console.log('INIT', JSON.stringify(init).slice(0, 500))
const session = await agent.request(methods.agent.session.new, { cwd: process.cwd(), mcpServers: [] })
console.log('SESSION', JSON.stringify(session).slice(0, 800))
const result = await agent.request(methods.agent.session.prompt, {
  sessionId: session.sessionId,
  prompt: [{ type: 'text', text: '只回复 OK 两个字母，不要调用工具。' }],
})
console.log('RESULT', JSON.stringify(result).slice(0, 300))
console.log('TEXT', text)
await agent.request(methods.agent.session.close, { sessionId: session.sessionId }).catch(() => {})
child.kill('SIGTERM')
