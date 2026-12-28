/**
 * 回归测试（issue #5 / #6）：
 *   · #5 识别「使用量已超出频率限制」429 文案；错误只剩文本时从 `http 429` / `code=6004` 兜底；
 *        上游忙（也是 429，解释文案含「限流」）仍不换号；
 *   · #6 缩进代码围栏不再被当成永不闭合的 inline code span；
 *        残余文本在 finish_reason / data: [DONE] 之前 flush，不再被下游丢弃。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

// ---------------------------------------------------------------------------
// issue #5：错误分类
// ---------------------------------------------------------------------------

test('#5 「使用量已超出频率限制」纯文本 429 被判为限流并换号', async () => {
  const { classifyError } = await import('../src/failover.ts')
  const verdict = classifyError({
    message: '您的使用量已超出频率限制，将在 2026-12-21 19:13:23 UTC+8 重置，您也可以切换其他模型继续使用。',
  })
  assert.ok(verdict !== undefined)
  assert.equal(verdict.kind, 'rate-limited')
  assert.equal(verdict.switchAccount, true)
})

test('#5 文本里带 （http 429） 或 code=6004 时能还原状态/业务码', async () => {
  const { classifyError } = await import('../src/failover.ts')
  const byHttp = classifyError({ message: '上游返回了一段无法分类的说明（http 429）' })
  assert.equal(byHttp?.kind, 'rate-limited')
  assert.equal(byHttp?.switchAccount, true)

  const byCode = classifyError({ message: '请求失败 code=6004' })
  assert.equal(byCode?.kind, 'rate-limited')
  assert.equal(byCode?.switchAccount, true)

  const byJson = classifyError({ message: '{"code":12153,"message":"会话已失效"}' })
  assert.equal(byJson?.kind, 'revoked')
})

test('#5 上游忙（429 + 文案含「限流」）仍然只退避不换号', async () => {
  const { classifyError } = await import('../src/failover.ts')
  const busy = classifyError({
    status: 429,
    message: 'workbuddy 上游失败（http 429）：{"code":14003,"message":"模型负载过高"}。这不是账号被限流，与积分、额度无关——同一凭据下换一个模型即可',
  })
  assert.equal(busy?.kind, 'upstream-busy')
  assert.equal(busy?.switchAccount, false)

  const busyText = classifyError({ message: '这不是账号被限流，是模型负载过高' })
  assert.equal(busyText?.kind, 'upstream-busy')
  assert.equal(busyText?.switchAccount, false)
})

test('#5 积分耗尽文案优先于「频率限制」类判定', async () => {
  const { classifyError } = await import('../src/failover.ts')
  const quota = classifyError({ message: '您的积分已用尽，请充值' })
  assert.equal(quota?.kind, 'quota')
  assert.equal(quota?.switchAccount, true)
})

// ---------------------------------------------------------------------------
// issue #6：缩进围栏 + flush 时机
// ---------------------------------------------------------------------------

const FENCE = '`'.repeat(3)

test('#6 缩进围栏（列表项里的 ```bash）被放行，不再扣留到 flush', async () => {
  const { DsmlStreamBuffer } = await import('../src/provider/dsml.ts')
  const sample = `运行:\n    ${FENCE}bash\nfreqtrade download-data\n    ${FENCE}\n\n后续正文内容`
  const buffer = new DsmlStreamBuffer({ declaredNames: new Set(['bash']) })
  const outcome = buffer.add(sample)
  assert.equal(outcome.text, sample)
  assert.equal(buffer.flush().text, '')
})

test('#6 流式分片：缩进围栏跨 chunk、列表项正文完整', async () => {
  const { DsmlStreamBuffer } = await import('../src/provider/dsml.ts')
  const full = `- 说明文字，运行:\n    ${FENCE}bash\n    echo hello\n    ${FENCE}\n- 后续大段正文\n`
  const buffer = new DsmlStreamBuffer({ declaredNames: new Set(['bash']) })
  let out = ''
  for (const piece of [full.slice(0, 12), full.slice(12, 30), full.slice(30, 45), full.slice(45)]) {
    out += buffer.add(piece).text
  }
  out += buffer.flush().text
  assert.equal(out, full)
})

test('#6 未闭合的缩进围栏在流结束前仍扣留，flush 时完整归还', async () => {
  const { DsmlStreamBuffer } = await import('../src/provider/dsml.ts')
  const sample = `运行:\n    ${FENCE}bash\necho hello`
  const buffer = new DsmlStreamBuffer({ declaredNames: new Set(['bash']) })
  const outcome = buffer.add(sample)
  // 前导空白中还没到换行的部分仍可能成为缩进围栏的前缀，一并扣留；但正文已放行
  assert.equal(outcome.text, '运行:\n')
  assert.equal(buffer.flush().text, `    ${FENCE}bash\necho hello`)
})

test('#6 行内代码 span 与 DSML 工具调用恢复仍然正常', async () => {
  const { DsmlStreamBuffer, parseToolCalls } = await import('../src/provider/dsml.ts')
  const buffer = new DsmlStreamBuffer({ declaredNames: new Set(['bash']) })
  const inline = '用 `code` 说明，再看 ````a```` 也没问题'
  assert.equal(buffer.add(inline).text, inline)

  const marker = '<\uFF5C\uFF5CDSML\uFF5C\uFF5C'
  const closeMarker = '</\uFF5C\uFF5CDSML\uFF5C\uFF5C'
  const dsml = `前文 ${marker}invoke name="bash"><parameter name="command">echo hi</parameter>${closeMarker}invoke>`
  const out = buffer.add(dsml)
  assert.equal(out.text, '前文 ')
  assert.equal(out.calls?.length, 1)
  assert.equal(out.calls?.[0]?.name, 'bash')
  assert.equal(parseToolCalls(dsml, { declaredNames: new Set(['bash']) })[0]?.arguments, JSON.stringify({ command: 'echo hi' }))
})

/** 把 SSE 响应读成按顺序的帧数组（去掉空行）。 */
async function readFrames(body) {
  const { transformSse } = await import('../src/provider/stream.ts')
  const { DsmlStreamBuffer } = await import('../src/provider/dsml.ts')
  const response = new Response(body, { status: 200 })
  const transformed = transformSse(response, new DsmlStreamBuffer({ declaredNames: new Set(['bash']) }))
  const text = await transformed.text()
  return text.split('\n\n').map(frame => frame.trim()).filter(frame => frame !== '')
}

