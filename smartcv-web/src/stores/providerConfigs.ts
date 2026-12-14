import { defineStore } from 'pinia'
import { useDocumentsStore } from '@/stores/documents'

/**
 * OpenAI 设置里的多套模型配置。
 *
 * 和简历、市场来源一样放在浏览器本地：备份文件夹里的 provider-configs.json
 * 是唯一数据源，localStorage 只是未绑定文件夹 / 读取失败时的缓存。
 * 当前选中的配置会同步写入 smartcv-provider-settings，供其它页面直接读取。
 */

export interface ProviderConfigEntry {
  id: string
  name: string
  provider: string
  baseUrl: string
  apiKey: string
  /** 这套接口下可选的模型名。 */
  models: string[]
  /** 当前选中的模型名，一定是 models 之一。 */
  model: string
  createdAt: number
}

export interface ProviderConfigsPayload {
  version: 1
  updatedAt: number
  selectedId: string
  entries: ProviderConfigEntry[]
}

export const PROVIDER_CONFIGS_STORAGE_KEY = 'smartcv-provider-configs'
const LS_KEY = PROVIDER_CONFIGS_STORAGE_KEY
const SETTINGS_KEY = 'smartcv-provider-settings'

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** 去空白、去重后的模型名列表；兼容旧版只存单个 model 的 JSON。 */
function normalizeModels(values: unknown[]): string[] {
  const result: string[] = []
  for (const value of values) {
    const model = text(value)
    if (!model) continue
    if (result.some((item) => item.toLowerCase() === model.toLowerCase())) continue
    result.push(model)
  }
  return result
}

function normalizeEntries(raw: unknown): ProviderConfigEntry[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { entries?: unknown }).entries)
      ? ((raw as { entries: unknown[] }).entries)
      : []
  const result: ProviderConfigEntry[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const name = text(record.name)
    const baseUrl = text(record.baseUrl)
    const storedModels = Array.isArray(record.models) ? record.models : []
    // 旧版配置只有一个 model 字段，读进来时并入可选项。
    const models = normalizeModels([...storedModels, record.model])
    if (!name || !baseUrl || !models.length) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const current = text(record.model)
    result.push({
      id: text(record.id) || makeId(),
      name,
      provider: text(record.provider) || 'openai',
      baseUrl,
      apiKey: text(record.apiKey),
      models,
      model: models.includes(current) ? current : models[0],
      createdAt: Number(record.createdAt) || Date.now(),
    })
  }
  return result
}

function payloadTime(raw: unknown): number {
  if (!raw || typeof raw !== 'object') return 0
  const value = Number((raw as { updatedAt?: unknown }).updatedAt)
  return Number.isFinite(value) ? value : 0
}

function payloadSelected(raw: unknown, entries: ProviderConfigEntry[]): string {
  const id =
    raw && typeof raw === 'object' ? text((raw as { selectedId?: unknown }).selectedId) : ''
  if (id && entries.some((entry) => entry.id === id)) return id
  return entries[0]?.id ?? ''
}

function readLocalPayload(): unknown {
  try {
    const raw = localStorage.getItem(LS_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function writeLocalPayload(payload: ProviderConfigsPayload): void {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(payload))
  } catch {
    /* 隐私模式 / 配额不足：缓存失败不影响内存状态 */
  }
}

/** 首次升级时把旧的单套 OpenAI 设置迁移成一张配置卡片。 */
function legacyEntry(): ProviderConfigEntry | null {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (!raw) return null
    const record = JSON.parse(raw) as Record<string, unknown>
    const baseUrl = text(record.baseUrl)
    const apiKey = text(record.apiKey)
    const model = text(record.model)
    if (!baseUrl || !apiKey || !model) return null
    return {
      id: makeId(),
      name: '默认配置',
      provider: text(record.provider) || 'openai',
      baseUrl,
      apiKey,
      models: [model],
      model,
      createdAt: Date.now(),
    }
  } catch {
    return null
  }
}

/** 把选中的配置写成其它页面读取的 provider 设置。 */
function applyProviderSettings(entry: ProviderConfigEntry): void {
  try {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        provider: entry.provider,
        baseUrl: entry.baseUrl,
        apiKey: entry.apiKey,
        model: entry.model,
      }),
    )
  } catch {
    /* 缓存失败不影响界面，后端调用时会提示缺配置 */
  }
}

function clearProviderSettings(): void {
  try {
    localStorage.removeItem(SETTINGS_KEY)
  } catch {
    /* 忽略 */
  }
}

