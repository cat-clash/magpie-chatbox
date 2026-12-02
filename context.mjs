// context.mjs — 全局常量与静态模型表（唯一的事实来源）
//
// 这里只放数据与纯常量：provider 标识、上游地址、离线兜底模型表、导入限额、
// 目录缓存 TTL 与 429 兜底冷却。钩子一律从这里取，避免同一份清单散落多处漂移。
//
// 上游事实（2026-12-01 实测）：
//   GET  https://api.chatboxai.app/v1/models           无鉴权 → 75 个模型
//   POST https://api.chatboxai.app/v1/chat/completions OpenAI 兼容
//        无凭据 → 401 {"error":{"code":"license_key_required"}}

export const PROVIDER = "chatbox-bulk"
export const PROVIDER_NAME = "Chatbox AI"
export const ICON = "https://chatboxai.app/favicon.ico"

export const BASE_ROOT = "https://api.chatboxai.app"
export const BASE_V1 = `${BASE_ROOT}/v1`
// Chatbox 自家模型真正的调用口（逆向所得）：/gateway/openai/v1，不是 /v1
// 实测：/v1/chat/completions 带合法 license → 403 forbidden；
//       /gateway/openai/v1/chat/completions 同凭据 → 200 出字。
export const GATEWAY_V1 = `${BASE_ROOT}/gateway/openai/v1`

// magpie 单次导入上限（host 的 IMPORT_MOST 也是 100）。
export const MAX_IMPORT = 100

// 模型目录对所有账号相同：每个账号各拉一次 /v1/models 在批量账号下是纯浪费。
// 共享一份目录 + 10 分钟 TTL。
export const CATALOG_TTL = 10 * 60 * 1000

// 上游 429 没给 retry-after / x-ratelimit-reset 时的兜底冷却。
export const DEFAULT_RETRY_AFTER = 60

// 上游没有声明上下文长度时的保守值（宁可小，不要骗 agent）。
export const DEFAULT_CONTEXT = 128000
export const DEFAULT_OUTPUT = 16384

// 离线兜底目录：只在首次刷新前、离线、或上游目录接口失败时出现。
// config.models 不能为空 —— 空了用户会以为插件没装成。
// 动态目录会整表替换这份表；这里的 limit 是保守估计，不当作权威。
const model = (name, context, output, extra = {}) => ({
  name,
  limit: { context, output },
  tool_call: true,
  // 未验证的能力一律不声明：capabilities.input.image 省略 = 厂商未表态，
  // 不会被 magpie 当成「能收图」（scaffold 坑 25）。
  modalities: { input: ["text"] },
  ...extra,
})

export const STATIC_MODELS = {
  // free:true = 免费 license 实测可调用的模型；catalog.mjs 据此在显示名后加 "(free)"。
  // 只改 name，不改 id：magpie 仍用原模型 ID 路由与转发。
  "chatboxai-3.5": model("ChatboxAI 3.5", 200000, 32000, { free: true }),
  "glm-5.3-flash": model("GLM-5.3 Flash", 200000, 32000, { free: true }),
  "chatboxai-4": model("ChatboxAI 4", 400000, 64000, { reasoning: true }),
  "claude-opus-5-5": model("Claude Opus 5.5", 200000, 32000, { reasoning: true }),
  "gpt-6.2-astra": model("GPT-6.2 Astra", 400000, 64000, { reasoning: true }),
  "gemini-4-carbon": model("Gemini 4 Carbon", 1000000, 64000, { reasoning: true }),
  "deepseek-v4-pro": model("DeepSeek V4 Pro", 128000, 32000, { reasoning: true }),
  "glm-5.3": model("GLM-5.3", 200000, 32000),
  "qwen3.8-max": model("Qwen3.8 Max", 256000, 32000),
  "kimi-k3": model("Kimi K3", 256000, 32000),
}

// staticModels 返回深拷贝：magpie 可能改模型对象，别让调用方污染常量表。
export function staticModels() {
  return JSON.parse(JSON.stringify(STATIC_MODELS))
}
