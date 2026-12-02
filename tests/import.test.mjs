import { test } from "node:test"
import assert from "node:assert/strict"

import { ChatboxBulkPlugin } from "../index.mjs"
import { entryFromKey, importEntries, parseAccountInput, parseAccounts } from "../import.mjs"
import {
  KIND_ACCESS,
  KIND_LICENSE,
  accountIdFor,
  authHeaders,
  effectiveKind,
  inferKind,
} from "../credentials.mjs"

const UUID = "11111111-2222-4333-8444-555555555555"
const UUID2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
const JWT = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0LTEifQ.sig"
const JWT2 = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0LTIifQ.sig"

// magpie host.js 的 keptAs() 逐字副本：顶层 key/refresh/access 才认。
const keptAs = (r) => {
  if ("refresh" in r || "key" in r) return r
  if (typeof r.access === "string" && r.access) return { ...r, refresh: "" }
  return null
}

test("凭据形状：UUID→license，JWT→access_token，显式 metadata.kind 优先", () => {
  assert.equal(inferKind(UUID), KIND_LICENSE)
  assert.equal(inferKind(JWT), KIND_ACCESS)
  assert.equal(inferKind("opaque-token"), KIND_ACCESS)
  assert.equal(effectiveKind({ key: UUID, metadata: { kind: "access_token" } }), KIND_ACCESS)
  assert.equal(effectiveKind({ key: JWT, metadata: { kind: "license" } }), KIND_LICENSE)
  assert.equal(effectiveKind({ key: UUID, metadata: { kind: "auto" } }), KIND_LICENSE)
})

test("凭据头：两种 kind 目前都是 Authorization: Bearer", () => {
  assert.deepEqual(authHeaders(KIND_LICENSE, UUID), { authorization: `Bearer ${UUID}` })
  assert.deepEqual(authHeaders(KIND_ACCESS, JWT), { authorization: `Bearer ${JWT}` })
  assert.deepEqual(authHeaders(KIND_LICENSE, ""), {})
})

test("账号名：邮箱优先，无邮箱退回 cb-末6位", () => {
  assert.equal(accountIdFor({ email: "a@example.com", key: UUID }), "a@example.com")
  assert.equal(accountIdFor({ key: UUID }), "cb-555555")
  assert.equal(accountIdFor({ key: "" }), "")
})

test("cb_ledger.jsonl：每行一个账号，license 优先作主凭据", () => {
  const ledger = [
    JSON.stringify({
      email: "a@example.com",
      access_token: JWT,
      refresh_token: "rt-1",
      license: UUID,
      source: "registrar",
    }),
    JSON.stringify({ email: "b@example.com", access_token: JWT2 }),
    "# 注释行",
    "",
  ].join("\n")
  const { entries, failures } = parseAccountInput(ledger)
  assert.equal(failures.length, 0)
  assert.equal(entries.length, 2)

  assert.equal(entries[0].key, UUID)
  assert.equal(entries[0].kind, KIND_LICENSE)
  assert.equal(entries[0].email, "a@example.com")
  assert.equal(entries[0].accessToken, JWT)
  assert.equal(entries[0].refreshToken, "rt-1")
  assert.equal(entries[0].extra.source, "registrar")

  assert.equal(entries[1].key, JWT2)
  assert.equal(entries[1].kind, KIND_ACCESS)
  assert.equal(entries[1].email, "b@example.com")
})

test("JSON 数组 / {accounts:[…]} / registrar {keys:[…]} 都能导入", () => {
  const arr = parseAccounts(JSON.stringify([{ email: "x@example.com", access_token: JWT }]))
  assert.equal(arr.length, 1)
  assert.equal(arr[0].kind, KIND_ACCESS)

  const wrapped = parseAccounts(JSON.stringify({ accounts: [{ email: "y@example.com", license: UUID }] }))
  assert.equal(wrapped.length, 1)
  assert.equal(wrapped[0].kind, KIND_LICENSE)

  const registrar = parseAccounts(JSON.stringify({ keys: [{ key: UUID, email: "z@example.com" }] }))
  assert.equal(registrar.length, 1)
  assert.equal(registrar[0].kind, KIND_LICENSE)
})

test("带 UTF-8 BOM 的账本也能解析（PowerShell 5.1 常见）", () => {
  const text = "\uFEFF" + JSON.stringify({ email: "bom@example.com", access_token: JWT })
  const entries = parseAccounts(text)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].email, "bom@example.com")
})

