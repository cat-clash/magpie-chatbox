// magpie-chatbox-bulk — Chatbox AI 供应商插件（批量账号 / license + access token）
//
// 这个文件只做**装配**：钩子实现在各模块里。改哪一块就去看哪个文件。
//
//   ① config          configHook()         声明 provider chatbox-bulk + 静态模型表
//   ② auth.methods    手工登录              license / access token，种类可自动识别
//   ③ auth.import     import.mjs           账本 JSONL / 单 key 批量导入（顶层 key 契约）
//   ④ auth.loader     loader.mjs           按 kind 发凭据；401 续期一次；错误分类
//   ⑤ auth.usage      usage.mjs            尽力而为；上游未公开配额端点 → 显示「未知」
//   ⑥ provider.models models.mjs           动态拉 /v1/models（75 个）+ 静态兜底 + 缓存
//
// ═══ 三条铁律 ═══════════════════════════════════════════════════════
//   1. config.models 必须有内容 —— 未登录也要有，否则 GUI 显示 0 models
//   2. auth.import 成功项必须是**顶层** key —— {auth:{key}} 会被宿主丢弃
//   3. 账号记录必须保持 type:"api" + key + metadata 三字段 —— 写回时别抹掉
//
// ═══ 上游 ═══════════════════════════════════════════════════════════
//   模型   GET  https://api.chatboxai.app/v1/models              （无鉴权，75 个）
//   调用   POST https://api.chatboxai.app/v1/chat/completions    （OpenAI 兼容）
//   无凭据 401 {"error":{"code":"license_key_required"}}
//   账号 = 邮箱 + access_token + refresh_token（+ license，如果有）
//
// 非官方插件：Chatbox AI 的接口随时可能变，边界见 README「已知边界」。

import { BASE_V1, ICON, PROVIDER, PROVIDER_NAME, staticModels } from "./context.mjs"
import { clearCatalogCache } from "./catalog.mjs"
import { normalizeKind } from "./credentials.mjs"
import { importHook } from "./import.mjs"
import { loaderHook } from "./loader.mjs"
import { modelsHook } from "./models.mjs"
import { usageHook } from "./usage.mjs"

// host 的 shown() 只认字符串：importFrom 必须是字符串，其他语言放 importFroms。
const IMPORT_FROM = "Chatbox accounts (cb_ledger.jsonl or keys.txt)"

const IMPORT_FROMS = {
  en: "cb_ledger.jsonl (one account per line), or one license UUID / access token per line",
  zh: "cb_ledger.jsonl（每行一个账号），或每行一个 license UUID / access token",
}

// config 钩子：用 ??= 只补缺，不覆盖用户在 plugins.json 里改过的 provider 配置。
function configHook() {
  return async (cfg) => {
    cfg.provider ??= {}
    const provider = cfg.provider[PROVIDER]
    if (!provider) {
      cfg.provider[PROVIDER] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: BASE_V1,
        models: staticModels(),
      }
      return
    }
    provider.name ??= PROVIDER_NAME
    provider.npm ??= "@ai-sdk/openai-compatible"
    provider.api ??= BASE_V1
    provider.models ??= staticModels()
  }
}

// 登录方式：key 输入框保存凭据本体；prompts 只问「种类」，默认自动识别。
// 不写 authorize 时宿主会保存 {type:"api", key}（缺 metadata）；写了 authorize
// 才能把 kind 一起存进 metadata —— 账号记录必须三字段齐全。
function apiMethod() {
  return {
    type: "api",
    label: "Chatbox AI license / access token",
    placeholder: "license UUID 或 access token",
    prompts: [
      {
        type: "select",
        key: "kind",
        message: "凭据类型（默认自动识别）",
        options: [
          { label: "自动识别（推荐）", value: "auto" },
          { label: "License key（UUID）", value: "license" },
          { label: "Access token（账号登录）", value: "access_token" },
        ],
      },
    ],
    async authorize(inputs = {}) {
      const kind = normalizeKind(inputs?.kind)
      return {
        type: "success",
        metadata: {
          provider: PROVIDER,
          kind: kind || "auto",
        },
      }
    },
  }
}

// 入口只导出**一个**函数（外加 _internal 对象）：magpie 会把入口里每个函数导出
// 当作一个插件调用，多导出一个辅助函数就会多出一个假插件。
export const ChatboxBulkPlugin = async (input = {}, options = {}) => {
  const client = input?.client
  return {
    config: configHook(),

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: options?.maxConcurrency ?? 4,
      methods: [apiMethod()],
      importFrom: IMPORT_FROM,
      importFroms: IMPORT_FROMS,
      import: importHook(options),
      loader: loaderHook(client, options),
      usage: usageHook(client, options),
    },

    provider: {
      id: PROVIDER,
      models: modelsHook(options),
    },
  }
}

// 供测试与诊断引用（⚠ 入口只放一个插件函数，其余都塞在 _internal 里）
export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  BASE_V1,
  staticModels,
  clearCatalogCache,
}
