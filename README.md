# magpie-chatbox-bulk

Chatbox AI 的 magpie / OpenCode 供应商插件。provider id：**`chatbox-bulk`**。

- 动态模型目录：`GET https://api.chatboxai.app/v1/models`（无鉴权，实测 75 个模型），10 分钟缓存 + 静态兜底。
- 免费 license 实测可用的 `chatboxai-3.5` 与 `glm-5.3-flash` 显示为 `… (free)`；模型 ID 不变，其他模型不提前标记。
- OpenAI 兼容转发：`POST https://api.chatboxai.app/gateway/openai/v1/chat/completions`。
- 批量账号：`auth.import` 支持 **账本 JSONL** 与 **单 key 手工导入**；两种凭据（license key / access token）可在 `metadata.kind` 里标明，也可以自动识别。
- 错误分类：`402` 直接跳过当前请求，不重试、不冷却、不停用账号；`401 license_key_required` → 标记该账号并换号；`429` → 补齐 `retry-after` 后休息该号；`401` 但正文说模型不可用 → 转 **404**，只搁置模型，不误杀账号。
- `access_token` 过期时用 `refresh_token` 续期一次再重发；写回账号记录时保持 `type:"api" + key + metadata` 三字段。
- `usage` 尽力而为：Chatbox AI 的配额端点尚未公开，404 / 非 JSON 一律显示「未知」，不影响 relay。

> 非官方插件。上游接口随时可能变。凭据形态（license UUID / access token）由 cb-research 继续定论，插件用 `kind` 把差异隔离在一个映射里。

---

## 安装

插件是从**文件夹**加载的（就地加载，不安装任何东西）：

```bash
magpie plugin add /path/to/magpie-chatbox-bulk
```

Windows 示例：

```powershell
magpie plugin add "C:\path\to\magpie-registrar\magpie-chatbox-bulk"
```

从 git 仓库安装（推到 GitHub 后）：

```bash
magpie plugin add github:<owner>/magpie-chatbox-bulk
# 或固定分支 / 提交
magpie plugin add github:<owner>/magpie-chatbox-bulk#main
```

安装后：

```bash
magpie plugin                    # 应看到 chatbox-bulk (Chatbox AI, N models)
magpie provider on chatbox-bulk  # plugin off/on 或重启后 provider 可能被置 off
magpie plugin login chatbox-bulk # 手工登录：选凭据类型，再粘 license / access token
```

> ⚠ `magpie plugin off/on`、`magpie quota refresh`、重启 magpie 都可能把 provider 写成 `off: true`。
> 出现 `404 ... is switched off` 时先跑 `magpie provider on chatbox-bulk`，不要重启 magpie。

---

## 账号导入

### 方式 A：账本 JSONL（推荐，批量）

`magpie accounts import chatbox-bulk <file> --yes`（或 GUI 的「从文件导入」）传入 `cb_ledger.jsonl`。
**每行一个 JSON 对象**：

```jsonl
{"email":"a@example.com","access_token":"eyJhbGciOi...","refresh_token":"rt_xxx","license":"11111111-2222-4333-8444-555555555555","source":"registrar"}
{"email":"b@example.com","access_token":"eyJhbGciOi...","refresh_token":"rt_yyy"}
{"email":"c@example.com","license":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"}
```

字段：

| 字段 | 必需 | 说明 |
|---|---|---|
| `email` | 建议 | 账号显示名，也是去重键。没有时用 `cb-<凭据末6位>` |
| `access_token` | 二选一 | 邮箱账号的 access token（JWT / 不透明串） |
| `refresh_token` | 可选 | access token 过期时用来续期 |
| `license` | 二选一 | 许可证 key（UUID）。**有 license 时它优先作主凭据** |
| `kind` | 可选 | `"license"` / `"access_token"`；不写则自动识别 |
| `source` / `label` / `plan` / `note` / `uid` / `created_at` | 可选 | 原样存进 `metadata`，方便排查 |

也接受：

- JSON 数组：`[{"email":...}, ...]`
- `{"accounts":[...]}` / `{"keys":[...]}` 包装
- CSV 风格（表头 `email` 开头会被跳过）：`email|access_token|refresh_token|license`
- `key=value; key=value` 形式

### 方式 B：单 key 手工导入

`magpie accounts import chatbox-bulk <file> --yes` 传入纯文本，**每行一个凭据**：

