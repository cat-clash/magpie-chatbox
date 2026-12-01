import { test } from "node:test"
import assert from "node:assert/strict"

import { readUsage, unknownUsage, usageFromPayload, usageHook } from "../usage.mjs"

test("usageFromPayload：used/limit、quota、remaining、windows 四种形状", () => {
  const simple = usageFromPayload({ plan: "Plus", used: 3, limit: 10 })
  assert.equal(simple.plan, "Plus")
  assert.equal(simple.windows.length, 1)
  assert.equal(simple.windows[0].used, 30)
  assert.equal(simple.windows[0].amount, 3)
  assert.equal(simple.windows[0].limit, 10)

  const quota = usageFromPayload({ user: "a@example.com", quota: { used: 5, total: 20 } })
  assert.equal(quota.user, "a@example.com")
  assert.equal(quota.windows[0].used, 25)

  const remaining = usageFromPayload({ remaining: 8, total: 10 })
  assert.equal(remaining.windows[0].used, 20)

  const windows = usageFromPayload({ windows: [{ name: "daily", used: 1, limit: 4 }] })
  assert.equal(windows.windows[0].name, "daily")
  assert.equal(windows.windows[0].used, 25)

  assert.equal(usageFromPayload({}), null)
  assert.equal(usageFromPayload(null), null)
})

test("usageFromPayload：重置时间转 ISO（秒 / 毫秒 / ISO 字符串）", () => {
  const sec = usageFromPayload({ used: 1, limit: 2, reset_at: 1_800_000_000 })
  assert.equal(sec.windows[0].resetsAt, new Date(1_800_000_000_000).toISOString())
  const ms = usageFromPayload({ used: 1, limit: 2, resets_at: 1_800_000_000_000 })
  assert.equal(ms.windows[0].resetsAt, new Date(1_800_000_000_000).toISOString())
  const iso = usageFromPayload({ used: 1, limit: 2, resetsAt: "2026-12-02T00:00:00Z" })
  assert.equal(iso.windows[0].resetsAt, "2026-12-02T00:00:00.000Z")
})

test("unknownUsage：text-only 窗口，只写 display，不参与路由", () => {
  const report = unknownUsage()
  assert.equal(report.windows.length, 1)
  assert.match(report.windows[0].display, /未知/)
  assert.equal(report.windows[0].used, undefined)
  assert.equal(report.windows[0].aside, true)
})

test("readUsage：所有端点 404 → 优雅返回未知，不抛错", async () => {
  const calls = []
  const report = await readUsage(
    async (url) => {
      calls.push(url)
      return new Response("not found", { status: 404 })
    },
    { key: "k", kind: "license", endpoints: ["/api/usage", "/v1/usage"] },
  )
  assert.equal(calls.length, 2)
  assert.match(report.windows[0].display, /未知/)
})

test("readUsage：200 且能解析 → 正常窗口", async () => {
  const report = await readUsage(
    async (url) => {
      assert.match(url, /\/api\/usage$/)
      return new Response(JSON.stringify({ plan: "Pro", used: 2, limit: 8 }), { status: 200 })
    },
    { key: "k", kind: "license", base: "https://api.chatboxai.app", endpoints: ["/api/usage"] },
  )
  assert.equal(report.plan, "Pro")
  assert.equal(report.windows[0].used, 25)
})

test("readUsage：网络错误 / 非 JSON 也优雅降级", async () => {
  const report = await readUsage(
    async () => {
      throw new Error("timeout")
    },
    { key: "k", kind: "access_token", endpoints: ["/api/usage"] },
  )
  assert.match(report.windows[0].display, /未知/)

  const report2 = await readUsage(async () => new Response("<html>", { status: 200 }), {
    key: "k",
    kind: "access_token",
    endpoints: ["/api/usage"],
  })
  assert.match(report2.windows[0].display, /未知/)
})

test("usage 钩子：没有凭据 → 未知；有凭据 → 读上游", async () => {
  const hook = usageHook(null, {
    doFetch: async () => new Response(JSON.stringify({ used: 1, limit: 4 }), { status: 200 }),
    usageEndpoints: ["/api/usage"],
  })
  const none = await hook(async () => ({ type: "api", key: "" }))
  assert.match(none.windows[0].display, /未知/)

  const report = await hook(async () => ({ type: "api", key: "k", metadata: { kind: "license" } }))
  assert.equal(report.windows[0].used, 25)
})
