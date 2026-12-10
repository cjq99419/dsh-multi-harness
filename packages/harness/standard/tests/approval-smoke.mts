import { StandardDriver } from '../src/index.ts'
const driver = new StandardDriver({ dshHome: process.env.DSH_HOME ?? `${process.env.HOME}/.dsh-multi`, checkout: process.env.DSH_CHECKOUT ?? process.cwd() })
const session = await driver.create({ cwd: process.cwd() })
let final = ''
for await (const event of session.send({ turnId: 't1', text: '在 /tmp 创建文件 standard-acp-approval.txt，内容写 hello，然后只回复 DONE。' })) {
  if (event.type === 'approval-request') {
    console.log('APPROVAL', event.name, event.options.map(o => o.id))
    const allow = event.options.find(o => o.kind === 'allow')
    await session.approve({ requestId: event.requestId, optionId: allow?.id ?? 'allow-once' })
  } else if (event.type === 'tool/call') console.log('TOOL', event.name, JSON.stringify(event.input).slice(0, 100))
  else if (event.type === 'tool/result') console.log('RESULT', event.content.slice(0, 100), event.isError === true ? 'ERR' : 'ok')
  else if (event.type === 'message/completed') final = event.content.map(b => b.text).join('')
  else if (event.type === 'turn/ended') console.log('END', event.reason, event.error ?? '')
}
console.log('FINAL', final)
await session.close()
process.exit(0)
