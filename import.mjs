// import.mjs — auth.import：账本 JSONL / 单 key 手工导入
//
// magpie 的宿主契约（internal/plugin/host.js）：
//   auth.import(texts, { signal }) → 数组，每项是「一次登录」的结果；
//   成功项必须能被 keptAs() 认出来：**顶层** `key`（或 `refresh` / `access`），
//   写成 { type:"success", auth:{ key } } 会被整条丢弃，报 "gave nothing to keep"。
//   保存后的账号记录由宿主写成 { type:"api", key, metadata } 三字段。
//
// 支持两种输入：
//   ① cb_ledger.jsonl —— 每行 {"email","access_token","refresh_token","license",…}
//   ② 单 key 手工导入 —— 一行一个 license UUID / access token；也接受
//      `license:<uuid>`、`access:<token>`、`email|access|refresh|license`
//
// 账号身份：accountId = 邮箱（宿主 settle() 用 accountId/metadata.email 去重，
// 重复导入会替换同一账号，而不是把账号池翻倍）；没有邮箱才退回 cb-<末6位>。

import { MAX_IMPORT, PROVIDER } from "./context.mjs"
import {
  KIND_ACCESS,
  KIND_LICENSE,
  accountIdFor,
  inferKind,
  normalizeKind,
} from "./credentials.mjs"

const FIELD_ALIASES = {
  email: ["email", "mail", "username", "user", "account"],
  accessToken: ["access_token", "accessToken", "token", "access", "api_key", "apiKey"],
  refreshToken: ["refresh_token", "refreshToken", "refresh"],
  license: ["license", "license_key", "licenseKey", "license_key_id", "licenseKeyId"],
  key: ["key", "credential", "secret"],
  kind: ["kind", "credential_kind", "credentialKind"],
}

const KEEP_EXTRA = new Set(["source", "note", "label", "plan", "uid", "created_at", "registered_at"])

const pick = (obj, names) => {
  for (const name of names) {
    const v = obj?.[name]
    if (typeof v === "string" && v.trim()) return v.trim()
    if (typeof v === "number" && Number.isFinite(v)) return String(v)
  }
  return ""
}

// entryFromObject 把一条 JSON 记录归一成内部 entry。
export function entryFromObject(obj) {
  if (typeof obj === "string") return entryFromKey(obj)
  if (!obj || typeof obj !== "object") return null
  const email = pick(obj, FIELD_ALIASES.email)
  const accessToken = pick(obj, FIELD_ALIASES.accessToken)
  const refreshToken = pick(obj, FIELD_ALIASES.refreshToken)
  const license = pick(obj, FIELD_ALIASES.license)
  const explicitKey = pick(obj, FIELD_ALIASES.key)
  const explicitKind = normalizeKind(pick(obj, FIELD_ALIASES.kind))

  let key = ""
  let kind = explicitKind
  if (license) {
    key = license
    kind = KIND_LICENSE
  } else if (accessToken) {
    key = accessToken
    kind = explicitKind || inferKind(accessToken)
  } else if (explicitKey) {
    key = explicitKey
    kind = explicitKind || inferKind(explicitKey)
  }
  if (!key) return null

  const extra = {}
  for (const [k, v] of Object.entries(obj)) {
    if (KEEP_EXTRA.has(k) && typeof v === "string" && v.trim()) extra[k] = v.trim().slice(0, 200)
  }
  return {
    key,
    kind: kind || inferKind(key),
    email,
    accessToken: accessToken || (kind === KIND_ACCESS ? key : ""),
    refreshToken,
    license: license || (kind === KIND_LICENSE ? key : ""),
    extra,
  }
}

// entryFromKey 解析单 key 行（可带 license:/access: 前缀）。
export function entryFromKey(raw) {
  let s = String(raw ?? "").trim()
  if (!s) return null
  let kind = ""
  const prefixed = s.match(/^(license(?:[_-]?key)?|access(?:[_-]?token)?|token)\s*[:=]\s*(.+)$/i)
  if (prefixed) {
    kind = normalizeKind(prefixed[1])
    s = prefixed[2].trim()
  }
  if (!s || /\s/.test(s)) return null
  kind = kind || inferKind(s)
  return {
    key: s,
    kind,
    email: "",
    accessToken: kind === KIND_ACCESS ? s : "",
    refreshToken: "",
    license: kind === KIND_LICENSE ? s : "",
    extra: {},
  }
}

// arrayIn 找出对象里装账号的数组。
function arrayIn(data) {
  if (!data || typeof data !== "object") return null
  for (const key of ["accounts", "keys", "entries", "data", "items"]) {
    if (Array.isArray(data[key])) return data[key]
  }
  return null
}

