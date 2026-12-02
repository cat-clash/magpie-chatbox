// usage.mjs — auth.usage（真实上游端点，逆向所得）
//
// 上游契约（2026-12-02 从官方 app bundle 逆向 + 实测）：
//   GET  ${BASE_ROOT}/api/license/detail/realtime
//        header: Authorization: <license_key>     ← 裸值，**不加 Bearer**
//        → 200 {"data": { plan, status, remaining_quota_35, remaining_quota_4,
//                         remaining_quota_image, image_used_count, image_total_quota,
//                         remaining_quota_unified, unified_token_usage, unified_token_limit,
//                         unified_token_usage_details[], aggregated_reward_details{...},
//                         token_expire_time, expires_at, defaultModel, key, ... }}
//        无该 license → 401 {"error":{"code":"license_not_found"}}
//
//   GET  ${BASE_ROOT}/api/license/list_by_user
//        header: Authorization: Bearer <access_token>
//        → 200 {"data":[{ key, plan, status, ... }]}   ← 只有 access_token 时靠它发现 license
//
// 语义约定（scaffold 坑 22/24）：
//   · 有 used+limit 的窗口才参与智能路由；只有 remaining 的只写 display，`aside: true`。
//   · 任何失败都降级成 text-only「未知」，绝不影响 relay。

import { BASE_ROOT } from "./context.mjs"
import { authHeaders, effectiveKind, keyOf, KIND_LICENSE, KIND_ACCESS } from "./credentials.mjs"

export const LICENSE_DETAIL_PATH = "/api/license/detail/realtime"
export const LICENSE_LIST_PATH = "/api/license/list_by_user"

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

const fmt = (n) => (Number.isFinite(n) ? n.toLocaleString("en-US") : "?")

function windowOf({ name, used, limit, unit, resetsAt, display, aside = false }) {
  if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
    const percent = Math.max(0, Math.min(100, (used / limit) * 100))
    return {
      name,
      used: Math.round(percent * 100) / 100,
      amount: used,
      limit,
      ...(unit ? { unit } : {}),
      display: display ?? `${fmt(used)} / ${fmt(limit)}`,
      ...(resetsAt ? { resetsAt } : {}),
    }
  }
  // 只有 remaining、没有 limit：text-only，不参与路由
  if (display) return { name, display, aside: true }
  return null
}

