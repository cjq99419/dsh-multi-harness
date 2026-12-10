import { StandardDriver } from '../src/index.ts'
const driver = new StandardDriver({ dshHome: process.env.DSH_HOME ?? `${process.env.HOME}/.dsh-multi`, checkout: process.env.DSH_CHECKOUT ?? process.cwd() })
console.log('MODELS', await driver.models())
const session = await driver.create({ cwd: process.cwd() })
console.log('STATE', session.state)
let text = ''
for await (const event of session.send({ turnId: 't1', text: '只回复 OK 两个字母，不要调用工具。' })) {
  console.log('EVENT', event.type, JSON.stringify(event).slice(0, 220))
  if (event.type === 'message/completed') text = event.content.map(block => block.text).join('')
}
console.log('TEXT', text)
await session.close()
process.exit(0)
