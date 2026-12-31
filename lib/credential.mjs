// 登录凭证只从环境变量读：整条 BILI_SCROLL_COOKIE，或 BILI_SESSDATA + BILI_JCT。
// 插件不写、不存、不打印任何凭证值；没配置就只走匿名请求。
export function cookieHeader() {
  const whole = process.env.BILI_SCROLL_COOKIE?.trim()
  if (whole) return whole
  const parts = []
  const sess = process.env.BILI_SESSDATA?.trim()
  const csrf = process.env.BILI_JCT?.trim()
  if (sess) parts.push(`SESSDATA=${sess}`)
  if (csrf) parts.push(`bili_jct=${csrf}`)
  return parts.join('; ')
}

export const hasCredential = () => Boolean(cookieHeader())

export function csrfToken() {
  const fromEnv = process.env.BILI_JCT?.trim()
  if (fromEnv) return fromEnv
  const m = /(?:^|;\s*)bili_jct=([^;]+)/.exec(cookieHeader())
  return m ? m[1] : ''
}
