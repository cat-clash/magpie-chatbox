import { test } from "node:test"
import assert from "node:assert/strict"

import * as entry from "../index.mjs"
import { ChatboxBulkPlugin } from "../index.mjs"
import { clearCatalogCache } from "../catalog.mjs"

const UUID = "11111111-2222-4333-8444-555555555555"
const JWT = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.sig"
const CHAT_URL = "https://api.chatboxai.app/gateway/openai/v1/chat/completions"

test("入口只导出一个插件函数（其余都塞在 _internal）", () => {
  const fns = Object.entries(entry).filter(([, value]) => typeof value === "function").map(([name]) => name)
  assert.deepEqual(fns, ["ChatboxBulkPlugin"])
  assert.equal(typeof entry._internal, "object")
  assert.equal(entry._internal.PROVIDER, "chatbox-bulk")
})

test("钩子齐全：config / auth(methods,loader,usage,import) / provider.models", async () => {
  const hooks = await ChatboxBulkPlugin({ client: {} }, {})
  assert.equal(typeof hooks.config, "function")
  assert.equal(hooks.auth.provider, "chatbox-bulk")
  assert.ok(Array.isArray(hooks.auth.methods) && hooks.auth.methods.length === 4)
  assert.equal(typeof hooks.auth.loader, "function")
  assert.equal(typeof hooks.auth.usage, "function")
  assert.equal(typeof hooks.auth.import, "function")
  assert.equal(typeof hooks.provider.models, "function")
  assert.equal(hooks.provider.id, "chatbox-bulk")
  assert.equal(typeof hooks.auth.importFrom, "string", "host 的 shown() 只认字符串")
  assert.ok(hooks.auth.importFroms && typeof hooks.auth.importFroms.zh === "string")
})

test("config：声明 provider chatbox-bulk，静态模型表非空，不覆盖用户配置", async () => {
  const hooks = await ChatboxBulkPlugin({}, {})
  const cfg = {}
  await hooks.config(cfg)
  const provider = cfg.provider["chatbox-bulk"]
  assert.equal(provider.name, "Chatbox AI")
  assert.equal(provider.npm, "@ai-sdk/openai-compatible")
  assert.equal(provider.api, "https://api.chatboxai.app/gateway/openai/v1")
  assert.ok(Object.keys(provider.models).length >= 9)
  assert.equal(provider.models["chatboxai-4"].name, "ChatboxAI 4")

  const cfg2 = { provider: { "chatbox-bulk": { name: "My Chatbox", models: {} } } }
  await hooks.config(cfg2)
  assert.equal(cfg2.provider["chatbox-bulk"].name, "My Chatbox")
  assert.equal(cfg2.provider["chatbox-bulk"].npm, "@ai-sdk/openai-compatible")
})

test("loader：按 kind 发凭据，请求被规范到 /v1/chat/completions", async () => {
  const calls = []
  const doFetch = async (url, init) => {
    calls.push({ url, headers: new Headers(init.headers), body: init.body })
    return new Response(JSON.stringify({ id: "chatcmpl-1" }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const hooks = await ChatboxBulkPlugin({ client: { auth: { set: async () => {} } } }, { doFetch })
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: UUID, metadata: { kind: "license" } }))
  assert.equal(loader.baseURL, "https://api.chatboxai.app/gateway/openai/v1")
  assert.equal(loader.apiKey, UUID)

  const body = JSON.stringify({ model: "chatboxai-4", messages: [{ role: "user", content: "hi" }] })
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    headers: { authorization: "Bearer placeholder", "content-type": "application/json" },
    body,
  })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, CHAT_URL)
  assert.equal(calls[0].headers.get("authorization"), `Bearer ${UUID}`)
  assert.equal(calls[0].body, body)
})

test("loader：没有凭据时返回 {}（不伪造 baseURL）", async () => {
  const hooks = await ChatboxBulkPlugin({ client: {} }, {})
  assert.deepEqual(await hooks.auth.loader(async () => ({ type: "api", key: "" })), {})
})

test("续期写回：账号记录保持 type + key + metadata 三字段（BUG #21 契约）", async () => {
  const saved = []
  const calls = []
  let n = 0
  const doFetch = async (url, init) => {
    calls.push({ url, headers: new Headers(init.headers) })
    if (String(url).includes("/api/auth/token_refresh")) {
      return new Response(JSON.stringify({ access_token: "new-access", refresh_token: "rt-2" }), { status: 200 })
    }
    n++
    if (n === 1) {
      return new Response(JSON.stringify({ error: { code: "invalid_token", message: "token expired" } }), { status: 401 })
    }
    return new Response(JSON.stringify({ id: "chatcmpl-ok" }), { status: 200 })
  }
  const client = { auth: { set: async (payload) => saved.push(payload) } }
  const hooks = await ChatboxBulkPlugin({ client }, { doFetch })
  const auth = {
    type: "api",
    key: JWT,
    accountId: "a@example.com",
    metadata: { provider: "chatbox-bulk", kind: "access_token", email: "a@example.com", refresh_token: "rt-1" },
  }
  const loader = await hooks.auth.loader(async () => auth)
  const res = await loader.fetch(CHAT_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "chatboxai-4", messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(res.status, 200)
  assert.equal(saved.length, 1)
  const record = saved[0].body
  assert.equal(saved[0].path.id, "chatbox-bulk")
  assert.equal(record.type, "api")
  assert.equal(record.key, "new-access")
  assert.equal(record.accountId, "a@example.com", "其它字段不能丢")
  assert.equal(record.metadata.kind, "access_token")
  assert.equal(record.metadata.email, "a@example.com")
  assert.equal(record.metadata.access_token, "new-access")
  assert.equal(record.metadata.refresh_token, "rt-2")
  const chatCalls = calls.filter((c) => c.url.includes("/chat/completions"))
  assert.equal(chatCalls.at(-1).headers.get("authorization"), "Bearer new-access")
})

test("provider.models：未登录回静态表；登录后走动态目录", async () => {
  clearCatalogCache()
  const hooks = await ChatboxBulkPlugin({}, {
    doFetch: async () => new Response(JSON.stringify({ data: [{ id: "chatboxai-4" }, { id: "glm-5.3" }] }), { status: 200 }),
  })
  const staticOut = await hooks.provider.models({ models: { "chatboxai-4": { name: "Static" } } }, {})
  assert.equal(staticOut["chatboxai-4"].name, "Static")

  const live = await hooks.provider.models({ models: {} }, { auth: { type: "api", key: UUID } })
  assert.deepEqual(Object.keys(live).sort(), ["chatboxai-4", "glm-5.3"])
})
