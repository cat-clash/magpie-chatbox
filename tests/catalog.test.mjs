import { test } from "node:test"
import assert from "node:assert/strict"

import { CATALOG_TTL, DEFAULT_CONTEXT, DEFAULT_OUTPUT } from "../context.mjs"
import {
  cachedCatalog,
  clearCatalogCache,
  fetchModels,
  normalizeModels,
  rememberCatalog,
  rowsOf,
} from "../catalog.mjs"
import { modelsHook } from "../models.mjs"

const fellBack = Symbol.for("magpie.fellBack")

test("rowsOf：OpenAI list / {models} / 裸数组都认", () => {
  assert.equal(rowsOf({ object: "list", data: [{ id: "a" }] }).length, 1)
  assert.equal(rowsOf({ models: [{ id: "b" }] }).length, 1)
  assert.equal(rowsOf([{ id: "c" }]).length, 1)
  assert.deepEqual(rowsOf(null), [])
})

test("normalizeModels：75 个模型全部映射，id 作键，缺 id 的不列", () => {
  const payload = {
    object: "list",
    data: Array.from({ length: 75 }, (_, i) => ({ id: `model-${i}`, name: `Model ${i}` })),
  }
  payload.data.push({ name: "no id" }, null)
  const models = normalizeModels(payload)
  assert.equal(Object.keys(models).length, 75)
  assert.equal(models["model-0"].id, "model-0")
  assert.equal(models["model-0"].name, "Model 0")
  assert.equal(models["model-0"].limit.context, DEFAULT_CONTEXT)
  assert.equal(models["model-0"].limit.output, DEFAULT_OUTPUT)
  assert.deepEqual(models["model-0"].modalities, { input: ["text"] })
})

test("normalizeModels：同 id 合并静态元数据，未知模型不猜能力", () => {
  const models = normalizeModels({
    data: [{ id: "chatboxai-4" }, { id: "brand-new-model" }, { id: "chatboxai-3.5", name: "Override Name" }],
  })
  assert.equal(models["chatboxai-4"].limit.context, 400000)
  assert.equal(models["chatboxai-4"].reasoning, true)
  assert.equal(models["chatboxai-3.5"].name, "Override Name (free)")
  assert.equal(models["chatboxai-3.5"].free, true)
  assert.equal(models["brand-new-model"].limit.context, DEFAULT_CONTEXT)
  assert.ok(!("reasoning" in models["brand-new-model"]))
  assert.ok(!("free" in models["brand-new-model"]))
})

test("normalizeModels：免费实测模型加 free 后缀，ID 与付费模型名称不变", () => {
  const models = normalizeModels({
    data: [
      { id: "chatboxai-3.5" },
      { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
      { id: "chatboxai-4" },
    ],
  })
  assert.equal(models["chatboxai-3.5"].id, "chatboxai-3.5")
  assert.equal(models["chatboxai-3.5"].name, "ChatboxAI 3.5 (free)")
  assert.equal(models["glm-5.3-flash"].id, "glm-5.3-flash")
  assert.equal(models["glm-5.3-flash"].name, "GLM 5.3 Flash (free)")
  assert.equal(models["glm-5.3-flash"].free, true)
  assert.equal(models["chatboxai-4"].name, "ChatboxAI 4")
  assert.ok(!("free" in models["chatboxai-4"]))

  // 上游以后自己加了 free 后缀时不重复追加。
  const upstream = normalizeModels({ data: [{ id: "chatboxai-3.5", name: "ChatboxAI 3.5 (free)" }] })
  assert.equal(upstream["chatboxai-3.5"].name, "ChatboxAI 3.5 (free)")
})


test("normalizeModels：显式图片能力才声明 image（不猜）", () => {
  const models = normalizeModels({
    data: [
      { id: "text-only" },
      { id: "vision", modalities: { input: ["text", "image"] } },
      { id: "claims-vision", input_modalities: ["text", "image"] },
    ],
  })
  assert.deepEqual(models["text-only"].modalities.input, ["text"])
  assert.deepEqual(models["vision"].modalities.input, ["text", "image"])
  assert.deepEqual(models["claims-vision"].modalities.input, ["text", "image"])
})

test("fetchModels：200 解析；非 200 / 空目录抛错（调用方回退静态表）", async () => {
  const ok = await fetchModels(async () => new Response(JSON.stringify({ data: [{ id: "chatboxai-4" }] }), { status: 200 }))
  assert.equal(Object.keys(ok).length, 1)

  await assert.rejects(
    () => fetchModels(async () => new Response("{}", { status: 503 })),
    /answered 503/,
  )
  await assert.rejects(
    () => fetchModels(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })),
    /was empty/,
  )
})

test("目录缓存：TTL 内复用，过期失效，可以清空", () => {
  clearCatalogCache()
  const models = normalizeModels({ data: [{ id: "chatboxai-4" }] })
  rememberCatalog(models, 1_800_000_000_000)
  assert.ok(cachedCatalog(1_800_000_000_000 + CATALOG_TTL - 1))
  assert.equal(cachedCatalog(1_800_000_000_000 + CATALOG_TTL), null)
  clearCatalogCache()
  assert.equal(cachedCatalog(), null)
})

test("models 钩子：无账号回静态表；目录失败回静态表 + fellBack；成功用动态表", async () => {
  clearCatalogCache()
  const hook = modelsHook({ doFetch: async () => new Response(JSON.stringify({ data: [{ id: "chatboxai-4" }] }), { status: 200 }) })

  const staticOut = await hook({ models: { "chatboxai-4": { name: "Static" } } }, {})
  assert.equal(staticOut["chatboxai-4"].name, "Static")

  const failing = modelsHook({
    doFetch: async () => {
      throw new Error("offline")
    },
  })
  const fallback = await failing({ models: { a: { name: "A" } } }, { auth: { type: "api", key: "x" } })
  assert.equal(fallback.a.name, "A")
  assert.equal(fallback[fellBack], true)

  clearCatalogCache()
  const live = await hook({ models: { "chatboxai-4": { name: "Static" } } }, { auth: { type: "api", key: "x" } })
  assert.equal(Object.keys(live).length, 1)
  assert.equal(live["chatboxai-4"].limit.context, 400000)
  assert.equal(live[fellBack], undefined)
})
