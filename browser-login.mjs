// browser-login.mjs — 自控浏览器登录：插件自己拉起 Chrome，用 CDP 读回登录态
//
// 为什么需要它：以前「浏览器登录」只是让宿主在**系统浏览器**里开登录页，
// 插件读不到那个浏览器的会话 → 用户登录完了插件还是说「没登录」。
// 正确做法是插件自己拉起一个带调试端口的浏览器（独立 user-data-dir），
// 用 CDP 注入脚本 + 轮询页面状态，用户登录完成的那一刻就把 token 取回来。
//
// 两条腿（互为兜底，缺一条就还会「识别不了」）：
//   ① 网络拦截：Page.addScriptToEvaluateOnNewDocument 注入脚本 hook window.fetch / XHR，
//      抓 login_or_signup_with_email_code 的**响应 JSON**（access_token / refresh_token）
//      和请求体里的 email，写进 window.__cb_auth。
//   ② 存储扫描：轮询 localStorage / sessionStorage / cookie 里的 token 键。
//      实测（2026-12-02，抓 chatboxai.app 的 _app chunk）：
//        网页版把 token 存在 localStorage 的 `x-chatbox-access-token` /
//        `x-chatbox-refresh-token`，同时用同名 cookie（document.cookie 可见）。
//      ← 这是「浏览器登录了识别不了」的根因修复点之一：键名不再是猜的。
//
// 上游契约（2026-12-02 实测）：
//   POST https://api.chatboxai.app/api/auth/login_or_signup_with_email_code
//        {"email","code"} → 200 {"data":{"access_token","refresh_token"}}
//   GET  https://api.chatboxai.app/api/license/list_by_user（Bearer access_token）
//        → 200 {"data":[{"key":...}]}；没有 license → {"data":[]}
//
// ⚠ 全程依赖注入：spawnBrowser / connectCdp / readPortFile / listTargets / sleep / now
//   都能被测试替换 —— 单元测试不弹真浏览器（见 tests/login-browser.test.mjs）。

import fileSystem from "node:fs"
import operatingSystem from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { PROVIDER } from "./context.mjs"
import { accountIdFor } from "./credentials.mjs"
import { discoverLicense, verifyAccessToken } from "./login.mjs"

// ── 常量（全部导出，测试与 README 引用同一份）────────────────────────────

export const LOGIN_PAGE = "https://chatboxai.app/zh/login"
export const LOGIN_HOST = "chatboxai.app"

export const LOGIN_TIMEOUT_MS = 10 * 60 * 1000 // 用户自己填邮箱 + 收码，给足 10 分钟
export const HEADLESS_PROBE_MS = 12 * 1000 // 无头探测：profile 里已有登录态时秒过、不弹窗
export const MIN_HEADED_MS = 5 * 1000 // 无头用完后至少还要给用户留这么久
export const POLL_INTERVAL_MS = 1500
export const ATTACH_TIMEOUT_MS = 30 * 1000
export const PORT_POLL_INTERVAL_MS = 200

export const PROFILE_DIR_NAME = ".login-profile"
export const BROWSER_EXE_ENV = "CHATBOX_BROWSER_EXE"
export const LOGIN_PROFILE_ENV = "CHATBOX_LOGIN_PROFILE"
export const LOGIN_PROXY_ENV = "CHATBOX_LOGIN_PROXY"
export const LOGIN_TRACE_ENV = "CHATBOX_LOGIN_TRACE"

export const CAPTURE_GLOBAL = "__cb_auth"
export const CAPTURE_ENDPOINT_MARKER = "login_or_signup_with_email_code"

// 实测存在的键名放最前面；后面的宽松名单是「上游改名前」的兜底，
// 真正的通用兜底是「键名或值里出现 access_token / accessToken」。
export const STORAGE_TOKEN_KEYS = [
  "x-chatbox-access-token",
  "x-chatbox-refresh-token",
  "access_token",
  "refresh_token",
  "accesstoken",
  "refreshtoken",
  "chatbox_access_token",
  "cb_access_token",
  "web_auth_token",
  "authorization",
]

const TOKEN_SHAPE = /^[A-Za-z0-9._~+/=:-]{16,8192}$/
const MAX_STORAGE_VALUE_LENGTH = 20000
const MAX_REATTACH_ROUNDS = 3

const traceEnabled = (env) => String(env?.[LOGIN_TRACE_ENV] || "") === "1"

