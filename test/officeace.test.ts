import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fitChatBody } from '../src/officeace/upstream.ts'
import { formatOfficeAceModelName, toCatalogModels } from '../src/officeace/catalog.ts'
import { hmacHex, signV4, signV11 } from '../src/officeace/signer.ts'
import { mergeToken } from '../src/officeace/login.ts'
import type { ControlResult } from '../src/officeace/upstream.ts'
import {
  accountsHandler,
  claimHandler,
  contextWindowHandler,
  creditsHandler,
  dockHandler,
  loginStartHandler,
  loginStatusHandler,
  maxTokensHandler,
  modelsHandler,
  modelsSelectionHandler,
  refreshModelsHandler,
  statusHandler,
  testModelHandler,
  unavailableModelsHandler,
  isOfficeAceModelUnavailable,
} from '../src/officeace/routes.ts'
import { buildOfficeAceCatalog } from '../src/officeace/register.ts'
import type { OfficeAceRoutesDeps } from '../src/officeace/routes.ts'
import {
  OfficeAceCreditCache,
  claimOutcomeOf,
  loadOfficeAceCredits,
  parseOfficeAceSubscription,
  parseOfficeAceUsageLedger,
} from '../src/officeace/credits.ts'
import {
  clearOfficeAceUnavailable,
  markOfficeAceUnavailable,
  readOfficeAceUnavailable,
  officeAceAccountId,
  readActiveOfficeAceId,
  readOfficeAceAccounts,
  readOfficeAceEnabledModels,
  readOfficeAceModelsConfig,
  readOfficeAceSettings,
  writeOfficeAceAccount,
  writeOfficeAceEnabledModels,
  writeOfficeAceExtraSelection,
} from '../src/officeace/store.ts'
import { officeAceUsageSnapshot } from '../src/officeace/usage.ts'
import { createOfficeAceShim } from '../src/officeace/shim.ts'
import type { OfficeAceAccount } from '../src/officeace/protocol.ts'
import type { CodeArtsCreditSnapshot } from '../src/credits.ts'
import type { UsageSnapshot } from '../src/usage.ts'

function fakeReq(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): never {
  const ee = new EventEmitter() as EventEmitter & { method: string; url: string; headers: Record<string, string> }
  ee.method = method
  ee.url = url
  ee.headers = headers
  process.nextTick(() => {
    if (body !== undefined) ee.emit('data', Buffer.from(JSON.stringify(body)))
    ee.emit('end')
  })
  return ee as never
}

function fakeRes() {
  const res = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: '',
    writeHead(s: number, h?: Record<string, string>) {
      this.statusCode = s
      Object.assign(this.headers, h ?? {})
    },
    setHeader(k: string, v: string) {
      this.headers[k] = v
    },
    end(b?: unknown) {
      this.body = typeof b === 'string' ? b : b === undefined ? '' : String(b)
    },
  }
  return res
}

function makeAccount(uid: string, overrides: Partial<OfficeAceAccount> = {}): OfficeAceAccount {
  return {
    uid,
    userName: `user-${uid}`,
    access: `ak-${uid}`,
    secret: `sk-${uid}`,
    securityToken: `st-${uid}`,
    projectId: 'proj-1',
    expires: Date.now() + 24 * 3_600_000,
    refresh: `refresh-${uid}`,
    refreshExpiresAt: Date.now() + 7 * 24 * 3_600_000,
    appKey: `appkey-${uid}`,
    appSecret: `appsecret-${uid}`,
    baseUrl: `https://gw-${uid}.example.com/v2`,
    enabled: true,
    ...overrides,
  }
}

function fakeSnapshot(remain = 100): CodeArtsCreditSnapshot {
  return {
    credits: {
      planName: '个人体验版',
      planNameEn: 'Trial',
      specCode: 'trial',
      planStatus: 'active',
      isCreditPackage: true,
      total: { total: 300, used: 300 - remain, remain, expiring: 0 },
      fetchedAt: Date.now(),
    },
    welfare: { claimable: true, claimedToday: false, amount: 50 },
  } as CodeArtsCreditSnapshot
}

function fakeCache(map: Record<string, { ok?: CodeArtsCreditSnapshot; error?: string }> = {}) {
  const get = vi.fn(async (a: OfficeAceAccount) => {
    const entry = map[officeAceAccountId(a)]
    if (entry?.error !== undefined) return { phase: 'error' as const, message: entry.error, at: Date.now() }
    return { phase: 'ok' as const, value: entry?.ok ?? fakeSnapshot(), at: Date.now() }
  })
  const invalidate = vi.fn()
  return { cache: { get, invalidate } as unknown as OfficeAceCreditCache, get, invalidate }
}

async function tempUsageSnapshot(home: string): Promise<UsageSnapshot> {
  return officeAceUsageSnapshot(home)
}

let tempHome = ''
let prevDshHome: string | undefined

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'oa-test-home-'))
  prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = tempHome
})