/** 把 /api/license/detail/realtime 的 data 解析成 magpie usage 报告。 */
export function usageFromDetail(payload) {
  if (!payload || typeof payload !== "object") return null
  const d = payload.data && typeof payload.data === "object" && !Array.isArray(payload.data) ? payload.data : payload
  const windows = []

  const plan = typeof d.plan === "string" && d.plan ? d.plan : undefined
  const status = typeof d.status === "string" && d.status ? d.status : undefined

  // ① 统一点数（有 usage + limit 才可路由）
  const uniUsed = num(d.unified_token_usage)
  const uniLimit = num(d.unified_token_limit)
  const uniRemain = num(d.remaining_quota_unified)
  if (uniUsed !== undefined && uniLimit !== undefined && uniLimit > 0) {
    const w = windowOf({
      name: "统一点数",
      used: uniUsed,
      limit: uniLimit,
      unit: "points",
      resetsAt: toIso(d.token_next_refresh_time ?? d.expires_at),
    })
    if (w) windows.push(w)
  } else if (uniRemain !== undefined) {
    const w = windowOf({ name: "统一点数", display: `剩余 ${fmt(uniRemain)} 点` })
    if (w) windows.push(w)
  }

  // ② Chatbox 3.5 / 4 剩余额度（上游只给 remaining）
  for (const [label, key] of [["Chatbox 3.5", "remaining_quota_35"], ["Chatbox 4", "remaining_quota_4"]]) {
    const remain = num(d[key])
    if (remain === undefined) continue
    const w = windowOf({ name: label, display: `剩余 ${fmt(remain)} 点` })
    if (w) windows.push(w)
  }

  // ③ 图像额度（有 used/total 才能算比例）
  const imgUsed = num(d.image_used_count)
  const imgTotal = num(d.image_total_quota)
  const imgRemain = num(d.remaining_quota_image)
  if (imgUsed !== undefined && imgTotal !== undefined && imgTotal > 0) {
    const w = windowOf({ name: "图像额度", used: imgUsed, limit: imgTotal, unit: "images" })
    if (w) windows.push(w)
  } else if (imgRemain !== undefined) {
    const w = windowOf({ name: "图像额度", display: `剩余 ${fmt(imgRemain)} 张` })
    if (w) windows.push(w)
  }

  // ④ 扩容包
  const packLimit = num(d.expansion_pack_limit)
  const packUsage = num(d.expansion_pack_usage)
  if (packLimit !== undefined && packLimit > 0) {
    const w = windowOf({ name: "扩容包", used: packUsage ?? 0, limit: packLimit, unit: "points" })
    if (w) windows.push(w)
  }

  // ⑤ 明细里若带 token_usage/token_limit，也摊平成窗口
  const details = Array.isArray(d.unified_token_usage_details) ? d.unified_token_usage_details : []
  for (const it of details) {
    if (!it || typeof it !== "object") continue
    const label = typeof it.type === "string" && it.type ? it.type : "明细"
    const used = num(it.token_usage)
    const limit = num(it.token_limit)
    if (used === undefined || limit === undefined || limit <= 0) continue
    const w = windowOf({
      name: label,
      used,
      limit,
      unit: "points",
      resetsAt: toIso(it.expires_at),
    })
    if (w) windows.push(w)
  }

  const expiresAt = toIso(d.token_expire_time ?? d.expires_at)
  const report = {
    ...(plan ? { plan } : {}),
    ...(status ? { status } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    windows,
  }
  if (!windows.length && !plan && !status) return null
  return report
}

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

/** license detail 用裸 Authorization（不是 Bearer）——这是逆向出来的关键差异。 */
export function detailHeaders(licenseKey) {
  return {
    accept: "application/json",
    Authorization: String(licenseKey).trim(),
  }
}

/** 只有 access_token 的账号：先用 list_by_user 找 license key。 */
export async function discoverLicenseKey(doFetch, { base = BASE_ROOT, accessToken, signal } = {}) {
  if (!accessToken) return undefined
  try {
    const res = await doFetch(`${String(base).replace(/\/+$/, "")}${LICENSE_LIST_PATH}`, {
      headers: { accept: "application/json", ...authHeaders(KIND_ACCESS, accessToken) },
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) return undefined
    const payload = await res.json().catch(() => null)
    const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
    const usable = list.find((x) => x && typeof x.key === "string" && x.key)
    return usable?.key
  } catch {
    return undefined
  }
}

export async function readUsage(doFetch, { base = BASE_ROOT, key, kind, signal, accessToken } = {}) {
  if (!key && !accessToken) return unknownUsage("没有凭据")
  const root = String(base).replace(/\/+$/, "")

  let licenseKey = kind === KIND_LICENSE ? key : undefined
  if (!licenseKey && accessToken) {
    licenseKey = await discoverLicenseKey(doFetch, { base: root, accessToken, signal })
  }
  if (!licenseKey) return unknownUsage("该账号未绑定 license（chatboxai 免费套餐需手机号领取）")

  try {
    const res = await doFetch(`${root}${LICENSE_DETAIL_PATH}`, {
      headers: detailHeaders(licenseKey),
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => "")
      const code = (() => {
        try {
          return JSON.parse(body)?.error?.code
        } catch {
          return ""
        }
      })()
      return unknownUsage(code === "license_not_found" ? "license 不存在或已失效" : `HTTP ${res.status}`)
    }
    const payload = await res.json().catch(() => null)
    return usageFromDetail(payload) ?? unknownUsage("上游返回无可解析配额")
  } catch {
    return unknownUsage("请求失败")
  }
}

export function usageHook(client, options = {}) {
  const doFetch = options?.doFetch ?? fetch
  return async (getAuth) => {
    const auth = await getAuth()
    const key = keyOf(auth)
    const accessToken = auth?.metadata?.access_token ?? auth?.access_token
    if (!key && !accessToken) return unknownUsage("没有凭据")
    return readUsage(doFetch, {
      key,
      kind: effectiveKind(auth),
      accessToken,
      signal: options?.signal,
    })
  }
}
