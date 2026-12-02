// errors.mjs — 上游错误分类与「状态码 + code + message」三件套
//
// 对齐 magpie-plugin-scaffold/ERROR-CODES.md：
//   401 → 标记账号、换号；404 只能用于「模型不存在」；429 退避/换号；
//   5xx 只表示上游出事了（503/504）；400 是请求本身的问题，不换号。
//
// 本插件只对**当前账号**做分类，真正的账号轮换由 magpie 宿主完成：
//   · 401 license_key_required → 该号没有可用凭据 → X-Magpie-Sign-In: expired，宿主换号；
//   · 429 → 保留/补齐 retry-after，宿主休息该账号后换号；
//   · 403 email_domain_not_allowed 不会出现在调用侧，但出现时不能当登录失效
//     （X-Magpie-Sign-In: kept），否则会把一个能用的号摘掉。

export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  invalidRequest: "invalid_request",
  modelNotFound: "model_not_found",
  rateLimited: "rate_limited",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  upstreamError: "upstream_error",
  internalError: "internal_error",
  licenseUpgradeRequired: "license_upgrade_required",
})

export const DEFAULT_RETRY_AFTER = 60

const MODELISH =
  /\bmodel\b[\s\S]{0,80}?(?:not\s+available|not\s+found|unsupported|unavailable)|unsupported\s+model|model_not_found|模型不支持|模型不存在/i