afterEach(() => {
  if (prevDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevDshHome
  rmSync(tempHome, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

function baseDeps(overrides: Partial<OfficeAceRoutesDeps> = {}): OfficeAceRoutesDeps {
  const { cache } = fakeCache()
  return {
    models: () => [
      { id: 'm1', name: 'M1 · x0.79', contextWindow: 131_072, maxTokens: 8192, supportsImages: false, ratio: 'x0.79' } as never,
      { id: 'm2', name: 'M2', contextWindow: 65_536, maxTokens: 4096, supportsImages: true } as never,
    ],
    creditsCache: cache,
    usageSnapshot: () => tempUsageSnapshot(tempHome),
    logger: { warn: () => {} },
    ...overrides,
  }
}

describe('officeace fitChatBody', () => {
  it('keeps thinking params for glm-5.3, adds thinking enabled and bumps max_tokens', () => {
    const out = JSON.parse(
      fitChatBody(
        JSON.stringify({ model: 'glm-5.3', messages: [], reasoning_effort: 'high', max_tokens: 100 }),
      ),
    )
    expect(out.thinking).toEqual({ type: 'enabled' })
    expect(out.reasoning_effort).toBe('high')
    expect(out.max_tokens).toBe(100 + 1024)
  })

  it('uses official default effort when none given and never sends disabled to non-disableable models', () => {
    const glmDefault = JSON.parse(fitChatBody(JSON.stringify({ model: 'glm-5.3', messages: [], stream: true })))
    expect(glmDefault.thinking).toEqual({ type: 'enabled' })
    expect(glmDefault.reasoning_effort).toBe('low')
    expect(glmDefault.stream_options).toEqual({ include_usage: true })

    const glmOff = JSON.parse(fitChatBody(JSON.stringify({ model: 'glm-5.3', messages: [], thinking: { type: 'disabled' } })))
    expect(glmOff.thinking).toEqual({ type: 'enabled' })
    expect(glmOff.reasoning_effort).toBe('low')

    const glm52Off = JSON.parse(fitChatBody(JSON.stringify({ model: 'glm-5.2', messages: [], reasoning_effort: 'off' })))
    expect(glm52Off.thinking).toEqual({ type: 'disabled' })
    expect(glm52Off.reasoning_effort).toBeUndefined()
  })

  it('sends effort-only reasoning_effort for kimi-k3 family without thinking field', () => {
    const out = JSON.parse(fitChatBody(JSON.stringify({ model: 'kimi-k3', messages: [], thinking: { type: 'enabled' }, reasoning_effort: 'max' })))
    expect(out.thinking).toBeUndefined()
    expect(out.reasoning_effort).toBe('max')
  })

  it('clamps temperature/top_p and adds stream_options when streaming', () => {
    const out = JSON.parse(fitChatBody(JSON.stringify({ model: 'x', messages: [], temperature: 5, top_p: 2, stream: true })))
    expect(out.temperature).toBe(2)
    expect(out.top_p).toBe(1)
    expect(out.stream_options).toEqual({ include_usage: true })
  })

  it('passes through non-JSON unchanged', () => {
    expect(fitChatBody('not json')).toBe('not json')
  })
})

describe('officeace catalog mapping', () => {
  it('filters inactive models and fills defaults', () => {
    const models = toCatalogModels([
      { id: 'a', status: 'active' },
      { id: 'b', status: 'deprecated' },
      { id: 'c', max_input_tokens: 1000, max_output_tokens: 50 },
    ])
    expect(models.map((m) => m.id)).toEqual(['a', 'c'])
    expect(models[0].contextWindow).toBe(131_072)
    expect(models[1].contextWindow).toBe(1000)
    expect(models[1].maxTokens).toBe(50)
    expect(models[0].supportsImages).toBe(false)
  })

  it('dedupes case-insensitive ids keeping larger context window and prettifies names', () => {
    const models = toCatalogModels([
      { id: 'GLM-5.4', context_length: 131072 },
      { id: 'glm-5.4', context_length: 1000000 },
      { id: 'kimi-k3.1-pro-highspeed' },
      { id: 'openpangu-2.1-pro' },
      { id: 'deepseek-v4.1-flash-1017' },
    ])
    expect(models.map(m => m.id)).toEqual(['glm-5.4', 'kimi-k3.1-pro-highspeed', 'openpangu-2.1-pro', 'deepseek-v4.1-flash-1017'])
    expect(models[0].contextWindow).toBe(1_000_000)
    expect(formatOfficeAceModelName('glm-5.3-flash')).toBe('GLM-5.3-Flash')
    expect(models[1].name).toBe('Kimi-K3.1-Pro-Highspeed')
    expect(models[2].name).toBe('openPangu-2.1-Pro')
    expect(models[3].name).toBe('DeepSeek-V4.1-Flash-1017')
  })

  it('aligns official context window, thinking levels and image support', () => {
    const models = toCatalogModels([
      { id: 'glm-5.3', context_length: null, max_input_tokens: null },
      { id: 'glm-5.3-flash', context_length: 200_000 },
      { id: 'glm-5.2' },
      { id: 'deepseek-v4.1-flash-1017' },
      { id: 'kimi-k3' },
      { id: 'openpangu-2.1-pro' },
      { id: 'glm-5.4', context_length: 1_048_576 },
    ])
    const byId = new Map(models.map(m => [m.id, m]))
    expect(byId.get('glm-5.3')?.contextWindow).toBe(1_000_000)
    expect(byId.get('glm-5.3')?.supportsImages).toBe(false)
    expect(byId.get('glm-5.3')?.thinking?.strengths).toEqual(['low', 'high', 'max'])
    expect(byId.get('glm-5.3-flash')?.contextWindow).toBe(1_000_000)
    expect(byId.get('glm-5.3-flash')?.supportsImages).toBe(true)
    expect(byId.get('glm-5.2')?.contextWindow).toBe(196_608)
    expect(byId.get('glm-5.2')?.thinking?.strengths).toEqual(['off', 'high', 'max'])
    expect(byId.get('deepseek-v4.1-flash-1017')?.supportsImages).toBe(true)
    expect(byId.get('kimi-k3')?.supportsImages).toBe(true)
    expect(byId.get('kimi-k3')?.thinking?.strengths).toEqual(['low', 'high', 'max'])
    expect(byId.get('openpangu-2.1-pro')?.contextWindow).toBe(512_000)
    expect(byId.get('openpangu-2.1-pro')?.thinking).toBeUndefined()
    expect(byId.get('glm-5.4')?.contextWindow).toBe(1_048_576)
  })
})

describe('officeace signer', () => {
  it('hmacHex returns 64 hex chars', () => {
    expect(hmacHex('key', 'data')).toMatch(/^[0-9a-f]{64}$/)
  })
  it('signV4 emits SDK-HMAC-SHA256 with the given credential', () => {
    const h = signV4({
      method: 'GET',
      url: 'https://example.com/v1/x?a=1',
      credential: { accessKey: 'AK', secretKey: 'SK' },
      sdkDateOverride: '20260101T000000Z',
    })
    expect(h.Authorization).toContain('SDK-HMAC-SHA256 Access=AK')
    expect(h['X-Sdk-Date']).toBe('20260101T000000Z')
    expect(h.Host).toBe('example.com')
  })
  it('signV11 derives the region/apic scope', () => {
    const h = signV11({
      method: 'GET',
      url: 'https://example.com/v1/subscription',
      credential: { accessKey: 'AK', secretKey: 'SK' },
      sdkDateOverride: '20260101T000000Z',
    })
    expect(h.Authorization).toContain('V11-HMAC-SHA256 Credential=AK/20260101/cn-southwest-2/apic')
  })
})

describe('officeace mergeToken', () => {
  it('folds credentials + refresh token', () => {
    const a = mergeToken(
      {},
      {
        credentials: { access_key_id: 'A', secret_access_key: 'S', security_token: 'T', expiration: '2030-01-01T00:00:00Z' },
        refresh_token: 'r',
      },
    )
    expect(a.access).toBe('A')
    expect(a.secret).toBe('S')
    expect(a.refresh).toBe('r')
    expect(a.expires).toBeGreaterThan(0)
  })
})

describe('officeace subscription parsing & claim outcome', () => {
  const now = new Date(2026, 11, 25, 12, 0, 0).getTime() // 2026-12-25 12:00 local

  it('treats current_value as USED credits (reconciled with usage consumed_amount), ignores expired bonus', () => {
    const sub = {
      skus: [{ sku_name: '个人付费版', sku_code: 'p1', points: '500', current_value: '450', subscribe_status: 'SUBSCRIBED', effective_time: '2026-12-20T00:00:00Z', expired_time: '2027-01-20T00:00:00Z' }],
      bonus_skus: [
        // 当日签到：已用 10 点 → 剩 40 点，今晚 23:59:59 到期 → 临期 40
        { activity_id: 'bonus-daily-checkin-2026', activity_name: '每日签到有礼', cbc_resource_id: 'bonus:x:daily', points: '50', current_value: '10', status: 'SUBSCRIBED', effective_time: new Date(2026, 11, 25, 9, 0, 0).toISOString(), expired_time: new Date(2026, 11, 25, 23, 59, 59).toISOString() },
        // 昨天已过期但仍残留 SUBSCRIBED 的礼包：必须剔除
        { activity_id: 'bonus-daily-checkin-2026', activity_name: '每日签到有礼', cbc_resource_id: 'bonus:y:daily', points: '50', current_value: '0', status: 'SUBSCRIBED', effective_time: new Date(2026, 11, 24, 9, 0, 0).toISOString(), expired_time: new Date(2026, 11, 24, 23, 59, 59).toISOString() },
        // 远期礼包：已用 275 → 剩 25，有效但不临期
        { activity_id: 'bonus-new-user-2026', activity_name: '新用户福利', points: '300', current_value: '275', status: 'SUBSCRIBED', effective_time: '2026-12-04T09:04:02Z', expired_time: '2027-01-03T09:04:02Z' },
      ],
    }
    const snap = parseOfficeAceSubscription(sub, now)
    // 总额 500 + 50 + 300 = 850；已用 450 + 10 + 275 = 735；剩余 50 + 40 + 25 = 115
    expect(snap.credits.total.total).toBe(850)
    expect(snap.credits.total.remain).toBeCloseTo(115, 6)
    expect(snap.credits.total.used).toBeCloseTo(735, 6)
    expect(snap.credits.total.expiring).toBe(40)
    expect(snap.credits.planName).toBe('个人付费版')
    expect(snap.credits.planStatus).toBe('active')
    expect(snap.credits.periodEnd).toBe('2027-01-20')
    expect(snap.planExpireAt).toBe(Date.parse('2027-01-20T00:00:00Z'))
    expect(snap.expiringAt).toBe(new Date(2026, 11, 25, 23, 59, 59).getTime())
    expect(snap.welfare?.claimedToday).toBe(true)
    expect(snap.welfare?.claimable).toBe(false)
    expect(snap.welfare?.amount).toBe(50)
  })

  it('matches real trial-plan payload (skus has no points; 300 new-user used 277.03 + 50 checkin used 5.11 => remain ~67.86)', () => {
    const sub = {
      skus: [{ sku_name: '个人体验版', sku_code: 'officeace.personal.package.trial', subscribe_status: 'SUBSCRIBED', expired_time: '2027-01-04T09:04:02.118Z' }],
      bonus_skus: [
        { activity_id: 'bonus-new-user-2026', activity_name: '新用户专属福利', points: '300', current_value: '277.03078904109594', status: 'SUBSCRIBED', effective_time: '2026-12-04T09:04:02.528Z', expired_time: '2027-01-03T09:04:02.528Z' },
        { activity_id: 'bonus-daily-checkin-2026', activity_name: '每日签到有礼', cbc_resource_id: 'bonus:daily', points: '50', current_value: '5.112481047370544', status: 'SUBSCRIBED', effective_time: new Date(2026, 11, 25, 16, 18, 3).toISOString(), expired_time: new Date(2026, 11, 25, 23, 59, 59).toISOString() },
      ],
    }
    const evening = new Date(2026, 11, 25, 21, 44, 0).getTime()
    const snap = parseOfficeAceSubscription(sub, evening)
    expect(snap.credits.total.total).toBeCloseTo(350, 6)
    expect(snap.credits.total.used).toBeCloseTo(282.1432700884665, 6)
    expect(snap.credits.total.remain).toBeCloseTo(67.8567299115335, 6)
    expect(snap.credits.total.expiring).toBeCloseTo(44.887518952629456, 6)
    expect(snap.expiringAt).toBe(new Date(2026, 11, 25, 23, 59, 59).getTime())
    expect(snap.welfare?.claimedToday).toBe(true)
  })

  it('marks claimedToday false when only yesterday check-in exists', () => {
    const sub = {
      skus: [],
      bonus_skus: [
        { activity_id: 'bonus-daily-checkin-2026', cbc_resource_id: 'bonus:x:daily', points: '50', current_value: '0', status: 'SUBSCRIBED', effective_time: new Date(2026, 11, 24, 9, 0, 0).toISOString(), expired_time: new Date(2026, 11, 24, 23, 59, 59).toISOString() },
      ],
    }
    const snap = parseOfficeAceSubscription(sub, now)
    expect(snap.welfare?.claimedToday).toBe(false)
    expect(snap.welfare?.claimable).toBe(true)
    expect(snap.credits.total.remain).toBe(0)
  })

  it('claimOutcomeOf maps empty bonus_skus on HTTP 200 to already', () => {
    const already = claimOutcomeOf({ status: 200, ok: true, json: { bonus_skus: [] }, text: '{"bonus_skus":[]}' } as ControlResult)
    expect(already).toEqual({ ok: true, claimed: false, state: 'already', amount: 0, message: '' })

    const granted = claimOutcomeOf({ status: 200, ok: true, json: { bonus_skus: [{ points: '50' }] }, text: '' } as ControlResult)
    expect(granted.ok).toBe(true)
    expect(granted.claimed).toBe(true)
    expect(granted.state).toBe('claimed')
    expect(granted.amount).toBe(50)

    const bizErr = claimOutcomeOf({ status: 200, ok: true, json: { error_code: 'BIZ.001', error_msg: 'activity ended' }, text: '' } as ControlResult)
    expect(bizErr.ok).toBe(false)
    expect(bizErr.state).toBe('failed')
    expect(bizErr.message).toContain('activity ended')
  })

  it('parseOfficeAceUsageLedger groups hourly buckets into local days and ignores malformed items', () => {
    const now = new Date(2026, 11, 26, 14, 30, 0).getTime()
    const t1 = new Date(2026, 11, 26, 12, 0, 0).toISOString()
    const t2 = new Date(2026, 11, 26, 9, 0, 0).toISOString()
    const t3 = new Date(2026, 11, 25, 18, 0, 0).toISOString()
    const raw = {
      items: [
        { created_at: t1, consumed_amount: '2.427554', total_token: 227893 },
        { created_at: t2, consumed_amount: '21.113149', total_token: 72231 },
        { created_at: t3, consumed_amount: '0.136876', total_token: 16317 },
        { created_at: 'bad', consumed_amount: '9', total_token: 1 },
        null,
      ],
    }
    const ledger = parseOfficeAceUsageLedger(raw, now)
    expect(ledger).toBeDefined()
    expect(ledger?.todayCredits).toBeCloseTo(23.540703, 6)
    expect(ledger?.todayTokens).toBe(300124)
    expect(ledger?.days.map(d => d.date)).toEqual(['2026-12-26', '2026-12-25'])
    expect(ledger?.days[1]?.credits).toBeCloseTo(0.136876, 6)
    expect(ledger?.days[1]?.tokens).toBe(16317)
    expect(ledger?.buckets.map(b => b.at)).toEqual([Date.parse(t3), Date.parse(t2), Date.parse(t1)])
    // 接口报错/缺 items 时不给空账本，避免把「没拿到」误报成「今日 0 消耗」。
    expect(parseOfficeAceUsageLedger({ error_code: 'x', error_msg: 'boom' })).toBeUndefined()
    expect(parseOfficeAceUsageLedger(null)).toBeUndefined()
  })

  it('loadOfficeAceCredits attaches official usage ledger and still succeeds when usage API fails', async () => {
    const acct = makeAccount('usage-ok')
    const now = Date.now()
    const sub = {
      skus: [{ sku_name: '个人体验版', sku_code: 'officeace.personal.package.trial', subscribe_status: 'SUBSCRIBED' }],
      bonus_skus: [{ activity_id: 'bonus-daily-checkin-2026', cbc_resource_id: 'bonus:daily', points: '50', current_value: '3', status: 'SUBSCRIBED', effective_time: new Date(now - 3600_000).toISOString(), expired_time: new Date(now + 6 * 3600_000).toISOString() }],
    }
    const realFetch = globalThis.fetch
    let usageOk = true
    vi.stubGlobal('fetch', (async (input: unknown) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.endsWith('/v1/subscription/usage')) {
        if (!usageOk) return new Response(JSON.stringify({ error_code: 'OfficeAce.11020001' }), { status: 500 })
        return new Response(JSON.stringify({ items: [{ created_at: new Date(now).toISOString(), consumed_amount: '3.5', total_token: 1234 }] }), { status: 200 })
      }
      if (url.endsWith('/v1/subscription')) return new Response(JSON.stringify(sub), { status: 200 })
      return new Response('not found', { status: 404 })
    }) as typeof fetch)
    try {
      const withLedger = await loadOfficeAceCredits(acct)
      expect(withLedger.usageLedger?.todayCredits).toBeCloseTo(3.5, 6)
      expect(withLedger.usageLedger?.todayTokens).toBe(1234)
      expect(withLedger.credits.total.remain).toBeCloseTo(47, 6)

      usageOk = false
      const withoutLedger = await loadOfficeAceCredits(acct)
      expect(withoutLedger.usageLedger).toBeUndefined()
      expect(withoutLedger.credits.total.remain).toBeCloseTo(47, 6)
    } finally {
      vi.stubGlobal('fetch', realFetch)
    }
  })

  it('loadOfficeAceCredits throws friendly relogin message without upstream call when STS expired and unrefreshable', async () => {
    const expired = makeAccount('dead-sts', { expires: Date.now() - 60_000, refresh: '', dpopPrivateJwk: undefined })
    await expect(loadOfficeAceCredits(expired)).rejects.toThrow('登录凭证已过期')
  })

  it('OfficeAceCreditCache separates accounts, dedupes single-flight, and honors invalidate', async () => {
    let calls = 0
    const cache = new OfficeAceCreditCache({
      load: async (a) => {
        calls += 1
        await new Promise(r => setTimeout(r, 10))
        return fakeSnapshot(a.uid === 'a' ? 111 : 222)
      },
    })
    const a = makeAccount('a')
    const b = makeAccount('b')
    const [r1, r2] = await Promise.all([cache.get(a), cache.get(a)])
    expect(calls).toBe(1)
    expect(r1).toEqual(r2)
    const rb = await cache.get(b)
    expect(calls).toBe(2)
    expect(rb.phase === 'ok' && rb.value.credits.total.remain).toBe(222)
    cache.invalidate('a')
    await cache.get(a)
    expect(calls).toBe(3)
    await cache.get(b)
    expect(calls).toBe(3)
  })
})

describe('officeace routes (isolated temp DSH_HOME)', () => {
  it('status returns signed-in summary with models array, creditsByAccount and usage', async () => {
    const acct = writeAndRead(makeAccount('u1', { label: '主力号' }))
    const fc = fakeCache({ [officeAceAccountId(acct)]: { ok: fakeSnapshot(77) } })
    const deps = baseDeps({ creditsCache: fc.cache })
    const res = fakeRes()
    await statusHandler(deps)(fakeReq('GET', '/api/officeace/status'), res as never)
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.signedIn).toBe(true)
    expect(body.models).toHaveLength(2)
    expect(body.modelCount).toBe(2)
    expect(body.models[0].ratio).toBe('x0.79')
    expect(body.accounts[0].name).toBe('主力号')
    expect(body.accounts[0].active).toBe(true)
    expect(body.creditsByAccount[0].credits.credits.total.remain).toBe(77)
    expect(body.credits.credits.total.remain).toBe(77)
    expect(body.usage.today.requests).toBe(0)
    expect(Array.isArray(body.usage.slots)).toBe(true)
    expect(body.dock.credits).toBe(true)
    expect(body.dock.autoClaim).toBe(false)
  })

  it('status falls back display name when label and userName empty', async () => {
    writeAndRead(makeAccount('abcdef123456', { userName: '' }))
    const res = fakeRes()
    await statusHandler(baseDeps())(fakeReq('GET', '/api/officeace/status'), res as never)
    const body = JSON.parse(res.body)
    expect(body.accounts[0].name).toContain('abcdef12')
  })

  it('models rejects POST with 405', async () => {
    const res = fakeRes()
    await modelsHandler(baseDeps())(fakeReq('POST', '/api/officeace/models'), res as never)
    expect(res.statusCode).toBe(405)
  })

  it('models-selection GET/POST roundtrips enabled list and [] means all', async () => {
    const h = modelsSelectionHandler(baseDeps())
    const getRes = fakeRes()
    await h(fakeReq('GET', '/api/officeace/enabled-models'), getRes as never)
    const initial = JSON.parse(getRes.body).selection
    expect(initial.restricted).toBe(false)
    expect(initial.choices.every((c: { enabled: boolean }) => c.enabled)).toBe(true)
    expect(initial.choices[0].contextWindowDiscovered).toBe(131_072)

    const postRes = fakeRes()
    await h(fakeReq('POST', '/api/officeace/enabled-models', { enabledModels: ['m1'] }), postRes as never)
    expect(postRes.statusCode).toBe(200)
    expect(readOfficeAceEnabledModels()).toEqual(['m1'])
    const restricted = JSON.parse(postRes.body).selection
    expect(restricted.restricted).toBe(true)
    expect(restricted.choices[0].enabled).toBe(true)
    expect(restricted.choices[1].enabled).toBe(false)

    // 空数组 = 不限制 = 全部启用
    const emptyRes = fakeRes()
    await h(fakeReq('POST', '/api/officeace/enabled-models', { enabledModels: [] }), emptyRes as never)
    expect(JSON.parse(emptyRes.body).selection.restricted).toBe(false)
    expect(readOfficeAceEnabledModels()).toEqual([])

    // 跨源拒绝
    const csrf = fakeRes()
    await h(fakeReq('POST', '/api/officeace/enabled-models', { enabledModels: ['m1'] }, { host: '127.0.0.1:3080', origin: 'https://evil.example' }), csrf as never)
    expect(csrf.statusCode).toBe(403)
  })

  it('extra 型号勾选与自定义倍率独立保存，不与主模型 enabled 互相覆盖', async () => {
    writeOfficeAceEnabledModels([])
    writeOfficeAceExtraSelection(['glm-5.4'], { 'GLM-5.4': 0.49 })
    expect(readOfficeAceModelsConfig().extraEnabled).toEqual(['glm-5.4'])
    expect(readOfficeAceModelsConfig().extraRatios).toEqual({ 'glm-5.4': 0.49 })

    // 保存主模型勾选不应清掉额外配置
    writeOfficeAceEnabledModels(['m1'])
    let cfg = readOfficeAceModelsConfig()
    expect(cfg.enabled).toEqual(['m1'])
    expect(cfg.extraEnabled).toEqual(['glm-5.4'])
    expect(cfg.extraRatios).toEqual({ 'glm-5.4': 0.49 })

    // 走路由只提交 extraEnabled 时也不改主模型 enabled
    const deps = baseDeps({
      extraModels: () => [
        { id: 'glm-5.4', name: 'GLM-5.4', contextWindow: 200_000, maxTokens: 8192, supportsImages: false, ratio: 'x0.49' } as never,
      ],
      rates: () => ({ 'glm-5.3': 0.79 }),
    })
    const h = modelsSelectionHandler(deps)
    const postRes = fakeRes()
    await h(fakeReq('POST', '/api/officeace/enabled-models', { extraEnabled: ['glm-5.4'], extraRatios: { 'glm-5.4': 0.5 } }), postRes as never)
    expect(postRes.statusCode).toBe(200)
    cfg = readOfficeAceModelsConfig()
    expect(cfg.enabled).toEqual(['m1'])
    expect(cfg.extraRatios).toEqual({ 'glm-5.4': 0.5 })
    const body = JSON.parse(postRes.body)
    expect(body.extra.choices[0]).toMatchObject({ id: 'glm-5.4', available: true, enabled: true, officialRatio: false, customRatio: 0.5 })
    expect(body.selection.restricted).toBe(true)
    expect(body.selection.choices.map((c: { id: string; enabled: boolean }) => [c.id, c.enabled])).toEqual([['m1', true], ['m2', false]])

    // 空 body 400
    const bad = fakeRes()
    await h(fakeReq('POST', '/api/officeace/enabled-models', {}), bad as never)
    expect(bad.statusCode).toBe(400)
  })

  it('context-window and max-tokens overrides set and clear independently', async () => {
    const ctxH = contextWindowHandler(baseDeps())
    const maxH = maxTokensHandler(baseDeps())

    const r1 = fakeRes()
    await ctxH(fakeReq('POST', '/api/officeace/context-window', { id: 'm1', window: 196608 }), r1 as never)
    let sel = JSON.parse(r1.body).selection
    expect(sel.choices[0].contextWindowOverride).toBe(196608)
    expect(sel.choices[0].contextWindow).toBe(196608)
    expect(sel.choices[0].contextWindowDiscovered).toBe(131072)

    const r2 = fakeRes()
    await ctxH(fakeReq('POST', '/api/officeace/context-window', { id: 'm2', window: 32768 }), r2 as never)
    expect(readOfficeAceSettings().contextWindowOverrides).toEqual({ m1: 196608, m2: 32768 })

    const r3 = fakeRes()
    await ctxH(fakeReq('POST', '/api/officeace/context-window', { id: 'm1', window: null }), r3 as never)
    sel = JSON.parse(r3.body).selection
    expect(sel.choices[0].contextWindowOverride).toBeUndefined()
    expect(sel.choices[0].contextWindow).toBe(131072)
    expect(sel.choices[1].contextWindowOverride).toBe(32768)

    const r4 = fakeRes()
    await maxH(fakeReq('POST', '/api/officeace/max-tokens', { id: 'm1', tokens: 65536 }), r4 as never)
    expect(JSON.parse(r4.body).selection.choices[0].maxTokensOverride).toBe(65536)
    expect(readOfficeAceSettings().maxTokensOverrides).toEqual({ m1: 65536 })

    const bad = fakeRes()
    await ctxH(fakeReq('POST', '/api/officeace/context-window', { id: 'm1', window: -5 }), bad as never)
    expect(bad.statusCode).toBe(400)
  })

  it('claim route handles single outcome and batch results', async () => {
    writeOfficeAceAccount(makeAccount('a'))
    writeOfficeAceAccount(makeAccount('b', { enabled: false }), { activate: false })
    const calls: string[] = []
    const deps = baseDeps({
      claimOne: async (acct) => {
        calls.push(acct.uid)
        if (acct.uid === 'b') return { ok: true, claimed: false, state: 'already', amount: 0, message: '' }
        return { ok: true, claimed: true, state: 'claimed', amount: 50, message: '' }
      },
    })
    const h = claimHandler(deps)

    const single = fakeRes()
    await h(fakeReq('POST', '/api/officeace/claim', { id: 'b' }), single as never)
    expect(single.statusCode).toBe(200)
    expect(JSON.parse(single.body).state).toBe('already')
    expect(calls).toEqual(['b'])

    // 不带 id：只领启用账号 a（b 停用跳过），汇总 results
    calls.length = 0
    const all = fakeRes()
    await h(fakeReq('POST', '/api/officeace/claim', {}), all as never)
    expect(calls).toEqual(['a'])
    const allBody = JSON.parse(all.body)
    expect(allBody.claimed).toBe(true)
    expect(allBody.amount).toBe(50)
    expect(allBody.results).toHaveLength(1)
    expect(allBody.results[0].id).toBe('a')

    const missing = fakeRes()
    await h(fakeReq('POST', '/api/officeace/claim', { id: 'ghost' }), missing as never)
    expect(missing.statusCode).toBe(404)
  })

  it('accounts route switches active, toggles enabled, edits label and deletes', async () => {
    writeOfficeAceAccount(makeAccount('a', { label: '原备注' }))
    writeOfficeAceAccount(makeAccount('b'), { activate: false })
    const fc = fakeCache()
    const h = accountsHandler(baseDeps({ creditsCache: fc.cache }), new Map())

    const list = fakeRes()
    await h(fakeReq('GET', '/api/officeace/accounts'), list as never)
    expect(list.statusCode).toBe(200)
    const listed = JSON.parse(list.body).accounts as Record<string, unknown>[]
    expect(listed.find(a => a.id === 'a')).toMatchObject({
      expiresAt: expect.any(Number),
      refreshExpiresAt: expect.any(Number),
      storedAt: expect.any(Number),
    })

    const sw = fakeRes()
    await h(fakeReq('POST', '/api/officeace/accounts', { action: 'switch', id: 'b' }), sw as never)
    expect(sw.statusCode).toBe(200)
    expect(readActiveOfficeAceId()).toBe('b')

    const en = fakeRes()
    await h(fakeReq('POST', '/api/officeace/accounts', { id: 'a', enabled: false }), en as never)
    expect(en.statusCode).toBe(200)
    expect(readOfficeAceAccounts().find(a => a.uid === 'a')?.enabled).toBe(false)

    const meta = fakeRes()
    await h(fakeReq('POST', '/api/officeace/accounts', { action: 'meta', id: 'a', label: '工作号' }), meta as never)
    expect(meta.statusCode).toBe(200)
    expect(readOfficeAceAccounts().find(a => a.uid === 'a')?.label).toBe('工作号')

    const del = fakeRes()
    await h(fakeReq('DELETE', '/api/officeace/accounts?id=b'), del as never)
    expect(del.statusCode).toBe(200)
    expect(readOfficeAceAccounts().map(a => a.uid)).toEqual(['a'])
    expect(fc.invalidate).toHaveBeenCalledWith('b')
  })

  it('dock route persists display and autoclaim flags and rejects empty patch', async () => {
    const refreshLocal = vi.fn()
    const h = dockHandler({ refreshLocal })
    const get0 = fakeRes()
    await h(fakeReq('GET', '/api/officeace/dock'), get0 as never)
    expect(JSON.parse(get0.body).dock.credits).toBe(true)

    const post = fakeRes()
    await h(fakeReq('POST', '/api/officeace/dock', { credits: false, dock: { autoClaim: false } }), post as never)
    expect(post.statusCode).toBe(200)
    const body = JSON.parse(post.body)
    expect(body.dock.credits).toBe(false)
    expect(body.dock.autoClaim).toBe(false)
    expect(refreshLocal).not.toHaveBeenCalled()

    const empty = fakeRes()
    await h(fakeReq('POST', '/api/officeace/dock', {}), empty as never)
    expect(empty.statusCode).toBe(400)
  })

  it('login + login-status: normal login activates, relogin preserves active and flags conflict', async () => {
    writeOfficeAceAccount(makeAccount('u-a'))

    // 1) 普通添加账号：登录成功后设为当前账号
    const sessions = new Map()
    let nextLogin = makeAccount('u-b')
    const loginFn = vi.fn(async () => ({ url: 'https://auth.example/sess', promise: Promise.resolve(nextLogin) }))
    const startH = loginStartHandler(baseDeps({ startLogin: loginFn }), sessions)
    const statusH = loginStatusHandler(sessions)

    const addRes = fakeRes()
    await startH(fakeReq('POST', '/api/officeace/login', {}), addRes as never)
    const addId = JSON.parse(addRes.body).sessionId as string
    expect(addId).toBeTruthy()
    await new Promise(r => setTimeout(r, 20))

    const st1 = fakeRes()
    await statusH(fakeReq('GET', `/api/officeace/login-status?id=${addId}`), st1 as never)
    expect(JSON.parse(st1.body).status).toBe('ok')
    expect(readActiveOfficeAceId()).toBe('u-b')

    // 2) 重登 u-a（非当前 active）：不抢 active，conflict=false
    nextLogin = makeAccount('u-a')
    const reRes = fakeRes()
    await startH(fakeReq('POST', '/api/officeace/login', { account: 'u-a' }), reRes as never)
    await new Promise(r => setTimeout(r, 20))
    const st2 = fakeRes()
    await statusH(fakeReq('GET', `/api/officeace/login-status?id=${JSON.parse(reRes.body).sessionId}`), st2 as never)
    const st2Body = JSON.parse(st2.body)
    expect(st2Body.status).toBe('ok')
    expect(st2Body.conflict).toBe(false)
    expect(readActiveOfficeAceId()).toBe('u-b')
    expect(readOfficeAceAccounts().map(a => a.uid).sort()).toEqual(['u-a', 'u-b'])

    // 3) 重登 u-a 但登成了 u-c：conflict=true，u-c 作为新账号加入，active 仍是 u-b
    nextLogin = makeAccount('u-c')
    const conflictRes = fakeRes()
    await startH(fakeReq('POST', '/api/officeace/login', { account: 'u-a' }), conflictRes as never)
    await new Promise(r => setTimeout(r, 20))
    const st3 = fakeRes()
    await statusH(fakeReq('GET', `/api/officeace/login-status?id=${JSON.parse(conflictRes.body).sessionId}`), st3 as never)
    const st3Body = JSON.parse(st3.body)
    expect(st3Body.status).toBe('ok')
    expect(st3Body.conflict).toBe(true)
    expect(readActiveOfficeAceId()).toBe('u-b')
    expect(readOfficeAceAccounts().map(a => a.uid).sort()).toEqual(['u-a', 'u-b', 'u-c'])

    const unknown = fakeRes()
    await statusH(fakeReq('GET', '/api/officeace/login-status?id=nope'), unknown as never)
    expect(unknown.statusCode).toBe(404)
    expect(JSON.parse(unknown.body).status).toBe('unknown')
  })

  it('credits and refresh-models routes work with injected cache/deps', async () => {
    writeOfficeAceAccount(makeAccount('a'))
    const res = fakeRes()
    await creditsHandler(baseDeps())(fakeReq('GET', '/api/officeace/credits?force=1'), res as never)
    expect(JSON.parse(res.body).signedIn).toBe(true)

    const refreshModels = vi.fn(async () => {})
    const rRes = fakeRes()
    await refreshModelsHandler(baseDeps({ refreshModels }))(fakeReq('POST', '/api/officeace/refresh-models', {}), rRes as never)
    expect(rRes.statusCode).toBe(200)
    expect(refreshModels).toHaveBeenCalledTimes(1)
    expect(JSON.parse(rRes.body).models).toBe(2)
  })

  it('accounts add action starts login and activates new account on completion', async () => {
    writeOfficeAceAccount(makeAccount('old'))
    const startLogin = vi.fn(async () => ({ url: 'https://auth.example/add', promise: Promise.resolve(makeAccount('brand-new')) }))
    const sessions = new Map()
    const h = accountsHandler(baseDeps({ startLogin }), sessions)
    const res = fakeRes()
    await h(fakeReq('POST', '/api/officeace/accounts', { action: 'add' }), res as never)
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.ok).toBe(true)
    expect(body.url).toBe('https://auth.example/add')
    await new Promise(r => setTimeout(r, 20))
    expect(readOfficeAceAccounts().some(a => a.uid === 'brand-new')).toBe(true)
    expect(readActiveOfficeAceId()).toBe('brand-new')
  })
})