// 连续增删时把写入排成队列：每次都写最新状态，又不会让两次文件写互相覆盖。
let writeQueue: Promise<void> = Promise.resolve()
let queuedWrites = 0
// 同一时刻只跑一次读取；后到的调用等同一个 Promise，而不是拿到空数据就走。
let loadTask: Promise<void> | null = null
// 读取过程中又要求强制刷新（例如另一个窗口刚写了新配置）：等本轮读完再补一次。
let reloadPending = false

export const useProviderConfigsStore = defineStore('providerConfigs', {
  state: () => ({
    entries: [] as ProviderConfigEntry[],
    selectedId: '',
    /** 当前这份数据的修改时间。写入 JSON 时原样带上，读取时不能刷新它。 */
    updatedAt: 0,
    loaded: false,
    loading: false,
    saving: false,
    /** 最近一次写入是否落到备份库的 JSON 文件。 */
    savedToFolder: false,
  }),

  getters: {
    selected: (state): ProviderConfigEntry | null =>
      state.entries.find((entry) => entry.id === state.selectedId) ?? null,
  },

  actions: {
    load(force = false): Promise<void> {
      if (loadTask) {
        // 本轮读取开始得比新数据更早，读完后必须再对齐一次，否则会漏掉这次更新。
        if (force) reloadPending = true
        return loadTask
      }
      if (this.loaded && !force) return Promise.resolve()
      this.loading = true
      loadTask = this.loadInner().finally(() => {
        this.loading = false
        this.loaded = true
        loadTask = null
        if (reloadPending) {
          reloadPending = false
          void this.load(true)
        }
      })
      return loadTask
    },

    async loadInner(): Promise<void> {
      // 先等排队中的写入落盘，再比较本地缓存和文件。
      // 否则刚改完就切页/重进时，会读到旧数据，把内存里的新修改覆盖掉。
      await writeQueue.catch(() => undefined)

      const documents = useDocumentsStore()
      const localPayload = readLocalPayload()
      const filePayload =
        documents.isBound && documents.status === 'ready'
          ? await documents.readProviderConfigs()
          : null

      const localEntries = normalizeEntries(localPayload)
      const fileEntries = normalizeEntries(filePayload)
      const localTime = payloadTime(localPayload)
      const fileTime = payloadTime(filePayload)

      // 内存里的数据比磁盘新（写入还没轮到 / 写文件失败）：保留内存，等队列写盘。
      if (this.updatedAt > Math.max(localTime, fileTime)) return

      // 文件更新时以文件为准（包括空库：用户在别处删光配置也要生效），并回填浏览器缓存。
      if (filePayload && fileTime > 0 && fileTime >= localTime) {
        this.entries = fileEntries
        this.selectedId = payloadSelected(filePayload, fileEntries)
        this.updatedAt = fileTime
        this.savedToFolder = true
        // 回填缓存必须沿用文件里的时间戳，不能当成一次新的修改。
        writeLocalPayload(this.buildPayload())
        if (this.selected) applyProviderSettings(this.selected)
        return
      }

      if (localPayload && localTime > 0) {
        this.entries = localEntries
        this.selectedId = payloadSelected(localPayload, localEntries)
        this.updatedAt = localTime
        const payload = this.buildPayload()
        writeLocalPayload(payload)
        if (this.selected) applyProviderSettings(this.selected)
        if (!documents.isBound || documents.status !== 'ready') {
          this.savedToFolder = false
        } else if (fileTime < localTime) {
          // 只有本地缓存确实更新时才回写，避免每次进页面都改一遍文件。
          this.savedToFolder = await this.enqueueFileWrite(payload)
        } else {
          this.savedToFolder = true
        }
        return
      }

      // 还没有任何配置卡片：把旧的单套设置迁移成一张卡，避免升级后配置“消失”。
      const migrated = legacyEntry()
      if (migrated) {
        this.entries = [migrated]
        this.selectedId = migrated.id
        this.updatedAt = Date.now()
        const payload = this.buildPayload()
        writeLocalPayload(payload)
        applyProviderSettings(migrated)
        this.savedToFolder =
          documents.isBound && documents.status === 'ready'
            ? await this.enqueueFileWrite(payload)
            : false
        return
      }

      this.entries = []
      this.selectedId = ''
      this.updatedAt = 0
      this.savedToFolder = false
    },

    buildPayload(): ProviderConfigsPayload {
      return {
        version: 1,
        updatedAt: this.updatedAt,
        selectedId: this.selectedId,
        entries: this.entries.map((entry) => ({ ...entry })),
      }
    },

    /** 所有文件写入走同一条队列，保证旧内容不会后写覆盖新内容。 */
    enqueueFileWrite(payload: ProviderConfigsPayload): Promise<boolean> {
      const documents = useDocumentsStore()
      const run = async (): Promise<boolean> => {
        // 未授权时只留在浏览器缓存，等回到设置页或重新授权后再补写文件。
        if (!documents.isBound || documents.status !== 'ready') return false
        return documents.writeProviderConfigs(payload)
      }
      const task = writeQueue.then(run, run)
      writeQueue = task.then(
        () => undefined,
        () => undefined,
      )
      return task
    },

    /** 写缓存 + 同步 JSON 文件；文件未绑定时只保留浏览器缓存。 */
    persist(): Promise<void> {
      // 缓存立即写：文件写入可能要排队 / 等权限，切页面再回来时必须已经能读到最新数据。
      const payload = this.buildPayload()
      writeLocalPayload(payload)
      queuedWrites += 1
      this.saving = true
      const task = this.enqueueFileWrite(payload)
        .then((saved) => {
          this.savedToFolder = saved
        })
        .finally(() => {
          queuedWrites -= 1
          if (queuedWrites === 0) this.saving = false
        })
      return task
    },

    /** 选中某张卡里的某个模型作为当前模型，并同步其它页面读取的 provider 设置。 */
    async selectModel(id: string, model: string): Promise<void> {
      const entry = this.entries.find((item) => item.id === id)
      if (!entry || !entry.models.includes(model)) return
      if (this.selectedId === id && entry.model === model) return
      const updated: ProviderConfigEntry = { ...entry, model }
      this.entries = this.entries.map((item) => (item.id === id ? updated : item))
      this.selectedId = id
      this.updatedAt = Date.now()
      applyProviderSettings(updated)
      await this.persist()
    },

    async add(input: {
      name: string
      baseUrl: string
      apiKey: string
      models: string[]
      model?: string
    }): Promise<boolean> {
      const name = text(input.name)
      if (!name) return false
      if (this.entries.some((entry) => entry.name.toLowerCase() === name.toLowerCase())) {
        return false
      }
      const models = normalizeModels(input.models)
      if (!models.length) return false
      const preferred = text(input.model)
      const entry: ProviderConfigEntry = {
        id: makeId(),
        name,
        provider: 'openai',
        baseUrl: text(input.baseUrl),
        apiKey: text(input.apiKey),
        models,
        model: models.includes(preferred) ? preferred : models[0],
        createdAt: Date.now(),
      }
      this.entries = [...this.entries, entry]
      this.updatedAt = Date.now()
      // 第一张卡自动成为当前配置；后续新增不打断用户已有的选择。
      if (!this.selectedId) {
        this.selectedId = entry.id
        applyProviderSettings(entry)
      }
      await this.persist()
      return true
    },

    async update(
      id: string,
      input: { name: string; baseUrl: string; apiKey: string; models: string[]; model?: string },
    ): Promise<boolean> {
      const name = text(input.name)
      if (!name) return false
      if (
        this.entries.some(
          (entry) => entry.id !== id && entry.name.toLowerCase() === name.toLowerCase(),
        )
      ) {
        return false
      }
      const current = this.entries.find((entry) => entry.id === id)
      if (!current) return false
      const models = normalizeModels(input.models)
      if (!models.length) return false
      const preferred = text(input.model)
      // 当前模型被删掉时退回列表里的第一个，避免留下不存在的模型名。
      const model = models.includes(preferred)
        ? preferred
        : models.includes(current.model)
          ? current.model
          : models[0]
      const updated: ProviderConfigEntry = {
        ...current,
        name,
        baseUrl: text(input.baseUrl),
        apiKey: text(input.apiKey),
        models,
        model,
      }
      this.entries = this.entries.map((entry) => (entry.id === id ? updated : entry))
      this.updatedAt = Date.now()
      if (this.selectedId === id) applyProviderSettings(updated)
      await this.persist()
      return true
    },

    async remove(id: string): Promise<void> {
      this.entries = this.entries.filter((entry) => entry.id !== id)
      this.updatedAt = Date.now()
      if (this.selectedId === id) {
        const next = this.entries[0]
        this.selectedId = next?.id ?? ''
        if (next) applyProviderSettings(next)
        else clearProviderSettings()
      }
      await this.persist()
    },
  },
})
