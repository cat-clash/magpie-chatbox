# Changelog

## 0.1.1 — 2026-12-03

- 上游 `402` 直接透出并跳过当前请求：只调用一次，不重试、不冷却、不轮换或停用账号。
- `402` 不再被解释为额度不足；免费额度充足时也可能因模型/套餐计费规则出现。
- 免费 license 实测可调用的 `chatboxai-3.5` 与 `glm-5.3-flash` 在模型目录显示名后加 `(free)`。
- 仅修改展示名称与 `free` 元数据，模型 ID 和转发请求保持不变。

## 0.1.0 — 2026-12-02

首个版本。

- provider `chatbox-bulk`：OpenAI 兼容转发（`POST /v1/chat/completions`）。
- 动态模型目录：`GET /v1/models`（无鉴权，实测 75 个模型），10 分钟跨账号缓存 + 静态兜底。
- `auth.import`：账本 JSONL（`cb_ledger.jsonl`）与单 key 手工导入；成功项满足宿主
  `keptAs()` 的顶层 `key` 契约，`metadata` 保留 `kind` / `email` / `refresh_token`。
- 凭据 kind：`license`（UUID）与 `access_token`（JWT / 不透明串），自动识别；
  出站头集中在 `credentials.mjs` 的 `AUTH_HEADER_FORMS`，便于上游规则变化时单点替换。
- 错误分类：`401 license_key_required` → 标记账号并换号；`429` 补齐 `retry-after`；
  模型不可用的 401 → 404（只搁置模型）；5xx/超时按 `ERROR-CODES` 落 503/504。
- `access_token` 过期时用 `refresh_token` 续期一次并重发；写回账号记录保持
  `type:"api" + key + metadata` 三字段。
- `auth.usage` 尽力而为：配额端点未知时优雅显示「未知」，不影响 relay。
- 测试：52 条 `node --test`，全部 mock 上游，不发真实网络请求。