function trace(env, payload) {
  if (!traceEnabled(env)) return
  try {
    console.log(`[chatbox-login] ${JSON.stringify(payload)}`)
  } catch {}
}

// ── 浏览器定位（纯函数，可测）────────────────────────────────────────────

export function pluginDirectoryOf(moduleUrl = import.meta.url) {
  try {
    return path.dirname(fileURLToPath(moduleUrl))
  } catch {
    return process.cwd()
  }
}

function candidateExists(candidatePath) {
  try {
    return fileSystem.statSync(candidatePath).isFile()
  } catch {
    return false
  }
}

export function browserCandidatePaths({
  platformName = process.platform,
  env = process.env,
  homeDirectory = operatingSystem.homedir(),
} = {}) {
  if (platformName === "win32") {
    const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files"
    const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)"
    const localAppData = env.LOCALAPPDATA || path.join(homeDirectory, "AppData", "Local")
    // LOCALAPPDATA 先试：Chrome 的按用户安装装在这里，而 Program Files 那份常常没有。
    return [
      path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
    ]
  }
  if (platformName === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      path.join(homeDirectory, "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      path.join(homeDirectory, "Applications", "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ]
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/opt/google/chrome/chrome",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ]
}

export function findBrowser({
  configuredPath = "",
  env = process.env,
  platformName = process.platform,
  homeDirectory = operatingSystem.homedir(),
  fileExists = candidateExists,
} = {}) {
  const explicit = String(configuredPath || env?.[BROWSER_EXE_ENV] || "").trim()
  if (explicit) return fileExists(explicit) ? explicit : ""
  return browserCandidatePaths({ platformName, env, homeDirectory }).find((candidate) => fileExists(candidate)) || ""
}

// ── 启动参数 / profile（纯函数，可测）────────────────────────────────────

export function loginProfilePath({
  baseDirectory = pluginDirectoryOf(),
  env = process.env,
  now = () => Date.now(),
} = {}) {
  const configured = String(env?.[LOGIN_PROFILE_ENV] || "").trim()
  if (configured === "fresh") return path.join(baseDirectory, PROFILE_DIR_NAME, `fresh-${now()}`)
  if (configured) return path.isAbsolute(configured) ? configured : path.join(baseDirectory, configured)
  return path.join(baseDirectory, PROFILE_DIR_NAME)
}

export function launchArguments({
  port = 0,
  profile = "",
  url = LOGIN_PAGE,
  headless = false,
  proxyServer = "",
} = {}) {
  const args = [
    // 0 = 让 Chrome 自己挑端口并写进 <profile>/DevToolsActivePort，比固定端口稳，
    // 不会和用户自己开着的调试浏览器撞。
    `--remote-debugging-port=${Number(port) || 0}`,
    "--remote-allow-origins=*",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    // 自动化标记会让部分风控直接不给登录页画表单。
    "--disable-blink-features=AutomationControlled",
    "--disable-features=Translate",
    // 后台标签页被降频会让轮询看起来「卡住」。
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--lang=zh-CN",
  ]
  if (headless) args.push("--headless=new", "--disable-gpu", "--window-size=1280,900")
  if (proxyServer) {
    args.push(`--proxy-server=${proxyServer}`)
    args.push("--proxy-bypass-list=127.0.0.1;localhost")
  }
  args.push("--new-window", String(url))
  return args
}

export function parseDevToolsActivePort(portFileText) {
  const [portLine = "", websocketPathLine = ""] = String(portFileText ?? "").split(/\r?\n/)
  const debugPort = Number(String(portLine).trim())
  const websocketPath = String(websocketPathLine).trim()
  if (!Number.isInteger(debugPort) || debugPort <= 0 || !websocketPath) return null
  if (!websocketPath.startsWith("/")) return null
  return { debugPort, websocketPath }
}

export function pickLoginTarget(targetList) {
  const targets = Array.isArray(targetList) ? targetList : []
  const pageTargets = targets.filter((target) => target?.type === "page" && target.webSocketDebuggerUrl)
  const loginTarget = pageTargets.find((target) => String(target.url || "").includes(LOGIN_HOST))
  if (loginTarget) return loginTarget
  // 我们先用 about:blank 拉起浏览器，注入脚本之后再 navigate，所以空页也算自己人。
  return pageTargets.find((target) => /^about:/.test(String(target.url || ""))) || pageTargets[0] || null
}

// ── 注入脚本①：网络拦截（拿 login_or_signup_with_email_code 的响应）──────

