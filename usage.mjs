// usage.mjs — auth.usage（尽力而为，永不拖累 relay）
//
// Chatbox AI 的配额端点尚未公开（cb-research 在探）。本模块的策略：
//   ① 依次试几个常见路径；200 且能解析就显示；
//   ② 404/401/5xx/非 JSON 一律当成「未知」，返回一个 text-only 窗口；
//   ③ 绝不让 usage 的失败影响 relay —— 它在账号作用域里独立运行。
//
// 不猜重置时间：厂商没给就只显示 `display`。没有 used 的窗口不参与智能路由
// （scaffold 坑 22/24），这是「未知」应有的语义，不是 bug。

import { BASE_ROOT } from "./context.mjs"
import { authHeaders, effectiveKind, keyOf } from "./credentials.mjs"

export const USAGE_ENDPOINTS = ["/api/usage", "/api/me/usage", "/v1/usage"]

const num = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN
  return Number.isFinite(n) ? n : undefined
}

function toIso(value) {
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value === "number") {
    const ms = value < 1e11 ? value * 1000 : value
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
  }
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

function windowOf({ name, used, limit, unit, resetsAt, display }) {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return null
  const percent = Math.max(0, (used / limit) * 100)
  return {
    name,
    used: Math.round(percent * 100) / 100,
    amount: used,
    limit,
    ...(unit ? { unit } : {}),
    display: display ?? `${used} / ${limit}`,
    ...(resetsAt ? { resetsAt } : {}),
  }
}

// usageFromPayload 只认「有明确数字」的形状；认不出返回 null。
export function usageFromPayload(payload) {
  if (!payload || typeof payload !== "object") return null
  const p = payload.data && typeof payload.data === "object" && !Array.isArray(payload.data) ? payload.data : payload
  const windows = []

  if (Array.isArray(p.windows)) {
    for (const w of p.windows) {
      if (!w || typeof w !== "object") continue
      const built = windowOf({
        name: typeof w.name === "string" && w.name ? w.name : "配额",
        used: num(w.used),
        limit: num(w.limit ?? w.total),
        unit: typeof w.unit === "string" ? w.unit : undefined,
        resetsAt: toIso(w.resetsAt ?? w.resets_at ?? w.reset_at),
        display: typeof w.display === "string" ? w.display : undefined,
      })
      if (built) windows.push(built)
    }
  }

  const quota = p.quota && typeof p.quota === "object" ? p.quota : p.limits && typeof p.limits === "object" ? p.limits : p
  const used = num(quota.used ?? quota.used_credits ?? quota.used_count)
  const limit = num(quota.limit ?? quota.total ?? quota.total_credits ?? quota.quota)
  const remaining = num(quota.remaining ?? quota.left)
  if (used !== undefined && limit !== undefined) {
    const built = windowOf({
      name: typeof quota.name === "string" && quota.name ? quota.name : "配额",
      used,
      limit,
      unit: typeof quota.unit === "string" ? quota.unit : undefined,
      resetsAt: toIso(quota.reset_at ?? quota.resets_at ?? quota.resetsAt ?? quota.resetAt),
    })
    if (built) windows.push(built)
  } else if (remaining !== undefined && limit !== undefined) {
    const built = windowOf({
      name: typeof quota.name === "string" && quota.name ? quota.name : "配额",
      used: Math.max(0, limit - remaining),
      limit,
      unit: typeof quota.unit === "string" ? quota.unit : undefined,
      resetsAt: toIso(quota.reset_at ?? quota.resets_at ?? quota.resetsAt ?? quota.resetAt),
    })
    if (built) windows.push(built)
  }

  // 每日额度：{daily:{used,limit}} / {daily_used,daily_limit}
  const daily = p.daily && typeof p.daily === "object" ? p.daily : p
  const dailyUsed = num(daily.daily_used ?? daily.used_today)
  const dailyLimit = num(daily.daily_limit ?? daily.limit_today)
  if (dailyUsed !== undefined && dailyLimit !== undefined) {
    const built = windowOf({ name: "今日", used: dailyUsed, limit: dailyLimit, unit: "requests" })
    if (built) windows.push(built)
  }

  const plan = typeof p.plan === "string" ? p.plan : typeof p.subscription?.plan === "string" ? p.subscription.plan : undefined
  const user = typeof p.email === "string" ? p.email : typeof p.user === "string" ? p.user : undefined
  if (!windows.length && !plan && !user) return null
  return {
    ...(plan ? { plan } : {}),
    ...(user ? { user } : {}),
    windows,
  }
}

// unknownUsage：text-only 窗口，只显示「未知」，不参与路由。
export function unknownUsage(reason = "上游未提供用量接口") {
  return {
    windows: [
      {
        name: "Chatbox AI 配额",
        display: `未知（${reason}）`,
        aside: true,
      },
    ],
  }
}

export async function readUsage(doFetch, { base = BASE_ROOT, key, kind, signal, endpoints = USAGE_ENDPOINTS } = {}) {
  if (!key) return unknownUsage("没有凭据")
  const headers = { accept: "application/json", ...authHeaders(kind, key) }
  for (const path of endpoints ?? USAGE_ENDPOINTS) {
    try {
      const res = await doFetch(`${String(base).replace(/\/+$/, "")}${path}`, {
        headers,
        ...(signal ? { signal } : {}),
      })
      if (!res.ok) continue
      const payload = await res.json().catch(() => null)
      const report = usageFromPayload(payload)
      if (report) return report
    } catch {
      // 端点不存在 / 超时 / 非 JSON：继续试下一个，最后优雅显示未知
    }
  }
  return unknownUsage()
}

export function usageHook(client, options = {}) {
  const doFetch = options?.doFetch ?? fetch
  return async (getAuth) => {
    const auth = await getAuth()
    const key = keyOf(auth)
    if (!key) return unknownUsage("没有凭据")
    return readUsage(doFetch, {
      key,
      kind: effectiveKind(auth),
      endpoints: options?.usageEndpoints,
      signal: options?.signal,
    })
  }
}
