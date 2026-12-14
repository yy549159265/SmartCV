import { defineStore } from 'pinia'
import { useResumeStore } from '@/stores/resume'
import { useReviewStore } from '@/stores/review'
import { resumeName, resumeFilename } from '@/composables/useResumeName'
import { dialog, message } from '@/utils/feedback'
import { fileTitle, sanitizeFileTitle } from '@/utils/filename'
import {
  clearDirectoryHandle,
  loadDirectoryHandle,
  pickDirectory,
  queryDirPermission,
  requestDirPermission,
  saveDirectoryHandle,
  supportsDirectoryPicker,
  type PermissionAttempt,
} from '@/utils/fs/directoryHandle'
import {
  MARKET_SOURCES_FILE,
  PROVIDER_CONFIGS_FILE,
  findAvailableName,
  folderFileExists,
  getFolderFileInfo,
  listResumeFiles,
  readBackupJson,
  readResumeJson,
  removeFolderFile,
  writeBackupJson,
  writeBlobToFolder,
  writeResumeJson,
  type BackupFileInfo,
} from '@/utils/fs/backupFolder'

export type BackupStatus = 'unsupported' | 'unbound' | 'needs-permission' | 'ready' | 'denied'

export type CreateDocumentResult = 'ok' | 'invalid' | 'cancelled'

export interface RenameDocumentResult {
  ok: boolean
  conflict?: string
  name?: string
}

const LS_FOLDER_NAME = 'smartcv-backup-folder'
const LS_INDEX = 'smartcv-backup-index'
const LS_LAST_SYNC = 'smartcv-backup-last-sync'
const LS_CURRENT = 'smartcv-resume-current'
const LS_CURRENT_MTIME = 'smartcv-backup-current-mtime'
const LS_PENDING = 'smartcv-backup-pending'

const MTIME_TOLERANCE = 2000

/**
 * 权限请求的兜底超时：浏览器权限气泡没被处理时 requestPermission 可能永远不返回，
 * 没有兜底会把后面的文件夹操作一起卡死。
 */
const PERMISSION_TIMEOUT = 30_000

let dir: FileSystemDirectoryHandle | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null
let writeChain: Promise<unknown> = Promise.resolve()
let opChain: Promise<unknown> = Promise.resolve()
let writeErrorShown = false
let externalWarnShown = false
let lastSyncedJson: string | null = null
let permissionTask: Promise<boolean> | null = null

function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const next = opChain.then(fn, fn)
  opChain = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

/** 给可能永远不返回的异步操作加兜底，超时按 fallback 继续，避免卡死调用方。 */
function withTimeout<T>(task: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false
    const finish = (value: T) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(fallback), ms)
    task.then(finish, () => finish(fallback))
  })
}

function resumeSnapshot(): unknown {
  return JSON.parse(JSON.stringify(useResumeStore().resume))
}

function currentResumeJson(): string {
  return JSON.stringify(useResumeStore().resume)
}

function replaceResume(data: unknown): boolean {
  const resumeStore = useResumeStore()
  const ok = resumeStore.openResume(data)
  if (ok) lastSyncedJson = JSON.stringify(resumeStore.resume)
  return ok
}

/**
 * 把权限申请失败翻译成用户能照着做的说明。
 * 浏览器不弹提示、站点被禁止、文件夹被移动，处理方式完全不同，不能混成一句「没权限」。
 */
function permissionProblemText(state: PermissionState, error?: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotFoundError') {
      return '备份文件夹已不在原来的位置（可能被移动、重命名或删除），请点「更换文件夹」重新选择。'
    }
    if (error.name === 'SecurityError' || error.name === 'NotAllowedError') {
      return '浏览器没有弹出授权提示。请刷新页面后再点一次；仍然不行，就在地址栏左侧的站点设置里把「文件编辑」改为允许。'
    }
    return `申请文件夹权限失败：${error.name}：${error.message || '浏览器没有给出原因'}`
  }
  if (error) return `申请文件夹权限失败：${errorText(error)}`
  if (state === 'denied') {
    return '浏览器已禁止本站访问文件。请到地址栏左侧的站点设置里把「文件编辑」改为允许，然后刷新页面。'
  }
  return '没有等到浏览器的授权结果。请看看地址栏附近有没有权限提示；也可以点「更换文件夹」重新选择。'
}

