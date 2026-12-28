/**
 * WorkBuddy 的流式实现。
 *
 * 不重写 OpenAI Completions 的 wire 处理，而是委托给 pi-ai 的
 * `openai-completions`，只通过它提供的接缝叠加上游特有的东西：
 *
 * - `options.headers` 放 WorkBuddy 的 header（Bearer access token、会话身份三件套、
 *   `X-User-Id`/`X-Enterprise-Id`/`X-Domain`、CLI UA）。
 * - `options.onPayload` 改写每个请求的 body（强制 `stream: true`、摊平
 *   `tool_choice`、`developer`→`system`、保证 system 开头、挪开渠道指纹）。
 * - `options.fetch` 用到真实上游，于是 SDK 的流式解析、用量统计、取消全部照常工作；
 *   access token 不出现在 `apiKey` 里（SDK 仍要求一个，这里给占位符，真实 header 覆盖它）。
 * - 错误文本被规范化（排队位置、溢出标记），让 pi 的重试/压缩机制认得。
 *
 * 额外的一层：模型会把工具调用写进**文本**（DSML 标记），`delta.tool_calls` 里什么都没有。
 * 那层恢复在 `dsml.ts`，这里只负责把 SSE 帧喂给它。
 */

import {
  createAssistantMessageEventStream,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai/compat'

import {
  KIND_STATUS,
  WorkBuddyUpstreamClient,
  failureMessage,
  prepareChatBody,
  type UpstreamErrorKind,
} from './client.ts'
import { DsmlStreamBuffer } from './dsml.ts'
import { chatHeaders } from './client.ts'
import { chatBase, regionOf, globalBase } from '../upstream.ts'
import type { WorkBuddyCredential } from './store.ts'

/**
 * 每次请求现解一份凭据：store 负责续期，于是会话中途的续期不需要重载。
 */
export type CredentialResolver = () => Promise<WorkBuddyCredential>

function placeholderMessage(model: Model<Api>, errorMessage: string, aborted: boolean): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted ? 'aborted' : 'error',
    errorMessage,
    timestamp: Date.now(),
  }
}

/** 凭据所属区域的上游基址。 */
function upstreamBaseFor(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? globalBase(credential.domain) : chatBase(credential)
}

/**
 * 流式跑一次对话。
 *
 * 重活（请求转换、工具处理、用量统计、取消）属于 pi-ai 的 openai-completions；
 * 这个包装存在只为了 (a) 把 WorkBuddy 的 header 与 body 改写放上 wire，
 * (b) 恢复模型写进文本里的 DSML 工具调用 —— 内层流不可能知道这件事。
 */
