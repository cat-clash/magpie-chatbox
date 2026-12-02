// catalog.mjs — 模型目录：拉取、归一化、缓存
//
// 上游 GET /v1/models 无鉴权（2026-12-01 实测 75 个模型）。返回形状未知，
// 所以同时接受 OpenAI 的 {object:"list",data:[…]}、{models:[…]} 与裸数组；
// 单条缺 id 就**不列**（不猜），整表拉不到由 models 钩子回退静态表。
//
// 缓存是跨账号共享的：75 个账号各拉一次目录纯属浪费。TTL 见 context.mjs。

import {
  BASE_V1,
  CATALOG_TTL,
  DEFAULT_CONTEXT,
  DEFAULT_OUTPUT,
  STATIC_MODELS,
} from "./context.mjs"

const num = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined
}

// rowsOf 从任意上游响应里取模型数组。
export function rowsOf(payload) {
  if (Array.isArray(payload)) return payload
  if (!payload || typeof payload !== "object") return []
  for (const key of ["data", "models", "result", "items"]) {
    if (Array.isArray(payload[key])) return payload[key]
  }
  return []
}

// normalizeModels 把上游列表映射成 magpie 的模型对象表（以 id 为键）。
// 只按相同 id 合并静态元数据；未知模型不猜上下文/能力。
export function normalizeModels(payload, { known = STATIC_MODELS } = {}) {
  const out = {}
  for (const row of rowsOf(payload)) {
    if (!row || typeof row !== "object") continue
    const id = typeof row.id === "string" ? row.id.trim() : typeof row.model === "string" ? row.model.trim() : ""
    if (!id) continue
    const base = known[id] ?? {}
    const context =
      num(row.context_length) ??
      num(row.context_window) ??
      num(row.max_context_length) ??
      num(row.limit?.context) ??
      base.limit?.context ??
      DEFAULT_CONTEXT
    const output =
      num(row.max_output_tokens) ??
      num(row.max_completion_tokens) ??
      num(row.limit?.output) ??
      base.limit?.output ??
      DEFAULT_OUTPUT
    const baseName =
      (typeof row.name === "string" && row.name.trim()) ||
      (typeof row.display_name === "string" && row.display_name.trim()) ||
      base.name ||
      id
    const isFree = row.free === true || base.free === true
    // 上游 /v1/models 当前不返回 free 字段；免费档实测清单由静态元数据提供。
    // 后缀只影响 GUI 展示，id 始终保持上游原值，不改请求路由。
    const name = isFree && !/(?:^|\s|\()free(?:\s|\)|$)/i.test(baseName) ? `${baseName} (free)` : baseName
    // 显式能力才声明；省略 = 厂商未表态，不让 magpie 用同名模型投票补（scaffold 坑 25）。
    const inputModalities = Array.isArray(row.modalities?.input)
      ? row.modalities.input.filter((m) => typeof m === "string" && m)
      : Array.isArray(row.input_modalities)
        ? row.input_modalities.filter((m) => typeof m === "string" && m)
        : null
    const modalities = inputModalities?.length
      ? { input: inputModalities }
      : { input: ["text"] }
    const toolCall = row.tool_call === false ? false : (row.supports_tools === false ? false : base.tool_call ?? true)
    const reasoning = row.reasoning === true || row.supports_reasoning === true || base.reasoning === true
    out[id] = {
      id,
      name,
      limit: { context, output },
      tool_call: toolCall,
      ...(reasoning ? { reasoning: true } : {}),
      modalities,
      ...(isFree ? { free: true } : {}),
      ...(row.status === "deprecated" ? { status: "deprecated" } : {}),
    }
  }
  return out
}

// fetchModels 拉一次目录。失败抛错，由调用方回退静态表。
export async function fetchModels(doFetch, { base = BASE_V1, signal } = {}) {
  const url = `${String(base).replace(/\/+$/, "")}/models`
  const res = await doFetch(url, {
    headers: { accept: "application/json" },
    ...(signal ? { signal } : {}),
  })
  if (!res.ok) throw new Error(`Chatbox AI models answered ${res.status}`)
  const payload = await res.json().catch(() => null)
  const models = normalizeModels(payload)
  if (Object.keys(models).length === 0) throw new Error("Chatbox AI models list was empty")
  return models
}

// ---- 目录缓存（模块级，跨账号共享）----
let cache = null // { at, models }

export function rememberCatalog(models, now = Date.now()) {
  cache = { at: now, models: clone(models) }
  return cache.models
}

export function cachedCatalog(now = Date.now(), ttl = CATALOG_TTL) {
  if (!cache) return null
  if (now - cache.at >= ttl) return null
  return clone(cache.models)
}

export function catalogAge(now = Date.now()) {
  return cache ? now - cache.at : undefined
}

export function clearCatalogCache() {
  cache = null
}

function clone(models) {
  const out = {}
  for (const [id, model] of Object.entries(models ?? {})) {
    out[id] = { ...model, limit: { ...(model.limit ?? {}) }, ...(model.modalities ? { modalities: { ...model.modalities } } : {}) }
  }
  return out
}