function errorText(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError') return '没有文件夹访问权限'
    if (err.name === 'NoModificationAllowedError') return '文件正被其他程序占用'
    if (err.name === 'NotFoundError') return '文件不存在'
    return err.message || err.name
  }
  return err instanceof Error ? err.message : String(err)
}

function confirmAction(options: {
  title: string
  content: string
  positiveText: string
  negativeText: string
}): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    dialog.warning({
      title: options.title,
      content: options.content,
      positiveText: options.positiveText,
      negativeText: options.negativeText,
      onPositiveClick: () => finish(true),
      onNegativeClick: () => finish(false),
      onClose: () => finish(false),
      onMaskClick: () => finish(false),
    })
  })
}

function readCachedIndex(): BackupFileInfo[] {
  try {
    const raw = localStorage.getItem(LS_INDEX)
    if (!raw) return []
    const list = JSON.parse(raw)
    if (!Array.isArray(list)) return []
    return list
      .filter((item): item is BackupFileInfo => {
        return (
          item &&
          typeof item === 'object' &&
          typeof (item as BackupFileInfo).name === 'string' &&
          typeof (item as BackupFileInfo).mtime === 'number'
        )
      })
      .map((item) => ({
        name: item.name,
        title: typeof item.title === 'string' ? item.title : fileTitle(item.name),
        mtime: item.mtime,
        size: typeof item.size === 'number' ? item.size : 0,
      }))
  } catch {
    return []
  }
}

