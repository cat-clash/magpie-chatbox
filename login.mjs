// login.mjs — auth.methods 背后的登录链（邮箱验证码 / 浏览器粘贴 License）
//
// 上游契约（2026-12-02 实测）：
//   POST ${BASE_ROOT}/api/auth/send_email_login_code
//        {"email","lang":"zh"} → 200 {"data":{"result":"sent"}}
//        被拒域 → 403 {"error":{"code":"email_domain_not_allowed"}}
//   POST ${BASE_ROOT}/api/auth/login_or_signup_with_email_code
//        {"email","code"} → 200 {"data":{"access_token","refresh_token"}}
//        错码 → 400 {"error":{"code":"invalid_verification_code"}}
//   GET  ${BASE_ROOT}/api/license/list_by_user（Bearer access_token）
//        → 200 {"data":[{key,...}]} ；没有 license → {"data":[]}
//   GET  ${BASE_ROOT}/api/license/detail/realtime
//        Authorization: <license_key>（裸值）→ 200 data；无效 → 401 license_not_found
//
// 全部用全局 fetch（宿主环境），错误抛出时可读 message。

import { BASE_ROOT, PROVIDER } from "./context.mjs"

const BASE = () => BASE_ROOT.replace(/\/+$/, "")

const HEADERS = () => ({
  "Content-Type": "application/json",
  Origin: "https://web.chatboxai.app",
  Referer: "https://web.chatboxai.app/",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
})

async function api(path, options = {}) {
  const res = await fetch(`${BASE()}${path}`, { ...options, headers: { ...HEADERS(), ...(options.headers ?? {}) } })
  let body = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  if (!res.ok) {
    const code = body?.error?.code ?? `http_${res.status}`
    const detail = body?.error?.detail ?? (typeof body?.message === "string" ? body.message : res.statusText)
    throw new Error(`${code}: ${detail}`)
  }
  return body
}

/** ① 发邮箱验证码。 */
export async function sendEmailCode(email) {
  const clean = String(email ?? "").trim()
  if (!clean) throw new Error("邮箱不能为空")
  await api("/api/auth/send_email_login_code", {
    method: "POST",
    body: JSON.stringify({ email: clean, lang: "zh" }),
  })
}

/** ② 用验证码换 token。 */
export async function loginWithEmailCode(email, code) {
  const clean = String(code ?? "").trim()
  if (!clean) throw new Error("验证码不能为空")
  const body = await api("/api/auth/login_or_signup_with_email_code", {
    method: "POST",
    body: JSON.stringify({ email: String(email).trim(), code: clean }),
  })
  const data = body?.data ?? {}
  if (!data.access_token) throw new Error("login_response_missing_token: 上游未返回 access_token")
  return { access_token: data.access_token, refresh_token: data.refresh_token ?? "" }
}

/** ③ 用 access_token 找该账号的 license key（没有返回 undefined）。 */
export async function discoverLicense(accessToken) {
  if (!accessToken) return undefined
  const body = await api("/api/license/list_by_user", {
    headers: { Authorization: `Bearer ${accessToken}` },
  }).catch(() => null)
  if (!body) return undefined
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : []
  const hit = list.find((x) => x && typeof x.key === "string" && x.key)
  return hit?.key
}

/** ③b 校验一个 access_token 还能不能用（list_by_user 200 即为真）。
 *  用途：浏览器登录时从 localStorage / cookie 里翻到的 token 必须先验一次，
 *  否则可能把别的站点残留的串当成本账号会话导进去。 */
export async function verifyAccessToken(accessToken) {
  const token = String(accessToken ?? "").trim()
  if (!token) return false
  try {
    await api("/api/license/list_by_user", { headers: { Authorization: `Bearer ${token}` } })
    return true
  } catch {
    return false
  }
}

/** ④ 校验一个 license key 是否真实存在（detail 用裸 Authorization）。 */
export async function licenseDetailValid(licenseKey) {
  const key = String(licenseKey ?? "").trim()
  if (!key) return false
  try {
    const body = await api("/api/license/detail/realtime", { headers: { Authorization: key } })
    return Boolean(body?.data && body.data.status)
  } catch {
    return false
  }
}

/** 邮箱验证码登录 → 账号条目（key = license 优先，否则 access_token）。 */
export async function loginByEmail(email, code) {
  const tokens = await loginWithEmailCode(email, code)
  const license = await discoverLicense(tokens.access_token)
  const key = license ?? tokens.access_token
  return {
    type: "success",
    key,
    refresh: tokens.refresh_token,
    access: tokens.access_token,
    accountId: String(email).trim(),
    metadata: {
      provider: PROVIDER,
      kind: license ? "license" : "access_token",
      email: String(email).trim(),
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      ...(license ? { license } : {}),
    },
  }
}