export function authCaptureScript({
  endpointMarker = CAPTURE_ENDPOINT_MARKER,
  globalName = CAPTURE_GLOBAL,
} = {}) {
  return `(() => {
  const endpointMarker = ${JSON.stringify(endpointMarker)}
  const globalName = ${JSON.stringify(globalName)}
  const state = { email: "", access_token: "", refresh_token: "", at: 0, source: "" }
  const publish = () => {
    try { window[globalName] = state } catch (error) {}
  }
  publish()
  const remember = (email, payload, source) => {
    if (!payload || typeof payload !== "object") return
    const nested = payload.data && typeof payload.data === "object" ? payload.data : payload
    const accessToken = nested.access_token || nested.accessToken || ""
    const refreshToken = nested.refresh_token || nested.refreshToken || ""
    if (typeof accessToken !== "string" || !accessToken) return
    state.email = String(email || state.email || "")
    state.access_token = String(accessToken)
    state.refresh_token = typeof refreshToken === "string" ? refreshToken : ""
    state.at = Date.now()
    state.source = source
    publish()
  }
  const emailOfBody = (body) => {
    if (typeof body !== "string") return ""
    const text = body.trim()
    if (!text.startsWith("{")) return ""
    try {
      const parsed = JSON.parse(text)
      return parsed && typeof parsed.email === "string" ? parsed.email : ""
    } catch (error) {
      return ""
    }
  }
  const isTarget = (requestUrl) => String(requestUrl || "").indexOf(endpointMarker) >= 0
  const originalFetch = window.fetch
  if (typeof originalFetch === "function" && !originalFetch.__cbHooked) {
    const hookedFetch = function (input, init) {
      let requestUrl = ""
      let requestEmail = ""
      try {
        if (typeof input === "string") requestUrl = input
        else if (input && typeof input.url === "string") requestUrl = input.url
        requestEmail = emailOfBody(init && init.body)
      } catch (error) {}
      const pending = originalFetch.apply(this, arguments)
      if (isTarget(requestUrl) && pending && typeof pending.then === "function") {
        pending.then((response) => {
          try {
            const cloned = response && typeof response.clone === "function" ? response.clone() : null
            if (cloned) cloned.json().then((body) => remember(requestEmail, body, "fetch")).catch(() => {})
          } catch (error) {}
        }).catch(() => {})
      }
      return pending
    }
    hookedFetch.__cbHooked = true
    window.fetch = hookedFetch
  }
  const xmlHttpRequest = window.XMLHttpRequest
  if (xmlHttpRequest && xmlHttpRequest.prototype && !xmlHttpRequest.prototype.__cbHooked) {
    const originalOpen = xmlHttpRequest.prototype.open
    const originalSend = xmlHttpRequest.prototype.send
    if (typeof originalOpen === "function" && typeof originalSend === "function") {
      xmlHttpRequest.prototype.open = function (method, requestUrl) {
        try { this.__cbRequestUrl = String(requestUrl || "") } catch (error) {}
        return originalOpen.apply(this, arguments)
      }
      xmlHttpRequest.prototype.send = function (body) {
        const self = this
        let requestUrl = ""
        try { requestUrl = String(self.__cbRequestUrl || "") } catch (error) {}
        if (isTarget(requestUrl)) {
          const requestEmail = emailOfBody(body)
          self.addEventListener("load", function () {
            try { remember(requestEmail, JSON.parse(self.responseText), "xhr") } catch (error) {}
          })
        }
        return originalSend.apply(this, arguments)
      }
      xmlHttpRequest.prototype.__cbHooked = true
    }
  }
  return "hooked"
})()`
}

// ── 注入脚本②：页面状态轮询（capture + 存储 + cookie）────────────────────