export const useDocumentsStore = defineStore('documents', {
  state: () => ({
    status: 'unbound' as BackupStatus,
    folderName: localStorage.getItem(LS_FOLDER_NAME) ?? '',
    files: readCachedIndex(),
    currentFile: localStorage.getItem(LS_CURRENT) || null,
    lastSyncAt: Number(localStorage.getItem(LS_LAST_SYNC) || 0),
    lastKnownMtime: Number(localStorage.getItem(LS_CURRENT_MTIME) || 0),
    externalChanged: false,
    busy: false,
    switching: false,
    initialized: false,
    /** 最近一次申请权限失败的原因，直接展示给用户，避免「点了没反应」。 */
    permissionError: '',
  }),

  getters: {
    isBound: (state): boolean => state.folderName !== '',
    canBrowse: (state): boolean => state.status === 'ready' || state.status === 'needs-permission',
    currentTitle: (state): string => (state.currentFile ? fileTitle(state.currentFile) : ''),
  },

  actions: {

    async init(): Promise<void> {
      if (this.initialized) return
      this.initialized = true

      if (!supportsDirectoryPicker()) {
        this.status = 'unsupported'
        this.files = []
        return
      }

      const handle = await loadDirectoryHandle()
      if (!handle) {
        const hadBinding = this.folderName !== ''
        this.status = 'unbound'
        this.folderName = ''
        this.files = []
        localStorage.removeItem(LS_FOLDER_NAME)
        // 绑定记录没了（换了访问地址、清过站点数据、浏览器回收了句柄），
        // 状态行会显示「未设置」，这里补一句提示，免得用户以为按钮坏了。
        if (hadBinding) {
          message.warning('备份文件夹的访问记录已失效，请重新选择文件夹')
        }
        return
      }

      dir = handle
      this.folderName = handle.name
      localStorage.setItem(LS_FOLDER_NAME, handle.name)

      const permission = await queryDirPermission(handle)
      if (permission !== 'granted') {
        this.status = permission === 'denied' ? 'denied' : 'needs-permission'
        return
      }

      this.status = 'ready'
      this.permissionError = ''
      await this.refreshFiles()
      await this.restoreCurrentFromFolder()
    },

    async bindFolder(): Promise<boolean> {
      if (!supportsDirectoryPicker()) {
        this.status = 'unsupported'
        message.warning('当前浏览器不支持选择文件夹，请使用 Chrome 或 Edge')
        return false
      }
      try {
        const handle = await pickDirectory()
        if (!handle) return false

        const previous = dir
        const sameFolder = previous
          ? await previous.isSameEntry(handle).catch(() => false)
          : false

        dir = handle
        await saveDirectoryHandle(handle)

        this.folderName = handle.name
        localStorage.setItem(LS_FOLDER_NAME, handle.name)

        const permission = await queryDirPermission(handle)
        this.status =
          permission === 'granted' ? 'ready' : permission === 'denied' ? 'denied' : 'needs-permission'
        this.permissionError = permission === 'granted' ? '' : permissionProblemText(permission)

        if (!sameFolder) this.clearCurrentFile()

        if (this.status === 'ready') {
          await this.refreshFiles()
          const currentExists =
            this.currentFile != null &&
            this.files.some((f) => f.name.toLowerCase() === this.currentFile!.toLowerCase())
          if (this.currentFile && !currentExists) this.clearCurrentFile()
        }
        return true
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return false
        message.error(`选择文件夹失败：${errorText(err)}`)
        return false
      }
    },

    async unbindFolder(): Promise<void> {
      await clearDirectoryHandle()
      dir = null
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
      }
      lastSyncedJson = null
      this.folderName = ''
      this.files = []
      this.currentFile = null
      this.lastKnownMtime = 0
      this.lastSyncAt = 0
      this.externalChanged = false
      this.permissionError = ''
      this.status = supportsDirectoryPicker() ? 'unbound' : 'unsupported'
      localStorage.removeItem(LS_FOLDER_NAME)
      localStorage.removeItem(LS_INDEX)
      localStorage.removeItem(LS_LAST_SYNC)
      localStorage.removeItem(LS_CURRENT)
      localStorage.removeItem(LS_CURRENT_MTIME)
      localStorage.removeItem(LS_PENDING)
    },

    /**
     * 取得（必要时申请）文件夹读写权限。
     *
     * 注意：权限请求可能弹浏览器气泡并一直等用户操作，所以这里带超时兜底；
     * 而且调用方必须在 exclusive 队列之外调用本方法，否则一个没被处理的权限气泡
     * 会把同步 / 切换简历等所有后续操作一起卡死。
     *
     * wait = false 时，已有权限请求在等待就立即返回 false，让界面能马上提示
     * 「先去处理浏览器里的权限提示」，而不是陪着一起等超时。
     */
    async ensurePermission(wait = true): Promise<boolean> {
      if (permissionTask) return wait ? permissionTask : false

      const task = (async () => {
        if (!dir) {
          dir = await loadDirectoryHandle()
          if (!dir) {
            this.status = 'unbound'
            this.permissionError = '找不到备份文件夹的访问记录，请重新选择文件夹。'
            return false
          }
        }

        // 直接发起请求，并把调用放在所有 await 之前：浏览器要求 requestPermission
        // 处在点击带来的用户激活窗口内，先等 queryPermission 可能就错过弹提示的时机了。
        // 已经授权时 requestPermission 会立即返回 granted，不会弹窗。
        const request = requestDirPermission(dir)
        // 授权已有效时请求会立刻返回，这时不该弹这句提示；等一会儿还没结果才提示。
        const infoTimer = setTimeout(() => message.info('请在浏览器提示里允许访问备份文件夹'), 400)
        let attempt: PermissionAttempt
        try {
          attempt = await withTimeout<PermissionAttempt>(request, PERMISSION_TIMEOUT, {
            state: 'prompt',
          })
        } finally {
          clearTimeout(infoTimer)
        }

        let permission = attempt.state
        // 请求本身失败了（没弹窗 / 文件夹没了）就再查一次真实状态，
        // 好让状态行显示「权限被拒绝」而不是笼统的「需要授权」。
        if (attempt.error) {
          permission = await withTimeout(queryDirPermission(dir), PERMISSION_TIMEOUT, 'prompt')
        }

        this.status =
          permission === 'granted' ? 'ready' : permission === 'denied' ? 'denied' : 'needs-permission'
        this.permissionError =
          permission === 'granted' ? '' : permissionProblemText(attempt.state, attempt.error)
        if (permission !== 'granted') {
          console.warn('[备份文件夹] 未获得访问权限', permission, attempt.error)
        }
        return permission === 'granted'
      })()

      permissionTask = task
      try {
        return await task
      } finally {
        permissionTask = null
      }
    },

    async refreshFiles(): Promise<void> {
      if (!dir) return
      try {
        this.files = await listResumeFiles(dir)
        this.lastSyncAt = Date.now()
        localStorage.setItem(LS_LAST_SYNC, String(this.lastSyncAt))
        localStorage.setItem(LS_INDEX, JSON.stringify(this.files))
      } catch (err) {
        message.error(`读取备份文件夹失败：${errorText(err)}`)
      }
    },

    async refreshIfReady(): Promise<void> {
      if (this.status === 'ready') await this.refreshFiles()
    },

    setCurrentFile(name: string, mtime: number): void {
      this.currentFile = name
      this.lastKnownMtime = mtime
      localStorage.setItem(LS_CURRENT, name)
      localStorage.setItem(LS_CURRENT_MTIME, String(mtime))
    },

    clearCurrentFile(): void {
      this.currentFile = null
      this.lastKnownMtime = 0
      lastSyncedJson = null
      localStorage.removeItem(LS_CURRENT)
      localStorage.removeItem(LS_CURRENT_MTIME)
    },

    async openFile(name: string): Promise<boolean> {
      // 权限在队列外取：权限气泡可能一直不返回，不能让它占着操作队列。
      if (!this.isBound) {
        message.warning('尚未绑定备份文件夹，请先在高级设置里选择文件夹')
        return false
      }
      if (!(await this.ensurePermission(false)) || !dir) {
        message.warning(this.permissionError || '没有文件夹访问权限，请先在浏览器提示里允许，或重新授权')
        return false
      }

      return exclusive(async () => {
        if (!dir) return false

        const saved = await this.flush()
        if (!saved) {
          const go = await confirmAction({
            title: '当前修改尚未写入文件夹',
            content: '切换后当前修改可能丢失（浏览器缓存里仍会保留一份）。仍要切换吗？',
            positiveText: '仍要切换',
            negativeText: '取消',
          })
          if (!go) return false
        }

        try {
          const info = await getFolderFileInfo(dir, name)
          if (!info) {
            message.error('文件不存在，可能已被重命名或删除')
            await this.refreshFiles()
            return false
          }

          const data = await readResumeJson(dir, info.name)
          const resumeStore = useResumeStore()
          if (!resumeStore.canOpenResume(data)) {
            message.error(`「${info.name}」不是合法的简历 JSON`)
            return false
          }

          this.switching = true
          try {
            this.setCurrentFile(info.name, info.mtime)
            replaceResume(data)
            resumeName.value = fileTitle(info.name)
            this.externalChanged = false
            externalWarnShown = false
            useReviewStore().clearMessages()
          } finally {
            this.switching = false
          }
          return true
        } catch (err) {
          message.error(`打开失败：${errorText(err)}`)
          return false
        }
      })
    },

    /** 只读一份备份简历（不切换当前文件），供市场洞察选择简历快照。 */
    async readFileSnapshot(name: string): Promise<unknown | null> {
      if (!this.isBound || !name) return null
      if (!(await this.ensurePermission()) || !dir) {
        message.warning('没有文件夹访问权限，请重新授权')
        return null
      }
      try {
        const info = await getFolderFileInfo(dir, name)
        if (!info) {
          message.error('文件不存在，可能已被重命名或删除')
          await this.refreshFiles()
          return null
        }
        return await readResumeJson(dir, info.name)
      } catch (err) {
        message.error(`读取简历失败：${errorText(err)}`)
        return null
      }
    },

    /** 读取市场洞察来源库（备份文件夹里的 market-sources.json）。 */
    async readMarketSources(): Promise<unknown | null> {
      if (!this.isBound) return null
      if (!(await this.ensurePermission()) || !dir) return null
      try {
        return await readBackupJson(dir, MARKET_SOURCES_FILE)
      } catch (err) {
        if (err instanceof DOMException && err.name === 'NotFoundError') return null
        message.error(`读取来源库失败：${errorText(err)}`)
        return null
      }
    },

    /** 写入市场洞察来源库；文件不存在时自动创建。 */
    async writeMarketSources(data: unknown): Promise<boolean> {
      if (!this.isBound) return false
      if (!(await this.ensurePermission()) || !dir) return false
      try {
        await writeBackupJson(dir, MARKET_SOURCES_FILE, data)
        return true
      } catch (err) {
        message.error(`写入来源库失败：${errorText(err)}（修改已保存在浏览器）`)
        return false
      }
    },

    /** 读取 OpenAI 设置的多套模型配置（备份文件夹里的 provider-configs.json）。 */
    async readProviderConfigs(): Promise<unknown | null> {
      if (!this.isBound) return null
      if (!(await this.ensurePermission()) || !dir) return null
      try {
        return await readBackupJson(dir, PROVIDER_CONFIGS_FILE)
      } catch (err) {
        if (err instanceof DOMException && err.name === 'NotFoundError') return null
        message.error(`读取模型配置失败：${errorText(err)}`)
        return null
      }
    },

    /** 写入模型配置库；文件不存在时自动创建。 */
    async writeProviderConfigs(data: unknown): Promise<boolean> {
      if (!this.isBound) return false
      if (!(await this.ensurePermission()) || !dir) return false
      try {
        await writeBackupJson(dir, PROVIDER_CONFIGS_FILE, data)
        return true
      } catch (err) {
        message.error(`写入模型配置失败：${errorText(err)}（修改已保存在浏览器）`)
        return false
      }
    },

    async deleteFile(name: string): Promise<boolean> {
      if (!this.isBound || !name) return false
      if (!(await this.ensurePermission(false)) || !dir) {
        message.warning(this.permissionError || '没有文件夹访问权限，请先在浏览器提示里允许，或重新授权')
        return false
      }

      return exclusive(async () => {
        if (!dir) return false

        const deletingCurrent = this.currentFile?.toLowerCase() === name.toLowerCase()

        if (saveTimer) {
          clearTimeout(saveTimer)
          saveTimer = null
        }
        this.switching = true
        try {
          await writeChain.catch(() => undefined)
          await removeFolderFile(dir, name)
          if (deletingCurrent) {
            this.clearCurrentFile()
            this.externalChanged = false
            externalWarnShown = false
            localStorage.removeItem(LS_PENDING)
          }
        } catch (err) {
          if (err instanceof DOMException && err.name === 'NotFoundError') {
            message.warning(`「${name}」已经不在文件夹里了`)
            await this.refreshFiles()
            return false
          }
          message.error(`删除失败：${errorText(err)}`)
          return false
        } finally {
          this.switching = false
        }

        await this.refreshFiles()
        return true
      })
    },

    async createBlank(): Promise<CreateDocumentResult> {
      // 权限在队列外取，避免权限气泡卡住其它文件夹操作。
      const granted = this.isBound ? await this.ensurePermission() : false
      return exclusive<CreateDocumentResult>(async () => {
        if (!this.isBound) {
          this.switching = true
          try {
            replaceResume([])
            resumeName.value = '我的简历'
            this.clearCurrentFile()
          } finally {
            this.switching = false
          }
          useReviewStore().clearMessages()
          return 'ok'
        }

        if (!granted || !dir) {
          this.switching = true
          try {
            replaceResume([])
            resumeName.value = '新简历'
            this.clearCurrentFile()
            localStorage.setItem(LS_PENDING, '1')
          } finally {
            this.switching = false
          }
          useReviewStore().clearMessages()
          message.warning('文件夹未授权，新简历先保存在浏览器；授权后再同步')
          return 'ok'
        }

        await this.flush()

        try {
          const target = await findAvailableName(dir, '新简历')
          const mtime = await writeResumeJson(dir, target, [])
          this.switching = true
          try {
            this.setCurrentFile(target, mtime)
            replaceResume([])
            resumeName.value = fileTitle(target)
            this.externalChanged = false
            useReviewStore().clearMessages()
          } finally {
            this.switching = false
          }
          await this.refreshFiles()
          return 'ok'
        } catch (err) {
          this.switching = true
          try {
            replaceResume([])
            resumeName.value = '新简历'
            this.clearCurrentFile()
            localStorage.setItem(LS_PENDING, '1')
          } finally {
            this.switching = false
          }
          useReviewStore().clearMessages()
          message.error(`新建失败：${errorText(err)}（已改为保存在浏览器）`)
          return 'ok'
        }
      })
    },

    async createDocument(
      data: unknown,
      suggestedTitle: string,
      options: { conflict?: 'ask' | 'unique' } = {},
    ): Promise<CreateDocumentResult> {
      // 权限在队列外取，避免权限气泡卡住其它文件夹操作。
      const granted = this.isBound ? await this.ensurePermission() : false
      return exclusive<CreateDocumentResult>(async () => {
        const resumeStore = useResumeStore()
        if (!resumeStore.canOpenResume(data)) return 'invalid'

        const title = sanitizeFileTitle(suggestedTitle, '我的简历')

        if (!this.isBound) {
          this.switching = true
          try {
            replaceResume(data)
            resumeName.value = title
            this.clearCurrentFile()
          } finally {
            this.switching = false
          }
          useReviewStore().clearMessages()
          return 'ok'
        }

        if (!granted || !dir) {
          this.switching = true
          try {
            replaceResume(data)
            resumeName.value = title
            this.clearCurrentFile()
            localStorage.setItem(LS_PENDING, '1')
          } finally {
            this.switching = false
          }
          useReviewStore().clearMessages()
          message.warning('文件夹未授权，已先保存到浏览器；授权后再同步到文件夹')
          return 'ok'
        }

        await this.flush()

        const target = await this.chooseNewName(title, options.conflict ?? 'unique')
        if (!target) return 'cancelled'

        try {
          const mtime = await writeResumeJson(dir, target, data)
          this.switching = true
          try {
            this.setCurrentFile(target, mtime)
            replaceResume(data)
            resumeName.value = fileTitle(target)
            this.externalChanged = false
            externalWarnShown = false
            useReviewStore().clearMessages()
          } finally {
            this.switching = false
          }
          await this.refreshFiles()
          return 'ok'
        } catch (err) {
          this.switching = true
          try {
            replaceResume(data)
            resumeName.value = title
            this.clearCurrentFile()
            localStorage.setItem(LS_PENDING, '1')
          } finally {
            this.switching = false
          }
          useReviewStore().clearMessages()
          message.error(`写入备份文件夹失败：${errorText(err)}（已保存在浏览器）`)
          return 'ok'
        }
      })
    },

    renameCurrent(
      newTitle: string,
      options: { conflict?: 'overwrite' | 'unique' } = {},
    ): Promise<RenameDocumentResult> {
      return exclusive(async () => {
        const clean = sanitizeFileTitle(newTitle, resumeFilename())
        resumeName.value = clean

        if (!this.isBound || !this.currentFile || this.status !== 'ready' || !dir) {
          return { ok: true }
        }

        const oldName = this.currentFile
        const oldTitle = fileTitle(oldName)
        if (clean === oldTitle) return { ok: true }

        if (clean.toLowerCase() === oldTitle.toLowerCase()) return { ok: true }

        const firstChoice = `${clean}.json`
        if (await folderFileExists(dir, firstChoice)) {
          if (options.conflict === 'overwrite') {
            return this.performRename(firstChoice)
          }
          if (options.conflict === 'unique') {
            return this.performRename(await findAvailableName(dir, clean))
          }
          return { ok: false, conflict: firstChoice }
        }
        return this.performRename(firstChoice)
      })
    },

    async performRename(targetName: string): Promise<RenameDocumentResult> {
      if (!dir || !this.currentFile) return { ok: false }
      const oldName = this.currentFile
      const saved = await this.flush()
      if (!saved) return { ok: false }

      try {
        const snapshot = resumeSnapshot()
        const mtime = await writeResumeJson(dir, targetName, snapshot)
        if (oldName.toLowerCase() !== targetName.toLowerCase()) {
          try {
            await removeFolderFile(dir, oldName)
          } catch {
            message.warning(`新文件已创建，但旧文件「${oldName}」删除失败，请手动删除`)
          }
        }
        this.setCurrentFile(targetName, mtime)
        lastSyncedJson = JSON.stringify(snapshot)
        resumeName.value = fileTitle(targetName)
        await this.refreshFiles()
        return { ok: true, name: targetName }
      } catch (err) {
        message.error(`重命名失败：${errorText(err)}`)
        return { ok: false }
      }
    },

    async saveNow(options: { silent?: boolean; force?: boolean } = {}): Promise<boolean> {
      if (this.switching) return false
      if (!this.isBound) return true
      if (!dir || this.status !== 'ready' || !this.currentFile) {
        if (this.currentFile) localStorage.setItem(LS_PENDING, '1')
        return false
      }

      const name = this.currentFile
      const snapshot = resumeSnapshot()
      const json = JSON.stringify(snapshot)
      const knownMtime = this.lastKnownMtime

      const run = async (): Promise<boolean> => {
        try {
          if (!options.force && this.currentFile === name && json === lastSyncedJson) {
            localStorage.removeItem(LS_PENDING)
            return true
          }

          if (!options.force && knownMtime > 0) {
            const info = await getFolderFileInfo(dir!, name)
            if (info && info.mtime > knownMtime + MTIME_TOLERANCE) {
              this.externalChanged = true
              if (!externalWarnShown) {
                externalWarnShown = true
                message.warning('文件夹里的简历已被外部修改，自动保存已暂停；请在简历库点「同步」处理')
              }
              return false
            }
          }

          const mtime = await writeResumeJson(dir!, name, snapshot)
          if (this.currentFile === name) {
            this.setCurrentFile(name, mtime)
            lastSyncedJson = json
            this.externalChanged = false
            externalWarnShown = false
          }
          writeErrorShown = false
          localStorage.removeItem(LS_PENDING)
          return true
        } catch (err) {
          localStorage.setItem(LS_PENDING, '1')
          if (err instanceof DOMException && err.name === 'NotAllowedError') {
            this.status = 'needs-permission'
          }
          if (!options.silent && !writeErrorShown) {
            writeErrorShown = true
            message.error(`写入备份文件夹失败：${errorText(err)}（修改已保存在浏览器）`)
          }
          return false
        }
      }

      const task = writeChain.then(run, run)
      writeChain = task.catch(() => false)
      return task
    },

    scheduleSave(delay = 1000): void {
      if (!this.initialized || this.switching) return
      if (!dir || this.status !== 'ready' || !this.currentFile) return
      localStorage.setItem(LS_PENDING, '1')
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(() => {
        saveTimer = null
        void this.saveNow({ silent: true })
      }, delay)
    },

    async flush(): Promise<boolean> {
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
      }
      if (!this.isBound) return true
      const resumeStore = useResumeStore()
      if (!dir || this.status !== 'ready') return resumeStore.resume.length === 0
      if (!this.currentFile) return resumeStore.resume.length === 0
      return this.saveNow({ silent: true })
    },

    async sync(): Promise<boolean> {
      if (this.busy) return false
      // 点下去就先进入 loading：权限气泡等待期间也有反馈，不会像「没反应」。
      this.busy = true

      try {
        if (!this.isBound) {
          message.warning('请先选择本地备份文件夹')
          return false
        }
        // 权限在队列外取：权限气泡可能一直不返回，不能让它占着操作队列。
        if (!(await this.ensurePermission()) || !dir) {
          message.warning(this.permissionError || '没有文件夹读写权限，请在浏览器提示中允许，或重新选择文件夹', {
            duration: 8000,
          })
          return false
        }

        return await exclusive(async () => {
          if (!dir) return false
          await this.flush()
          await this.refreshFiles()

          const resumeStore = useResumeStore()

          if (!this.currentFile) {
            if (resumeStore.resume.length === 0) return true
            const target = await this.chooseNewName(resumeFilename(), 'ask')
            if (!target) return false
            const snapshot = resumeSnapshot()
            const mtime = await writeResumeJson(dir, target, snapshot)
            this.setCurrentFile(target, mtime)
            lastSyncedJson = JSON.stringify(snapshot)
            resumeName.value = fileTitle(target)
            await this.refreshFiles()
            return true
          }

          const currentName = this.currentFile
          const info = this.files.find(
            (f) => f.name.toLowerCase() === currentName.toLowerCase(),
          )

          if (!info) {
            const recreate = await confirmAction({
              title: '当前简历文件不在了',
              content: `备份文件夹里找不到「${currentName}」，可能被重命名或删除。要按当前内容重新创建吗？`,
              positiveText: '重新创建',
              negativeText: '暂不处理',
            })
            if (recreate) {
              const target = await this.chooseNewName(fileTitle(currentName), 'unique')
              if (target) {
                const snapshot = resumeSnapshot()
                const mtime = await writeResumeJson(dir, target, snapshot)
                this.setCurrentFile(target, mtime)
                lastSyncedJson = JSON.stringify(snapshot)
                resumeName.value = fileTitle(target)
                await this.refreshFiles()
              }
            }
            return true
          }

          if (this.lastKnownMtime > 0 && info.mtime > this.lastKnownMtime + MTIME_TOLERANCE) {
            await this.resolveExternalChange(info)
          } else {
            this.externalChanged = false
            externalWarnShown = false
          }
          return true
        })
      } catch (err) {
        message.error(`同步失败：${errorText(err)}`)
        return false
      } finally {
        this.busy = false
      }
    },

    async resolveExternalChange(info: BackupFileInfo): Promise<void> {
      let choice: 'load' | 'overwrite' | null = null
      await new Promise<void>((resolve) => {
        let settled = false
        const finish = (value: 'load' | 'overwrite' | null) => {
          if (settled) return
          settled = true
          choice = value
          resolve()
        }
        dialog.warning({
          title: '简历文件已在外部修改',
          content: `「${info.name}」在 SmartCV 之外被修改过。要载入文件版本，还是用当前编辑内容覆盖它？`,
          positiveText: '载入文件版本',
          negativeText: '用当前内容覆盖',
          onPositiveClick: () => finish('load'),
          onNegativeClick: () => finish('overwrite'),
          onClose: () => finish(null),
          onMaskClick: () => finish(null),
        })
      })

      if (choice === 'load') {
        await this.loadCurrentFromFolder(info)
      } else if (choice === 'overwrite') {
        await this.saveNow({ force: true, silent: false })
      }
    },

    async loadCurrentFromFolder(info: BackupFileInfo): Promise<boolean> {
      if (!dir) return false
      try {
        const data = await readResumeJson(dir, info.name)
        const resumeStore = useResumeStore()
        if (!resumeStore.canOpenResume(data)) {
          message.error(`「${info.name}」不是合法的简历 JSON`)
          return false
        }
        this.switching = true
        try {
          this.setCurrentFile(info.name, info.mtime)
          replaceResume(data)
          resumeName.value = fileTitle(info.name)
          this.externalChanged = false
          externalWarnShown = false
          useReviewStore().clearMessages()
        } finally {
          this.switching = false
        }
        return true
      } catch (err) {
        message.error(`载入失败：${errorText(err)}`)
        return false
      }
    },

    async restoreCurrentFromFolder(): Promise<void> {
      if (!dir || !this.currentFile) return

      if (localStorage.getItem(LS_PENDING) === '1') {
        await this.saveNow({ silent: true })
        return
      }

      const info = await getFolderFileInfo(dir, this.currentFile)
      if (!info) {
        this.externalChanged = true
        return
      }
      await this.loadCurrentFromFolder(info)
    },

    async exportJson(): Promise<'saved' | 'unavailable' | 'cancelled'> {
      if (!this.isBound) return 'unavailable'
      // 权限在队列外取，避免权限气泡卡住其它文件夹操作。
      if (!(await this.ensurePermission()) || !dir) return 'unavailable'

      return exclusive<'saved' | 'unavailable' | 'cancelled'>(async () => {
        if (!dir) return 'unavailable'

        if (this.externalChanged) {
          const ok = await confirmAction({
            title: '文件已被外部修改',
            content: '继续保存会用当前编辑内容覆盖外部修改。是否继续？',
            positiveText: '覆盖保存',
            negativeText: '取消',
          })
          if (!ok) return 'cancelled'
        }

        if (!this.currentFile) {
          const target = await this.chooseNewName(resumeFilename(), 'unique')
          if (!target) return 'cancelled'
          try {
            const snapshot = resumeSnapshot()
            const mtime = await writeResumeJson(dir, target, snapshot)
            this.setCurrentFile(target, mtime)
            lastSyncedJson = JSON.stringify(snapshot)
            resumeName.value = fileTitle(target)
            this.externalChanged = false
            await this.refreshFiles()
            return 'saved'
          } catch (err) {
            message.error(`保存失败：${errorText(err)}`)
            return 'unavailable'
          }
        }

        return (await this.saveNow({ force: true, silent: false })) ? 'saved' : 'unavailable'
      })
    },

    async savePdf(blob: Blob, title: string): Promise<boolean> {
      if (!this.isBound) return false
      if (!(await this.ensurePermission()) || !dir) return false
      const name = `${sanitizeFileTitle(title, resumeFilename())}.pdf`
      try {
        await writeBlobToFolder(dir, name, blob)
        return true
      } catch (err) {
        console.warn('PDF 写入备份文件夹失败', err)
        return false
      }
    },

    async chooseNewName(baseTitle: string, mode: 'ask' | 'unique'): Promise<string | null> {
      if (!dir) return null
      const base = sanitizeFileTitle(baseTitle)
      const firstChoice = `${base}.json`
      if (!(await folderFileExists(dir, firstChoice))) return firstChoice
      if (mode === 'unique') return findAvailableName(dir, base)

      return new Promise<string | null>((resolve) => {
        let settled = false
        const finish = (value: string | null) => {
          if (settled) return
          settled = true
          resolve(value)
        }
        dialog.warning({
          title: '文件夹里已有同名简历',
          content: `「${firstChoice}」已经存在。保留两份会自动加序号；覆盖会替换原文件。`,
          positiveText: '保留两份',
          negativeText: '覆盖原文件',
          onPositiveClick: () => {
            // 读文件夹失败也必须收尾，否则这个 Promise 永远不返回，
            // exclusive 队列会被永久占住（后续同步 / 切换全部静默失效）。
            void findAvailableName(dir!, base).then(
              (name) => finish(name),
              (err) => {
                message.error(`读取文件夹失败：${errorText(err)}`)
                finish(null)
              },
            )
          },
          onNegativeClick: () => finish(firstChoice),
          onClose: () => finish(null),
          onMaskClick: () => finish(null),
        })
      })
    },
  },
})
