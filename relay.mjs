// relay.mjs — 出站请求构造与响应分流
//
// 职责边界（别越界）：
//   · 插件只转发**当前账号**的请求；真正的多账号轮换由 magpie 宿主完成
//     （401 → 标记该号；429 → 休息该号并换下一个账号）。
//   · 插件能做的：按 kind 发对凭据、429 补齐 retry-after、401 说清是登录问题还是
//     模型问题、access token 过期时用 refresh_token 续一次再重发。
//   · 永远不读 2xx 的正文（流式会被读干），只在错误状态上消费 body 再重建 Response。

import { BASE_ROOT, BASE_V1, GATEWAY_V1 } from "./context.mjs"
import {
  KIND_ACCESS,
  authHeaders,
  refreshAccessToken,
  saveRefreshedAuth,
} from "./credentials.mjs"
import {
  CODES,
  DEFAULT_RETRY_AFTER,
  classifyUpstream,
  retryAfterOf,
  upstreamErrorResponse,
} from "./errors.mjs"

export function requestURL(input) {
  if (typeof input === "string") return input
  if (input && typeof input.url === "string") return input.url
  return ""
}

// canonicalChatURL 把任何 /chat/completions 收敛到上游的规范地址，
// 避免 base 与路径各带一次 /v1 拼出 /v1/v1/chat/completions。
export function canonicalChatURL(raw, base = GATEWAY_V1) {
  const s = String(raw ?? "")
  try {
    const u = new URL(s)
    if (u.pathname.endsWith("/chat/completions")) {
      const b = new URL(base)
      const prefix = b.pathname.replace(/\/+$/, "")
      return `${b.origin}${prefix}/chat/completions${u.search}`
    }
    return s
  } catch {
    return `${String(base).replace(/\/+$/, "")}/chat/completions`
  }
}

function wantsStream(body) {
  if (typeof body !== "string" || !body) return false
  try {
    return JSON.parse(body)?.stream === true
  } catch {
    return false
  }
}

// buildRequest 用**当前凭据**重建出站请求：去掉网关放进来的 authorization，
// 换成按 kind 选择的头；body 原样透传。
export function buildRequest(input, init = {}, { key, kind, base = GATEWAY_V1 } = {}) {
  const headers = new Headers(init?.headers ?? {})
  headers.delete("authorization")
  for (const [name, value] of Object.entries(authHeaders(kind, key))) headers.set(name, value)
  if (!headers.has("accept")) headers.set("accept", wantsStream(init?.body) ? "text/event-stream" : "application/json")
  // body 可能被网关改写过；让运行时重新算长度，别带一个过期的值。
  headers.delete("content-length")
  return {
    url: canonicalChatURL(requestURL(input), base),
    init: { ...init, headers, body: init?.body },
  }
}

// localErrorResponse：插件自己判定的错误（网络失败等）也必须是
// status + code + message 三件套。
export function localErrorResponse(status, code, message) {
  return new Response(
    JSON.stringify({ error: { message, type: "upstream_error", code, status } }),
    { status, headers: { "content-type": "application/json" } },
  )
}

function isAbort(err) {
  return err?.name === "AbortError" || /aborted|AbortError/i.test(String(err?.message ?? ""))
}

// forward 是 loader.fetch 的核心。
//   state: { key, kind, refreshToken?, refreshed? }
//   ctx:   { refresh?, retryAfterSeconds?, base? }
export async function forward(doFetch, input, init, state, ctx = {}) {
  const base = ctx.base ?? GATEWAY_V1
  let request = buildRequest(input, init, { key: state.key, kind: state.kind, base })
  let res
  try {
    res = await doFetch(request.url, request.init)
  } catch (err) {
    if (isAbort(err)) throw err
    return localErrorResponse(
      503,
      CODES.upstreamUnavailable,
      `Chatbox AI 连接失败：${String(err?.message ?? err)}`,
    )
  }

  // access token 过期：用 refresh_token 续一次，再重发一次原请求。
  // 只对 access_token 这样；license 没有续期概念。
  if (res.status === 401 && state.kind === KIND_ACCESS && state.refreshToken && !state.refreshed && typeof ctx.refresh === "function") {
    const next = await ctx.refresh()
    if (next?.access_token) {
      state.key = next.access_token
      state.kind = KIND_ACCESS
      if (next.refresh_token) state.refreshToken = next.refresh_token
      state.refreshed = true
      request = buildRequest(input, init, { key: state.key, kind: state.kind, base })
      try {
        res = await doFetch(request.url, request.init)
      } catch (err) {
        if (isAbort(err)) throw err
        return localErrorResponse(
          503,
          CODES.upstreamUnavailable,
          `Chatbox AI 连接失败（续期后重发）：${String(err?.message ?? err)}`,
        )
      }
    }
  }

  if (res.status < 400) return res

  let text = ""
  try {
    text = await res.text()
  } catch {
    text = ""
  }
  const cls = classifyUpstream(res.status, text)
  const retryAfterSeconds =
    res.status === 429
      ? (retryAfterOf(res.headers) ?? ctx.retryAfterSeconds ?? DEFAULT_RETRY_AFTER)
      : undefined
  return upstreamErrorResponse(res, cls, {
    text,
    retryAfterSeconds,
    defaultRetryAfter: ctx.retryAfterSeconds ?? DEFAULT_RETRY_AFTER,
  })
}

// refreshAndSave 给 loader 用的续期闭包：刷新 → 写回账号记录（三字段齐全）。
// 单飞：同一账号并发收到 401 时只打一次 token_refresh —— 一次性 refresh_token
// 被并发轮换会互相作废（scaffold README 常见坑 4）。
export function refreshAndSave(client, state, { doFetch = fetch, base = BASE_ROOT, signal } = {}) {
  return async () => {
    if (state.refreshPromise) return state.refreshPromise
    const run = (async () => {
      const next = await refreshAccessToken(doFetch, {
        base,
        refreshToken: state.refreshToken,
        signal,
      })
      if (!next?.access_token) return null
      await saveRefreshedAuth(client, state.auth, next)
      state.auth = {
        ...(state.auth ?? {}),
        type: "api",
        key: next.access_token,
        metadata: {
          ...(state.auth?.metadata ?? {}),
          kind: KIND_ACCESS,
          access_token: next.access_token,
          ...(next.refresh_token ? { refresh_token: next.refresh_token } : {}),
        },
      }
      return next
    })()
    state.refreshPromise = run
    try {
      return await run
    } finally {
      if (state.refreshPromise === run) state.refreshPromise = null
    }
  }
}
