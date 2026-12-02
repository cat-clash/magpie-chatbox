// tests/login-browser.test.mjs — 自控浏览器登录（CDP 全假，不弹真窗口、不联网）
//
// 覆盖：
//   · authorize() 返回 opened:true / method:"auto"（宿主不再重复开页面）
//   · 注入脚本真的能抓到 login_or_signup_with_email_code 的响应（用假 window 跑一遍）
//   · 存储扫描（实测键名 x-chatbox-access-token）+ 解析优先级
//   · tokens 有 license → key=license；没 license → key=access_token
//   · 无头探测失败 → 回退有头；CDP 起不来 → 优雅报错；超时 → 超时错误

import { test } from "node:test"
import assert from "node:assert/strict"

import {
  CAPTURE_GLOBAL,
  LOGIN_PAGE,
  authCaptureScript,
  browserCandidatePaths,
  entryFromAuth,
  findBrowser,
  launchArguments,
  loginProfilePath,
  parseAuthState,
  parseDevToolsActivePort,
  pickLoginTarget,
  readAuthStateScript,
  runBrowserLogin,
} from "../browser-login.mjs"
import { BROWSER_LOGIN_LABEL, browserLoginMethod } from "../browser-method.mjs"
import { ChatboxBulkPlugin } from "../index.mjs"

// ── 假页面：把注入脚本放进一个假 window 里跑 ─────────────────────────────

function storageStub(entries) {
  const keys = Object.keys(entries)
  return {
    get length() {
      return keys.length
    },
    key(index) {
      return keys[index] ?? null
    },
    getItem(key) {
      return Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : null
    },
  }
}

function runInFakePage(script, pageWindow) {
  // 注入脚本是 `(() => {...})()`，只用 window / document 两个全局。
  const documentStub = { cookie: pageWindow.cookie ?? "" }
  const factory = new Function("window", "document", `return ${script}`)
  return factory(pageWindow, documentStub)
}

function fakeLoginResponse(accessToken, refreshToken) {
  return {
    clone() {
      return {
        json: async () => ({ data: { access_token: accessToken, refresh_token: refreshToken } }),
      }
    },
  }
}

// ── 假 CDP / 假浏览器 ───────────────────────────────────────────────────

function fakeEnvironment({ pageStates = [], failConnect = false, timeoutOnConnect = false } = {}) {
  const events = { spawned: [], killed: 0, navigated: [], injected: [], closed: 0 }
  const stateQueue = [...pageStates]
  let lastState = null

  const cdpClient = {
    async call(method, params = {}) {
      if (method === "Runtime.evaluate") {
        const next = stateQueue.length > 1 ? stateQueue.shift() : stateQueue[0]
        if (next instanceof Error) throw next
        lastState = next ?? { result: { value: null } }
        return lastState
      }
      if (method === "Page.navigate") {
        events.navigated.push(params.url)
        return {}
      }
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        events.injected.push(params.source)
        return {}
      }
      return {}
    },
    close() {
      events.closed += 1
    },
  }

  const deps = {
    env: { ProgramFiles: "C:\\Program Files" },
    platformName: "win32",
    homeDirectory: "C:\\Users\\user",
    baseDirectory: "D:\\plugin",
    now: () => clock.value,
    sleep: async (milliseconds) => {
      clock.value += Number(milliseconds) || 0
    },
    fileExists: (candidatePath) => candidatePath === "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    ensureDirectory() {},
    removeProfile() {
      events.profileRemoved = true
    },
    removeFile() {},
    readPortFile: () => "51234\n/devtools/browser/fake",
    spawnBrowser: async (executable, args) => {
      events.spawned.push({ executable, args })
      return {
        pid: 4242,
        on() {},
      }
    },
    killTree() {
      events.killed += 1
    },
    connectCdp: async () => {
      if (timeoutOnConnect) throw new Error("CDP 连接超时：浏览器没响应调试端口")
      if (failConnect) throw new Error("CDP 连接失败：浏览器调试端口拒绝连接")
      return cdpClient
    },
    listTargets: async () => [
      { id: "T1", type: "page", url: "about:blank", webSocketDebuggerUrl: "ws://127.0.0.1:51234/devtools/page/T1" },
    ],
    verifyAccessToken: async (token) => token === "verified-token-0001",
    discoverLicense: async () => undefined,
    onProgress: null,
  }

  const clock = { value: 1_000_000 }
  return { deps, events, clock }
}

