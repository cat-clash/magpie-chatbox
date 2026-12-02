import { test } from "node:test"
import assert from "node:assert/strict"

import {
  LICENSE_DETAIL_PATH,
  LICENSE_LIST_PATH,
  detailHeaders,
  discoverLicenseKey,
  readUsage,
  unknownUsage,
  usageFromDetail,
  usageHook,
} from "../usage.mjs"

const jsonRes = (obj, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => obj,
  text: async () => JSON.stringify(obj),
})

const textRes = (body, status) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => JSON.parse(body),
  text: async () => body,
})

// ---------------------------------------------------------------- 解析
test("usageFromDetail：统一点数有 usage+limit → 可路由窗口", () => {
  const r = usageFromDetail({
    data: {
      plan: "pro",
      status: "active",
      unified_token_usage: 300,
      unified_token_limit: 1200,
      remaining_quota_unified: 900,
      token_next_refresh_time: "2026-12-31T00:00:00Z",
    },
  })
  assert.equal(r.plan, "pro")
  assert.equal(r.status, "active")
  const w = r.windows.find((x) => x.name === "统一点数")
  assert.equal(w.used, 25)
  assert.equal(w.amount, 300)
  assert.equal(w.limit, 1200)
  assert.equal(w.resetsAt, "2026-12-31T00:00:00.000Z")
})

test("usageFromDetail：只有 remaining 的窗口是 text-only（aside，不路由）", () => {
  const r = usageFromDetail({
    data: { remaining_quota_35: 12345, remaining_quota_4: 678 },
  })
  const w35 = r.windows.find((x) => x.name === "Chatbox 3.5")
  const w4 = r.windows.find((x) => x.name === "Chatbox 4")
  assert.equal(w35.aside, true)
  assert.equal(w4.aside, true)
  assert.match(w35.display, /12,345/)
  assert.equal(w35.used, undefined)
})

test("usageFromDetail：图像额度按 used/total 出比例；detail 明细摊平", () => {
  const r = usageFromDetail({
    data: {
      image_used_count: 30,
      image_total_quota: 200,
      expansion_pack_limit: 500,
      expansion_pack_usage: 100,
      unified_token_usage_details: [
        { type: "reward", token_usage: 10, token_limit: 40, expires_at: "2026-12-05T00:00:00Z" },
        { type: "broken" },
      ],
    },
  })
  const img = r.windows.find((x) => x.name === "图像额度")
  assert.equal(img.used, 15)
  const pack = r.windows.find((x) => x.name === "扩容包")
  assert.equal(pack.used, 20)
  const reward = r.windows.find((x) => x.name === "reward")
  assert.equal(reward.used, 25)
  assert.equal(reward.resetsAt, "2026-12-05T00:00:00.000Z")
})

test("usageFromDetail：空/无关 payload → null", () => {
  assert.equal(usageFromDetail(null), null)
  assert.equal(usageFromDetail({}), null)
  assert.equal(usageFromDetail({ data: { unrelated: 1 } }), null)
})

// ---------------------------------------------------------------- 鉴权头
test("detailHeaders：裸 Authorization（不是 Bearer）——逆向关键差异", () => {
  const h = detailHeaders("11111111-2222-4333-8444-555555555555")
  const hdr = h.authorization ?? h.Authorization
  assert.equal(hdr, "11111111-2222-4333-8444-555555555555")
  assert.equal(String(hdr).startsWith("Bearer"), false)
  assert.equal(h.accept, "application/json")
})

// ---------------------------------------------------------------- license 发现
test("discoverLicenseKey：list_by_user 里挑第一个带 key 的条目", async () => {
  const calls = []
  const doFetch = async (url, init) => {
    calls.push({ url, headers: init?.headers })
    return jsonRes({ data: [{ key: "lic-abc" }, { key: "lic-def" }] })
  }
  const key = await discoverLicenseKey(doFetch, { accessToken: "jwt-token" })
  assert.equal(key, "lic-abc")
  assert.match(calls[0].url, new RegExp(`${LICENSE_LIST_PATH}$`))
  assert.equal((calls[0].headers.authorization || calls[0].headers.Authorization), "Bearer jwt-token")
})

