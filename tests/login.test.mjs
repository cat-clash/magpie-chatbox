import { test, mock } from "node:test"
import assert from "node:assert/strict"

import {
  sendEmailCode,
  loginWithEmailCode,
  discoverLicense,
  licenseDetailValid,
  loginByEmail,
} from "../login.mjs"
import { ChatboxBulkPlugin } from "../index.mjs"

const okJson = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

function mockApi(handler) {
  mock.method(globalThis, "fetch", async (url, init) => handler(String(url), init))
}

test.afterEach(() => mock.restoreAll())

test("sendEmailCode：POST 邮箱发码端点", async () => {
  const seen = []
  mockApi((url, init) => {
    seen.push({ url, body: JSON.parse(init.body ?? "{}") })
    return okJson({ data: { result: "sent" } })
  })
  await sendEmailCode("a@example.com")
  assert.match(seen[0].url, /\/api\/auth\/send_email_login_code$/)
  assert.equal(seen[0].body.email, "a@example.com")
})

test("sendEmailCode：空邮箱抛错", async () => {
  await assert.rejects(() => sendEmailCode("  "), /邮箱不能为空/)
})

test("loginWithEmailCode：换 token；错码抛 400 信息", async () => {
  mockApi((url) =>
    url.includes("login_or_signup_with_email_code")
      ? okJson({ data: { access_token: "jwt-a", refresh_token: "rt-b" } })
      : okJson({}),
  )
  const t = await loginWithEmailCode("a@example.com", "123456")
  assert.equal(t.access_token, "jwt-a")
  assert.equal(t.refresh_token, "rt-b")

  mock.restoreAll()
  mockApi(() =>
    okJson({ error: { code: "invalid_verification_code", detail: "bad code" } }, 400),
  )
  await assert.rejects(() => loginWithEmailCode("a@example.com", "000000"), /invalid_verification_code/)
})

test("discoverLicense：list_by_user 挑第一个 key；空列表返回 undefined", async () => {
  mockApi((url) => {
    assert.match(url, /\/api\/license\/list_by_user$/)
    assert.match(String(url), /list_by_user/)
    return okJson({ data: [{ key: "lic-1" }, { key: "lic-2" }] })
  })
  assert.equal(await discoverLicense("jwt"), "lic-1")

  mock.restoreAll()
  mockApi(() => okJson({ data: [] }))
  assert.equal(await discoverLicense("jwt"), undefined)

  mock.restoreAll()
  mockApi(() => okJson({ error: { code: "x" } }, 401))
  assert.equal(await discoverLicense("jwt"), undefined)
})

test("licenseDetailValid：detail 用裸 Authorization；无效 key 返回 false", async () => {
  mockApi((url, init) => {
    assert.match(url, /\/api\/license\/detail\/realtime$/)
    const h = init.headers ?? {}
    const auth = typeof h.get === "function" ? h.get("authorization") : (h.authorization ?? h.Authorization)
    assert.equal(auth, "lic-ok") // 裸值，不是 Bearer
    return okJson({ data: { status: "active", plan: "free" } })
  })
  assert.equal(await licenseDetailValid("lic-ok"), true)

  mock.restoreAll()
  mockApi(() => okJson({ error: { code: "license_not_found" } }, 401))
  assert.equal(await licenseDetailValid("nope"), false)
})

test("loginByEmail：登录 → 发现 license → 顶层 key=license，metadata 三字段齐全", async () => {
  mockApi((url, init) => {
    if (url.includes("send_email_login_code")) return okJson({ data: { result: "sent" } })
    if (url.includes("login_or_signup_with_email_code"))
      return okJson({ data: { access_token: "jwt", refresh_token: "rt" } })
    if (url.includes("list_by_user")) return okJson({ data: [{ key: "lic-9" }] })
    return okJson({})
  })
  const entry = await loginByEmail("a@example.com", "654321")
  assert.equal(entry.type, "success")
  assert.equal(entry.key, "lic-9") // license 优先
  assert.equal(entry.access, "jwt")
  assert.equal(entry.refresh, "rt")
  assert.equal(entry.accountId, "a@example.com")
  assert.equal(entry.metadata.kind, "license")
  assert.equal(entry.metadata.email, "a@example.com")
  assert.equal(entry.metadata.access_token, "jwt")
  assert.equal(entry.metadata.refresh_token, "rt")
  assert.equal(entry.metadata.license, "lic-9")
})

test("loginByEmail：账号没有 license → key=access_token，kind=access_token", async () => {
  mockApi((url) => {
    if (url.includes("login_or_signup_with_email_code"))
      return okJson({ data: { access_token: "jwt", refresh_token: "rt" } })
    if (url.includes("list_by_user")) return okJson({ data: [] })
    return okJson({})
  })
  const entry = await loginByEmail("b@example.com", "111111")
  assert.equal(entry.key, "jwt")
  assert.equal(entry.metadata.kind, "access_token")
})

test("插件入口：四种登录方式都存在且形状正确", async () => {
  // 邮箱验证码方式 authorize 会真的发码，这里必须 mock fetch
  mockApi((url) => okJson({ data: { result: "sent" } }))

  const hooks = await ChatboxBulkPlugin({}, {})
  const methods = hooks.auth.methods
  assert.equal(methods.length, 4)
  const labels = methods.map((m) => m.label)
  assert.ok(labels.some((l) => /license \/ access token/i.test(l)))
  assert.ok(labels.some((l) => l.includes("邮箱验证码登录")))
  assert.ok(labels.some((l) => l.includes("浏览器登录")))

  const emailMethod = methods.find((m) => m.label.includes("邮箱验证码登录"))
  assert.ok(Array.isArray(emailMethod.prompts))
  const email = "someone@example.com"
  const out = await emailMethod.authorize({ email })
  assert.equal(out.method, "code")
  assert.equal(out.opened, false)
  assert.equal(typeof out.callback, "function")

  // 自控浏览器那条：opened=true（插件自己开窗口），method=auto，callback 里等登录
  const browserMethod = methods.find((m) => /浏览器登录（自动识别）/.test(m.label))
  assert.ok(browserMethod, "应有「浏览器登录（自动识别）」方式")
  const bout = await browserMethod.authorize()
  assert.equal(bout.opened, true)
  assert.equal(bout.method, "auto")
  assert.equal(typeof bout.callback, "function")

  // 旧的「粘贴 License Key」方式仍在
  const pasteMethod = methods.find((m) => /粘贴 License Key/.test(m.label))
  assert.ok(pasteMethod, "应保留粘贴 License Key 方式")
  const pout = await pasteMethod.authorize()
  assert.equal(pout.url, "https://chatboxai.app/zh/login")
  assert.equal(pout.opened, false)
  assert.equal(pout.method, "code")
})