export function createWorkBuddyStream(
  resolveCredential: CredentialResolver,
  onUnauthorized?: () => void,
): (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream {
  return (model, context, options) => {
    const stream = createAssistantMessageEventStream()

    void (async () => {
      try {
        const credential = await resolveCredential()

        // DSML 闸门骑在请求自己的工具声明上（与内层 api 读的是同一来源）。
        const declaredTools = getCurrentTools(context.messages)
        const buffer = declaredTools.length === 0
          ? undefined
          : new DsmlStreamBuffer({
              declaredNames: new Set(declaredTools.map(tool => tool.name)),
              requiredParameters: new Map(declaredTools.map((tool) => {
                const parameters = (tool as { parameters?: { required?: string[] } }).parameters
                return [tool.name, Array.isArray(parameters?.required) ? parameters.required : []]
              })),
              acceptedParameters: new Map(declaredTools.map((tool) => {
                const parameters = (tool as { parameters?: { properties?: Record<string, unknown> } }).parameters
                return [tool.name, new Set(Object.keys(parameters?.properties ?? {}))]
              })),
            })

        const headers = chatHeaders(credential)
        const base = upstreamBaseFor(credential)
        const upstream = new WorkBuddyUpstreamClient()

        const innerOptions: SimpleStreamOptions = {
          ...options,
          apiKey: 'workbuddy-managed',
          headers,
          onPayload: (payload: unknown) => {
            const params = payload as Record<string, unknown>
            params['stream'] = true
            return params
          },
          fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
            const bodyJson = typeof init?.body === 'string' ? init.body : ''
            const prepared = prepareChatBody(bodyJson)
            const result = await upstream.chatStream(credential, prepared, init?.signal ?? options?.signal)
            if (!result.ok) {
              const kind: UpstreamErrorKind = result.kind ?? 'server'
              if (kind === 'session_dead') onUnauthorized?.()
              // 不能 `throw new Error(...)`：openai SDK 会把 fetch 抛出的非 APIError 一律包成
              // APIConnectionError("Connection error.")，HTTP 状态和真正的失败文本全丢失，
              // 宿主只看到「Connection error.」→ 既认不出限流也不会自动换号（issue #5 续）。
              // 返回一个带状态码与解释文本的 Response，让 SDK 走正常的 HTTP 错误分支：
              // 429/401/402/… 状态保留，errorMessage 里带着 `code=6004` 和上游文案。
              const responseHeaders = new Headers({ 'content-type': 'text/plain; charset=utf-8' })
              // 排队对宿主来说也是 429，但重试一个排在第几千位的请求只是白花请求：
              // 明确告诉所有会重试的客户端「别重试」。
              if (kind === 'model_queue') responseHeaders.set('x-should-retry', 'false')
              return new Response(failureMessage(kind, result.status, result.message ?? ''), {
                status: KIND_STATUS[kind],
                headers: responseHeaders,
              })
            }
            // 后处理 SSE：在内层 api 解析帧之前，把写进 delta.content 的 DSML 调用捞出来
            if (buffer === undefined || result.response === undefined) {
              return result.response ?? new Response(null, { status: 200 })
            }
            return transformSse(result.response, buffer)
          }) as typeof fetch,
        }

        const { openAICompletionsApi } = await import('@earendil-works/pi-ai/compat')
        const inner = openAICompletionsApi().streamSimple({ ...model, baseUrl: base }, context, innerOptions)
        for await (const event of inner) stream.push(event)
        stream.end()
      } catch (error) {
        stream.push({
          type: 'error',
          reason: options?.signal?.aborted ? 'aborted' : 'error',
          error: placeholderMessage(
            model,
            error instanceof Error ? error.message : String(error),
            options?.signal?.aborted === true,
          ),
        })
        stream.end()
      }
    })()

    return stream
  }
}

/**
 * 把上游 SSE 过一个 DSML 恢复缓冲：重写 `delta.content` 帧 —— 恢复出来的调用变成
 * 真正的 `delta.tool_calls` 增量，门禁没通过的标记原样保留。
 *
 * 收尾顺序很重要（issue #6）：被缓冲扣留的残余文本必须在 `finish_reason` 与
 * `data: [DONE]` **之前**交出去（见 `processFrame`）；到了底层流结束时只兜底，
 * 且不再重复发 `[DONE]`。
 */
export function transformSse(response: Response, buffer: DsmlStreamBuffer): Response {
  const decoder = new TextDecoder()
  const reader = response.body!.getReader()
  let carry = ''
  let doneSent = false

  const textStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const emitFrames = (frames: readonly string[]): void => {
        for (const rewritten of frames) {
          if (rewritten.trim() === 'data: [DONE]') {
            if (doneSent) continue
            doneSent = true
          }
          controller.enqueue(encodeFrame(rewritten))
        }
      }
      try {
        const { done, value } = await reader.read()
        if (done) {
          // 底层流结束：把没配对的完整尾帧、以及缓冲里仍然扣留的文本都交出去
          const tail = (carry + decoder.decode()).trim()
          carry = ''
          // 不完整的尾帧（半截 JSON）不强行发，否则下游解析会直接报错
          if (tail === 'data: [DONE]' || isCompleteDataFrame(tail)) emitFrames(processFrame(tail, buffer))
          const flushed = buffer.flush()
          if (flushed.text !== '') {
            // 收尾的残余文本属于**最后一帧**内容；单独发一帧，免得上游半路结束时把它丢了
            emitFrames([contentDeltaFrame(flushed.text)])
          }
          if (!doneSent) {
            doneSent = true
            controller.enqueue(ENCODER.encode('data: [DONE]\n\n'))
          }
          controller.close()
          return
        }
        carry += decoder.decode(value, { stream: true })
        // 帧之间用空行分隔；尾部不完整的那段留着
        let boundary: number
        while ((boundary = carry.indexOf('\n\n')) !== -1) {
          const frame = carry.slice(0, boundary + 2)
          carry = carry.slice(boundary + 2)
          emitFrames(processFrame(frame, buffer))
        }
      } catch (error) {
        controller.error(error)
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })

  return new Response(textStream, { status: response.status, headers: response.headers })
}

