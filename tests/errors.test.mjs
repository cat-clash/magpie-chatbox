import { test } from "node:test"
import assert from "node:assert/strict"

import {
  CODES,
  classifyUpstream,
  errorBody,
  retryAfterOf,
  upstreamErrorResponse,
} from "../errors.mjs"

test("401 license_key_required → 401 sign_in_required + signIn expired（宿主换号）", () => {
  const cls = classifyUpstream(401, JSON.stringify({ error: { code: "license_key_required", message: "License key required" } }))
  assert.equal(cls.status, 401)
  assert.equal(cls.code, CODES.signInRequired)
  assert.equal(cls.signIn, "expired")
  assert.equal(cls.upstreamCode, "license_key_required")
  assert.match(cls.message, /License key required/)
})

test("空 body 的 401 也按登录失效（Chatbox 无凭据的标准回包）", () => {
  const cls = classifyUpstream(401, "")
  assert.equal(cls.status, 401)
  assert.equal(cls.code, CODES.sessionExpired)
  assert.equal(cls.signIn, "expired")
})

test("401 但正文说模型不可用 → 404 + kept，不误杀账号", () => {
  const cls = classifyUpstream(401, JSON.stringify({ error: { message: "The model gpt-6.2-astra is not available for this account" } }))
  assert.equal(cls.status, 404)
  assert.equal(cls.code, CODES.modelNotFound)
  assert.equal(cls.signIn, "kept")
})

test("403 email_domain_not_allowed → 403 + kept（不当登录失效）", () => {
  const cls = classifyUpstream(403, JSON.stringify({ error: { code: "email_domain_not_allowed", message: "email domain not allowed" } }))
  assert.equal(cls.status, 403)
  assert.equal(cls.code, CODES.invalidRequest)
  assert.equal(cls.signIn, "kept")
})

test("402 套餐/计费拒绝：直接透出，账号保持可用", () => {
  const cls = classifyUpstream(
    402,
    JSON.stringify({ error: { code: "payment_required", detail: "This model is not included in the current license" } }),
  )
  assert.equal(cls.status, 402)
  assert.equal(cls.code, CODES.upstreamError)
  assert.equal(cls.signIn, "kept")
  assert.equal(cls.upstreamStatus, 402)
})


test("429 → rate_limited；retry-after / x-ratelimit-reset 都能读，缺省另有兜底", () => {
  const cls = classifyUpstream(429, JSON.stringify({ error: { message: "Too many requests" } }))
  assert.equal(cls.status, 429)
  assert.equal(cls.code, CODES.rateLimited)

  const now = 1_800_000_000_000
  assert.equal(retryAfterOf(new Headers({ "retry-after": "12" }), now), 12)
  assert.equal(retryAfterOf(new Headers({ "x-ratelimit-reset": String(now + 30_000) }), now), 30)
  assert.equal(retryAfterOf(new Headers({ "x-ratelimit-reset": String(Math.floor((now + 45_000) / 1000)) }), now), 45)
  assert.equal(retryAfterOf(new Headers(), now), undefined)
})

test("400 / 404 / 408 / 500 的状态码语义", () => {
  assert.deepEqual(
    (({ status, code }) => ({ status, code }))(classifyUpstream(400, '{"error":{"message":"bad schema"}}')),
    { status: 400, code: CODES.invalidRequest },
  )
  assert.deepEqual(
    (({ status, code }) => ({ status, code }))(classifyUpstream(404, '{"error":{"message":"model not found"}}')),
    { status: 404, code: CODES.modelNotFound },
  )
  assert.deepEqual(
    (({ status, code }) => ({ status, code }))(classifyUpstream(408, "")),
    { status: 504, code: CODES.upstreamTimeout },
  )
  assert.deepEqual(
    (({ status, code }) => ({ status, code }))(classifyUpstream(500, '{"error":{"message":"upstream exploded"}}')),
    { status: 503, code: CODES.upstreamUnavailable },
  )
})

test("errorBody 保留上游原文并补稳定 code/status", () => {
  const text = JSON.stringify({ error: { message: "License key required", type: "auth_error", code: "license_key_required" } })
  const cls = classifyUpstream(401, text)
  const body = JSON.parse(errorBody(text, cls))
  assert.equal(body.error.message, "License key required")
  assert.equal(body.error.code, CODES.signInRequired)
  assert.equal(body.error.status, 401)
  assert.equal(body.error.sign_in, "expired")
})

test("upstreamErrorResponse：429 自动补 retry-after；401 带 x-magpie-sign-in", async () => {
  const res429 = upstreamErrorResponse(
    new Response("{}", { status: 429, headers: { "content-type": "application/json" } }),
    classifyUpstream(429, "{}"),
    { text: "{}" },
  )
  assert.equal(res429.status, 429)
  assert.equal(res429.headers.get("retry-after"), "60")
  assert.ok(Number(res429.headers.get("x-ratelimit-reset")) > Date.now())

  const res401 = upstreamErrorResponse(
    new Response("{}", { status: 401 }),
    classifyUpstream(401, JSON.stringify({ error: { code: "license_key_required" } })),
    { text: JSON.stringify({ error: { code: "license_key_required" } }) },
  )
  assert.equal(res401.status, 401)
  assert.equal(res401.headers.get("x-magpie-sign-in"), "expired")
  const body = await res401.json()
  assert.equal(body.error.code, CODES.signInRequired)
})

test("450 license_upgrade_required：模型需升级，不摘号", () => {
  const cls = classifyUpstream(
    450,
    JSON.stringify({
      error: {
        code: "license_upgrade_required",
        detail: "Your license (Chatbox-AI 3.5 plan) does not support the chatboxai-4 model.",
        status: 450,
      },
    }),
  )
  assert.equal(cls.code, "license_upgrade_required")
  assert.equal(cls.status, 403)
  assert.equal(cls.signIn, "kept")
  assert.equal(cls.upstreamStatus, 450)
})