function writeAndRead(a: OfficeAceAccount): OfficeAceAccount {
  writeOfficeAceAccount(a)
  return a
}

describe('officeace shim failover & usage accounting', () => {
  it('enforces bearer token, fails over 429 to next account, and records SSE usage under winning account', async () => {
    const a1 = makeAccount('acc-one')
    const a2 = makeAccount('acc-two')
    writeOfficeAceAccount(a1) // active = acc-one
    writeOfficeAceAccount(a2, { activate: false })

    const realFetch = globalThis.fetch
    const seenAuth: string[] = []
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      seenAuth.push(String(init?.headers && (init.headers as Record<string, string>).Authorization))
      if (url.endsWith('/chat/completions')) {
        // acc-one 上游 429（额度/限流），应触发换到 acc-two
        const auth = String(init?.headers && (init.headers as Record<string, string>).Authorization)
        if (auth === basicHeader(a1)) {
          return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 })
        }
        const sse = [
          'data: {"id":"c1","choices":[{"delta":{"content":"hi"}}]}\n\n',
          'data: {"id":"c1","choices":[{"delta":{"content":"!"}}],"usage":{"prompt_tokens":120,"completion_tokens":30,"total_tokens":150}}\n\n',
          'data: [DONE]\n\n',
        ].join('')
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch)

    const shim = createOfficeAceShim({ getAccount: () => a1, logger: { warn: () => {} } })
    try {
      await shim.ready
      const noAuth = await realFetch(`${shim.baseUrl()}/v1/models`)
      expect(noAuth.status).toBe(401)

      const res = await realFetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${shim.token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      })
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).toContain('[DONE]')
      expect(seenAuth.length).toBe(2)
      expect(seenAuth[0]).toBe(basicHeader(a1))
      expect(seenAuth[1]).toBe(basicHeader(a2))

      const snap = await officeAceUsageSnapshot(tempHome)
      expect(snap.today.requests).toBe(1)
      expect(snap.today.totalTokens).toBe(150)
      expect(snap.byAccountToday['acc-two']?.totalTokens).toBe(150)
      expect(snap.byAccountToday['acc-one']?.requests ?? 0).toBe(0)
      expect(snap.failuresToday.total).toBe(0)
    } finally {
      await shim.close()
    }
  })
})

