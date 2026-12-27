/**
 * 将 fetch 的 `(input, init)` 归一化为可重复发送的计划。
 *
 * 客户端 Proof 在遇到 `M_CLIENT_PROOF_REQUIRED` / `M_CLIENT_PROOF_REPLAY` 时需要重试一次。
 * 直接复用传入的 `Request` 会因 body 已被首次发送消费而失败，因此这里提前提取 URL、
 * 请求头与 body 快照，并为每次尝试构造独立的 `RequestInit`（每次都会重新注入 Proof 头与新的 nonce）。
 * 流式 body 无法在不缓冲的情况下重放，会被标记为 `replayable: false`，由调用方明确处理。
 */

const BODYLESS_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD'])

export interface ReplayableRequestPlan {
  /** 归一化后的请求 URL；normalized=false 时保留原始输入，仅用于单次发送。 */
  url: string
  /** 是否可以构造多次相同的请求尝试。 */
  replayable: boolean
  /** 是否已完成 URL/init 归一化；false 表示原始 Request 无法重建（如 body 已消费）。 */
  normalized: boolean
  /** 每次调用返回独立的 RequestInit（含独立 Headers 与可重放 body 副本）。 */
  buildInit: () => RequestInit | undefined
  /** 无法归一化时保留原始 input/init，交由 fetch 自行报告错误。 */
  originalInput?: RequestInfo | URL | undefined
  originalInit?: RequestInit | undefined
}

function resolveRequestUrl(input: URL | RequestInfo): string {
  if (typeof input === 'string') return input
  if (typeof URL !== 'undefined' && input instanceof URL) return input.toString()
  if (typeof Request !== 'undefined' && input instanceof Request) return input.url
  return String(input)
}

function resolveMethod(input: URL | RequestInfo, init: RequestInit | undefined): string {
  if (typeof init?.method === 'string' && init.method.length > 0) return init.method.toUpperCase()
  if (typeof Request !== 'undefined' && input instanceof Request) return input.method.toUpperCase()
  return 'GET'
}

function cloneHeadersValue(headers: HeadersInit | undefined): HeadersInit | undefined {
  if (!headers) return undefined
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return new Headers(headers)
  }
  if (Array.isArray(headers)) {
    return headers.map(([name, value]) => [name, value] as [string, string])
  }
  return { ...(headers as Record<string, string>) }
}

function isReadableStreamBody(body: unknown): boolean {
  return typeof ReadableStream !== 'undefined' && body instanceof ReadableStream
}

/**
 * 判断 Request 是否携带不应整体缓冲的流式 body。
 *
 * Request.body 对所有带 body 的请求都是 ReadableStream，无法直接区分字符串与流；
 * 对已知有界负载（JSON / 表单 / 文本）保留 body 快照以支持 Proof 重试，其余类型
 *（二进制流、SSE、未声明类型等）按流式处理：不读取流、标记不可重放，交由上层明确失败。
 */
function isStreamingRequestBody(input: Request): boolean {
  if (input.body === null) return false
  const contentType = (input.headers.get('content-type') ?? '').trim().toLowerCase()
  return !(
    contentType.startsWith('application/json') ||
    contentType.startsWith('application/x-www-form-urlencoded') ||
    contentType.startsWith('multipart/form-data') ||
    contentType.startsWith('text/')
  )
}

function requestProperties(input: Request): RequestInit {
  return {
    method: input.method,
    headers: input.headers,
    mode: input.mode,
    credentials: input.credentials,
    cache: input.cache,
    redirect: input.redirect,
    referrer: input.referrer,
    referrerPolicy: input.referrerPolicy,
    integrity: input.integrity,
    keepalive: input.keepalive,
    signal: input.signal
  }
}

function mergeInit(base: RequestInit | undefined, override: RequestInit | undefined): RequestInit | undefined {
  if (!base && !override) return undefined
  const merged: RequestInit = { ...(base ?? {}) }
  if (!override) return merged
  for (const [key, value] of Object.entries(override)) {
    if (value !== undefined) {
      ;(merged as Record<string, unknown>)[key] = value
    }
  }
  return merged
}

/**
 * 创建可重放的请求计划。
 *
 * - 普通 URL + init：复用 init 中的可重放 body（字符串、FormData、Blob 等），headers 每次克隆。
 * - Request input：有界 body（JSON/表单/文本）读取快照（ArrayBuffer），按 `new Request(input, init)`
 *   语义合并 init 覆盖项；疑似流式 Request 不缓冲 body，标记 `replayable=false, normalized=false`。
 * - 已消费 Request 或 ReadableStream body：`replayable=false`，不缓冲流，交由上层拒绝重试。
 */
export async function createReplayableRequestPlan(
  input: URL | RequestInfo,
  init?: RequestInit
): Promise<ReplayableRequestPlan> {
  const url = resolveRequestUrl(input)
  const method = resolveMethod(input, init)

  if (typeof Request !== 'undefined' && input instanceof Request && input.bodyUsed) {
    return {
      url,
      replayable: false,
      normalized: false,
      buildInit: () => init,
      originalInput: input,
      originalInit: init
    }
  }

  if (typeof Request !== 'undefined' && input instanceof Request) {
    const merged = mergeInit(requestProperties(input), init)
    const effectiveMethod = String(merged?.method ?? method).toUpperCase()
    const headers = cloneHeadersValue(merged?.headers)
    const bodyless = BODYLESS_METHODS.has(effectiveMethod)
    let bodySnapshot: ArrayBuffer | undefined
    let replayable = true

    if (!bodyless) {
      if (init && init.body !== undefined) {
        // init.body 覆盖 Request 原 body，由下方 init body 分支处理。
      } else if (input.body !== null) {
        if (isStreamingRequestBody(input)) {
          return {
            url,
            replayable: false,
            normalized: false,
            buildInit: () => init,
            originalInput: input,
            originalInit: init
          }
        }
        try {
          bodySnapshot = await input.clone().arrayBuffer()
        } catch {
          replayable = false
        }
      }
    }

    const base: RequestInit = { ...(merged ?? {}), method: effectiveMethod }
    if (headers !== undefined) {
      base.headers = headers
    }
    const initBodyProvided = Boolean(init && init.body !== undefined)
    if (initBodyProvided && isReadableStreamBody(init?.body)) {
      replayable = false
    }

    return {
      url,
      replayable,
      normalized: true,
      buildInit: () => {
        const next: RequestInit = { ...base }
        const nextHeaders = cloneHeadersValue(headers)
        if (nextHeaders !== undefined) {
          next.headers = nextHeaders
        } else {
          delete next.headers
        }
        if (bodyless) {
          delete next.body
        } else if (initBodyProvided) {
          if (init?.body !== undefined) next.body = init.body
        } else if (bodySnapshot) {
          next.body = bodySnapshot.slice(0)
        }
        return next
      }
    }
  }

  if (!init) {
    return {
      url,
      replayable: true,
      normalized: true,
      buildInit: () => undefined
    }
  }

  const replayable = !isReadableStreamBody(init.body)
  const headers = cloneHeadersValue(init.headers)
  const base: RequestInit = { ...init, method }
  return {
    url,
    replayable,
    normalized: true,
    buildInit: () => {
      const next: RequestInit = { ...base }
      const nextHeaders = cloneHeadersValue(headers)
      if (nextHeaders !== undefined) {
        next.headers = nextHeaders
      } else {
        delete next.headers
      }
      return next
    }
  }
}