const ENCODER = new TextEncoder()

function encodeFrame(frame: string): Uint8Array {
  return ENCODER.encode(frame.endsWith('\n\n') ? frame : frame.endsWith('\n') ? `${frame}\n` : `${frame}\n\n`)
}

/** 一个最小的 OpenAI chunk 帧，带文本增量。 */
function contentDeltaFrame(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`
}

/** `frame` 是不是一帧可解析的 data 帧（用于判断流末尾没带空行的尾帧要不要发）。 */
function isCompleteDataFrame(frame: string): boolean {
  if (!frame.startsWith('data:')) return false
  try {
    JSON.parse(frame.slice(5).trim())
    return true
  } catch {
    return false
  }
}

/** 这一帧是否带非空 `finish_reason`（下游看到它就会收尾）。 */
function finishReasonOf(choice: Record<string, unknown>): string | undefined {
  const reason = choice['finish_reason']
  return typeof reason === 'string' && reason !== '' ? reason : undefined
}

/**
 * 重写一帧：把它 `delta.content` 里的调用捞出来，用剩下的文本替换内容，
 * 再把捞到的调用追加成原生 `delta.tool_calls` 增量。
 *
 * 收尾帧（`finish_reason` 非空或 `data: [DONE]`）到来时，先把 `DsmlStreamBuffer`
 * 扣留的残余文本 flush 出来、排在该帧**之前** —— 下游看到 `finish_reason` /
 * `[DONE]` 就停止消费内容帧，之后再补发等于丢弃（issue #6）。
 */
export function processFrame(frame: string, buffer: DsmlStreamBuffer): string[] {
  if (!frame.startsWith('data:')) return [frame]
  const payload = frame.slice(5).trim()
  if (payload === '') return [frame]
  if (payload === '[DONE]') {
    const flushed = buffer.flush()
    const out: string[] = []
    if (flushed.text !== '') out.push(contentDeltaFrame(flushed.text))
    out.push('data: [DONE]\n\n')
    return out
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    return [frame]
  }
  if (typeof parsed !== 'object' || parsed === null) return [frame]
  const chunk = parsed as Record<string, unknown>
  const choices = chunk['choices']
  if (!Array.isArray(choices) || choices.length === 0) return [frame]
  const choice = choices[0] as Record<string, unknown>
  const finishReason = finishReasonOf(choice)
  const delta = typeof choice['delta'] === 'object' && choice['delta'] !== null
    ? choice['delta'] as Record<string, unknown>
    : undefined
  const content = delta?.['content']
  const hasContent = typeof content === 'string' && content !== ''

  if (!hasContent) {
    // 没有可缓冲的内容：但收尾帧仍要把残余文本先交出去
    if (finishReason === undefined) return [frame]
    const flushed = buffer.flush()
    if (flushed.text === '') return [frame]
    return [contentDeltaFrame(flushed.text), frame]
  }

  const outcome = buffer.add(content as string)
  delta!['content'] = outcome.text
  if (outcome.calls !== undefined && outcome.calls.length > 0) {
    delta!['tool_calls'] = outcome.calls.map((call, index) => ({
      index,
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }))
  }
  if (finishReason === undefined) return [`data: ${JSON.stringify(chunk)}\n\n`]

  // 收尾帧本身带了文本：把它与 flush 出的残余合并成一帧，排在收尾帧之前，
  // 保证顺序（先放行的前缀 → 后 flush 的尾巴）且下游在 finish_reason 前收全。
  const flushed = buffer.flush()
  const combined = outcome.text + flushed.text
  delta!['content'] = ''
  const out: string[] = []
  if (combined !== '') out.push(contentDeltaFrame(combined))
  out.push(`data: ${JSON.stringify(chunk)}\n\n`)
  return out
}