test("单 key 手工导入：裸 UUID / access: 前缀 / JWT / email|access|refresh|license", () => {
  assert.equal(entryFromKey(UUID).kind, KIND_LICENSE)
  assert.equal(entryFromKey(`access:${JWT}`).kind, KIND_ACCESS)
  assert.equal(entryFromKey(`license:${UUID}`).kind, KIND_LICENSE)
  assert.equal(entryFromKey(JWT).kind, KIND_ACCESS)

  const entries = parseAccounts(`email=a@example.com;access_token=${JWT};refresh_token=rt-a`)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].email, "a@example.com")
  assert.equal(entries[0].key, JWT)

  const pipe = parseAccounts(`c@example.com|${JWT}|rt-c|${UUID}`)
  assert.equal(pipe[0].email, "c@example.com")
  assert.equal(pipe[0].key, UUID)
  assert.equal(pipe[0].accessToken, JWT)
  assert.equal(pipe[0].refreshToken, "rt-c")
})

test("去重：同邮箱的 access 版本被 license 版本替换", () => {
  const entries = parseAccounts([
    JSON.stringify({ email: "dup@example.com", access_token: JWT }),
    JSON.stringify({ email: "dup@example.com", license: UUID, access_token: JWT2 }),
  ].join("\n"))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].kind, KIND_LICENSE)
  assert.equal(entries[0].key, UUID)
  assert.equal(entries[0].accessToken, JWT2)
})

test("去重：同一凭据后补的邮箱会补上（裸 key 先出现也一样）", () => {
  const entries = parseAccounts([UUID, JSON.stringify({ email: "later@example.com", license: UUID })].join("\n"))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].email, "later@example.com")
})

test("importEntries：成功项顶层 key + accountId + metadata（三字段由宿主补 type）", () => {
  const results = importEntries(
    parseAccounts([
      JSON.stringify({ email: "a@example.com", access_token: JWT, refresh_token: "rt-1", license: UUID, source: "registrar" }),
      JSON.stringify({ email: "b@example.com", access_token: JWT2 }),
    ].join("\n")),
  )
  assert.equal(results.length, 2)

  const first = results[0]
  assert.equal(first.type, "success")
  assert.equal(first.key, UUID)
  assert.equal(first.provider, "chatbox-bulk")
  assert.equal(first.accountId, "a@example.com")
  assert.equal(first.metadata.kind, KIND_LICENSE)
  assert.equal(first.metadata.email, "a@example.com")
  assert.equal(first.metadata.access_token, JWT)
  assert.equal(first.metadata.refresh_token, "rt-1")
  assert.equal(first.metadata.source, "registrar")
  assert.ok(!("auth" in first), "不能是嵌套 auth 对象（BUG #3）")
  assert.ok(keptAs(first), "magpie keptAs() 必须接受")

  const second = results[1]
  assert.equal(second.key, JWT2)
  assert.equal(second.metadata.kind, KIND_ACCESS)
  assert.ok(!("access_token" in second.metadata), "access token 作主凭据时不重复写进 metadata")
  assert.ok(keptAs(second), "access-only 也必须能被 keptAs() 接受")
})

test("auth.import 钩子：顶层 key 契约 + 100 条截断 + 坏行报 failed", async () => {
  const hooks = await ChatboxBulkPlugin({ client: { auth: { set: async () => {} } } }, {})
  const ledger = [
    JSON.stringify({ email: "a@example.com", access_token: JWT, refresh_token: "rt-1", license: UUID }),
    "this line is garbage",
    "another garbage",
  ].join("\n")
  const out = await hooks.auth.import([ledger])
  assert.equal(out.length, 3)
  assert.equal(out[0].type, "success")
  assert.equal(out[0].key, UUID)
  assert.ok(keptAs(out[0]))
  assert.equal(out[1].type, "failed")
  assert.match(out[1].error, /^line 2:/)
  assert.equal(out[2].type, "failed")

  const many = Array.from(
    { length: 150 },
    (_, i) => `license:${String(i).padStart(8, "0")}-1111-4111-8111-222222222222`,
  ).join("\n")
  const bulk = await hooks.auth.import([many])
  assert.equal(bulk.length, 100, "宿主上限 100")
})

test("手工登录 authorize 只决定 kind，key 由宿主保存", async () => {
  const hooks = await ChatboxBulkPlugin({}, {})
  // 浏览器登录现在排第一，不能再用下标取；按 label 找"粘贴 license / access token"那条
  const method = hooks.auth.methods.find((m) => /license \/ access token/i.test(m.label ?? ""))
  assert.equal(method.type, "api")
  assert.ok(Array.isArray(method.prompts) && method.prompts.length > 0)
  const auto = await method.authorize({ kind: "auto" })
  assert.equal(auto.type, "success")
  assert.equal(auto.metadata.kind, "auto")
  const license = await method.authorize({ kind: "license" })
  assert.equal(license.metadata.kind, KIND_LICENSE)
  const access = await method.authorize({ kind: "access_token" })
  assert.equal(access.metadata.kind, KIND_ACCESS)
})
