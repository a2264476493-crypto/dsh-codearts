/**
 * OfficeAce（华为云果办 / AgentArts 模型网关）协议常量与账号类型。
 *
 * 端点与签名方式源自 OfficeAce 官方客户端行为（经 magpie-officeace-plugin /
 * officeace2api 整理）。这里只放参数与类型，不放业务逻辑：
 *  - 控制面（开通情况、可用网关/密钥）：AgentArts 控制面，SDK-HMAC-SHA256；
 *  - 订阅/积分：账号自己的网关 host，V11-HMAC-SHA256；
 *  - 对话/模型列表：账号网关，OpenAI 兼容 + Basic(appKey:appSecret)。
 *
 * @module dsh-codearts/officeace/protocol
 */

import type { DPoPPrivateJWK } from '../dpop.ts'

export const OFFICEACE_PROVIDER = 'officeace'
export const OFFICEACE_DISPLAY_NAME = 'OfficeAce'

export const CLOUD_BASE = 'https://agentarts.cn-southwest-2.myhuaweicloud.com'
export const AUTH_BASE = 'https://auth.huaweicloud.com'
export const TOKEN_URL = 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens'
export const CLIENT_ID = 'pdp5_for_agentarts'
export const REDIRECT_URI = `${CLOUD_BASE}/v1/claw/auth/callback`
export const REGION = 'cn-southwest-2'
export const SCOPE_SERVICE = 'apic'

export const DEFAULT_GATEWAY = 'https://modelgw-0004.officeace.cn-southwest-2.huaweicloud-agentarts.com'
export const USER_AGENT = 'DSH-OfficeAce/0.1.0'

export const POLL_MS = 2500
export const SIGN_IN_MS = 5 * 60 * 1000
export const EARLY_MS = 10 * 60 * 1000

/** 刷新令牌被别人花掉（轮换现象），重读磁盘再试即可。 */
export const USED_TOKEN_CODES = ['STS5.1807']
/** 刷新令牌自身的到期，只能重新登录。 */
export const EXPIRED_TOKEN_CODES = ['STS5.1806']

/** 一个已保存的 OfficeAce 账号（凭据 + 账号自己的网关信息）。 */
export interface OfficeAceAccount {
  /** 临时 AK（控制面/订阅签名用），约 1 天到期。 */
  access: string
  /** 临时 SK。 */
  secret: string
  /** STS security token。 */
  securityToken: string
  /** 华为云 project id（部分签名需要）。 */
  projectId: string
  /** 临时凭据到期时间（ms）。 */
  expires: number
  /** 刷新令牌（每次刷新轮换）。 */
  refresh: string
  /** 刷新令牌自身到期（ms）。 */
  refreshExpiresAt: number
  /** 稳定账号 id。 */
  uid: string
  /** 账号显示名。 */
  userName: string
  /** 网关 Basic 鉴权的 appKey。 */
  appKey?: string
  /** 网关 Basic 鉴权的 appSecret。 */
  appSecret?: string
  /** 账号网关 base（以 /v2 结尾）。 */
  baseUrl?: string
  /** DPoP 私钥（JPK），随 refresh 一起持久化。 */
  dpopPrivateJwk?: DPoPPrivateJWK
  /** 是否启用（停用的账号不参与轮转；缺省视为启用）。 */
  enabled?: boolean
  /** 用户自定义备注（可选；卡片显示优先于 userName）。 */
  label?: string
  /** 落盘时间（ms），供卡片显示「保存于 …」。 */
  storedAt?: number
}
