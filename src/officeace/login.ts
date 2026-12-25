/**
 * OfficeAce（果办）浏览器 OAuth 登录：华为云授权页 + PKCE + DPoP。
 *
 * 与码道不同：果办没有本机回调口。浏览器登录后由华为云 302 到
 * `.../v1/claw/auth/callback`，把授权码登记在 `state` 上；插件通过轮询
 * `.../v1/claw/auth/code?state=` 取回授权码。因此**不需要起本地 http server**，
 * 远程部署也天然可用（配合把授权 URL 交给客户端用 window.open 打开）。
 *
 * 登录后：用授权码换 STS 临时凭据 → 调 `client-permission-validate`（SDK 签名）
 * 拿到账号自己的网关 base + Basic appKey/appSecret。刷新令牌每次轮换，DPoP 私钥
 * 必须随 refresh 一起持久化。
 *
 * @module dsh-codearts/officeace/login
 */

import { createHash, randomBytes } from 'node:crypto'
import { newDPoPPrivateJWK, signDpopProof, type DPoPPrivateJWK } from '../dpop.ts'
import { signV4 } from './signer.ts'
import {
  AUTH_BASE,
  CLOUD_BASE,
  CLIENT_ID,
  EARLY_MS,
  EXPIRED_TOKEN_CODES,
  POLL_MS,
  REDIRECT_URI,
  SIGN_IN_MS,
  TOKEN_URL,
  USED_TOKEN_CODES,
  type OfficeAceAccount,
} from './protocol.ts'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const b64u = (buf: Buffer | string): string => Buffer.from(buf).toString('base64url')

export function pkce(): { verifier: string; challenge: string } {
  const verifier = b64u(randomBytes(32))
  const challenge = b64u(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

/** 取登录 state（一次性，绑定后续轮询的授权码）。 */
export async function fetchState(): Promise<string> {
  const res = await fetch(`${CLOUD_BASE}/v1/claw/auth/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(20000),
  })
  const text = await res.text()
  let state = ''
  try {
    state = String((JSON.parse(text) as { state?: string }).state ?? '')
  } catch {
    /* ignore */
  }
  if (!state) throw new Error(`OfficeAce 登录未取到 state（HTTP ${res.status}）`)
  return state
}

/** 构造华为云授权页 URL（交给客户端 window.open 打开）。 */
export function authorizeUrl(state: string, challenge: string): string {
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    code_challenge: challenge,
    code_challenge_method: 'SHA-256',
    state,
    scope: 'openid',
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
  })
  const inner = `${AUTH_BASE}/authui/v1/oauth2/authorize?${params.toString()}`
  const bg = 'https://res.hc-cdn.com/AgentArts-Console/26.4.7/hws/assets/login/bg2.png'
  const ad = 'https://res.hc-cdn.com/AgentArts-Console/26.4.7/hws/assets/login/ad2.png'
  return `${AUTH_BASE}/authui/login.html?service=${encodeURIComponent(inner)}&background_img_url=${encodeURIComponent(bg)}&portal_img_url=${encodeURIComponent(ad)}`
}

/** 轮询授权码：202=还没好；404=码已失效；成功返回 code。 */
export async function pollCode(state: string, deadline: number): Promise<string> {
  for (;;) {
    if (Date.now() > deadline) throw new Error('OfficeAce 登录超时')
    const res = await fetch(`${CLOUD_BASE}/v1/claw/auth/code?state=${encodeURIComponent(state)}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    })
    if (res.status === 202) {
      await sleep(POLL_MS)
      continue
    }
    if (res.status === 404) throw new Error('OfficeAce 授权码已失效，请重新发起登录')
    const text = await res.text()
    let json: any = null
    try {
      json = JSON.parse(text)
    } catch {
      /* ignore */
    }
    if (!res.ok) {
      await sleep(POLL_MS)
      continue
    }
    const code = String(json?.code ?? json?.authorization_code ?? '')
    if (!code) throw new Error(String(json?.error_msg ?? json?.error ?? '云端未返回授权码'))
    return code
  }
}

interface TokenCallResult {
  ok: boolean
  status: number
  json: any
  text: string
}

