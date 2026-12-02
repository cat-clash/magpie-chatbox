// browser-method.mjs — auth.methods 里的「浏览器登录（自动识别）」
//
// 与旧的「浏览器登录后粘贴 License Key」的区别（用户实测的分界点）：
//   旧：宿主在**系统浏览器**里开登录页 → 插件读不到那个浏览器的会话 → 识别不了
//   新：opened:true + method:"auto"，插件**自己**拉起浏览器（独立 profile + 调试端口），
//       用 CDP 注入 fetch 拦截 + 轮询 localStorage，登录完成那一刻自动取回 token
//
// 契约（HOOKS.md 四·陷阱 1 / 3）：
//   · authorize() 必须**立刻**返回，绝不在这里等用户 —— 等登录只在 callback 里做
//   · opened:true 告诉宿主「页面我已经开了」，否则会再弹一个一样的窗口
//   · callback() 返回 { type:"success", key, ... }，key 在**顶层**（BUG #3）

import { LOGIN_PAGE, LOGIN_TIMEOUT_MS, runBrowserLogin } from "./browser-login.mjs"

export const BROWSER_LOGIN_LABEL = "浏览器登录（自动识别）"

export const BROWSER_LOGIN_INSTRUCTIONS = [
  "插件会自己拉起一个浏览器窗口（独立 profile，不动你平时的浏览器）。",
  "1) 在窗口里填 Chatbox AI 账号的邮箱",
  "2) 点「发送验证码」，去邮箱收 6 位码",
  "3) 填验证码并提交，等页面跳回控制台",
  "登录成功的瞬间插件就会读到会话并导入账号，不需要复制任何东西。",
].join("\n")

/**
 * browserLoginMethod：自控浏览器登录方式。
 * methodOptions 会原样透传给 runBrowserLogin（测试里用 { deps } 注入假 CDP）。
 */
export function browserLoginMethod(methodOptions = {}) {
  const options = methodOptions && typeof methodOptions === "object" ? methodOptions : {}
  return {
    type: "oauth",
    label: BROWSER_LOGIN_LABEL,
    async authorize() {
      // 零出站：只描述这次登录怎么进行，浏览器在 callback 里才拉起。
      return {
        url: LOGIN_PAGE,
        opened: true,
        method: "auto",
        instructions: BROWSER_LOGIN_INSTRUCTIONS,
        timeoutMs: options.timeoutMs ?? LOGIN_TIMEOUT_MS,
        callback: async () => runBrowserLogin(options),
      }
    },
  }
}
