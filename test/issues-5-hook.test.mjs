/**
 * 回归测试（issue #5 · 端到端 hook）：
 * 上游返回 429「您的使用量已超出频率限制…」，错误经 subagent 传回宿主时只剩
 * `message_end` 的 `errorMessage` 文本（没有 status/code）。验证：
 *   · classifyError 认得这句文案，也认 `failureMessage` 生成的 429 文本；
 *   · `message_end` hook 真的写出 failover.json、切到下一个国内号、并弹 🔀 通知；
 *   · 上游忙（14003）的 429 文本不会被当成限流去换号。
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'wbh-issue5-'))
const agentDir = join(home, '.pi', 'agent')
mkdirSync(join(agentDir, 'workbuddy', 'workbuddy-vault', 'cn'), { recursive: true })
mkdirSync(join(agentDir, 'workbuddy', 'workbuddy-vault', 'global'), { recursive: true })
process.env['HOME'] = home
process.env['PI_CODING_AGENT_DIR'] = agentDir
for (const key of [
  'WORKBUDDY_AUTH_FILE', 'WORKBUDDY_PLUGIN_AUTH_FILE', 'WORKBUDDY_PLUGIN_DATA_DIR',
  'WORKBUDDY_DEBUG', 'PI_WORKBUDDY_DEBUG',
]) delete process.env[key]

function documentOf(uid, domain, nickname) {
  return {
    format: 1,
    accountId: uid,
    auth: { accessToken: `token-${uid}`, refreshToken: `refresh-${uid}`, expiresAt: Date.now() + 86_400_000, domain },
    account: { uid, nickname },
  }
}

writeFileSync(join(agentDir, 'workbuddy', 'workbuddy-vault', 'cn', 'u1.json'), JSON.stringify(documentOf('u1', 'www.codebuddy.cn', 'cn-one')))
writeFileSync(join(agentDir, 'workbuddy', 'workbuddy-vault', 'cn', 'u2.json'), JSON.stringify(documentOf('u2', 'www.codebuddy.cn', 'cn-two')))
writeFileSync(join(agentDir, 'auth.cn.json'), JSON.stringify(documentOf('u1', 'www.codebuddy.cn', 'cn-one')))
writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({
  workbuddy: { type: 'oauth', access: 'token-u1', refresh: 'refresh-u1', expires: Date.now() + 86_400_000, domain: 'www.codebuddy.cn', uid: 'u1' },
}))

// 别真连网：注册 provider 时会拉一次模型目录
globalThis.fetch = async () => new Response(JSON.stringify({ code: 0, data: { models: [] } }), { status: 200 })
console.warn = () => {}

const handlers = new Map()
const notifications = []
const pi = {
  on(name, handler) {
    if (!handlers.has(name)) handlers.set(name, [])
    handlers.get(name).push(handler)
  },
  registerCommand() {},
  registerProvider() {},
}
const emit = async (name, event, ctx) => {
  for (const handler of handlers.get(name) ?? []) await handler(event, ctx)
}
function context(provider) {
  return {
    model: { provider, id: 'deepseek-v4.1-flash' },
    modelRegistry: {},
    ui: {
      notify: (message, type) => notifications.push({ message, type }),
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
    },
  }
}
const assistantEnd = (provider, errorMessage) => ({
  type: 'message_end',
  message: {
    role: 'assistant',
    provider,
    model: 'deepseek-v4.1-flash',
    api: 'x',
    content: [],
    usage: {},
    stopReason: 'error',
    errorMessage,
    timestamp: Date.now(),
  },
})
const faultFile = () => join(agentDir, 'workbuddy', 'failover.json')
const faults = () => (existsSync(faultFile()) ? JSON.parse(readFileSync(faultFile(), 'utf8')) : {})
const activeUid = () => JSON.parse(readFileSync(join(agentDir, 'auth.json'), 'utf8')).workbuddy?.uid

const { default: workbuddyHub } = await import('../src/index.ts')
await workbuddyHub(pi)

test('#5 failureMessage 生成的 429 文本可被 classifyError 归类', async () => {
  const { failureMessage, classifyUpstreamError } = await import('../src/provider/client.ts')
  const { classifyError } = await import('../src/failover.ts')
  const body = JSON.stringify({
    code: 6004,
    message: '您的使用量已超出频率限制，将在 2026-12-21 19:13:23 UTC+8 重置，您也可以切换其他模型继续使用。',
  })
  const kind = classifyUpstreamError(429, body)
  assert.equal(kind, 'soft_rate')
  const verdict = classifyError({ message: failureMessage(kind, 429, body) })
  assert.equal(verdict?.kind, 'rate-limited')
  assert.equal(verdict?.switchAccount, true)

  // 上游忙（14003）对外同样是 429，但解释文案写着「这不是账号被限流」—— 不能因此误换号
  const busyBody = JSON.stringify({ code: 14003, message: '模型负载过高，请稍后重试' })
  const busyKind = classifyUpstreamError(429, busyBody)
  assert.equal(busyKind, 'model_busy')
  const busyVerdict = classifyError({ message: failureMessage(busyKind, 429, busyBody) })
  assert.equal(busyVerdict?.kind, 'upstream-busy')
  assert.equal(busyVerdict?.switchAccount, false)
})

test('#5 message_end 收到「使用量已超出频率限制」纯文本：写 failover.json 并自动换号', async () => {
  assert.equal(activeUid(), 'u1')
  assert.deepEqual(faults(), {})

  await emit('message_end', assistantEnd('workbuddy', '您的使用量已超出频率限制，将在 2026-12-21 19:13:23 UTC+8 重置，您也可以切换其他模型继续使用。'), context('workbuddy'))

  const file = faults()
  const keys = Object.keys(file).filter(k => k.startsWith('workbuddy|'))
  assert.equal(keys.length, 1, 'failover.json 应记录原账号的限流故障')
  assert.equal(file[keys[0]].state, 'rate-limited')
  assert.ok(file[keys[0]].until > Date.now(), '应进入 10 分钟冷却')

  assert.equal(activeUid(), 'u2', '下一次请求应改用备用账号 u2')
  const note = notifications.find(n => n.message.includes('🔀'))
  assert.ok(note !== undefined, '应出现自动换号通知')
  assert.match(note.message, /🔀 cn.* → cn/)
})

test('#5 上游忙 429 文本不记故障、不换号', async () => {
  const before = activeUid()
  const beforeFaults = JSON.stringify(faults())
  await emit('message_end', assistantEnd('workbuddy', 'workbuddy 上游失败（http 429）：模型负载过高。这不是账号被限流，与积分、额度无关'), context('workbuddy'))
  assert.equal(JSON.stringify(faults()), beforeFaults)
  assert.equal(activeUid(), before)
})