export function readAuthStateScript({
  globalName = CAPTURE_GLOBAL,
  tokenKeys = STORAGE_TOKEN_KEYS,
} = {}) {
  return `(() => {
  const state = { location: "", capture: null, storage: [], cookie: "" }
  try { state.location = String(window.location.href) } catch (error) {}
  try {
    const captured = window[${JSON.stringify(globalName)}]
    if (captured && typeof captured === "object") {
      state.capture = {
        email: String(captured.email || ""),
        access_token: String(captured.access_token || ""),
        refresh_token: String(captured.refresh_token || ""),
        source: String(captured.source || ""),
      }
    }
  } catch (error) {}
  const tokenKeys = ${JSON.stringify(tokenKeys)}
  const collect = (storageArea, areaName) => {
    try {
      const count = storageArea.length
      for (let index = 0; index < count; index += 1) {
        const key = storageArea.key(index)
        if (!key) continue
        const value = storageArea.getItem(key) || ""
        if (!value || value.length > ${MAX_STORAGE_VALUE_LENGTH}) continue
        const lowered = String(key).toLowerCase()
        const named = tokenKeys.some((candidate) => lowered.indexOf(candidate) >= 0)
        const embedded = value.indexOf("access_token") >= 0 || value.indexOf("accessToken") >= 0
        if (!named && !embedded) continue
        state.storage.push([areaName + ":" + key, value])
      }
    } catch (error) {}
  }
  try { collect(window.localStorage, "localStorage") } catch (error) {}
  try { collect(window.sessionStorage, "sessionStorage") } catch (error) {}
  try { state.cookie = String(document.cookie || "") } catch (error) {}
  return state
})()`
}

// ── 页面状态解析（纯函数，可测）──────────────────────────────────────────

function normalizeToken(value) {
  const text = String(value ?? "").trim()
  if (text.length < 16 || text.length > 8192) return ""
  return TOKEN_SHAPE.test(text) ? text : ""
}

const ACCESS_FIELD_NAMES = new Set(["access_token", "accesstoken", "x-chatbox-access-token", "token", "access"])
const REFRESH_FIELD_NAMES = new Set(["refresh_token", "refreshtoken", "x-chatbox-refresh-token", "refresh"])

function tokensFromRecord(record, depth = 0) {
  const found = { access_token: "", refresh_token: "" }
  if (!record || typeof record !== "object" || depth > 2) return found
  for (const [fieldName, fieldValue] of Object.entries(record)) {
    if (typeof fieldValue === "string") {
      const lowered = fieldName.toLowerCase()
      if (!found.access_token && ACCESS_FIELD_NAMES.has(lowered)) found.access_token = normalizeToken(fieldValue)
      if (!found.refresh_token && REFRESH_FIELD_NAMES.has(lowered)) found.refresh_token = normalizeToken(fieldValue)
      continue
    }
    if (fieldValue && typeof fieldValue === "object") {
      const nested = tokensFromRecord(fieldValue, depth + 1)
      if (!found.access_token) found.access_token = nested.access_token
      if (!found.refresh_token) found.refresh_token = nested.refresh_token
    }
  }
  return found
}

function storageKeyKind(storageKey) {
  const lowered = String(storageKey || "").toLowerCase()
  if (lowered.includes("refresh")) return "refresh"
  if (lowered.includes("access") || lowered.includes("token") || lowered.includes("authorization")) return "access"
  return ""
}

function tokensFromCookieText(cookieText) {
  const found = { access_token: "", refresh_token: "" }
  for (const chunk of String(cookieText || "").split(";")) {
    const separatorIndex = chunk.indexOf("=")
    if (separatorIndex < 0) continue
    const cookieName = chunk.slice(0, separatorIndex).trim()
    let cookieValue = ""
    try {
      cookieValue = decodeURIComponent(chunk.slice(separatorIndex + 1).trim())
    } catch {
      cookieValue = chunk.slice(separatorIndex + 1).trim()
    }
    const token = normalizeToken(cookieValue)
    if (!token) continue
    const kind = storageKeyKind(cookieName)
    if (kind === "access" && !found.access_token) found.access_token = token
    if (kind === "refresh" && !found.refresh_token) found.refresh_token = token
  }
  return found
}

