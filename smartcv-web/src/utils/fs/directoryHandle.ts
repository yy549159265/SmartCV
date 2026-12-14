const DB_NAME = 'smartcv-fs'
const DB_VERSION = 1
const STORE_NAME = 'handles'
const BACKUP_HANDLE_KEY = 'backup-dir'

export function supportsDirectoryPicker(): boolean {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function'
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 打开失败'))
  })
}

function runRequest<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, mode)
        const request = run(tx.objectStore(STORE_NAME))
        let value: T
        request.onsuccess = () => {
          value = request.result
        }
        request.onerror = () => reject(request.error ?? new Error('IndexedDB 操作失败'))
        // 必须等事务真正提交再 resolve：否则 put 可能在事务回滚后仍报告成功，
        // 文件夹句柄就悄悄丢了（localStorage 里却还留着文件夹名）。
        tx.oncomplete = () => {
          db.close()
          resolve(value)
        }
        tx.onerror = () => {
          db.close()
          reject(tx.error ?? new Error('IndexedDB 事务失败'))
        }
        tx.onabort = () => {
          db.close()
          reject(tx.error ?? new Error('IndexedDB 事务已取消'))
        }
      }),
  )
}

export async function saveDirectoryHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  await runRequest('readwrite', (store) => store.put(handle, BACKUP_HANDLE_KEY))
}

export async function loadDirectoryHandle(): Promise<FileSystemDirectoryHandle | null> {
  try {
    const handle = await runRequest<FileSystemDirectoryHandle | undefined>('readonly', (store) =>
      store.get(BACKUP_HANDLE_KEY),
    )
    return handle ?? null
  } catch {
    return null
  }
}

export async function clearDirectoryHandle(): Promise<void> {
  try {
    await runRequest('readwrite', (store) => store.delete(BACKUP_HANDLE_KEY))
  } catch {
  }
}

export async function queryDirPermission(
  handle: FileSystemDirectoryHandle,
): Promise<PermissionState> {
  try {
    return (await handle.queryPermission?.({ mode: 'readwrite' })) ?? 'granted'
  } catch {
    return 'prompt'
  }
}

export interface PermissionAttempt {
  state: PermissionState
  /**
   * 请求本身的异常。浏览器拒绝弹窗（缺少用户手势）、文件夹已被移动或删除时
   * 都会走到这里；调用方需要它来判断怎么恢复，不能悄悄当成「用户没授权」。
   */
  error?: unknown
}

export async function requestDirPermission(
  handle: FileSystemDirectoryHandle,
): Promise<PermissionAttempt> {
  if (typeof handle.requestPermission !== 'function') return { state: 'granted' }
  try {
    return { state: await handle.requestPermission({ mode: 'readwrite' }) }
  } catch (error) {
    return { state: 'prompt', error }
  }
}

export async function pickDirectory(): Promise<FileSystemDirectoryHandle | null> {
  if (!supportsDirectoryPicker()) {
    throw new Error('当前浏览器不支持选择文件夹，请使用 Chrome 或 Edge')
  }
  return window.showDirectoryPicker!({
    id: 'smartcv-backup',
    mode: 'readwrite',
    startIn: 'documents',
  })
}