test("discoverLicenseKey：空列表 / 401 / 网络错误 → undefined", async () => {
  assert.equal(await discoverLicenseKey(async () => jsonRes({ data: [] }), { accessToken: "t" }), undefined)
  assert.equal(await discoverLicenseKey(async () => textRes("{}", 401), { accessToken: "t" }), undefined)
  assert.equal(await discoverLicenseKey(async () => { throw new Error("boom") }, { accessToken: "t" }), undefined)
  assert.equal(await discoverLicenseKey(async () => jsonRes({}), { accessToken: "" }), undefined)
})

// ---------------------------------------------------------------- readUsage
test("readUsage：license 直接查 detail → 返回解析结果", async () => {
  const seen = []
  const doFetch = async (url, init) => {
    seen.push({ url, auth: init?.headers?.Authorization })
    return jsonRes({ data: { plan: "free", unified_token_usage: 1, unified_token_limit: 10 } })
  }
  const r = await readUsage(doFetch, { key: "lic-1", kind: "license" })
  assert.equal(seen.length, 1)
  assert.match(seen[0].url, new RegExp(`${LICENSE_DETAIL_PATH}$`))
  assert.equal(seen[0].auth, "lic-1") // 裸值（不带 Bearer）
  assert.equal(r.plan, "free")
})

test("readUsage：access_token 无 license → 先 list_by_user 再 detail", async () => {
  const urls = []
  const doFetch = async (url) => {
    urls.push(url)
    if (url.endsWith(LICENSE_LIST_PATH)) return jsonRes({ data: [{ key: "lic-9" }] })
    return jsonRes({ data: { plan: "lite", remaining_quota_35: 5 } })
  }
  const r = await readUsage(doFetch, { key: "jwt", kind: "access_token", accessToken: "jwt" })
  assert.equal(urls.length, 2)
  assert.match(urls[0], new RegExp(`${LICENSE_LIST_PATH}$`))
  assert.match(urls[1], new RegExp(`${LICENSE_DETAIL_PATH}$`))
  assert.equal(r.plan, "lite")
})

test("readUsage：没有任何 license → 未知（说明需手机号领取）", async () => {
  const doFetch = async (url) => {
    if (url.endsWith(LICENSE_LIST_PATH)) return jsonRes({ data: [] })
    throw new Error("should not be called")
  }
  const r = await readUsage(doFetch, { key: "jwt", kind: "access_token", accessToken: "jwt" })
  assert.equal(r.windows.length, 1)
  assert.equal(r.windows[0].aside, true)
  assert.match(r.windows[0].display, /未知/)
  assert.match(r.windows[0].display, /license/)
})

test("readUsage：license_not_found / HTTP 5xx / 坏 JSON 全部优雅降级", async () => {
  const notFound = await readUsage(
    async () => textRes(JSON.stringify({ error: { code: "license_not_found" } }), 401),
    { key: "lic-x", kind: "license" },
  )
  assert.match(notFound.windows[0].display, /不存在|失效/)

  const server = await readUsage(async () => textRes("oops", 502), { key: "lic-x", kind: "license" })
  assert.match(server.windows[0].display, /HTTP 502/)

  const badJson = await readUsage(
    async () => ({ ok: true, status: 200, json: async () => { throw new Error("bad") }, text: async () => "" }),
    { key: "lic-x", kind: "license" },
  )
  assert.equal(badJson.windows[0].aside, true)
})

test("readUsage：无凭据 → 未知", async () => {
  const r = await readUsage(async () => { throw new Error("no") }, {})
  assert.match(r.windows[0].display, /未知/)
})

// ---------------------------------------------------------------- hook
test("usageHook：从 auth 取 license key，走真实端点", async () => {
  const urls = []
  const doFetch = async (url) => {
    urls.push(url)
    return jsonRes({ data: { plan: "pro", unified_token_usage: 2, unified_token_limit: 8 } })
  }
  const hook = usageHook({}, { doFetch })
  const r = await hook(async () => ({ key: "lic-hook", metadata: { kind: "license" } }))
  assert.match(urls[0], new RegExp(`${LICENSE_DETAIL_PATH}$`))
  assert.equal(r.plan, "pro")
})

test("unknownUsage：text-only 窗口，只写 display，不参与路由", () => {
  const report = unknownUsage()
  assert.equal(report.windows.length, 1)
  assert.equal(report.windows[0].aside, true)
  assert.equal(report.windows[0].used, undefined)
  assert.match(report.windows[0].display, /未知/)
})