// parseAuthState：把页面轮询结果变成 { email, access_token, refresh_token, source, trusted }。
// trusted=true 只给「网络拦截抓到的那一份」—— 它一定来自真正的登录响应；
// 存储/ cookie 里翻出来的同名串可能是别的站点残留，必须先用 list_by_user 验一次。
export function parseAuthState(raw) {
  let payload = raw
  if (typeof payload === "string") {
    if (!payload.trim()) return null
    try {
      payload = JSON.parse(payload)
    } catch {
      return null
    }
  }
  if (!payload || typeof payload !== "object") return null

  const captured = payload.capture && typeof payload.capture === "object" ? payload.capture : null
  if (captured) {
    const accessToken = normalizeToken(captured.access_token)
    if (accessToken) {
      return {
        email: String(captured.email || "").trim(),
        access_token: accessToken,
        refresh_token: normalizeToken(captured.refresh_token),
        source: "capture",
        trusted: true,
      }
    }
  }

  const storageEntries = Array.isArray(payload.storage) ? payload.storage : []
  for (const entry of storageEntries) {
    if (!Array.isArray(entry)) continue
    const [rawKey, rawValue] = entry
    const text = String(rawValue ?? "").trim()
    if (!text) continue
    const trimmed = text.startsWith("{") || text.startsWith("[")
    if (trimmed) {
      let parsed = null
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
      const found = tokensFromRecord(parsed)
      if (found.access_token) {
        return {
          email: "",
          access_token: found.access_token,
          refresh_token: found.refresh_token,
          source: "storage",
          trusted: false,
        }
      }
      continue
    }
    const kind = storageKeyKind(rawKey)
    if (kind !== "access") continue
    const token = normalizeToken(text)
    if (!token) continue
    return { email: "", access_token: token, refresh_token: "", source: "storage", trusted: false }
  }

  const cookieTokens = tokensFromCookieText(payload.cookie)
  if (cookieTokens.access_token) {
    return {
      email: "",
      access_token: cookieTokens.access_token,
      refresh_token: cookieTokens.refresh_token,
      source: "cookie",
      trusted: false,
    }
  }
  return null
}

// ── 登录结果 → 账号条目（顶层 key，BUG #3 契约）──────────────────────────

export function entryFromAuth({ email = "", access_token = "", refresh_token = "", license = "" } = {}) {
  const accessToken = String(access_token || "").trim()
  const licenseKey = String(license || "").trim()
  const accountEmail = String(email || "").trim()
  const key = licenseKey || accessToken
  const metadata = {
    provider: PROVIDER,
    kind: licenseKey ? "license" : "access_token",
    email: accountEmail,
    access_token: accessToken,
    refresh_token: String(refresh_token || ""),
    ...(licenseKey ? { license: licenseKey } : {}),
  }
  return {
    type: "success",
    key, // ← 必须是顶层 key：{ auth: { key } } 会被宿主丢弃
    refresh: String(refresh_token || ""),
    access: accessToken,
    accountId: accountIdFor({ email: accountEmail, key }),
    metadata,
  }
}

// ── CDP 连接（默认实现；测试里整个替换掉）─────────────────────────────────

export function connectCdp(webSocketUrl, { onEvent = null, timeoutMs = ATTACH_TIMEOUT_MS } = {}) {
  return new Promise((resolveConnection, rejectConnection) => {
    let socket = null
    try {
      socket = new WebSocket(webSocketUrl)
    } catch (error) {
      rejectConnection(new Error(`CDP 连接失败：${error?.message || error}`))
      return
    }
    let requestId = 0
    let settled = false
    const pending = new Map()
    const connectTimer = setTimeout(() => {
      if (settled) return
      settled = true
      try { socket.close() } catch {}
      rejectConnection(new Error("CDP 连接超时：浏览器没响应调试端口"))
    }, timeoutMs)

    const settle = (client) => {
      if (settled) return
      settled = true
      clearTimeout(connectTimer)
      resolveConnection(client)
    }

    socket.addEventListener("message", (event) => {
      let message = null
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      if (!message) return
      if (!message.id) {
        if (typeof onEvent === "function") {
          try { onEvent(message) } catch {}
        }
        return
      }
      const waiter = pending.get(message.id)
      if (!waiter) return
      pending.delete(message.id)
      if (message.error) waiter.reject(new Error(message.error.message || JSON.stringify(message.error)))
      else waiter.resolve(message.result)
    })

    socket.addEventListener("open", () => {
      settle({
        call(method, params = {}, callTimeoutMs = 20000) {
          return new Promise((resolveCall, rejectCall) => {
            const id = ++requestId
            const callTimer = setTimeout(() => {
              if (!pending.has(id)) return
              pending.delete(id)
              rejectCall(new Error(`CDP 超时：${method}`))
            }, callTimeoutMs)
            pending.set(id, {
              resolve: (result) => {
                clearTimeout(callTimer)
                resolveCall(result)
              },
              reject: (error) => {
                clearTimeout(callTimer)
                rejectCall(error)
              },
            })
            try {
              socket.send(JSON.stringify({ id, method, params }))
            } catch (error) {
              pending.delete(id)
              clearTimeout(callTimer)
              rejectCall(error)
            }
          })
        },
        close() {
          for (const waiter of pending.values()) {
            try { waiter.reject(new Error("CDP 已关闭")) } catch {}
          }
          pending.clear()
          try { socket.close() } catch {}
        },
      })
    })

    socket.addEventListener("error", () => {
      if (settled) return
      settled = true
      clearTimeout(connectTimer)
      rejectConnection(new Error("CDP 连接失败：浏览器调试端口拒绝连接"))
    })

    socket.addEventListener("close", () => {
      if (settled) return
      settled = true
      clearTimeout(connectTimer)
      rejectConnection(new Error("CDP 连接在握手完成前被关闭"))
    })
  })
}

