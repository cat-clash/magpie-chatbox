import { test } from "node:test"
import assert from "node:assert/strict"

import { BASE_V1 } from "../context.mjs"
import { CODES } from "../errors.mjs"
import { buildRequest, canonicalChatURL, forward, refreshAndSave } from "../relay.mjs"

const UUID = "11111111-2222-4333-8444-555555555555"
const JWT = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.sig"
const CHAT_URL = "https://api.chatboxai.app/gateway/openai/v1/chat/completions"

const chatInit = () => ({
  method: "POST",
  headers: {
    authorization: "Bearer gateway-placeholder",
    "content-type": "application/json",
    accept: "text/event-stream",
  },
  body: JSON.stringify({ model: "chatboxai-4", messages: [{ role: "user", content: "hi" }], stream: true }),
})

test("canonicalChatURL：/chat/completions 收敛到 /v1/chat/completions，别的路径原样", () => {
  assert.equal(canonicalChatURL(CHAT_URL), CHAT_URL)
  assert.equal(
    canonicalChatURL("https://api.chatboxai.app/chat/completions"),
    "https://api.chatboxai.app/gateway/openai/v1/chat/completions",
  )
  assert.equal(
    canonicalChatURL("https://api.chatboxai.app/v1/v1/chat/completions?x=1"),
    "https://api.chatboxai.app/gateway/openai/v1/chat/completions?x=1",
  )
  assert.equal(canonicalChatURL("https://api.chatboxai.app/v1/responses"), "https://api.chatboxai.app/v1/responses")
})

test("buildRequest：按 kind 发凭据头、删掉网关的 authorization、body 原样", () => {
  const init = chatInit()
  const { url, init: out } = buildRequest(CHAT_URL, init, { key: UUID, kind: "license" })
  assert.equal(url, CHAT_URL)
  const headers = new Headers(out.headers)
  assert.equal(headers.get("authorization"), `Bearer ${UUID}`)
  assert.equal(headers.get("content-type"), "application/json")
  assert.equal(headers.get("accept"), "text/event-stream")
  assert.equal(headers.get("content-length"), null)
  assert.equal(out.body, init.body)
  assert.equal(out.method, "POST")
})

test("forward：2xx 原样交回，不读流", async () => {
  const doFetch = async () =>
    new Response("data: {\"id\":\"ok\"}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
  const res = await forward(doFetch, CHAT_URL, chatInit(), { key: UUID, kind: "license" }, {})
  assert.equal(res.status, 200)
  assert.equal(await res.text(), "data: {\"id\":\"ok\"}\n\n")
})

test("forward：401 license_key_required → 401 + x-magpie-sign-in expired + code", async () => {
  const body = JSON.stringify({ error: { code: "license_key_required", message: "License key required" } })
  const doFetch = async () => new Response(body, { status: 401, headers: { "content-type": "application/json" } })
  const res = await forward(doFetch, CHAT_URL, chatInit(), { key: JWT, kind: "access_token" }, {})
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  const parsed = await res.json()
  assert.equal(parsed.error.code, CODES.signInRequired)
  assert.equal(parsed.error.status, 401)
  assert.match(parsed.error.message, /License key required/)
})

test("forward：429 无 retry-after → 兜底 60 秒；有则保留", async () => {
  const doFetch = async () => new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429 })
  const res = await forward(doFetch, CHAT_URL, chatInit(), { key: UUID, kind: "license" }, {})
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "60")
  assert.equal((await res.json()).error.code, CODES.rateLimited)

  const doFetch2 = async () =>
    new Response("{}", { status: 429, headers: { "content-type": "application/json", "retry-after": "12" } })
  const res2 = await forward(doFetch2, CHAT_URL, chatInit(), { key: UUID, kind: "license" }, {})
  assert.equal(res2.headers.get("retry-after"), "12")
})