async function tokenCall(dpop: string, body: Record<string, string>): Promise<TokenCallResult> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', DPoP: dpop },
    body: new URLSearchParams(body).toString(),
    signal: AbortSignal.timeout(25000),
  })
  const text = await res.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    /* ignore */
  }
  return { ok: res.ok, status: res.status, json, text }
}

function expOfJwt(token: string): number {
  try {
    const p = String(token || '').split('.')[1]
    if (!p) return 0
    const exp = Number(JSON.parse(Buffer.from(p, 'base64url').toString('utf8')).exp)
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
  } catch {
    return 0
  }
}

function claimsOf(idToken: string): { sub: string; userName: string } {
  try {
    const parts = String(idToken || '').split('.')
    if (parts.length < 2) return { sub: '', userName: '' }
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return {
      sub: typeof p.sub === 'string' ? p.sub : '',
      userName:
        typeof p.preferred_username === 'string' ? p.preferred_username : typeof p.name === 'string' ? p.name : '',
    }
  } catch {
    return { sub: '', userName: '' }
  }
}

/** 把 token 端点返回合并进账号（临时凭据 + 轮换后的 refresh + 到期）。 */
export function mergeToken(a: Partial<OfficeAceAccount>, json: any): OfficeAceAccount {
  const c = (json?.credentials ?? {}) as Record<string, string>
  const claims = json?.id_token ? claimsOf(String(json.id_token)) : { sub: '', userName: '' }
  const refresh = String(json?.refresh_token ?? a.refresh ?? '')
  return {
    access: String(c.access_key_id ?? ''),
    secret: String(c.secret_access_key ?? ''),
    securityToken: String(c.security_token ?? ''),
    projectId: String(c.project_id ?? a.projectId ?? ''),
    expires: Date.parse(String(c.expiration ?? '')) || a.expires || 0,
    refresh,
    refreshExpiresAt:
      (json?.refresh_expires_at ? Date.parse(String(json.refresh_expires_at)) : 0) ||
      expOfJwt(refresh) ||
      a.refreshExpiresAt ||
      0,
    uid: claims.sub || a.uid || '',
    userName: claims.userName || a.userName || '',
  }
}

export async function exchangeCode(code: string, verifier: string, dpop: DPoPPrivateJWK): Promise<OfficeAceAccount> {
  const proof = signDpopProof(dpop, TOKEN_URL)
  const { ok, status, json, text } = await tokenCall(proof, {
    client_id: CLIENT_ID,
    code,
    code_verifier: verifier,
    grant_type: 'authorization_code',
    redirect_uri: REDIRECT_URI,
  })
  if (!ok || !json) {
    const msg = String(json?.error_description ?? json?.error_msg ?? json?.error ?? text.slice(0, 200))
    throw new Error(`OfficeAce 换取 token 失败（HTTP ${status}）${msg ? `：${msg}` : ''}`)
  }
  const c = json.credentials ?? json
  if (!c?.access_key_id || !c?.secret_access_key) throw new Error('OfficeAce 换取 token 未返回凭据')
  return {
    ...mergeToken({}, {
      credentials: c,
      refresh_token: json.refresh_token,
      id_token: json.id_token,
      refresh_expires_at: json.refresh_expires_at,
    }),
    dpopPrivateJwk: dpop,
  }
}

/** 用 refresh_token 续期（每次轮换；DPoP 私钥复用）。 */
export async function refreshAccount(a: OfficeAceAccount): Promise<OfficeAceAccount> {
  if (!a.refresh || !a.dpopPrivateJwk) throw new Error('该 OfficeAce 账号没有可续期的 refresh_token')
  if (a.refreshExpiresAt && Date.now() >= a.refreshExpiresAt) {
    throw Object.assign(new Error('该 OfficeAce 账号的登录已过期，请重新登录'), { signIn: 'expired' })
  }
  const proof = signDpopProof(a.dpopPrivateJwk, TOKEN_URL)
  const { ok, status, json, text } = await tokenCall(proof, {
    client_id: CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: a.refresh,
  })
  if (!ok || !json?.credentials) {
    const code = String(json?.error_code ?? json?.error ?? status)
    const msg = String(json?.error_msg ?? json?.error_description ?? text.slice(0, 200) ?? '')
    if (EXPIRED_TOKEN_CODES.some((c) => code.includes(c))) {
      throw Object.assign(new Error(`OfficeAce 刷新令牌已过期（${code}${msg ? ' · ' + msg : ''}），请重新登录`), {
        signIn: 'expired',
      })
    }
    if (USED_TOKEN_CODES.some((c) => code.includes(c))) {
      throw Object.assign(new Error(`OfficeAce 刷新令牌已被使用（${code}）`), { retryable: true })
    }
    throw new Error(`OfficeAce 刷新 token 失败：${code}${msg ? ' · ' + msg : ''}`)
  }
  const next = mergeToken(a, json)
  return { ...a, ...next, dpopPrivateJwk: a.dpopPrivateJwk }
}

