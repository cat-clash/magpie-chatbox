// credentials.mjs — 凭据形态：读哪个字段、是什么种类、发什么头
//
// Chatbox AI 的两种凭据（cb-research 仍在定论）：
//   kind="license"       许可证 key（UUID 形态）
//   kind="access_token"  邮箱账号登录换来的 access token（JWT / 不透明串）
//
// 上游实测：两种都按 `Authorization: Bearer <k>` 发。为了「凭据字段可替换」，
// 头形态集中在 AUTH_HEADER_FORMS 里 —— 上游以后要是区分 license 与 token，
// 只改这一个映射，relay / usage / 导入都不用动。
//
// 种类判定顺序（scaffold 坑 30）：显式 metadata.kind → 凭据形状 → 默认 access_token。
// 不按 auth.type 猜（两种都是 api 记录），也不把 token 当账号名。

import { PROVIDER } from "./context.mjs"

export const KIND_LICENSE = "license"
export const KIND_ACCESS = "access_token"

const KINDS = new Set([KIND_LICENSE, KIND_ACCESS])
const KIND_ALIASES = new Map([
  ["license", KIND_LICENSE],
  ["license_key", KIND_LICENSE],
  ["licensekey", KIND_LICENSE],
  ["key", KIND_LICENSE],
  ["access", KIND_ACCESS],
  ["access_token", KIND_ACCESS],
  ["accesstoken", KIND_ACCESS],
  ["token", KIND_ACCESS],
  ["oauth", KIND_ACCESS],
])

// normalizeKind 把用户/账本里的写法归一到两种；"auto" 或未知返回 ""。
export function normalizeKind(value) {
  const raw = String(value ?? "").trim().toLowerCase()
  if (!raw || raw === "auto") return ""
  return KIND_ALIASES.get(raw) ?? (KINDS.has(raw) ? raw : "")
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// JWT：三段 base64url。Chatbox 的 access token 至少目前是这个形状；
// 形状对不上也不代表一定不是 token，只用于 license 优先判定。
const JWT_RE = /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

// inferKind 只看凭据本身：UUID → license，JWT → access_token，其他默认 access_token。
export function inferKind(key) {
  const s = String(key ?? "").trim()
  if (!s) return ""
  if (UUID_RE.test(s)) return KIND_LICENSE
  if (JWT_RE.test(s)) return KIND_ACCESS
  return KIND_ACCESS
}

// effectiveKind 决定这一次请求用哪种凭据形态。
export function effectiveKind(auth) {
  const explicit = normalizeKind(auth?.metadata?.kind)
  if (explicit) return explicit
  return inferKind(keyOf(auth))
}

// keyOf 取出账号记录里的主凭据。兼容 type=api 的记录与裸字符串（测试/旧调用）。
export function keyOf(auth) {
  if (!auth) return ""
  if (typeof auth === "string") return auth.trim()
  const key = auth.key ?? auth.apiKey ?? auth.access
  return typeof key === "string" ? key.trim() : ""
}

export function refreshTokenOf(auth) {
  const t = auth?.metadata?.refresh_token ?? auth?.metadata?.refreshToken ?? auth?.refresh_token
  return typeof t === "string" ? t.trim() : ""
}

export function licenseOf(auth) {
  const t = auth?.metadata?.license ?? auth?.metadata?.license_key
  return typeof t === "string" ? t.trim() : ""
}

export function accessTokenOf(auth) {
  const t = auth?.metadata?.access_token ?? auth?.metadata?.accessToken
  return typeof t === "string" ? t.trim() : ""
}

// AUTH_HEADER_FORMS：按 kind 选择出站头。两种目前都是 Bearer，但保留分支，
// 以后上游要求 x-chatbox-license 之类时只改这里。
const AUTH_HEADER_FORMS = {
  [KIND_LICENSE]: (key) => ({ authorization: `Bearer ${key}` }),
  [KIND_ACCESS]: (key) => ({ authorization: `Bearer ${key}` }),
}

export function authHeaders(kind, key) {
  const k = String(key ?? "").trim()
  if (!k) return {}
  const form = AUTH_HEADER_FORMS[kind] ?? AUTH_HEADER_FORMS[KIND_ACCESS]
  return form(k)
}

// shortId 给没邮箱的账号一个稳定、不泄露完整凭据的显示名。
export function shortId(key) {
  const s = String(key ?? "").trim()
  if (!s) return ""
  return `cb-${s.slice(-6)}`
}

// accountIdFor：accountId 是名字，不是身份。邮箱可读且能去重（magpie 的 settle()
// 按 accountId / metadata.email 判断「同一个账号」），拿不到邮箱才退回 cb-xxxxxx。
export function accountIdFor({ email, key } = {}) {
  const e = String(email ?? "").trim()
  if (e) return e.slice(0, 200)
  return shortId(key)
}

// parseRefreshed：兼容几种 token_refresh 返回形状。
export function parseRefreshed(payload) {
  const p = payload && typeof payload === "object" ? payload : {}
  const data = p.data && typeof p.data === "object" ? p.data : p
  const access =
    data.access_token ?? data.accessToken ?? data.token ?? data.access ?? p.access_token
  const refresh =
    data.refresh_token ?? data.refreshToken ?? data.refresh ?? p.refresh_token
  const out = {}
  if (typeof access === "string" && access.trim()) out.access_token = access.trim()
  if (typeof refresh === "string" && refresh.trim()) out.refresh_token = refresh.trim()
  return Object.keys(out).length ? out : null
}

// refreshAccessToken：POST /api/auth/token_refresh，头 x-chatbox-refresh-token（待上游最终确认）。
// 失败返回 null，由调用方把原始 401 交给宿主换号 —— 刷新不是 relay 的前置条件。
export async function refreshAccessToken(doFetch, { base = "https://api.chatboxai.app", refreshToken, signal } = {}) {
  const rt = String(refreshToken ?? "").trim()
  if (!rt) return null
  try {
    const res = await doFetch(`${String(base).replace(/\/+$/, "")}/api/auth/token_refresh`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-chatbox-refresh-token": rt,
      },
      body: "{}",
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) return null
    const payload = await res.json().catch(() => null)
    return parseRefreshed(payload)
  } catch {
    return null
  }
}

// saveRefreshedAuth 把新 token 写回**这个账号**。
//
// ⚠ client.auth.set 的 body 就是整条账号记录，不完整就会把 key/metadata 抹掉
//   （KNOWN_ISSUES BUG #5）。所以这里显式重建 type + key + metadata 三字段。
export async function saveRefreshedAuth(client, auth, next) {
  if (!next?.access_token) return false
  if (typeof client?.auth?.set !== "function") return false
  const metadata = {
    ...(auth?.metadata ?? {}),
    kind: KIND_ACCESS,
    access_token: next.access_token,
    ...(next.refresh_token ? { refresh_token: next.refresh_token } : {}),
  }
  const record = {
    ...auth,
    type: "api",
    key: next.access_token,
    metadata,
  }
  try {
    await client.auth.set({ path: { id: auth?.metadata?.provider ?? PROVIDER }, body: record })
    return true
  } catch {
    return false
  }
}