function basicHeader(a: OfficeAceAccount): string {
  return 'Basic ' + Buffer.from(`${a.appKey}:${a.appSecret}`).toString('base64')
}

describe('officeace unavailable model blacklist', () => {
  it('isOfficeAceModelUnavailable keeps 429/5xx and generic 401 token errors', () => {
    expect(isOfficeAceModelUnavailable(404, 'not found')).toBe(true)
    expect(isOfficeAceModelUnavailable(401, 'ModelArts.81009: you do not have access to this model')).toBe(true)
    expect(isOfficeAceModelUnavailable(400, 'model does not exist')).toBe(true)
    expect(isOfficeAceModelUnavailable(429, 'rate limit 1 per minute')).toBe(false)
    expect(isOfficeAceModelUnavailable(503, 'upstream busy')).toBe(false)
    expect(isOfficeAceModelUnavailable(401, 'Invalid security token')).toBe(false)
  })

  it('persists marks/forget/clear and filters buildOfficeAceCatalog with 2-decimal ratios', () => {
    markOfficeAceUnavailable([{ id: 'GLM-5.2-Router', reason: 'HTTP 404' }])
    expect(readOfficeAceUnavailable()['glm-5.2-router']?.id).toBe('GLM-5.2-Router')
    const catalog = buildOfficeAceCatalog(
      [{ id: 'glm-5.2-router' }, { id: 'glm-5.2' }, { id: 'kimi-k3' }],
      { 'glm-5.2': 0.7 },
      {},
    )
    expect(catalog.map(m => m.id)).toEqual(['glm-5.2', 'kimi-k3'])
    expect(catalog[0].ratio).toBe('x0.70')
    expect(catalog[0].name).toContain('· x0.70')
  })

  it('testModelHandler auto-removes 404 model from choices and auto-restores when later probe succeeds', async () => {
    writeAndRead(makeAccount('u-bl'))
    let pool = [{ id: 'glm-5.3-flash', status: 'active' as const }, { id: 'dead-model-xyz', status: 'active' as const }]
    const deps: OfficeAceRoutesDeps = {
      models: () => buildOfficeAceCatalog(pool, {}, {}),
      refreshLocal: () => { pool = [...pool] },
    }
    // refreshLocal rebuilds catalog from pool filtered by blacklist in real handler (register.ts); emulate here:
    let effective = buildOfficeAceCatalog(pool, {}, {})
    const liveDeps: OfficeAceRoutesDeps = {
      ...deps,
      models: () => effective,
      refreshLocal: () => { effective = buildOfficeAceCatalog(pool, {}, {}) },
      refreshModels: async () => { liveDeps.refreshLocal?.() },
    }

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'ModelArts.81009 model does not exist' } }), { status: 404 })))
    const res404 = fakeRes()
    await testModelHandler(liveDeps)(fakeReq('POST', '/api/officeace/test-model', { id: 'dead-model-xyz' }, { origin: 'http://localhost', host: 'localhost' }), res404 as never)
    expect(JSON.parse(res404.body).unavailable).toBe(true)
    expect(effective.map(m => m.id)).toEqual(['glm-5.3-flash'])

    const selRes = fakeRes()
    await modelsSelectionHandler(liveDeps)(fakeReq('GET', '/api/officeace/models-selection'), selRes as never)
    const selBody = JSON.parse(selRes.body)
    expect(selBody.choices.map((c: { id: string }) => c.id)).toEqual(['glm-5.3-flash'])
    expect(selBody.unavailableCount).toBe(1)

    // 恢复：先模拟手动测试重新打通（黑名单自动清除）
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })))
    const resOk = fakeRes()
    await testModelHandler(liveDeps)(fakeReq('POST', '/api/officeace/test-model', { id: 'DEAD-MODEL-XYZ' }, { origin: 'http://localhost', host: 'localhost' }), resOk as never)
    expect(JSON.parse(resOk.body).ok).toBe(true)
    expect(Object.keys(readOfficeAceUnavailable())).toHaveLength(0)

    // 再标一次后走 reset 接口一键恢复
    markOfficeAceUnavailable([{ id: 'glm-5.3-flash', reason: 'manual' }])
    const resetRes = fakeRes()
    await unavailableModelsHandler(liveDeps)(fakeReq('POST', '/api/officeace/unavailable-models', { action: 'reset' }, { origin: 'http://localhost', host: 'localhost' }), resetRes as never)
    const resetBody = JSON.parse(resetRes.body)
    expect(resetBody.ok).toBe(true)
    expect(resetBody.unavailableCount).toBe(0)
    expect(resetBody.selection.choices.length).toBe(2)
  })
})