/** 正在进行的刷新（按 refresh_token 去重，避免并发刷新把令牌轮换两次）。 */
const refreshing = new Map<string, Promise<OfficeAceAccount>>()

/**
 * 临时凭据（STS）临近到期时刷新并可选落盘。刷新失败则原样返回旧账号
 * （聊天用 Basic 密钥不受影响；只有积分/签名类会失败）。
 */
export async function ensureFresh(
  account: OfficeAceAccount,
  save?: (next: OfficeAceAccount) => void,
): Promise<OfficeAceAccount> {
  if (!account.expires || Date.now() < account.expires - EARLY_MS) return account
  if (!account.refresh || !account.dpopPrivateJwk) return account
  const key = account.refresh
  let pending = refreshing.get(key)
  if (pending === undefined) {
    pending = refreshAccount(account)
      .then((next) => {
        save?.(next)
        return next
      })
      .finally(() => refreshing.delete(key))
    refreshing.set(key, pending)
  }
  try {
    return await pending
  } catch {
    return account
  }
}

export interface PermissionInfo {
  accountId: string
  appKey: string
  appSecret: string
  baseUrl: string
}

/** 问控制面：这个账号该用哪个网关、哪把 Basic 密钥。 */
export async function permission(a: OfficeAceAccount): Promise<PermissionInfo> {
  const url = `${CLOUD_BASE}/v1/claw/client-permission-validate`
  const headers = signV4({
    method: 'GET',
    url,
    credential: { accessKey: a.access, secretKey: a.secret, securityToken: a.securityToken, projectId: a.projectId },
    contentType: 'application/json;charset=utf8',
  })
  const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(20000) })
  const text = await res.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    /* ignore */
  }
  if (!res.ok) throw new Error(`OfficeAce 权限校验失败：${json?.error_msg ?? json?.error_code ?? 'HTTP ' + res.status}`)
  const mi = json?.model_info ?? json?.subscription?.model_info ?? json?.modelInfo ?? null
  const host = String(mi?.model_api_url_base ?? '')
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '')
  return {
    accountId: String(json?.account_id ?? a.uid ?? ''),
    appKey: String(mi?.model_auth_info?.model_app_key ?? ''),
    appSecret: String(mi?.model_auth_info?.model_app_secret ?? ''),
    baseUrl: host ? `https://${host}/v2` : '',
  }
}

export interface LoginSession {
  /** 交给客户端 window.open 的授权页 URL。 */
  url: string
  /** resolve 时账号已带 appKey/appSecret/baseUrl，可直接落盘。 */
  promise: Promise<OfficeAceAccount>
}

/** 起一段登录：立即返回授权 URL，轮询在后台进行。 */
export async function startLogin(): Promise<LoginSession> {
  const state = await fetchState()
  const { verifier, challenge } = pkce()
  const dpop = newDPoPPrivateJWK()
  const url = authorizeUrl(state, challenge)
  const promise = (async (): Promise<OfficeAceAccount> => {
    const code = await pollCode(state, Date.now() + SIGN_IN_MS)
    const base = await exchangeCode(code, verifier, dpop)
    const perm = await permission(base)
    return { ...base, appKey: perm.appKey, appSecret: perm.appSecret, baseUrl: perm.baseUrl, uid: perm.accountId || base.uid }
  })()
  return { url, promise }
}
