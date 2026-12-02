// loader.mjs — auth.loader：把一个账号的请求接到 relay
//
// loader 每个账号运行一次（账号记录变化后重跑）。它只拿得到**当前账号**的凭据，
// 不能读写别的账号 —— 所以这里不做“换号”，只做：
//   ① 按 kind 发对凭据头；
//   ② access token 401 时用 refresh_token 续一次并写回账号记录；
//   ③ 把错误分类交给宿主（401 标号 / 429 休息该号 / 404 只搁置模型）。

import { GATEWAY_V1 } from "./context.mjs"
import { KIND_ACCESS, effectiveKind, keyOf, refreshTokenOf } from "./credentials.mjs"
import { forward, refreshAndSave } from "./relay.mjs"

export function loaderHook(client, options = {}) {
  const doFetch = options?.doFetch ?? fetch
  return async (getAuth) => {
    const auth = await getAuth()
    const key = keyOf(auth)
    if (!key) return {}
    const state = {
      auth,
      key,
      kind: effectiveKind(auth),
      refreshToken: refreshTokenOf(auth),
      refreshed: false,
    }
    return {
      baseURL: GATEWAY_V1,
      apiKey: key,
      async fetch(input, init = {}) {
        const canRefresh = state.kind === KIND_ACCESS && state.refreshToken
        const ctx = {
          base: GATEWAY_V1,
          retryAfterSeconds: options?.retryAfterSeconds,
          ...(canRefresh
            ? {
                refresh: refreshAndSave(client, state, {
                  doFetch,
                  signal: init?.signal,
                }),
              }
            : {}),
        }
        return forward(doFetch, input, init, state, ctx)
      },
    }
  }
}