const contentOf = frames => frames
  .filter(f => f.startsWith('data:') && f.slice(5).trim() !== '[DONE]')
  .map(f => JSON.parse(f.slice(5).trim()))
  .map(chunk => chunk.choices?.[0]?.delta?.content ?? '')
  .join('')

test('#6 data: [DONE] 之前先 flush 残余文本，且 [DONE] 只发一次', async () => {
  const sample = `运行:\n    ${FENCE}bash\necho hello`
  const chunks = [
    { choices: [{ index: 0, delta: { content: sample }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]
  const body = chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
  const frames = await readFrames(body)
  const doneIndex = frames.indexOf('data: [DONE]')
  assert.ok(doneIndex !== -1)
  assert.equal(frames.filter(f => f === 'data: [DONE]').length, 1, '[DONE] 只发一次')
  // 残余文本出现在 finish_reason 帧之前
  const finishIndex = frames.findIndex(f => f.includes('"finish_reason":"stop"'))
  assert.ok(finishIndex !== -1)
  // 第一个 chunk 放行了前缀；被扣留的尾巴必须在 finish_reason 帧之前出现
  assert.equal(contentOf(frames), sample)
  const before = frames.slice(0, finishIndex).map(f => JSON.parse(f.slice(5)).choices[0].delta.content).join('')
  assert.equal(before, sample)
})

test('#6 仅 finish_reason 收尾（没有 [DONE]）也会先 flush 残余文本', async () => {
  const sample = '开头 `未闭合的反引号一直没关'
  const chunks = [
    { choices: [{ index: 0, delta: { content: sample }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ]
  const body = chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('')
  const frames = await readFrames(body)
  const finishIndex = frames.findIndex(f => f.includes('"finish_reason":"stop"'))
  assert.ok(finishIndex !== -1)
  assert.equal(contentOf(frames), sample)
  assert.ok(frames.slice(0, finishIndex).some(f => f.includes('未闭合')))
})

test('#6 收尾帧自带 content 时：残余与尾文本按顺序合并到 finish_reason 之前', async () => {
  const chunks = [
    { choices: [{ index: 0, delta: { content: '先 `code` 后一段' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: '收尾 `残' }, finish_reason: 'stop' }] },
  ]
  const body = chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
  const frames = await readFrames(body)
  const finishIndex = frames.findIndex(f => f.includes('"finish_reason":"stop"'))
  assert.ok(finishIndex !== -1)
  assert.equal(contentOf(frames), '先 `code` 后一段收尾 `残')
  assert.equal(frames.filter(f => f === 'data: [DONE]').length, 1)
})

test('401 HTML（401 Authorization Required）被归类为 session_dead 并保留 401 状态', async () => {
  const { classifyUpstreamError, KIND_STATUS, failureMessage } = await import('../src/provider/client.ts')
  const { classifyError } = await import('../src/failover.ts')
  const html401 = '<html><head><title>401 Authorization Required</title></head><body>openresty</body></html>'
  const kind = classifyUpstreamError(401, html401)
  assert.equal(kind, 'session_dead')
  assert.equal(KIND_STATUS[kind], 401)
  const msg = failureMessage(kind, 401, html401)
  const verdict = classifyError({ status: KIND_STATUS[kind], message: msg })
  assert.equal(verdict?.kind, 'revoked')
  assert.equal(verdict?.switchAccount, true)
})