const capturedState = (overrides = {}) => ({
  result: {
    value: {
      location: LOGIN_PAGE,
      capture: { email: "user@example.com", access_token: "captured-access-0001", refresh_token: "captured-refresh-0002", source: "fetch" },
      storage: [],
      cookie: "",
      ...overrides,
    },
  },
})

const emptyState = { result: { value: { location: LOGIN_PAGE, capture: null, storage: [], cookie: "" } } }

// ── 纯函数：浏览器定位与启动参数 ─────────────────────────────────────────

test("browserCandidatePaths：Windows 给出 LOCALAPPDATA / Program Files 三种 chrome.exe", () => {
  const paths = browserCandidatePaths({
    platformName: "win32",
    env: { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" },
    homeDirectory: "C:\\Users\\u",
  })
  assert.ok(paths.includes("C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe"))
  assert.ok(paths.includes("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"))
  assert.ok(paths.includes("C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"))
  assert.ok(paths.some((candidate) => candidate.endsWith("msedge.exe")))
})

test("findBrowser：CHATBOX_BROWSER_EXE 显式指定优先；都没装返回空串", () => {
  const found = findBrowser({
    env: { CHATBOX_BROWSER_EXE: "D:\\chrome\\chrome.exe" },
    platformName: "win32",
    fileExists: (candidate) => candidate === "D:\\chrome\\chrome.exe",
  })
  assert.equal(found, "D:\\chrome\\chrome.exe")

  assert.equal(findBrowser({ env: {}, platformName: "win32", fileExists: () => false }), "")
})

test("launchArguments：远程调试端口 0 + 独立 profile；无头优先 / 有头不带 headless", () => {
  const headless = launchArguments({ profile: "D:\\plugin\\.login-profile", headless: true })
  assert.ok(headless.includes("--remote-debugging-port=0"))
  assert.ok(headless.includes("--user-data-dir=D:\\plugin\\.login-profile"))
  assert.ok(headless.includes("--headless=new"))
  assert.ok(headless.includes("--disable-blink-features=AutomationControlled"))
  assert.equal(headless[headless.length - 2], "--new-window")
  assert.equal(headless[headless.length - 1], LOGIN_PAGE)

  const headed = launchArguments({ profile: "D:\\plugin\\.login-profile", headless: false })
  assert.ok(!headed.some((argument) => argument.startsWith("--headless")))
})

test("loginProfilePath：默认 <插件目录>/.login-profile；CHATBOX_LOGIN_PROFILE=fresh 另起一个", () => {
  assert.equal(loginProfilePath({ baseDirectory: "D:\\plugin", env: {} }), "D:\\plugin\\.login-profile")
  const fresh = loginProfilePath({ baseDirectory: "D:\\plugin", env: { CHATBOX_LOGIN_PROFILE: "fresh" }, now: () => 7 })
  assert.equal(fresh, "D:\\plugin\\.login-profile\\fresh-7")
  assert.equal(
    loginProfilePath({ baseDirectory: "D:\\plugin", env: { CHATBOX_LOGIN_PROFILE: "E:\\profiles\\cb" } }),
    "E:\\profiles\\cb",
  )
})

test("parseDevToolsActivePort：读端口与 ws 路径；坏内容返回 null", () => {
  assert.deepEqual(parseDevToolsActivePort("51234\n/devtools/browser/abc\r\n"), {
    debugPort: 51234,
    websocketPath: "/devtools/browser/abc",
  })
  assert.equal(parseDevToolsActivePort(""), null)
  assert.equal(parseDevToolsActivePort("not-a-port\n/devtools/browser/abc"), null)
  assert.equal(parseDevToolsActivePort("51234"), null)
})

test("pickLoginTarget：优先 chatboxai 页面，其次 about:blank", () => {
  const targets = [
    { id: "1", type: "page", url: "about:blank", webSocketDebuggerUrl: "ws://blank" },
    { id: "2", type: "page", url: LOGIN_PAGE, webSocketDebuggerUrl: "ws://login" },
    { id: "3", type: "service_worker", url: "https://chatboxai.app/sw.js", webSocketDebuggerUrl: "ws://sw" },
  ]
  assert.equal(pickLoginTarget(targets).webSocketDebuggerUrl, "ws://login")
  assert.equal(pickLoginTarget([targets[0]]).webSocketDebuggerUrl, "ws://blank")
  assert.equal(pickLoginTarget([]), null)
})

// ── 注入脚本①：网络拦截（真跑一遍假页面）──────────────────────────────────

test("authCaptureScript：hook fetch 后抓 login_or_signup_with_email_code 的响应 token", async () => {
  const calls = []
  const pageWindow = {
    fetch: async (url, init) => {
      calls.push({ url, init })
      return fakeLoginResponse("captured-access-0001", "captured-refresh-0002")
    },
  }
  assert.equal(runInFakePage(authCaptureScript(), pageWindow), "hooked")
  assert.equal(pageWindow[CAPTURE_GLOBAL].access_token, "", "拦截前不该有 token")

  await pageWindow.fetch("https://api.chatboxai.app/api/auth/login_or_signup_with_email_code", {
    method: "POST",
    body: JSON.stringify({ email: "user@example.com", code: "123456" }),
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(calls.length, 1)
  assert.equal(pageWindow[CAPTURE_GLOBAL].access_token, "captured-access-0001")
  assert.equal(pageWindow[CAPTURE_GLOBAL].refresh_token, "captured-refresh-0002")
  assert.equal(pageWindow[CAPTURE_GLOBAL].email, "user@example.com")
  assert.equal(pageWindow[CAPTURE_GLOBAL].source, "fetch")
})

test("authCaptureScript：非目标请求不写状态；重复注入幂等", async () => {
  const pageWindow = {
    fetch: async () => fakeLoginResponse("should-not-be-used-01", "nope-not-used-02"),
  }
  runInFakePage(authCaptureScript(), pageWindow)
  const hooked = pageWindow.fetch
  runInFakePage(authCaptureScript(), pageWindow)
  assert.equal(pageWindow.fetch, hooked, "第二次注入不应再包一层")

  await pageWindow.fetch("https://api.chatboxai.app/api/license/list_by_user")
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(pageWindow[CAPTURE_GLOBAL].access_token, "")
})

test("authCaptureScript：hook XHR（axios 走这条路）也能抓到 token", () => {
  class FakeXhr {
    constructor() {
      this.listeners = {}
    }
    open(method, url) {
      this.requestUrl = url
    }
    addEventListener(name, handler) {
      this.listeners[name] = handler
    }
    send() {}
    fire() {
      this.responseText = JSON.stringify({ data: { access_token: "xhr-access-000001", refresh_token: "xhr-refresh-002" } })
      this.listeners.load?.()
    }
  }
  const pageWindow = { fetch: async () => ({}), XMLHttpRequest: FakeXhr }
  runInFakePage(authCaptureScript(), pageWindow)
  const request = new FakeXhr()
  request.open("POST", "https://api.chatboxai.app/api/auth/login_or_signup_with_email_code")
  request.send(JSON.stringify({ email: "xhr@example.com" }))
  request.fire()
  assert.equal(pageWindow[CAPTURE_GLOBAL].access_token, "xhr-access-000001")
  assert.equal(pageWindow[CAPTURE_GLOBAL].email, "xhr@example.com")
})

// ── 注入脚本②：存储扫描 ─────────────────────────────────────────────────

test("readAuthStateScript：扫到实测键名 x-chatbox-access-token（localStorage + cookie）", () => {
  const pageWindow = {
    location: { href: LOGIN_PAGE },
    cookie: "x-chatbox-access-token=cookie-access-000001; x-chatbox-refresh-token=cookie-refresh-0002",
    localStorage: storageStub({
      "x-chatbox-access-token": "storage-access-000001",
      "x-chatbox-refresh-token": "storage-refresh-0002",
      unrelated: "keep-out",
    }),
    sessionStorage: storageStub({}),
  }
  pageWindow[CAPTURE_GLOBAL] = { email: "", access_token: "", refresh_token: "", source: "" }
  const state = runInFakePage(readAuthStateScript(), pageWindow)

  assert.equal(state.location, LOGIN_PAGE)
  const keys = state.storage.map(([key]) => key)
  assert.ok(keys.includes("localStorage:x-chatbox-access-token"))
  assert.ok(!keys.includes("localStorage:unrelated"))
  assert.match(state.cookie, /x-chatbox-access-token/)

  const parsed = parseAuthState(state)
  assert.equal(parsed.access_token, "storage-access-000001")
  assert.equal(parsed.source, "storage")
  assert.equal(parsed.trusted, false, "存储里翻出来的必须再验一次")
})

// ── 解析优先级 ───────────────────────────────────────────────────────────

test("parseAuthState：网络拦截优先于存储与 cookie；trusted=true", () => {
  const parsed = parseAuthState({
    capture: { email: "a@example.com", access_token: "captured-access-0001", refresh_token: "captured-refresh-0002" },
    storage: [["localStorage:x-chatbox-access-token", "storage-access-000001"]],
    cookie: "x-chatbox-access-token=cookie-access-000001",
  })
  assert.equal(parsed.access_token, "captured-access-0001")
  assert.equal(parsed.email, "a@example.com")
  assert.equal(parsed.source, "capture")
  assert.equal(parsed.trusted, true)
})

test("parseAuthState：JSON 值里嵌的 access_token 也能取到；cookie 兜底", () => {
  const fromJson = parseAuthState({
    storage: [["localStorage:chatbox", JSON.stringify({ state: { auth: { access_token: "json-access-0000001" } } })]],
  })
  assert.equal(fromJson.access_token, "json-access-0000001")

  const fromCookie = parseAuthState({ storage: [], cookie: "x-chatbox-access-token=cookie-access-000001" })
  assert.equal(fromCookie.access_token, "cookie-access-000001")
  assert.equal(fromCookie.source, "cookie")
})

test("parseAuthState：空 / 垃圾 / 太短的值一律 null（不猜）", () => {
  assert.equal(parseAuthState(null), null)
  assert.equal(parseAuthState(""), null)
  assert.equal(parseAuthState("{not json"), null)
  assert.equal(parseAuthState({ capture: { access_token: "short" } }), null)
  assert.equal(parseAuthState({ storage: [["localStorage:x-chatbox-access-token", "short"]] }), null)
})

test("entryFromAuth：顶层 key=license，metadata 三字段齐全（BUG #3 契约）", () => {
  const entry = entryFromAuth({
    email: "user@example.com",
    access_token: "captured-access-0001",
    refresh_token: "captured-refresh-0002",
    license: "11111111-2222-3333-4444-555555555555",
  })
  assert.equal(entry.type, "success")
  assert.equal(entry.key, "11111111-2222-3333-4444-555555555555")
  assert.equal(entry.access, "captured-access-0001")
  assert.equal(entry.refresh, "captured-refresh-0002")
  assert.equal(entry.accountId, "user@example.com")
  assert.equal(entry.metadata.kind, "license")
  assert.equal(entry.metadata.license, "11111111-2222-3333-4444-555555555555")
  assert.equal(entry.metadata.email, "user@example.com")
  assert.equal(entry.auth, undefined, "顶层不能包 auth")
})

test("entryFromAuth：没 license → key=access_token；没邮箱 → cb- 短名", () => {
  const entry = entryFromAuth({ access_token: "captured-access-0001", refresh_token: "captured-refresh-0002" })
  assert.equal(entry.key, "captured-access-0001")
  assert.equal(entry.metadata.kind, "access_token")
  assert.equal(entry.metadata.license, undefined)
  assert.match(entry.accountId, /^cb-/)
})

// ── 登录方式契约 ─────────────────────────────────────────────────────────

test("browserLoginMethod：opened:true + method:auto，authorize 不在里面等用户", async () => {
  const method = browserLoginMethod({ deps: fakeEnvironment().deps })
  assert.equal(method.type, "oauth")
  assert.equal(method.label, BROWSER_LOGIN_LABEL)

  const started = Date.now()
  const result = await method.authorize()
  assert.ok(Date.now() - started < 1000, "authorize 必须立刻返回")
  assert.equal(result.opened, true, "宿主不能再开一次页面")
  assert.equal(result.method, "auto")
  assert.equal(result.url, LOGIN_PAGE)
  assert.equal(typeof result.callback, "function")
  assert.match(result.instructions, /验证码/)
})

test("browserLoginMethod.callback：走 runBrowserLogin，返回顶层 key", async () => {
  const { deps } = fakeEnvironment({ pageStates: [capturedState()] })
  deps.discoverLicense = async () => "lic-from-account"
  const method = browserLoginMethod({ deps })
  const result = await method.authorize()
  const entry = await result.callback()
  assert.equal(entry.type, "success")
  assert.equal(entry.key, "lic-from-account")
  assert.equal(entry.metadata.access_token, "captured-access-0001")
})

test("插件入口：四种登录方式，自动识别排第一且保留旧的粘贴方式", async () => {
  const hooks = await ChatboxBulkPlugin({}, {})
  const labels = hooks.auth.methods.map((method) => method.label)
  assert.equal(labels.length, 4)
  assert.equal(labels[0], BROWSER_LOGIN_LABEL)
  assert.ok(labels.includes("浏览器登录后粘贴 License Key"))
  assert.ok(labels.some((label) => label.includes("邮箱验证码登录")))
  assert.ok(labels.some((label) => /license \/ access token/i.test(label)))

  const pasteMethod = hooks.auth.methods.find((method) => method.label === "浏览器登录后粘贴 License Key")
  const pasteResult = await pasteMethod.authorize()
  assert.equal(pasteResult.opened, false)
  assert.equal(pasteResult.method, "code")
})

// ── 完整流程 ─────────────────────────────────────────────────────────────

test("runBrowserLogin：无头探测抓到 token → 只起一个浏览器，key=license", async () => {
  const { deps, events } = fakeEnvironment({ pageStates: [capturedState()] })
  deps.discoverLicense = async (token) => {
    assert.equal(token, "captured-access-0001")
    return "lic-1234"
  }
  const entry = await runBrowserLogin({ deps })

  assert.equal(events.spawned.length, 1, "已有登录态时不该再弹窗口")
  assert.ok(events.spawned[0].args.includes("--headless=new"))
  assert.ok(events.navigated.includes(LOGIN_PAGE))
  assert.ok(events.injected.some((source) => source.includes("login_or_signup_with_email_code")), "必须注入 fetch 拦截脚本")
  assert.equal(events.killed, 1)
  assert.equal(entry.key, "lic-1234")
  assert.equal(entry.metadata.kind, "license")
})

test("runBrowserLogin：账号没 license → key=access_token（仍然导入成功）", async () => {
  const { deps } = fakeEnvironment({ pageStates: [capturedState()] })
  deps.discoverLicense = async () => undefined
  const entry = await runBrowserLogin({ deps })
  assert.equal(entry.key, "captured-access-0001")
  assert.equal(entry.metadata.kind, "access_token")
  assert.equal(entry.accountId, "user@example.com")
})

test("runBrowserLogin：无头没登录态 → 回退有头窗口，用户登录后成功", async () => {
  const { deps, events } = fakeEnvironment({
    pageStates: [emptyState, emptyState, emptyState, emptyState, capturedState()],
  })
  deps.discoverLicense = async () => "lic-headed"
  const entry = await runBrowserLogin({ deps, headlessProbeMs: 3000 })

  assert.equal(events.spawned.length, 2, "无头探测失败后应再起一个有头窗口")
  assert.ok(events.spawned[0].args.includes("--headless=new"))
  assert.ok(!events.spawned[1].args.some((argument) => argument.startsWith("--headless")))
  assert.equal(entry.key, "lic-headed")
})

test("runBrowserLogin：存储里翻到的 token 先过 list_by_user 再接受", async () => {
  const storageState = {
    result: {
      value: {
        location: LOGIN_PAGE,
        capture: null,
        storage: [["localStorage:x-chatbox-access-token", "verified-token-0001"]],
        cookie: "",
      },
    },
  }
  const { deps } = fakeEnvironment({ pageStates: [storageState] })
  deps.discoverLicense = async () => undefined
  const entry = await runBrowserLogin({ deps })
  assert.equal(entry.key, "verified-token-0001")
})

test("runBrowserLogin：存储里的 token 校验不过 → 继续等，超时后报超时", async () => {
  const badStorageState = {
    result: {
      value: { location: LOGIN_PAGE, capture: null, storage: [["localStorage:x-chatbox-access-token", "bogus-token-00001"]], cookie: "" },
    },
  }
  const { deps } = fakeEnvironment({ pageStates: [badStorageState] })
  await assert.rejects(
    () => runBrowserLogin({ deps, timeoutMs: 3000, headlessProbeMs: 1000 }),
    /浏览器登录超时：[\s\S]*没读到登录态/,
  )
})

test("runBrowserLogin：CDP 连不上 → 优雅报错（不抛原始异常）", async () => {
  const { deps } = fakeEnvironment({ failConnect: true })
  await assert.rejects(
    () => runBrowserLogin({ deps, timeoutMs: 60_000, headlessProbeMs: 1000 }),
    /浏览器登录窗口没起来：CDP 连接失败：浏览器调试端口拒绝连接（无头探测也失败过：.*CDP 连接失败/s,
  )
})

test("runBrowserLogin：CDP 握手超时同样走优雅报错", async () => {
  const { deps } = fakeEnvironment({ timeoutOnConnect: true })
  await assert.rejects(
    () => runBrowserLogin({ deps, timeoutMs: 60_000, headlessProbeMs: 1000 }),
    /浏览器登录窗口没起来：CDP 连接超时/,
  )
})

test("runBrowserLogin：没装浏览器 → 直接报「没找到 Chrome/Edge」", async () => {
  const { deps, events } = fakeEnvironment()
  deps.fileExists = () => false
  deps.env = {}
  await assert.rejects(() => runBrowserLogin({ deps }), /没找到 Chrome\/Edge/)
  assert.equal(events.spawned.length, 0)
})

test("runBrowserLogin：页面一直读不到 → 超时错误，且浏览器已关掉", async () => {
  const { deps, events } = fakeEnvironment({ pageStates: [emptyState] })
  const error = await runBrowserLogin({ deps, timeoutMs: 2000, headlessProbeMs: 500 }).catch((caught) => caught)
  assert.match(String(error?.message), /浏览器登录超时/)
  assert.ok(events.killed >= 1, "超时也要把浏览器进程收掉")
})

test("runBrowserLogin：浏览器进程退出（用户关窗）→ 明确报错", async () => {
  const { deps, clock } = fakeEnvironment({ pageStates: [emptyState] })
  let exited = false
  let fakeProc = null
  deps.spawnBrowser = async () => {
    exited = false // 每次 spawn 都是新进程
    const handlers = {}
    fakeProc = {
      pid: 999,
      on(name, handler) {
        handlers[name] = handler
      },
      // 模拟用户点 X：置位 + 触发 on("exit") 回调（真实 child_process 就是这样）
      exitNow() {
        exited = true
        handlers.exit?.()
      },
    }
    return fakeProc
  }
  deps.listTargets = async () => {
    if (exited) throw new Error("端口没了")
    return [{ id: "T1", type: "page", url: LOGIN_PAGE, webSocketDebuggerUrl: "ws://page" }]
  }
  // 关键：假 sleep 必须既推进假时钟、又在第二轮回调里真的触发进程退出，
  // 否则 deadline 永远不过、exited 永远 false → 死循环（曾经把整个测试文件卡住）。
  let ticks = 0
  deps.sleep = async (milliseconds) => {
    clock.value += Number(milliseconds) || 1
    ticks += 1
    // 第二条腿（有头）起来后第二轮轮询时模拟用户关窗
    if (ticks >= 2) fakeProc?.exitNow?.()
  }
  await assert.rejects(
    () => runBrowserLogin({ deps, timeoutMs: 60_000, headlessProbeMs: 1000 }),
    /登录窗口被关掉了|浏览器进程已退出/,
  )
})
