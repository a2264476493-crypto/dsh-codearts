/**
 * `officeace` pi-ai provider：指向 officeace loopback shim 的 OpenAI 兼容端点。
 *
 * 结构与码道的 `createCodeArtsAdapter` 一致，复用同一套 profile 字段（图片预算、
 * 重试策略、思考档位映射），只把 provider id / 显示名 / shim 换成 OfficeAce 的。
 *
 * @module dsh-codearts/officeace/adapter
 */

import { createProvider } from '@earendil-works/pi-ai'
import type { Api, Model, Provider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import type { LlmModelInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { REQUEST_IMAGE_BUDGETS, resolveCodeArtsRetryPolicy, thinkingFields } from '../adapter.ts'
import { filterEnabledModels, type CodeArtsCatalog, type CodeArtsModelInfo } from '../catalog.ts'
import type { OfficeAceShim } from './shim.ts'
import { OFFICEACE_DISPLAY_NAME, OFFICEACE_PROVIDER } from './protocol.ts'

const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const
const STREAM_IDLE_TIMEOUT_MS = 90_000

const INERT_AUTH = {
  credentials: {
    async read() {
      return undefined
    },
    async list() {
      return []
    },
    async modify() {
      throw new Error('dsh-codearts: the officeace route has no pi-ai credential lifecycle')
    },
    async delete() {},
  },
  authContext: {
    async env() {
      return undefined
    },
    async fileExists() {
      return false
    },
  },
}

function toPiModel(info: CodeArtsModelInfo, baseUrl: string): Model<Api> {
  const thinking = thinkingFields(info.thinking?.strengths)
  return {
    id: info.id,
    name: info.name,
    api: 'openai-completions',
    provider: OFFICEACE_PROVIDER,
    baseUrl,
    input: info.supportsImages === true ? (['text', 'image'] as const) : (['text'] as const),
    reasoning: thinking.reasoning,
    ...(thinking.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: thinking.thinkingLevelMap }),
    cost: NO_COST,
    contextWindow: info.contextWindow,
    maxTokens: info.maxTokens,
  } as unknown as Model<Api>
}

export interface OfficeAceAdapterOptions {
  shim: OfficeAceShim
  catalog: CodeArtsCatalog
  enabledModels?: () => readonly string[] | undefined
  resolveAttachments?: () => AttachmentStore | undefined
}

export interface OfficeAceAdapter {
  adapter: PiAiAdapter
  invalidate: () => void
}

export function createOfficeAceAdapter(options: OfficeAceAdapterOptions): OfficeAceAdapter {
  const { shim, catalog, enabledModels, resolveAttachments } = options

  const buildModels = (): Model<Api>[] => {
    const baseUrl = `${shim.baseUrl()}/v1`
    return catalog.current().map((info) => toPiModel(info, baseUrl))
  }

  const base = createProvider({
    id: OFFICEACE_PROVIDER,
    name: OFFICEACE_DISPLAY_NAME,
    auth: {
      apiKey: {
        name: 'OfficeAce gateway key',
        async resolve({ credential }) {
          const apiKey = credential?.key
          return apiKey === undefined || apiKey.length === 0 ? undefined : { auth: { apiKey }, source: 'OfficeAce' }
        },
      },
    },
    models: buildModels(),
    api: openAICompletionsApi(),
  })

  const provider: Provider = { ...base, getModels: () => buildModels() }

  const profileFields = {
    provider: OFFICEACE_PROVIDER,
    displayName: OFFICEACE_DISPLAY_NAME,
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveCodeArtsRetryPolicy(undefined),
    configuredMaxTokens: new Map(),
    modelErrors: new Map<string, string>(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: provider,
  }
  const profile = profileFields as unknown as ResolvedPiAiProviderProfile

  let profiles = new Map<string, ResolvedPiAiProviderProfile>([[OFFICEACE_PROVIDER, profile]])

  const adapter = new OfficeAcePiAiAdapter(catalog, enabledModels, {
    profiles: () => profiles,
    auth: INERT_AUTH,
    resolveApiKey: async () => shim.token(),
    ...(resolveAttachments === undefined ? {} : { resolveAttachments }),
  })

  return {
    adapter,
    invalidate: () => {
      profiles = new Map<string, ResolvedPiAiProviderProfile>([[OFFICEACE_PROVIDER, profile]])
    },
  }
}

class OfficeAcePiAiAdapter extends PiAiAdapter {
  private readonly catalog: CodeArtsCatalog
  private readonly enabledModels: (() => readonly string[] | undefined) | undefined

  constructor(
    catalog: CodeArtsCatalog,
    enabledModels: (() => readonly string[] | undefined) | undefined,
    options: ConstructorParameters<typeof PiAiAdapter>[0],
  ) {
    super(options)
    this.catalog = catalog
    this.enabledModels = enabledModels
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await super.listModels(provider)
    const allowed = filterEnabledModels(this.catalog.current(), this.enabledModels?.())
    const catalogIds = new Set(this.catalog.current().map((entry) => entry.id))
    const allowedIds = new Set(allowed.map((entry) => entry.id))
    return models.filter((model) => !catalogIds.has(model.id) || allowedIds.has(model.id))
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return super.resolveModel(provider, model, signal)
  }
}