// parseAccountInput 返回 { entries, failures }；failures 只带行号与原因，不带原文。
export function parseAccountInput(text) {
  // Windows 下用 PowerShell 5.1 写出的文件可能带 UTF-8 BOM；JSON.parse 会被它噎住。
  const raw = String(text ?? "").replace(/^\uFEFF/, "")
  const entries = []
  const failures = []
  const push = (entry) => {
    if (entry) entries.push(entry)
  }

  const trimmed = raw.trim()
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed)
      if (Array.isArray(arr)) {
        for (const obj of arr) push(entryFromObject(obj))
        return { entries: dedupeEntries(entries), failures }
      }
    } catch {
      // JSON 坏了：退回按行解析
    }
  }
  if (trimmed.startsWith("{")) {
    try {
      const data = JSON.parse(trimmed)
      const arr = arrayIn(data)
      if (arr) {
        for (const obj of arr) push(entryFromObject(obj))
        return { entries: dedupeEntries(entries), failures }
      }
      push(entryFromObject(data))
      return { entries: dedupeEntries(entries), failures }
    } catch {
      // 多行 JSONL：交给按行解析
    }
  }

  const lines = raw.split(/\r?\n/)
  lines.forEach((line0, index) => {
    const line = line0.trim()
    if (!line || line.startsWith("#")) return
    if (/^email\s*[|,\t]/i.test(line) || /^email$/i.test(line)) return // CSV 表头
    if (line.startsWith("{")) {
      try {
        push(entryFromObject(JSON.parse(line)))
      } catch {
        failures.push({ line: index + 1, error: "不是合法 JSON" })
      }
      return
    }
    const entry = entryFromDelimited(line)
    if (entry) push(entry)
    else failures.push({ line: index + 1, error: "无法识别为账号记录或凭据" })
  })
  return { entries: dedupeEntries(entries), failures }
}

export function parseAccounts(text) {
  return parseAccountInput(text).entries
}

function entryFromDelimited(line) {
  // key=value; key=value 形式（账本导出常见）
  if (/^[A-Za-z_][\w-]*\s*=/.test(line)) {
    const fields = {}
    for (const m of line.matchAll(/([A-Za-z_][\w-]*)\s*=\s*([^;,]+)/g)) {
      fields[m[1]] = m[2].trim()
    }
    return entryFromObject(fields)
  }
  // email|access_token|refresh_token|license
  if (/[|\t]/.test(line)) {
    const parts = line.split(/\s*[|\t]\s*/)
    if (parts.length >= 2) {
      const [email, accessToken, refreshToken, license] = parts
      if (!accessToken && !license) return null
      return entryFromObject({ email, access_token: accessToken, refresh_token: refreshToken, license })
    }
  }
  return entryFromKey(line)
}

// dedupeEntries：同一邮箱只留一条（有 license 的优先），同一凭据只留一条；
// 同一凭据后来带了邮箱，用后来的补上邮箱。
export function dedupeEntries(entries) {
  const out = []
  const byKey = new Map()
  const byEmail = new Map()
  for (const entry of entries) {
    if (!entry?.key) continue
    if (byKey.has(entry.key)) {
      const idx = byKey.get(entry.key)
      if (!out[idx].email && entry.email) out[idx] = { ...entry, key: out[idx].key }
      continue
    }
    const emailKey = entry.email.toLowerCase()
    if (emailKey && byEmail.has(emailKey)) {
      const idx = byEmail.get(emailKey)
      const prev = out[idx]
      if (prev.kind !== KIND_LICENSE && entry.kind === KIND_LICENSE) {
        byKey.delete(prev.key)
        out[idx] = entry
        byKey.set(entry.key, idx)
      }
      continue
    }
    byKey.set(entry.key, out.length)
    if (emailKey) byEmail.set(emailKey, out.length)
    out.push(entry)
  }
  return out
}

// importEntries 把内部 entry 翻成宿主认得的成功项。
// 成功项 = 顶层 key + accountId + metadata（type 由宿主补）。
export function importEntries(entries, { provider = PROVIDER } = {}) {
  const results = []
  for (const entry of entries.slice(0, MAX_IMPORT)) {
    if (!entry?.key) continue
    const metadata = {
      provider,
      kind: entry.kind,
      ...(entry.email ? { email: entry.email } : {}),
      ...(entry.refreshToken ? { refresh_token: entry.refreshToken } : {}),
      ...(entry.kind === KIND_LICENSE && entry.accessToken ? { access_token: entry.accessToken } : {}),
      ...entry.extra,
    }
    results.push({
      type: "success",
      key: entry.key,
      provider,
      accountId: accountIdFor(entry),
      metadata,
    })
  }
  return results
}

// importHook 是 auth.import 钩子本体。不做任何出站请求：审核 key 的端点未公开，
// 而 /v1/models 无鉴权，验证不出凭据真伪；把「能不能用」留给第一次请求与宿主换号。
export function importHook(options = {}) {
  const provider = options?.provider ?? PROVIDER
  return async (texts, { signal } = {}) => {
    if (signal?.aborted) return []
    const list = Array.isArray(texts) ? texts : [texts]
    const entries = []
    const failures = []
    for (const text of list) {
      if (signal?.aborted) break
      if (typeof text !== "string" || !text.trim()) continue
      const parsed = parseAccountInput(text)
      entries.push(...parsed.entries)
      failures.push(...parsed.failures)
    }
    const results = importEntries(dedupeEntries(entries), { provider })
    const room = Math.max(0, MAX_IMPORT - results.length)
    for (const failure of failures.slice(0, room)) {
      results.push({ type: "failed", error: `line ${failure.line}: ${failure.error}` })
    }
    return results.slice(0, MAX_IMPORT)
  }
}