test("forward：402 只请求一次并直接跳过，不重试、不冷却、不摘账号", async () => {
  let calls = 0
  const body = JSON.stringify({ error: { code: "payment_required", message: "This model requires a paid license" } })
  const doFetch = async () => {
    calls++
    return new Response(body, { status: 402, headers: { "content-type": "application/json" } })
  }
  const res = await forward(doFetch, CHAT_URL, chatInit(), { key: UUID, kind: "license" }, {})
  assert.equal(calls, 1)
  assert.equal(res.status, 402)
  assert.equal(res.headers.get("retry-after"), null)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  const parsed = await res.json()
  assert.equal(parsed.error.code, CODES.upstreamError)
  assert.equal(parsed.error.status, 402)
  assert.equal(parsed.error.upstream_code, "payment_required")
})

test("forward：access_token 401 → 续期一次并重发（state 与出站头都换新）", async () => {
  const calls = []
  let n = 0
  const doFetch = async (url, init) => {
    calls.push({ url, headers: new Headers(init.headers) })
    n++
    if (n === 1) {
      return new Response(JSON.stringify({ error: { code: "invalid_token", message: "token expired" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(JSON.stringify({ id: "chatcmpl-ok" }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const state = { key: JWT, kind: "access_token", refreshToken: "rt-1", refreshed: false }
  const res = await forward(doFetch, CHAT_URL, chatInit(), state, {
    refresh: async () => ({ access_token: "new-token", refresh_token: "rt-2" }),
  })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2)
  assert.equal(state.key, "new-token")
  assert.equal(state.refreshToken, "rt-2")
  assert.equal(calls[0].headers.get("authorization"), `Bearer ${JWT}`)
  assert.equal(calls[1].headers.get("authorization"), "Bearer new-token")
})

test("forward：续期失败时保留原始 401（宿主换号），不假装成功", async () => {
  const doFetch = async () =>
    new Response(JSON.stringify({ error: { code: "invalid_token", message: "token expired" } }), { status: 401 })
  const state = { key: JWT, kind: "access_token", refreshToken: "rt-1", refreshed: false }
  const res = await forward(doFetch, CHAT_URL, chatInit(), state, { refresh: async () => null })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("forward：网络失败 → 503 + upstream_unavailable", async () => {
  const doFetch = async () => {
    throw new Error("ECONNREFUSED 127.0.0.1")
  }
  const res = await forward(doFetch, CHAT_URL, chatInit(), { key: UUID, kind: "license" }, {})
  assert.equal(res.status, 503)
  const body = await res.json()
  assert.equal(body.error.code, CODES.upstreamUnavailable)
  assert.match(body.error.message, /ECONNREFUSED/)
})

test("forward：401 但说模型不可用 → 404 + kept", async () => {
  const doFetch = async () =>
    new Response(JSON.stringify({ error: { message: "model claude-opus-5-5 is not available" } }), { status: 401 })
  const res = await forward(doFetch, CHAT_URL, chatInit(), { key: UUID, kind: "license" }, {})
  assert.equal(res.status, 404)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal((await res.json()).error.code, CODES.modelNotFound)
})

test("baseURL 常量是上游的 /v1", () => {
  assert.equal(BASE_V1, "https://api.chatboxai.app/v1")
})

test("续期单飞：同一账号并发 401 只打一次 token_refresh", async () => {
  let refreshes = 0
  const doFetch = async (url) => {
    assert.match(String(url), /\/api\/auth\/token_refresh$/)
    refreshes++
    await new Promise((resolve) => setTimeout(resolve, 10))
    return new Response(JSON.stringify({ access_token: "new-token", refresh_token: "rt-2" }), { status: 200 })
  }
  const saved = []
  const client = { auth: { set: async (payload) => saved.push(payload) } }
  const state = {
    auth: { type: "api", key: JWT, metadata: { provider: "chatbox-bulk", kind: "access_token", refresh_token: "rt-1" } },
    key: JWT,
    kind: "access_token",
    refreshToken: "rt-1",
    refreshed: false,
  }
  const refresh = refreshAndSave(client, state, { doFetch })
  const [a, b] = await Promise.all([refresh(), refresh()])
  assert.equal(refreshes, 1, "并发续期必须合并成一次")
  assert.equal(a.access_token, "new-token")
  assert.equal(b.access_token, "new-token")
  assert.equal(saved.length, 1)
  assert.equal(saved[0].body.type, "api")
  assert.equal(saved[0].body.key, "new-token")
})