import { writeFileSync as writeTestFile } from 'node:fs'
import { buildOfficeAceContextOptions, formatOfficeAceContextLabel } from '../src/officeace/context-options.ts'
import {
  buildOfficeAceVisionProbeBody,
  classifyOfficeAceVisionProbe,
  officeAceProbeCacheKey,
  officeAceVisionProbePath,
  resolveOfficeAceSupportsImagesFromRecords,
} from '../src/officeace/vision-probe.ts'

describe('officeace context options & vision auto-probe', () => {
  let dir = ''
  let prevHome: string | undefined
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oa-vision-home-'))
    prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
  })
  afterEach(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  })

  it('formats context labels cleanly without 977K confusion', () => {
    expect(formatOfficeAceContextLabel(1_000_000)).toBe('1M')
    expect(formatOfficeAceContextLabel(600_000)).toBe('600K')
    expect(formatOfficeAceContextLabel(300_000)).toBe('300K')
    expect(formatOfficeAceContextLabel(196_608)).toBe('192K')
  })

  it('builds official-style context options scaled to model max window', () => {
    const big = buildOfficeAceContextOptions(1_000_000)
    expect(big.map(o => o.label)).toEqual(['默认', '300K', '600K', '1M'])
    const mid = buildOfficeAceContextOptions(196_608)
    expect(mid.map(o => o.label)).toEqual(['默认', '64K', '128K', '192K'])
  })

  it('builds a red image probe body and classifies gateway responses safely', () => {
    const body = JSON.parse(buildOfficeAceVisionProbeBody('glm-5.3-flash'))
    expect(body.model).toBe('glm-5.3-flash')
    const parts = body.messages[0].content
    expect(parts[0].image_url.url.startsWith('data:image/png;base64,')).toBe(true)
    expect(parts[1].type).toBe('text')

    expect(classifyOfficeAceVisionProbe(200, JSON.stringify({ choices: [{ message: { content: '红色' } }] }))).toBe('yes')
    expect(classifyOfficeAceVisionProbe(200, JSON.stringify({ choices: [{ message: { content: '白色' } }] }))).toBe('no')
    expect(classifyOfficeAceVisionProbe(400, 'ModelArts.81001: only supported type is text, image_url unsupported')).toBe('no')
    expect(classifyOfficeAceVisionProbe(429, 'rate limit')).toBe('retry')
    expect(classifyOfficeAceVisionProbe(503, 'upstream error')).toBe('retry')
  })

  it('prefers cached probe result for matching version and auto-invalidates on version bump', () => {
    const records = {
      [officeAceProbeCacheKey('glm-5.3-flash', 'v1')]: { id: 'glm-5.3-flash', version: 'v1', supportsImages: true, checkedAt: 1 },
    }
    expect(resolveOfficeAceSupportsImagesFromRecords(records, 'GLM-5.3-Flash', 'v1', false)).toBe(true)
    expect(resolveOfficeAceSupportsImagesFromRecords(records, 'glm-5.3-flash', 'v2', false)).toBe(false)
  })

  it('buildOfficeAceCatalog uses measured vision cache over static fallback when present', () => {
    const list = [{ id: 'glm-5.3', context_length: null, max_output_tokens: null, version: 'ver-9' }]
    writeTestFile(officeAceVisionProbePath(), JSON.stringify({
      records: {
        'glm-5.3@ver-9': { id: 'glm-5.3', version: 'ver-9', supportsImages: true, checkedAt: Date.now() },
      },
    }), 'utf8')
    const cat = buildOfficeAceCatalog(list as never, { 'glm-5.3': 0.79 }, { contextWindowOverrides: undefined } as never, {}, { now: new Date() })
    expect(cat.find(m => m.id === 'glm-5.3')?.supportsImages).toBe(true)
    // 版本变化后不再沿用旧缓存，回到静态兜底 false
    const cat2 = buildOfficeAceCatalog([{ ...list[0], version: 'ver-10' }] as never, { 'glm-5.3': 0.79 }, { contextWindowOverrides: undefined } as never, {}, { now: new Date() })
    expect(cat2.find(m => m.id === 'glm-5.3')?.supportsImages).toBe(false)
  })
})
describe('officeace unknown-model thinking auto-probe & context menu rules', () => {
  it('maps probe results into capability and strengths with sensible defaults', async () => {
    const { buildProbedThinkingCapability } = await import('../src/officeace/vision-probe.ts')
    const a = buildProbedThinkingCapability({ levels: ['low', 'high', 'max'], canDisable: false, effortOnly: false })
    expect(a.capability).toMatchObject({ levels: ['low', 'high', 'max'], defaultLevel: 'low', supportsDisableReasoning: false })
    expect(a.strengths).toEqual(['low', 'high', 'max'])

    const b = buildProbedThinkingCapability({ levels: ['high', 'max'], canDisable: true, effortOnly: true })
    expect(b.strengths).toEqual(['off', 'high', 'max'])
    expect(b.capability?.defaultLevel).toBe('high')
    expect(b.capability?.effortOnly).toBe(true)

    expect(buildProbedThinkingCapability({ levels: [], canDisable: false, effortOnly: false })).toEqual({})
  })

  it('merges probed thinking caps into lookup and thinking normalization without overriding static official table', async () => {
    const { setProbedOfficeAceCapabilities, officeAceModelCapability, normalizeOfficeAceChatThinking } = await import('../src/officeace/model-capabilities.ts')
    const { officeAceThinkingStrengths } = await import('../src/officeace/model-capabilities.ts')
    setProbedOfficeAceCapabilities({
      'brand-new-x1': {
        levels: ['low', 'high', 'max'],
        defaultLevel: 'low',
        supportsDisableReasoning: false,
        supportsImages: false,
      },
      // 尝试覆盖静态已知型号必须被忽略
      'glm-5.3': {
        levels: ['medium'],
        defaultLevel: 'medium',
        supportsDisableReasoning: true,
        supportsImages: false,
      },
    })
    try {
      expect(officeAceModelCapability('glm-5.3')?.defaultLevel).toBe('low')
      expect(officeAceThinkingStrengths('brand-new-x1')).toEqual(['low', 'high', 'max'])
      const catalogModel = toCatalogModels([{ id: 'Brand-New-X1', context_length: 262_144 }]).find((m) => m.id === 'Brand-New-X1')
      expect(catalogModel?.contextWindow).toBe(262_144)
      expect(catalogModel?.thinking?.strengths).toEqual(['low', 'high', 'max'])

      // 新模型若不允许关闭思考，用户误发 off 时自动落到默认 low，不会发 thinking:disabled 触发 400
      const bodyOff: Record<string, unknown> = { reasoning_effort: 'off' }
      normalizeOfficeAceChatThinking('brand-new-x1', bodyOff)
      expect(bodyOff).toEqual({ reasoning_effort: 'low', thinking: { type: 'enabled' } })

      // medium 不在支持列表时映射到最近的档位
      const bodyMid: Record<string, unknown> = { reasoning_effort: 'medium' }
      normalizeOfficeAceChatThinking('brand-new-x1', bodyMid)
      expect(bodyMid.reasoning_effort).toBe('low')
      expect(bodyMid.thinking).toEqual({ type: 'enabled' })
    } finally {
      setProbedOfficeAceCapabilities({})
    }
  })
})