const AUTHISH =
  /license_key_required|license[\s"'_-]*(?:key[\s"'_-]*)?(?:invalid|expired|required|missing)|unauthori[sz]ed|invalid[_ ]?token|token[\s"'_-]*(?:invalid|expired)|session[\s"'_-]*expired|credential|登录|凭据/i
const DOMAIN =
  /email_domain_not_allowed|domain[\s"'_-]*not[\s"'_-]*allowed|域名/i

// classifyUpstream 把上游 (status, bodyText) 翻成宿主能据以行动的结论。
// 返回 {status, code, signIn?, message, upstreamStatus, upstreamCode?}。
export function classifyUpstream(status, text = "") {
  const code0 = Number(status) || 0
  const body = String(text ?? "")
  const upstreamCode = readCode(body)
  const base = { upstreamStatus: code0, ...(upstreamCode ? { upstreamCode } : {}) }

  // 401/403：先排「模型不可用」—— 这类 401 不能标账号（scaffold 坑 6）。
  if (code0 === 401 || code0 === 403) {
    if (MODELISH.test(body)) {
      return { ...base, status: 404, code: CODES.modelNotFound, signIn: "kept", message: messageOf(body, code0) }
    }
    if (DOMAIN.test(body)) {
      return { ...base, status: 403, code: CODES.invalidRequest, signIn: "kept", message: messageOf(body, code0) }
    }
    if (AUTHISH.test(body) || code0 === 401) {
      // Chatbox 的 401 没有 body 时也按登录问题处理：无凭据就是它的标准回包。
      const code = upstreamCode === "license_key_required" ? CODES.signInRequired : CODES.sessionExpired
      return { ...base, status: 401, code, signIn: "expired", message: messageOf(body, code0) }
    }
    return { ...base, status: 403, code: CODES.invalidRequest, signIn: "kept", message: messageOf(body, code0) }
  }

  // 450：license 套餐不支持该模型（实测 chatboxai-4 在 free/3.5 套餐下返回 450）。
  // 语义是「这个模型要升级」，不是账号坏了 —— signIn: kept，不摘号。
  if (code0 === 450) {
    return { ...base, status: 403, code: CODES.licenseUpgradeRequired, signIn: "kept", message: messageOf(body, code0) }
  }

  // 402：套餐/计费拒绝（额度仍可能充足）。直接结束当前请求，不重试、不冷却、
  // 不轮换账号，也不把账号标成登录失效；上游 detail/message 原样保留供用户判断。
  if (code0 === 402) {
    return { ...base, status: 402, code: CODES.upstreamError, signIn: "kept", message: messageOf(body, code0) }
  }

  if (code0 === 429) {
    return { ...base, status: 429, code: CODES.rateLimited, message: messageOf(body, code0) }
  }
  if (code0 === 404) {
    return { ...base, status: 404, code: CODES.modelNotFound, message: messageOf(body, code0) }
  }
  if (code0 === 400 || code0 === 422) {
    return { ...base, status: 400, code: CODES.invalidRequest, message: messageOf(body, code0) }
  }
  if (code0 === 408 || code0 === 504) {
    return { ...base, status: 504, code: CODES.upstreamTimeout, message: messageOf(body, code0) }
  }
  if (code0 >= 500) {
    return { ...base, status: 503, code: CODES.upstreamUnavailable, message: messageOf(body, code0) }
  }
  if (code0 >= 400) {
    return { ...base, status: code0, code: CODES.upstreamError, message: messageOf(body, code0) }
  }
  return { ...base, status: 502, code: CODES.upstreamError, message: messageOf(body, code0) }
}

// readCode 从常见错误体里挖出厂商自己的 code。
export function readCode(text) {
  try {
    const parsed = JSON.parse(text)
    const code = parsed?.error?.code ?? parsed?.code ?? parsed?.error?.type
    return typeof code === "string" || typeof code === "number" ? String(code) : ""
  } catch {
    return ""
  }
}

// messageOf 保留上游原文；没有正文时给一句有信息量的话（ERROR-CODES R7）。
export function messageOf(text, status) {
  const body = String(text ?? "").trim()
  if (body) {
    try {
      const parsed = JSON.parse(body)
      const msg = parsed?.error?.message ?? parsed?.message
      if (typeof msg === "string" && msg.trim()) return msg.trim().slice(0, 2000)
    } catch {
      // 非 JSON：原样带一段，足够定位问题
    }
    return body.slice(0, 2000)
  }
  return `Chatbox AI 返回了 HTTP ${status}，没有正文`
}

// retryAfterOf 读 retry-after / x-ratelimit-reset，返回秒数（1..3600）或 undefined。
export function retryAfterOf(headers, now = Date.now()) {
  const h = headers instanceof Headers ? headers : new Headers(headers ?? {})
  const ra = h.get("retry-after")
  if (ra) {
    const secs = Number(ra)
    if (Number.isFinite(secs) && secs >= 0) return clampSeconds(secs)
    const at = Date.parse(ra)
    if (Number.isFinite(at) && at > 0) return clampSeconds((at - now) / 1000)
  }
  const reset = h.get("x-ratelimit-reset")
  if (reset) {
    const n = Number(reset)
    if (Number.isFinite(n) && n > 0) {
      // 兼容 epoch 秒 / epoch 毫秒 / 相对秒三种写法
      if (n > 1e12) return clampSeconds((n - now) / 1000)
      if (n > 1e9) return clampSeconds((n * 1000 - now) / 1000)
      return clampSeconds(n)
    }
  }
  return undefined
}

function clampSeconds(n) {
  if (!Number.isFinite(n)) return undefined
  return Math.max(1, Math.min(3600, Math.ceil(n)))
}

// errorBody 把上游正文重建成「带稳定 code/status」的 OpenAI 兼容错误体。
// 保留上游 message 与厂商 code（塞进 upstream_code），不吞原文。
export function errorBody(text, cls) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  const upstreamError =
    parsed && typeof parsed === "object" && parsed.error && typeof parsed.error === "object"
      ? parsed.error
      : null
  const message = messageOf(text, cls.upstreamStatus)
  return JSON.stringify({
    error: {
      ...(upstreamError ?? {}),
      message,
      type: upstreamError?.type ?? "upstream_error",
      code: cls.code,
      status: cls.status,
      ...(cls.signIn ? { sign_in: cls.signIn } : {}),
      ...(cls.upstreamCode && cls.upstreamCode !== cls.code ? { upstream_code: cls.upstreamCode } : {}),
    },
  })
}

// signInHeaders：登录失效 → expired；非登录问题的 401/403 → kept。
export function signInHeaders(cls) {
  if (!cls?.signIn) return {}
  return { "x-magpie-sign-in": cls.signIn }
}

// upstreamErrorResponse 生成最终交给 magpie 的 Response。
export function upstreamErrorResponse(res, cls, { text = "", retryAfterSeconds, defaultRetryAfter = DEFAULT_RETRY_AFTER } = {}) {
  const headers = new Headers(res?.headers ?? {})
  // 正文被重建过：这两个头一定不能留；内容类型统一成 JSON，agent 才解析得了。
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.set("content-type", "application/json")
  for (const [k, v] of Object.entries(signInHeaders(cls))) headers.set(k, v)
  if (cls.status === 429) {
    const wanted = Number(retryAfterSeconds ?? defaultRetryAfter)
    const secs = Number.isFinite(wanted) && wanted > 0 ? Math.max(1, Math.min(3600, Math.ceil(wanted))) : DEFAULT_RETRY_AFTER
    headers.set("retry-after", String(secs))
    headers.set("x-ratelimit-reset", String(Date.now() + secs * 1000))
  }
  return new Response(errorBody(text, cls), {
    status: cls.status,
    statusText: statusText(cls.status),
    headers,
  })
}

function statusText(status) {
  const map = {
    400: "Bad Request",
    401: "Unauthorized",
    402: "Payment Required",
    403: "Forbidden",
    404: "Not Found",
    429: "Too Many Requests",
    502: "Bad Gateway",
    503: "Service Unavailable",
    504: "Gateway Timeout",
  }
  return map[status] ?? ""
}
