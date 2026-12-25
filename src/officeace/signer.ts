/**
 * 华为云两种请求签名（OfficeAce 用）：
 *  - SDK-HMAC-SHA256：控制面（`/v1/claw/*`），SK 直接当密钥；
 *  - V11-HMAC-SHA256：订阅 API（`/v1/subscription`），签名密钥按 region/服务
 *    作用域派生：HMAC(HMAC(AK, SK), scope + 0x01)[0..32]。
 *
 * 移植自 magpie-officeace-plugin 的 signer（MIT 生态、非官方）。
 *
 * @module dsh-codearts/officeace/signer
 */

import { createHash, createHmac } from 'node:crypto'
import { REGION, SCOPE_SERVICE } from './protocol.ts'

export interface HmacCredential {
  accessKey: string
  secretKey: string
  securityToken?: string
  projectId?: string
}

export interface SignOptions {
  method: string
  url: string
  credential: HmacCredential
  bodyText?: string
  headers?: Record<string, string>
  contentType?: string
  sdkDateOverride?: string
  region?: string
}

export const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex')
export const hmacHex = (key: string, data: string): string => createHmac('sha256', key).update(data).digest('hex')

const rfc3986 = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

export function sdkDate(): string {
  return new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
}

function canonicalUri(url: URL): string {
  let p = url.pathname
    .split('/')
    .map((seg) => rfc3986(decodeURIComponent(seg)))
    .join('/')
  if (!p.endsWith('/')) p += '/'
  return p
}

function canonicalQuery(url: URL): string {
  const pairs: [string, string][] = []
  url.searchParams.forEach((v, k) => pairs.push([k, v]))
  pairs.sort(([a, b], [c, d]) => (a === c ? b.localeCompare(d) : a.localeCompare(c)))
  return pairs.map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).join('&')
}

function signedHeaders(headers: Record<string, string>): { norm: Record<string, string>; names: string[] } {
  const norm: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) norm[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ')
  const names = Object.keys(norm).sort()
  return { norm, names }
}

function canonicalRequest(
  method: string,
  url: URL,
  norm: Record<string, string>,
  names: string[],
  payloadHash: string,
): string {
  const head = names.map((n) => `${n}:${norm[n]}`).join('\n') + '\n'
  return [method.toUpperCase(), canonicalUri(url), canonicalQuery(url), head, names.join(';'), payloadHash].join('\n')
}

function commonHeaders(
  out: Record<string, string>,
  url: string,
  credential: HmacCredential,
  contentType?: string,
  sdkDateOverride?: string,
): Record<string, string> {
  out['X-Sdk-Date'] = sdkDateOverride ?? sdkDate()
  if (credential.securityToken) out['X-Security-Token'] = credential.securityToken
  out.Host = new URL(url).host
  if (contentType) out['Content-Type'] = contentType
  if (credential.projectId) out['X-Project-ID'] = credential.projectId
  return out
}

export function signV4(opts: SignOptions): Record<string, string> {
  const out = commonHeaders({ ...(opts.headers ?? {}) }, opts.url, opts.credential, opts.contentType, opts.sdkDateOverride)
  const { norm, names } = signedHeaders(out)
  const cr = canonicalRequest(opts.method, new URL(opts.url), norm, names, sha256Hex(opts.bodyText ?? ''))
  const sts = ['SDK-HMAC-SHA256', norm['x-sdk-date'], sha256Hex(cr)].join('\n')
  out.Authorization =
    `SDK-HMAC-SHA256 Access=${opts.credential.accessKey}, SignedHeaders=${names.join(';')}, ` +
    `Signature=${hmacHex(opts.credential.secretKey, sts)}`
  return out
}

export function signV11(opts: SignOptions): Record<string, string> {
  const region = opts.region ?? REGION
  const out = commonHeaders({ ...(opts.headers ?? {}) }, opts.url, opts.credential, opts.contentType, opts.sdkDateOverride)
  const { norm, names } = signedHeaders(out)
  const date = norm['x-sdk-date']
  const scope = `${date.slice(0, 8)}/${region}/${SCOPE_SERVICE}`
  const cr = canonicalRequest(opts.method, new URL(opts.url), norm, names, sha256Hex(opts.bodyText ?? ''))
  const sts = ['V11-HMAC-SHA256', date, scope, sha256Hex(cr)].join('\n')
  const step1 = createHmac('sha256', opts.credential.accessKey).update(opts.credential.secretKey).digest()
  const seed = Buffer.concat([Buffer.from(scope, 'utf8'), Buffer.from([1])])
  const signingKey = createHmac('sha256', step1).update(seed).digest().subarray(0, 32).toString('hex')
  out.Authorization =
    `V11-HMAC-SHA256 Credential=${opts.credential.accessKey}/${scope}, SignedHeaders=${names.join(';')}, ` +
    `Signature=${hmacHex(signingKey, sts)}`
  return out
}