let spawnFunctionCache = null
async function spawnFunctionOf() {
  if (spawnFunctionCache) return spawnFunctionCache
  const childProcessModule = await import("node:child_process")
  spawnFunctionCache = childProcessModule.spawn
  return spawnFunctionCache
}

async function defaultSpawnBrowser(executable, args, spawnOptions = {}) {
  const spawn = await spawnFunctionOf()
  return spawn(executable, args, { stdio: "ignore", windowsHide: false, ...spawnOptions })
}

function defaultKillTree(browserProcess) {
  const pid = Number(browserProcess?.pid)
  try {
    if (process.platform === "win32" && Number.isInteger(pid) && pid > 0) {
      // Chrome 的子进程不跟着父进程死，必须整棵树杀，否则 profile 被占住、下次起不来。
      spawnFunctionOf()
        .then((spawn) => spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" }))
        .catch(() => {})
      return
    }
    browserProcess?.kill?.()
  } catch {}
}

async function defaultListTargets(debugPort) {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
    signal: AbortSignal.timeout(3000),
  })
  if (!response.ok) return []
  const parsed = await response.json()
  return Array.isArray(parsed) ? parsed : []
}

const sleep = (milliseconds) => new Promise((resolveTimer) => setTimeout(resolveTimer, milliseconds))

export function defaultDependencies() {
  return {
    env: process.env,
    platformName: process.platform,
    homeDirectory: operatingSystem.homedir(),
    baseDirectory: pluginDirectoryOf(),
    now: () => Date.now(),
    sleep,
    fileExists: candidateExists,
    ensureDirectory(profile) {
      fileSystem.mkdirSync(profile, { recursive: true })
    },
    removeProfile(profile) {
      fileSystem.rmSync(profile, { recursive: true, force: true })
    },
    removeFile(targetPath) {
      try {
        fileSystem.rmSync(targetPath, { force: true })
      } catch {}
    },
    readPortFile(profile) {
      try {
        return fileSystem.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8")
      } catch {
        return ""
      }
    },
    spawnBrowser: defaultSpawnBrowser,
    killTree: defaultKillTree,
    connectCdp,
    listTargets: defaultListTargets,
    verifyAccessToken,
    discoverLicense,
    onProgress: null,
  }
}

// ── 会话：拉起浏览器 → 注入 → navigate → 轮询 ────────────────────────────

function timeoutError(timeoutMs) {
  return new Error(
    `浏览器登录超时：${Math.round(timeoutMs / 1000)} 秒内没读到登录态。` +
      "请在插件拉起的登录窗口里完成「填邮箱 → 收验证码 → 填验证码」并等页面跳转；" +
      "窗口没弹出来时检查是否装了 Chrome/Edge，或设 CHATBOX_BROWSER_EXE 指向浏览器 exe。",
  )
}

async function readBrowserEndpoint({ deps, profile }, sessionState, deadline) {
  for (;;) {
    if (sessionState.exited()) throw new Error("浏览器进程已退出（可能被安全软件拦了）")
    const endpoint = parseDevToolsActivePort(deps.readPortFile(profile))
    if (endpoint) return endpoint
    if (deps.now() > deadline) throw new Error("浏览器调试端口没起来（被安全软件或组策略拦了调试开关）")
    await deps.sleep(PORT_POLL_INTERVAL_MS)
  }
}

async function waitForPageTarget({ deps }, sessionState, debugPort, deadline) {
  let targetCount = 0
  for (;;) {
    if (sessionState.exited()) throw new Error("浏览器进程已退出（可能被安全软件拦了）")
    const targets = await Promise.resolve(deps.listTargets(debugPort)).catch(() => [])
    targetCount = Array.isArray(targets) ? targets.length : 0
    const target = pickLoginTarget(targets)
    if (target?.webSocketDebuggerUrl) return target
    if (deps.now() > deadline) {
      throw new Error(`浏览器里没找到可用的页面（调试端口 ${debugPort} 上只有 ${targetCount} 个 target）`)
    }
    await deps.sleep(PORT_POLL_INTERVAL_MS)
  }
}