```text
# 注释行
11111111-2222-4333-8444-555555555555
license:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee
access:eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.sig
eyJhbGciOiJub25lIn0.eyJzdWIiOiJ5In0.sig
```

- 裸 **UUID** → 当作 `license`
- 裸 **JWT**（`eyJ` 开头三段）→ 当作 `access_token`
- 其他不透明串 → 默认 `access_token`
- 前缀 `license:` / `access:` / `token:` 可强制指定

也可以在 GUI 里点登录，选择「凭据类型」后粘入 key —— 单账号登录等价于方式 B。

---

## 凭据 kind 说明

Chatbox AI 的凭据有两种形态，插件不把它们混在一起：

| kind | 来源 | 主凭据（账号记录的 `key`） | 附加字段 |
|---|---|---|---|
| `license` | 许可证 key | license UUID | 可带 `access_token` / `refresh_token` 供续期与用量使用 |
| `access_token` | 邮箱账号登录 | access token | 可带 `refresh_token` |

判定顺序：

1. 账号 `metadata.kind` 显式写了 `license` / `access_token` → 用它；
2. 否则看凭据形状：UUID → `license`；JWT → `access_token`；
3. 还不确定 → `access_token`。

出站头形态集中在 `credentials.mjs` 的 `AUTH_HEADER_FORMS`。**当前两种都是**
`Authorization: Bearer <k>`；上游以后要是区分 license 与 token，只改这一个映射，
relay / usage / 导入都不用动。

账号记录始终是：

```json
{
  "type": "api",
  "key": "<license 或 access token>",
  "metadata": {
    "provider": "chatbox-bulk",
    "kind": "license",
    "email": "a@example.com",
    "access_token": "…",
    "refresh_token": "…"
  }
}
```

`auth.import` 的成功项是**顶层 `key`**：

```json
{ "type": "success", "key": "…", "provider": "chatbox-bulk", "accountId": "a@example.com", "metadata": { … } }
```

写成 `{ "type": "success", "auth": { "key": … } }` 会被 magpie 的 `keptAs()` 整条丢弃
（表现为 `gave nothing to keep`）。

---

## 错误与多账号行为

插件只能看到**当前账号**的凭据，所以真正的账号轮换由 magpie 宿主完成；插件负责把错误说清楚：

| 上游 | 插件返回 | 宿主行为 |
|---|---|---|
| `401 license_key_required` / 空 body 401 | `401` + `code: sign_in_required` / `session_expired` + `X-Magpie-Sign-In: expired` | 标记该账号，换下一个账号 |
| `429`（无 `retry-after`） | `429` + `retry-after: 60`（可用选项 `retryAfterSeconds` 改） | 休息该账号，换号 |
| `429` 带 `retry-after` / `x-ratelimit-reset` | 保留原始冷却时间 | 同上 |
| `401/403` 但正文说模型不可用 | `404` + `model_not_found` + `X-Magpie-Sign-In: kept` | 只搁置模型，不标账号 |
| `403 email_domain_not_allowed` | `403` + `X-Magpie-Sign-In: kept` | 不标账号 |
| `400/422` | `400` + `invalid_request` | 原样透出，不换号 |
| `5xx` / 连接失败 | `503` + `upstream_unavailable` | 换号/换模型 |
| `408/504` | `504` + `upstream_timeout` | 换号 |

`access_token` 收到 401 且账号带 `refresh_token` 时：

1. `POST https://api.chatboxai.app/api/auth/token_refresh`，头 `x-chatbox-refresh-token: <refresh_token>`；
2. 成功则用新 token 重发**一次**原请求，并把新记录写回该账号；
3. 失败则保留原始 401，交给宿主换号。

> 续期端点仍在验证中（cb-research）。刷新失败不会阻塞 relay —— 它只是「换号前的一次尝试」。

---

## 用量（usage）

Chatbox AI 的配额端点尚未公开。插件依次尝试：

```text
GET /api/usage
GET /api/me/usage
GET /v1/usage
```

任何一个 200 且能解析（`used` / `limit`、`quota`、`remaining`、`windows`）就显示；
404 / 401 / 5xx / 非 JSON 一律返回一个 **text-only** 窗口：

```json
{ "windows": [{ "name": "Chatbox AI 配额", "display": "未知（上游未提供用量接口）", "aside": true }] }
```

没有 `used` 的窗口不参与智能路由 —— 这是「未知」应有的语义，不是 bug。usage 失败永远不影响 relay。