describe('officeace extra model context menu metadata', () => {
  it('glm-5.4 uses gateway 1M context and extra selection payload exposes discovered/override fields', async () => {
    const { buildOfficeAceExtraSelectionPayload } = await import('../src/officeace/routes.ts')
    const glm54Catalog = toCatalogModels([{ id: 'glm-5.4', context_length: 1_048_576, version: 'glm-5.4' }])
    expect(glm54Catalog[0].contextWindow).toBe(1_048_576)

    const rows = buildOfficeAceExtraSelectionPayload(
      [{
        id: 'glm-5.4', name: 'GLM-5.4 · x0.49', contextWindow: 300_000, maxTokens: 65_536,
        contextWindowDiscovered: 1_000_000, maxTokensDiscovered: 131_072, contextWindowKnown: true,
        supportsImages: true,
        thinking: { strengths: ['low', 'high', 'max'], default: 'low' },
      } as any],
      ['glm-5.4'],
      { 'glm-5.4': 0.49 },
      {},
      {},
    )
    expect(rows.choices[0]).toMatchObject({
      id: 'glm-5.4',
      contextWindow: 300_000,
      contextWindowDiscovered: 1_000_000,
      contextWindowOverride: 300_000,
      maxTokens: 65_536,
      maxTokensDiscovered: 131_072,
      maxTokensOverride: 65_536,
      supportsImages: true,
      thinking: { strengths: ['low', 'high', 'max'], default: 'low' },
      enabled: true,
    })
  })

  it('context-window and max-tokens handlers include refreshed extra choices', async () => {
    const deps = baseDeps({
      extraModels: () => [
        { id: 'glm-5.4', name: 'GLM-5.4', contextWindow: 512_000, maxTokens: 32_768, supportsImages: false } as never,
      ],
    })
    const ctxRes = fakeRes()
    await contextWindowHandler(deps)(fakeReq('POST', '/api/officeace/context-window', { id: 'glm-5.4', window: 512000 }), ctxRes as never)
    expect(JSON.parse(ctxRes.body).extra.choices[0]).toMatchObject({ id: 'glm-5.4', contextWindow: 512_000, maxTokens: 32_768 })

    const maxRes = fakeRes()
    await maxTokensHandler(deps)(fakeReq('POST', '/api/officeace/max-tokens', { id: 'glm-5.4', tokens: 32768 }), maxRes as never)
    expect(JSON.parse(maxRes.body).extra.choices[0]).toMatchObject({ id: 'glm-5.4', maxTokens: 32_768 })
  })
})