async function attachToPage(context, webSocketDebuggerUrl) {
  const { deps } = context
  const page = await deps.connectCdp(webSocketDebuggerUrl, { timeoutMs: ATTACH_TIMEOUT_MS })
  await page.call("Page.enable")
  await page.call("Runtime.enable")
  // 先注册注入脚本再 navigate：脚本必须在页面自己的 JS 跑起来之前就挂上 fetch。
  await page.call("Page.addScriptToEvaluateOnNewDocument", { source: authCaptureScript() })
  return page
}

async function openLoginSession(context) {
  const { deps, executable, profile, headless, url, proxyServer, deadline } = context
  deps.ensureDirectory(profile)
  // 上一次留下的 DevToolsActivePort 是死的，不清掉会读到旧端口。
  deps.removeFile(path.join(profile, "DevToolsActivePort"))

  // 注意：readBrowserEndpoint / waitForPageTarget 调用的是 sessionState.exited()，
  // 这里必须给**方法**而不是布尔字段（曾经写成 { exited: false } → "exited is not a function"）。
  const sessionState = { stopped: false, exited() { return this.stopped === true } }
  const browserProcess = await Promise.resolve(
    deps.spawnBrowser(executable, launchArguments({ port: 0, profile, url: "about:blank", headless, proxyServer }), {
      stdio: "ignore",
      windowsHide: false,
    }),
  )
  if (browserProcess && typeof browserProcess.on === "function") {
    browserProcess.on("exit", () => {
      sessionState.stopped = true
    })
    browserProcess.on("error", () => {
      sessionState.stopped = true
    })
  }

  const session = {
    port: 0,
    page: null,
    headless,
    exited: () => sessionState.stopped === true,
    close() {
      try { deps.killTree(browserProcess) } catch {}
    },
    async evaluate(expression) {
      if (!session.page) throw new Error("页面还没连上")
      const evaluation = await session.page.call("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      })
      if (evaluation?.exceptionDetails) throw new Error("页面脚本执行失败")
      return evaluation?.result?.value ?? null
    },
  }

  const attachDeadline = Math.min(deadline, deps.now() + ATTACH_TIMEOUT_MS)
  try {
    const endpoint = await readBrowserEndpoint(context, sessionState, attachDeadline)
    session.port = endpoint.debugPort
    const target = await waitForPageTarget(context, sessionState, endpoint.debugPort, attachDeadline)
    session.page = await attachToPage(context, target.webSocketDebuggerUrl)
    await session.page.call("Page.navigate", { url })
    return session
  } catch (error) {
    try { session.page?.close?.() } catch {}
    session.close()
    throw error
  }
}

async function reattachPage(context, session, deadline) {
  try { session.page?.close?.() } catch {}
  const target = await waitForPageTarget(
    context,
    { exited: session.exited },
    session.port,
    Math.min(deadline, context.deps.now() + ATTACH_TIMEOUT_MS),
  )
  session.page = await attachToPage(context, target.webSocketDebuggerUrl)
  return session.page
}

// 轮询登录态：先看网络拦截抓到的那一份（可信），再看存储里翻出来的（要验一次）。
async function waitForSessionAuth(context, session, { deadline, intervalMs = POLL_INTERVAL_MS } = {}) {
  const { deps } = context
  let consecutiveFailures = 0
  let reattachRounds = 0
  let lastProblem = "还没读到登录态"
  for (;;) {
    let candidate = null
    try {
      const state = await session.evaluate(readAuthStateScript())
      consecutiveFailures = 0
      candidate = parseAuthState(state)
    } catch (error) {
      consecutiveFailures += 1
      lastProblem = String(error?.message || error)
      if (consecutiveFailures >= 2 && reattachRounds < MAX_REATTACH_ROUNDS && !session.exited()) {
        reattachRounds += 1
        try {
          await reattachPage(context, session, deadline)
          consecutiveFailures = 0
        } catch (reattachError) {
          lastProblem = String(reattachError?.message || reattachError)
        }
      }
    }

    if (candidate?.access_token) {
      let accepted = candidate.trusted === true
      if (!accepted) {
        accepted = await Promise.resolve(deps.verifyAccessToken(candidate.access_token)).catch(() => false)
        if (!accepted) lastProblem = "页面里翻到的 token 没过 list_by_user 校验"
      }
      if (accepted) {
        trace(deps.env, { event: "captured", source: candidate.source, round: reattachRounds })
        return candidate
      }
    }

    if (session.exited()) throw new Error("登录窗口被关掉了，登录没完成")
    if (deps.now() > deadline) return null
    await deps.sleep(intervalMs)
  }
}

// ── 对外主入口：callback 里调它 ─────────────────────────────────────────

/**
 * runBrowserLogin：拉起浏览器 → 等用户登录 → 换成账号条目。
 * deps 可整包替换（单元测试用），executable / profile / timeoutMs 也可覆盖。
 */
export async function runBrowserLogin(options = {}) {
  const deps = { ...defaultDependencies(), ...(options.deps || {}) }
  const timeoutMs = Number(options.timeoutMs ?? LOGIN_TIMEOUT_MS)
  const headlessProbeMs = Number(options.headlessProbeMs ?? HEADLESS_PROBE_MS)
  const intervalMs = Number(options.intervalMs ?? POLL_INTERVAL_MS)

  const executable = findBrowser({
    configuredPath: options.executable,
    env: deps.env,
    platformName: deps.platformName,
    homeDirectory: deps.homeDirectory,
    fileExists: deps.fileExists,
  })
  if (!executable) {
    throw new Error(
      "没找到 Chrome/Edge：装一个浏览器，或把环境变量 CHATBOX_BROWSER_EXE 设成 chrome.exe / msedge.exe 的绝对路径",
    )
  }

  const profile = options.profile || loginProfilePath({ baseDirectory: deps.baseDirectory, env: deps.env })
  const proxyServer = String(options.proxyServer ?? deps.env?.[LOGIN_PROXY_ENV] ?? "").trim()
  // 默认保留 profile：第二次登录可以走无头快通道，不用再收一次验证码。
  // 想每次都干净登录就设 CHATBOX_LOGIN_PROFILE=fresh。
  const cleanupProfile = options.cleanupProfile ?? String(deps.env?.[LOGIN_PROFILE_ENV] || "").trim() === "fresh"

  const startedAt = deps.now()
  const deadline = startedAt + timeoutMs
  const context = { deps, executable, profile, url: options.url || LOGIN_PAGE, proxyServer }

  let candidate = null
  let headlessProblem = ""

  // 第一条腿：无头探测。profile 里还有登录态时立刻命中，用户不会看到窗口。
  const probeDeadline = Math.min(deadline, startedAt + Math.max(headlessProbeMs, 1000))
  let probeSession = null
  try {
    probeSession = await openLoginSession({ ...context, headless: true, deadline: probeDeadline })
    candidate = await waitForSessionAuth({ deps }, probeSession, { deadline: probeDeadline, intervalMs })
  } catch (error) {
    headlessProblem = String(error?.message || error)
    trace(deps.env, { event: "headless-failed", reason: headlessProblem })
  } finally {
    try { probeSession?.close() } catch {}
  }

  // 第二条腿：有头窗口，让用户自己在页面里登录。
  if (!candidate) {
    if (deadline - deps.now() < MIN_HEADED_MS) throw timeoutError(timeoutMs)
    // 无头进程被杀之后 profile 还在锁里，等一下再起第二个。
    await deps.sleep(Math.min(800, Math.max(0, deadline - deps.now())))
    let headedSession = null
    try {
      headedSession = await openLoginSession({ ...context, headless: false, deadline })
    } catch (launchError) {
      const detail = String(launchError?.message || launchError)
      throw new Error(
        `浏览器登录窗口没起来：${detail}` + (headlessProblem ? `（无头探测也失败过：${headlessProblem}）` : ""),
      )
    }
    try {
      candidate = await waitForSessionAuth({ deps }, headedSession, { deadline, intervalMs })
    } finally {
      try { headedSession?.close() } catch {}
    }
    if (!candidate) throw timeoutError(timeoutMs)
  }

  if (cleanupProfile) {
    try { deps.removeProfile(profile) } catch {}
  }

  // license 只是「有就用」：账号没领 license 时 key 回退到 access_token。
  const license = await Promise.resolve(deps.discoverLicense(candidate.access_token)).catch(() => undefined)
  trace(deps.env, { event: "done", hasLicense: Boolean(license), source: candidate.source })
  return entryFromAuth({
    email: candidate.email,
    access_token: candidate.access_token,
    refresh_token: candidate.refresh_token,
    license: license || "",
  })
}