---

## 模型目录

- `GET /v1/models` 无鉴权，动态表整表替换 `config.models` 的静态兜底。
- 目录按 **10 分钟 TTL 跨账号共享**（`catalog.mjs`），不会 75 个账号各拉一次。
- 失败（离线 / 5xx / 空目录）回退静态表并设置 `Symbol.for("magpie.fellBack")`；**不抛 `signIn: "expired"`** —— 目录拉不到不代表账号失效。
- 上游没声明的能力不猜：`modalities.input` 默认只有 `text`，只有上游显式给了 `image` 才声明。

---

## 测试

```bash
node --test tests/
# 或
npm test
```

测试全部 mock 上游（`doFetch` 注入 / 本地 `Response`），不发真实网络请求：

- `import.test.mjs`：`auth.import` 顶层 `key` 契约、JSONL / 单 key / 去重 / 100 条截断
- `errors.test.mjs`：401 / 403 / 404 / 429 / 5xx 分类、`retry-after` 解析
- `relay.test.mjs`：请求构造、凭据头、401 续期、429 兜底、网络错误
- `catalog.test.mjs`：模型目录解析 / 缓存 / 兜底
- `usage.test.mjs`：用量解析与 404 优雅降级
- `mount.test.mjs`：入口导出、钩子形状、config、loader、续期写回三字段

---

## 文件

| 文件 | 作用 |
|---|---|
| `index.mjs` | 入口：只装配 `config` / `auth` / `provider.models` |
| `context.mjs` | provider 常量、上游地址、静态兜底模型表 |
| `credentials.mjs` | 凭据 kind、出站头、续期、写回账号记录 |
| `catalog.mjs` | `/v1/models` 拉取、归一化、缓存 |
| `models.mjs` | `provider.models` 钩子（三态降级） |
| `import.mjs` | `auth.import`：账本 JSONL / 单 key |
| `errors.mjs` | 错误分类与 `status + code + message` |
| `relay.mjs` | 请求构造、转发、401 续期、429 兜底 |
| `loader.mjs` | `auth.loader` 钩子 |
| `usage.mjs` | `auth.usage`（尽力而为） |

---

## 已知边界

- Chatbox AI 的许可证校验 / 配额端点没有公开文档；`license_key_required` 之外的 401 文案可能变化，分类器按「模型不可用 → 404，其余登录问题 → 401」的保守顺序处理。
- `access_token` 的刷新端点与返回形状来自调研，尚未在真实账号上闭环；失败时退回宿主换号。
- 上游若对 UA / 客户端指纹有硬校验，需要在 `relay.mjs` 统一补（目前不伪造 UA，避免与真实客户端行为冲突）。

---

## 用量 / 配额（真实上游接口，2026-12-02 逆向）

官方 app bundle 里扒出、并实测确认的三条契约：

| 端点 | 鉴权 | 说明 |
|---|---|---|
| `GET /api/license/detail/realtime` | `Authorization: <license_key>`（**裸值，不加 Bearer**） | 返回配额明细：`plan / status / remaining_quota_35 / remaining_quota_4 / remaining_quota_unified / unified_token_usage / unified_token_limit / image_used_count / image_total_quota / expansion_pack_* / unified_token_usage_details[] / token_expire_time` |
| `GET /api/license/detail/all_status` | 同上 | 全量状态（含已过期 license） |
| `GET /api/license/list_by_user` | `Authorization: Bearer <access_token>` | 列出该账号的 license（**只有 access_token 时靠它自动发现 license key**） |

`auth.usage` 的行为：

1. kind=`license` → 直接查 `detail/realtime`；
2. kind=`access_token` → 先 `list_by_user` 找 license key，再查 `detail/realtime`；
3. 找不到 license（`list_by_user` 返回 `[]`，即账号未领套餐）→ 显示「未知（该账号未绑定 license）」，不影响 relay；
4. 有 `used + limit` 的窗口才参与智能路由；只有 `remaining` 的写 `display` 并标 `aside`（不路由）；
5. 任何 4xx/5xx/坏 JSON/超时 → 降级成 text-only「未知」。

> 备注：`claim_pro_trial` 与 `claim-free-agent-mode-reward` 都需要**已有 license key**，不能凭空生成 license；
> 免费 license 仍须经手机短信（`/license/start_free` → `/license/create_free_license`）。
