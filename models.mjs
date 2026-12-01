// models.mjs — provider.models：动态目录 + 静态兜底（三态降级）
//
//   ① 目录可用 → 75 个模型的实时表（整表替换静态表），并写入共享缓存
//   ② 拉不到（离线 / 5xx / 空目录）→ 静态表 + Symbol.for("magpie.fellBack")
//   ③ /v1/models 无鉴权，所以这里不抛 signIn: "expired" —— 目录失败不代表账号失效，
//      别因为一次网络抖动把账号标成需要重新登录。
//
// 缓存跨账号共享：每个账号各拉一次 75 个模型的目录纯属浪费（见 catalog.mjs）。

import { BASE_V1, CATALOG_TTL, staticModels } from "./context.mjs"
import { cachedCatalog, fetchModels, rememberCatalog } from "./catalog.mjs"

function fallbackModels(provider) {
  const out = { ...(provider?.models ?? staticModels()) }
  out[Symbol.for("magpie.fellBack")] = true
  return out
}

export function modelsHook(options = {}) {
  const doFetch = options?.doFetch ?? fetch
  return async (provider, { auth } = {}) => {
    if (auth?.type !== "api") {
      const models = provider?.models
      return models && Object.keys(models).length ? models : staticModels()
    }
    const now = Date.now()
    const hit = cachedCatalog(now, options?.catalogTtlMs ?? CATALOG_TTL)
    if (hit) return hit
    try {
      const live = await fetchModels(doFetch, { base: BASE_V1, signal: options?.signal })
      rememberCatalog(live, now)
      return live
    } catch {
      return fallbackModels(provider)
    }
  }
}
