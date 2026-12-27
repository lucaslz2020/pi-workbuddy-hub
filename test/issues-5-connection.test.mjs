/**
 * 回归测试（issue #5 续）：上游 429 的失败不能被包成「Connection error.」。
 *
 * 事故：`stream.ts` 的 fetch 包装在上游非 2xx 时 `throw new Error(failureMessage(...))`。
 * openai SDK 会把 fetch 抛出的非 APIError 一律包成 `APIConnectionError("Connection error.")`，
 * HTTP 状态和真正的失败文本全部丢失 —— 宿主只看到 `Connection error.`（或带 cause 的
 * `Connection error.: …`），既认不出限流也不会自动换号。
 *
 * 现在改为返回带原状态码与解释文本的 `Response`，SDK 走正常 HTTP 错误分支。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

const body6004 = JSON.stringify({
  code: 6004,
  msg: '您的使用量已超出频率限制，将在 2026-12-28 09:36:51 UTC+8 重置，您也可以切换其他模型继续使用。',
  requestId: '9d072719-2e85-4927-8c58-ed122de6f733',
  resetAt: 1798421811,
  extra: { resetAt: 1798421811 },
})

const context = {
  systemPrompt: '',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [{ name: 'bash', description: '', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } }],
}
const model = {
  id: 'deepseek-v4.1-flash',
  name: 'x',
  api: 'workbuddy-api',
  provider: 'workbuddy',
  baseUrl: 'https://copilot.tencent.com',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100000,
  maxTokens: 8000,
}
const credential = { accessToken: 't', refreshToken: 'r', expiresAtMs: Date.now() + 86_400_000, domain: 'www.codebuddy.cn', uid: 'u1' }

async function finalMessageOf(upstreamResponse) {
  const { createWorkBuddyStream } = await import('../src/provider/stream.ts')
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => upstreamResponse()
  try {
    const stream = createWorkBuddyStream(async () => credential)
    let final
    for await (const event of stream(model, context, {})) {
      if (event.type === 'error' || event.type === 'done') final = event
    }
    return final?.error ?? final?.message
  } finally {
    globalThis.fetch = realFetch
  }
}

test('#5 续：上游 429 code=6004 时 errorMessage 保留 http 429 与限流文案，不再只剩 Connection error.', async () => {
  const message = await finalMessageOf(() => new Response(body6004, { status: 429, headers: { 'content-type': 'application/json' } }))
  assert.equal(message.stopReason, 'error')
  const text = String(message.errorMessage ?? '')
  assert.doesNotMatch(text, /^Connection error\.?$/)
  assert.match(text, /http 429/)
  assert.match(text, /超出频率限制/)

  const { classifyError } = await import('../src/failover.ts')
  const verdict = classifyError({ message: text })
  assert.equal(verdict?.kind, 'rate-limited')
  assert.equal(verdict?.switchAccount, true)
})

test('#5 续：用户原始形态（Error: Connection error.: workbuddy 上游失败（http 429）：…）被识别为限流', async () => {
  const { classifyError } = await import('../src/failover.ts')
  const userText = `Error: Connection error.: workbuddy 上游失败（http 429）：{"code":6004,"msg":"您的使用量已\n 超出频率限制，将在 2026-12-28 09:36:51 UTC+8 重置，您也可以切换其他模型继续使用。\n ","requestId":"9d072719-2e85-4927-8c58-ed122de6f733","resetAt":1798421811,"extra":{"resetAt\n ":1798421811}}。该账号的用量限制将在上游声明的时刻重置（与模型负载无关），请稍后再试或换一\n 个账号`
  const verdict = classifyError({ message: userText })
  assert.equal(verdict?.kind, 'rate-limited')
  assert.equal(verdict?.switchAccount, true)
})

test('#5 续：上游忙（14003）仍不换号，积分耗尽仍按 quota 处理', async () => {
  const busy = await finalMessageOf(() => new Response(
    JSON.stringify({ code: 14003, msg: '模型负载过高，请稍后重试' }),
    { status: 429, headers: { 'content-type': 'application/json' } },
  ))
  const { classifyError } = await import('../src/failover.ts')
  const busyVerdict = classifyError({ message: String(busy.errorMessage ?? '') })
  assert.equal(busyVerdict?.kind, 'upstream-busy')
  assert.equal(busyVerdict?.switchAccount, false)

  const credit = await finalMessageOf(() => new Response(
    JSON.stringify({ code: 14018, msg: '积分已用尽' }),
    { status: 402, headers: { 'content-type': 'application/json' } },
  ))
  const creditVerdict = classifyError({ message: String(credit.errorMessage ?? '') })
  assert.equal(creditVerdict?.kind, 'quota')
  assert.equal(creditVerdict?.switchAccount, true)
})