describe('officeace composer hint', () => {
  it('shows local queue waiting hint only while officeace provider is active', async () => {
    const { pickComposerHint } = await import('../src/client/CodeArtsComposerHint.tsx')
    const live = await import('../src/client/live-store.ts')
    const fakeWindow = {
      setInterval: () => 1,
      clearInterval: () => {},
    }
    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('fetch', (async (input: unknown) => {
      const url = String(input)
      if (url.endsWith('/api/officeace/status')) return Response.json({ status: 'signed-in' })
      if (url.endsWith('/api/officeace/concurrency')) return Response.json({ waiting: 2 })
      return new Response('', { status: 404 })
    }) as typeof fetch)
    const stop = live.startLive()
    try {
      const t = (key: string): string => key
      expect(pickComposerHint(t)).toBeNull()
      live.setOfficeAceLiveActive(true)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(pickComposerHint(t)).toBe('oaPlaceholderQueued')
      live.setOfficeAceLiveActive(false)
      expect(pickComposerHint(t)).toBeNull()
    } finally {
      stop()
    }
  })
})

describe('officeace concurrency limit', () => {
  it('OfficeAceConcurrencyLimiter caps per account, queues and wakes on release, cools capped accounts', async () => {
    const { OfficeAceConcurrencyLimiter } = await import('../src/officeace/concurrency.ts')
    const limiter = new OfficeAceConcurrencyLimiter({ getDefaultCap: () => 1, getOverrides: () => ({ b: 2 }) })
    const first = await limiter.acquire(['a'])
    expect(first?.id).toBe('a')
    expect(limiter.activeCount('a')).toBe(1)

    let secondAcquired = false
    const secondPromise = limiter.acquire(['a'], { maxWaitMs: 2_000 }).then((s) => {
      secondAcquired = true
      return s
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(secondAcquired).toBe(false)
    expect(limiter.waitingCount()).toBe(1)
    first!.release()
    first!.release() // 幂等 release，不会把计数减成负数
    const second = await secondPromise
    expect(second?.id).toBe('a')
    expect(limiter.activeCount('a')).toBe(1)
    expect(limiter.waitingCount()).toBe(0)
    second!.release()

    // a 撞上游并发超限冷却时，同批优先选冷却外的 b；b 也满/冷却则等待超时返回 null
    limiter.noteUpstreamCap('a', 5_000, 'rpm')
    expect(limiter.coolingIds()).toEqual(['a'])
    const details = limiter.coolingDetails()
    expect(details).toHaveLength(1)
    expect(details[0]).toMatchObject({ id: 'a', kind: 'rpm' })
    expect(details[0]?.remainingMs ?? 0).toBeGreaterThan(0)
    expect(details[0]?.remainingMs ?? 0).toBeLessThanOrEqual(5_000)
    const fromB = await limiter.acquire(['a', 'b'], { maxWaitMs: 200 })
    expect(fromB?.id).toBe('b')
    limiter.noteUpstreamCap('b', 5_000)
    expect(new Set(limiter.coolingIds())).toEqual(new Set(['a', 'b']))
    const none = await limiter.acquire(['a', 'b'], { maxWaitMs: 50 })
    expect(none).toBeNull()
    expect(limiter.waitingCount()).toBe(0)
    fromB!.release()
  })

  it('concurrencyHandler persists per-account caps with 1..128 validation and reset via null', async () => {
    const { concurrencyHandler, OFFICEACE_CONCURRENCY_PATH } = await import('../src/officeace/routes.ts')
    const handler = concurrencyHandler(baseDeps({
      activeConcurrency: () => ({ 'acc-1': 1 }),
      waitingConcurrency: () => 2,
      coolingConcurrency: () => ['acc-2'],
      coolingConcurrencyDetails: () => [{ id: 'acc-2', kind: 'rpm', remainingMs: 12_000 }],
    }))
    const getRes = fakeRes()
    await handler(fakeReq('GET', OFFICEACE_CONCURRENCY_PATH), getRes as never)
    expect(getRes.statusCode).toBe(200)
    expect(JSON.parse(getRes.body)).toMatchObject({
      default: 4,
      caps: {},
      active: { 'acc-1': 1 },
      waiting: 2,
      cooling: ['acc-2'],
      coolingDetails: [{ id: 'acc-2', kind: 'rpm', remainingMs: 12_000 }],
      writable: true,
    })

    const postRes = fakeRes()
    await handler(fakeReq('POST', OFFICEACE_CONCURRENCY_PATH, { id: 'acc-1', value: 64 }), postRes as never)
    expect(postRes.statusCode).toBe(200)
    expect(JSON.parse(postRes.body).caps['acc-1']).toBe(64)

    for (const bad of [0, 129, 1.5, '3']) {
      const badRes = fakeRes()
      await handler(fakeReq('POST', OFFICEACE_CONCURRENCY_PATH, { id: 'acc-1', value: bad }), badRes as never)
      expect(badRes.statusCode).toBe(400)
    }

    const clearRes = fakeRes()
    await handler(fakeReq('POST', OFFICEACE_CONCURRENCY_PATH, { id: 'acc-1', value: null }), clearRes as never)
    expect(JSON.parse(clearRes.body).caps['acc-1']).toBeUndefined()

    // 全局默认并发：{"default": n}，独立于单账号覆盖
    const defaultRes = fakeRes()
    await handler(fakeReq('POST', OFFICEACE_CONCURRENCY_PATH, { default: 8 }), defaultRes as never)
    expect(defaultRes.statusCode).toBe(200)
    expect(JSON.parse(defaultRes.body)).toMatchObject({ default: 8, waiting: 2, cooling: ['acc-2'] })
    for (const bad of [0, 129, 1.5, '3']) {
      const badDefaultRes = fakeRes()
      await handler(fakeReq('POST', OFFICEACE_CONCURRENCY_PATH, { default: bad }), badDefaultRes as never)
      expect(badDefaultRes.statusCode).toBe(400)
    }
  })

  it('shim holds per-account slot for the whole SSE stream and queues concurrent requests locally', async () => {
    const { writeOfficeAceSettings } = await import('../src/officeace/store.ts')
    writeOfficeAceSettings({ maxConcurrentPerAccount: 1 })
    const a1 = makeAccount('acc-one')
    writeOfficeAceAccount(a1)

    const realFetch = globalThis.fetch
    let upInFlight = 0
    let maxUpInFlight = 0
    let upCalls = 0
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      if (url.endsWith('/chat/completions')) {
        upCalls += 1
        upInFlight += 1
        maxUpInFlight = Math.max(maxUpInFlight, upInFlight)
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
            await new Promise((r) => setTimeout(r, 60))
            controller.enqueue(new TextEncoder().encode('data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":7,"total_tokens":12}}\n\ndata: [DONE]\n\n'))
            controller.close()
            upInFlight -= 1
          },
        })
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch)

    const shim = createOfficeAceShim({ getAccount: () => a1, logger: { warn: () => {} } })
    try {
      await shim.ready
      const send = async (): Promise<string> => {
        const res = await realFetch(`${shim.baseUrl()}/v1/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${shim.token()}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }], stream: true }),
        })
        expect(res.status).toBe(200)
        return res.text()
      }
      const bodies = await Promise.all([send(), send(), send()])
      for (const b of bodies) expect(b).toContain('[DONE]')
      expect(upCalls).toBe(3)
      // 上限为 1：上游在任意时刻最多只有 1 个在飞流，其余在本地排队，不压上游。
      expect(maxUpInFlight).toBe(1)
    } finally {
      await shim.close()
    }
  })

  it('shim cools account on upstream concurrency error and fails over to next account', async () => {
    const a1 = makeAccount('acc-one')
    const a2 = makeAccount('acc-two')
    writeOfficeAceAccount(a1)
    writeOfficeAceAccount(a2, { activate: false })

    const realFetch = globalThis.fetch
    const hitByAuth: string[] = []
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      const auth = String(init?.headers && (init.headers as Record<string, string>).Authorization)
      hitByAuth.push(auth)
      if (auth === basicHeader(a1)) {
        return new Response(JSON.stringify({ error: { code: 'TM.00001041', message: 'concurrency limit' } }), { status: 429 })
      }
      return new Response('data: {"choices":[],"usage":{"total_tokens":9}}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }) as typeof fetch)

    const shim = createOfficeAceShim({ getAccount: () => a1, logger: { warn: () => {} } })
    try {
      await shim.ready
      const r1 = await realFetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${shim.token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      })
      expect(r1.status).toBe(200)
      await r1.text()
      expect(hitByAuth).toEqual([basicHeader(a1), basicHeader(a2)])

      // 再发一发：acc-one 处于上游并发冷却期，直接被跳过，不再打它
      hitByAuth.length = 0
      const r2 = await realFetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${shim.token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      })
      expect(r2.status).toBe(200)
      await r2.text()
      expect(hitByAuth).toEqual([basicHeader(a2)])
    } finally {
      await shim.close()
    }
  })

  it('officeAceRateLimitKind distinguishes per-second RPS, per-minute RPM and non-429', async () => {
    const { officeAceRateLimitKind } = await import('../src/officeace/concurrency.ts')
    expect(officeAceRateLimitKind(429, '{"error":{"code":"ModelArts.81101","message":"The rate limit 1 per second has been exceeded"}}')).toBe('rps')
    expect(officeAceRateLimitKind(429, 'data:{"error":{"code":"ModelArts.81101","message":"The rate limit 1 per minute has been exceeded"}}')).toBe('rpm')
    expect(officeAceRateLimitKind(429, '{"error":{"code":"TM.00001041"}}')).toBeNull()
    expect(officeAceRateLimitKind(500, 'rate limit per second')).toBeNull()
  })

  it('shim retries per-second RPS 429 inside one local slot and delivers final 200 stream', async () => {
    const { writeOfficeAceSettings } = await import('../src/officeace/store.ts')
    writeOfficeAceSettings({ maxConcurrentPerAccount: 2 })
    const a1 = makeAccount('acc-one')
    writeOfficeAceAccount(a1)

    const realFetch = globalThis.fetch
    let upCalls = 0
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      if (url.endsWith('/chat/completions')) {
        upCalls += 1
        if (upCalls <= 2) {
          return new Response(JSON.stringify({ error: { code: 'ModelArts.81101', message: 'The rate limit 1 per second has been exceeded' } }), { status: 429 })
        }
        return new Response('data: {"choices":[],"usage":{"total_tokens":11}}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch)

    const shim = createOfficeAceShim({ getAccount: () => a1, logger: { warn: () => {} } })
    try {
      await shim.ready
      const res = await realFetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${shim.token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      })
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('[DONE]')
      expect(upCalls).toBe(3)
    } finally {
      await shim.close()
    }
  }, 20_000)

  it('shim fails over on HTTP 5xx and cools the account on per-minute 429 without hammering upstream', async () => {
    const a1 = makeAccount('acc-one')
    const a2 = makeAccount('acc-two')
    writeOfficeAceAccount(a1)
    writeOfficeAceAccount(a2, { activate: false })

    const realFetch = globalThis.fetch
    const seen: string[] = []
    let mode: '5xx' | 'rpm' = '5xx'
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      if (url.endsWith('/chat/completions')) {
        const auth = String(init?.headers && (init.headers as Record<string, string>).Authorization)
        seen.push(auth)
        if (mode === '5xx') {
          if (auth === basicHeader(a1)) return new Response(JSON.stringify({ error: { message: 'gateway boom' } }), { status: 503 })
          return new Response('data: {"choices":[],"usage":{"total_tokens":5}}\n\ndata: [DONE]\n\n', {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          })
        }
        if (auth === basicHeader(a1)) {
          return new Response(JSON.stringify({ error: { code: 'ModelArts.81101', message: 'The rate limit 1 per minute has been exceeded' } }), {
            status: 429,
            headers: { 'Retry-After': '30' },
          })
        }
        return new Response('data: {"choices":[],"usage":{"total_tokens":5}}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch)

    const shim = createOfficeAceShim({ getAccount: () => a1, logger: { warn: () => {} } })
    const call = (): Promise<Response> =>
      realFetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${shim.token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      })
    try {
      await shim.ready
      // HTTP 5xx 与限流一样换下一个启用账号，而不是直接把 503 甩给用户。
      let res = await call()
      await res.text()
      expect(res.status).toBe(200)
      expect(seen).toEqual([basicHeader(a1), basicHeader(a2)])

      // 分钟级 429：a1 被登记 30s 冷却后本次换到 a2；紧接着的下一请求直接走 a2，不再先撞 a1。
      mode = 'rpm'
      seen.length = 0
      res = await call()
      await res.text()
      expect(res.status).toBe(200)
      expect(seen).toEqual([basicHeader(a1), basicHeader(a2)])
      seen.length = 0
      res = await call()
      await res.text()
      expect(res.status).toBe(200)
      expect(seen).toEqual([basicHeader(a2)])
    } finally {
      await shim.close()
    }
  })

  it('shim returns retry-after for a single-account RPM 429 and queues instead of hammering while cooling', async () => {
    const a1 = makeAccount('acc-rpm')
    writeOfficeAceAccount(a1)

    const realFetch = globalThis.fetch
    let upCalls = 0
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      if (url.endsWith('/chat/completions')) {
        upCalls += 1
        return new Response(JSON.stringify({ error: { code: 'ModelArts.81101', message: 'The rate limit 1 per minute has been exceeded' } }), {
          status: 429,
          headers: { 'Retry-After': '30' },
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch)

    const shim = createOfficeAceShim({ getAccount: () => a1, logger: { warn: () => {} }, concurrencyMaxWaitMs: 120 })
    const call = (): Promise<Response> =>
      realFetch(`${shim.baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${shim.token()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      })
    try {
      await shim.ready
      const first = await call()
      expect(first.status).toBe(429)
      expect(first.headers.get('retry-after')).toBe('30')
      await first.text()
      expect(upCalls).toBe(1)

      // 冷却期内第二请求在本地排队超时后返回「并发槽位已满」，上游只被打了 1 次。
      const second = await call()
      expect(second.status).toBe(429)
      expect(await second.text()).toContain('officeace_concurrency_limit')
      expect(upCalls).toBe(1)
    } finally {
      await shim.close()
    }
  })

  it('registerOfficeAce seeds catalog from disk snapshot offline and auto-retries failed boot fetch without wiping on empty', async () => {
    const { writeOfficeAceModelSnapshot, readOfficeAceModelSnapshot } = await import('../src/officeace/store.ts')
    writeOfficeAceModelSnapshot({
      rawList: [
        { id: 'glm-5.3-flash', context_length: 131_072 } as never,
        { id: 'glm-5.3', context_length: 131_072 } as never,
      ],
      rates: { 'glm-5.3-flash': 0.08, 'glm-5.3': 0.79 },
      rules: {},
      savedAt: Date.now(),
    })
    expect(readOfficeAceModelSnapshot()?.rawList.length).toBe(2)
    const acct = makeAccount('acc-snap')
    writeOfficeAceAccount(acct)

    const realFetch = globalThis.fetch
    let networkUp = false
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      if (url.includes('/model-token-rates')) {
        if (!networkUp) throw new Error('simulated cold-boot offline')
        return new Response(JSON.stringify({
          models: [
            { model_name: 'glm-5.3-flash', cost_coefficient: 0.08 },
            { model_name: 'glm-5.3', cost_coefficient: 0.79 },
            { model_name: 'glm-5.4', cost_coefficient: 0.49 },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/models')) {
        if (!networkUp) throw new Error('simulated cold-boot offline')
        return new Response(JSON.stringify({ data: [{ id: 'glm-5.3-flash' }, { id: 'glm-5.3' }, { id: 'glm-5.4' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch)

    const { registerOfficeAce } = await import('../src/officeace/register.ts')
    const handle = await registerOfficeAce({
      llm: { registerAdapter: () => () => {}, registerConfigurableProviders: () => () => {} },
      emit: () => {},
      logger: { warn: () => {}, error: () => {} },
      effect: () => {},
    } as never, { settingsNs: {}, modelRetryDelaysMs: [50] })

    try {
      // 断网启动：快照立即把目录填上（主模型 2 个），不空着等用户点刷新。
      expect(handle.catalog.current().length).toBeGreaterThanOrEqual(2)
      expect(handle.mainCatalog().map((m) => m.id)).toEqual(expect.arrayContaining(['glm-5.3-flash', 'glm-5.3']))

      // 网络恢复：自动重试链无需手动点刷新就把新主型号 glm-5.4 拉进来。
      networkUp = true
      await new Promise((r) => setTimeout(r, 350))
      expect(handle.mainCatalog().map((m) => m.id)).toContain('glm-5.4')
      expect(readOfficeAceModelSnapshot()?.rates['glm-5.4']).toBe(0.49)

      // 模拟上游异常返回空 data：快照/现有列表不被清空。
      vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
        if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
        if (url.includes('/model-token-rates')) return new Response(JSON.stringify({ models: [] }), { status: 200 })
        if (url.endsWith('/models')) return new Response(JSON.stringify({ data: [] }), { status: 200 })
        return new Response('not found', { status: 404 })
      }) as typeof fetch)
      await expect(handle.refreshModels()).rejects.toThrow()
      expect(handle.mainCatalog().length).toBeGreaterThanOrEqual(3)
    } finally {
      handle.release()
    }
  }, 20_000)

  it('registerOfficeAce refreshes models and official rates on the periodic timer', async () => {
    const acct = makeAccount('acc-periodic')
    writeOfficeAceAccount(acct)

    const realFetch = globalThis.fetch
    let phase = 1
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input as never, init)
      if (url.includes('/model-token-rates')) {
        const models = phase === 1
          ? [{ model_name: 'glm-5.3', cost_coefficient: 0.79 }]
          : [{ model_name: 'glm-5.3', cost_coefficient: 0.79 }, { model_name: 'glm-5.4', cost_coefficient: 0.49 }]
        return new Response(JSON.stringify({ models }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.endsWith('/models')) {
        const data = phase === 1 ? [{ id: 'glm-5.3' }] : [{ id: 'glm-5.3' }, { id: 'glm-5.4' }]
        return new Response(JSON.stringify({ data }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch)

    const { registerOfficeAce } = await import('../src/officeace/register.ts')
    let emitted = 0
    const handle = await registerOfficeAce({
      llm: { registerAdapter: () => () => {}, registerConfigurableProviders: () => () => {} },
      emit: (event: string) => {
        if (event === 'llm/models-updated') emitted += 1
      },
      logger: { warn: () => {}, error: () => {} },
      effect: () => {},
    } as never, { settingsNs: {}, modelRefreshIntervalMs: 100, modelRetryDelaysMs: [50] })

    const waitFor = async (cond: () => boolean, ms = 2000): Promise<void> => {
      const start = Date.now()
      while (!cond()) {
        if (Date.now() - start > ms) throw new Error('waitFor timeout')
        await new Promise((r) => setTimeout(r, 20))
      }
    }
    try {
      await waitFor(() => handle.mainCatalog().some((m) => m.id === 'glm-5.3'))
      expect(handle.mainCatalog().some((m) => m.id === 'glm-5.4')).toBe(false)
      const before = emitted

      phase = 2
      await waitFor(() => handle.mainCatalog().some((m) => m.id === 'glm-5.4'))
      expect(handle.rates()['glm-5.4']).toBe(0.49)
      expect(emitted).toBeGreaterThan(before)
    } finally {
      handle.release()
    }
  }, 20_000)
})
