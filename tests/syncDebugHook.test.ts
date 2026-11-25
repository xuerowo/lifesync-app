// 新同步的除錯掛鉤（src/platform/syncDebugHook.ts，plan D12）：什麼時候掛、掛了什麼；安裝版的電腦永遠沒有
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  SYNC_DEBUG_GLOBAL,
  createSyncDebugHook,
  defaultSyncDebugExtras,
  installSyncDebugHook,
  isSafeCacheRelPath,
  shouldInstallSyncDebugHook,
} from '../src/platform/syncDebugHook.ts'
import type { SyncController } from '../src/platform/desktopSync.ts'
import type { LifeSyncData } from '../src/types/data.ts'

/** 只放掛鉤會用到的方法 */
function fakeController(overrides: Partial<Record<keyof SyncController, unknown>> = {}) {
  const status = { mode: 'active', deviceId: 'aaaaaaaaaaaa', syncing: false }
  return {
    getStatus: vi.fn(() => status),
    syncNow: vi.fn(async (trigger?: string) => ({ status: 'synced', trigger })),
    currentData: vi.fn(() => ({ notes: [] })),
    apply: vi.fn(),
    createSavepoint: vi.fn(async (o: unknown) => ({ status: 'created', o })),
    listRestorePoints: vi.fn(async () => ({
      cloudAvailable: true,
      points: [
        { type: 'savepoint', id: 'sp-1' },
        { type: 'legacy', id: 'legacy-cloud-backup', legacy: true, label: 'x', time: null, load: async () => ({}) },
      ],
    })),
    restorePoint: vi.fn(async (p: { id: string }) => ({ ok: true, snapshotPath: `snap-for-${p.id}` })),
    deleteSavepoint: vi.fn(async (id: string) => ({ status: 'deleted', id })),
    resolveConflict: vi.fn(async (choice: string) => ({ status: 'synced', choice })),
    ...overrides,
  } as unknown as SyncController & Record<string, ReturnType<typeof vi.fn>>
}

describe('shouldInstallSyncDebugHook', () => {
  const yes = async () => true
  const no = async () => false
  it('沒有控制器一律不掛', async () => {
    for (const platform of ['electron', 'capacitor', 'browser'] as const) {
      expect(await shouldInstallSyncDebugHook(null, { platform, isTestBuild: yes })).toBe(false)
    }
  })

  it('電腦版：只有雲端設定來源是 test（沙盒 --new-sync）才掛；不問是不是測試版', async () => {
    const isTestBuild = vi.fn(yes)
    expect(await shouldInstallSyncDebugHook(fakeController(), { platform: 'electron', isTestBuild, desktopConfigSource: async () => 'test' })).toBe(true)
    expect(isTestBuild).not.toHaveBeenCalled()
  })

  it('電腦版：用戶在設定頁打開的（user）、沒開、問不到、出錯、沒給問法，一律不掛（風險 11）', async () => {
    const isTestBuild = vi.fn(yes)
    for (const desktopConfigSource of [async () => 'user' as const, async () => null, async () => Promise.reject(new Error('x')), undefined]) {
      expect(await shouldInstallSyncDebugHook(fakeController(), { platform: 'electron', isTestBuild, desktopConfigSource })).toBe(false)
    }
    expect(isTestBuild).not.toHaveBeenCalled()
  })

  it('手機：只有測試版掛；判斷出錯當成不是測試版', async () => {
    expect(await shouldInstallSyncDebugHook(fakeController(), { platform: 'capacitor', isTestBuild: yes })).toBe(true)
    expect(await shouldInstallSyncDebugHook(fakeController(), { platform: 'capacitor', isTestBuild: no })).toBe(false)
    expect(await shouldInstallSyncDebugHook(fakeController(), { platform: 'capacitor', isTestBuild: async () => Promise.reject(new Error('x')) })).toBe(false)
  })

  it('瀏覽器模式不掛', async () => {
    expect(await shouldInstallSyncDebugHook(fakeController(), { platform: 'browser', isTestBuild: yes })).toBe(false)
  })
})

describe('createSyncDebugHook：只是轉接控制器', () => {
  it('status、syncNow、currentData、apply、deviceId', async () => {
    const c = fakeController()
    const hook = createSyncDebugHook(c)
    expect(hook.status()).toMatchObject({ mode: 'active' })
    expect(await hook.syncNow()).toEqual({ status: 'synced', trigger: 'manual' })
    expect(await hook.syncNow('idle')).toEqual({ status: 'synced', trigger: 'idle' })
    expect(hook.currentData()).toEqual({ notes: [] })
    const fn = (d: LifeSyncData) => d
    hook.apply(fn)
    expect(c.apply).toHaveBeenCalledWith(fn)
    expect(hook.deviceId()).toBe('aaaaaaaaaaaa')
  })

  it('還原清單拿掉函式（經過 CDP 傳得出去）；照 id 還原，找不到時 NOT_FOUND', async () => {
    const c = fakeController()
    const hook = createSyncDebugHook(c)
    const list = await hook.listRestorePoints()
    expect(list?.points.map((p) => p.id)).toEqual(['sp-1', 'legacy-cloud-backup'])
    expect(list?.points.every((p) => !('load' in p))).toBe(true)
    expect(JSON.parse(JSON.stringify(list))).toEqual(list)
    expect(await hook.restorePoint('sp-1')).toEqual({ ok: true, snapshotPath: 'snap-for-sp-1' })
    expect(c.restorePoint).toHaveBeenCalledWith(expect.objectContaining({ id: 'sp-1', type: 'savepoint' }))
    expect(await hook.restorePoint('nope')).toEqual({ ok: false, error: 'restore point not found: nope', code: 'NOT_FOUND' })
    expect(await hook.createSavepoint('x')).toEqual({ status: 'created', o: { name: 'x' } })
    expect(await hook.deleteSavepoint('sp-1')).toEqual({ status: 'deleted', id: 'sp-1' })
    expect(await hook.resolveConflict('useCloud')).toEqual({ status: 'synced', choice: 'useCloud' })
  })
})

describe('installSyncDebugHook', () => {
  it('允許時掛到 target 上，不允許時什麼都不放', async () => {
    const target: Record<string, unknown> = {}
    expect(await installSyncDebugHook(fakeController(), { platform: 'capacitor', isTestBuild: async () => false }, target)).toBe(false)
    expect(SYNC_DEBUG_GLOBAL in target).toBe(false)
    expect(await installSyncDebugHook(null, { platform: 'electron', isTestBuild: async () => true }, target)).toBe(false)
    expect(SYNC_DEBUG_GLOBAL in target).toBe(false)
    expect(await installSyncDebugHook(fakeController(), { platform: 'electron', isTestBuild: async () => false, desktopConfigSource: async () => 'user' }, target)).toBe(false)
    expect(SYNC_DEBUG_GLOBAL in target).toBe(false)
    expect(await installSyncDebugHook(fakeController(), { platform: 'electron', isTestBuild: async () => false, desktopConfigSource: async () => 'test' }, target)).toBe(true)
    expect(SYNC_DEBUG_GLOBAL).toBe('__lifesyncSyncDebug')
    expect(typeof (target[SYNC_DEBUG_GLOBAL] as { syncNow?: unknown }).syncNow).toBe('function')
  })
})

// ── getDesktopSync 真的接上的樣子 ──

describe('getDesktopSync 掛除錯掛鉤', () => {
  afterEach(() => {
    vi.doUnmock('../src/platform/phoneSync.ts')
    vi.doUnmock('../src/platform/detect.ts')
    vi.doUnmock('../src/platform/buildInfo.ts')
    vi.doUnmock('../src/platform/syncDebugHook.ts')
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  const identity = { deviceId: 'aaaaaaaaaaaa', saveNumber: 1, lastCommittedClock: null }

  it('安裝版的電腦（新同步沒開，NEW_SYNC_DISABLED）：沒有掛鉤，syncDebugHook.ts 連載入都沒有', async () => {
    vi.resetModules()
    const win: Record<string, unknown> = {
      electronAPI: { syncIdentityGet: async () => ({ ok: false, code: 'NEW_SYNC_DISABLED', error: '新同步沒有打開' }) },
    }
    vi.stubGlobal('window', win)
    let hookModuleLoaded = false
    vi.doMock('../src/platform/syncDebugHook.ts', async (importOriginal) => {
      hookModuleLoaded = true
      return importOriginal()
    })
    const mod = await import('../src/platform/desktopSync.ts')
    expect(await mod.getDesktopSync()).toBeNull()
    await new Promise((r) => setTimeout(r, 20))
    expect(win.__lifesyncSyncDebug).toBeUndefined()
    expect(hookModuleLoaded).toBe(false)
  })

  const settingResult = (configSource: 'test' | 'user') => async () => ({ active: true, configSource, setting: null, corrupt: false })

  it('沙盒加 --new-sync（主程序給身分檔，雲端設定來源 test）：掛上 window.__lifesyncSyncDebug', async () => {
    vi.resetModules()
    const win: Record<string, unknown> = {
      electronAPI: { syncIdentityGet: async () => ({ ok: true, identity }), newSyncSettingGet: settingResult('test') },
    }
    vi.stubGlobal('window', win)
    const mod = await import('../src/platform/desktopSync.ts')
    const controller = await mod.getDesktopSync()
    expect(controller).not.toBeNull()
    await vi.waitFor(() => expect(win.__lifesyncSyncDebug).toBeTruthy())
    const hook = win.__lifesyncSyncDebug as { status: () => { mode: string }; deviceId: () => string | null }
    expect(hook.status().mode).toBe('loading')
  })

  it('用戶在設定頁打開新同步（來源 user）：有控制器，但沒有掛鉤（風險 11）', async () => {
    vi.resetModules()
    const newSyncSettingGet = vi.fn(settingResult('user'))
    const win: Record<string, unknown> = { electronAPI: { syncIdentityGet: async () => ({ ok: true, identity }), newSyncSettingGet } }
    vi.stubGlobal('window', win)
    const mod = await import('../src/platform/desktopSync.ts')
    expect(await mod.getDesktopSync()).not.toBeNull()
    await vi.waitFor(() => expect(newSyncSettingGet).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 20))
    expect(win.__lifesyncSyncDebug).toBeUndefined()
  })

  it('主程序沒有 newSyncSettingGet（問不到來源）：不掛', async () => {
    vi.resetModules()
    const win: Record<string, unknown> = { electronAPI: { syncIdentityGet: async () => ({ ok: true, identity }) } }
    vi.stubGlobal('window', win)
    const mod = await import('../src/platform/desktopSync.ts')
    expect(await mod.getDesktopSync()).not.toBeNull()
    await new Promise((r) => setTimeout(r, 50))
    expect(win.__lifesyncSyncDebug).toBeUndefined()
  })

  it('Android 正式版：有控制器也不掛；測試版才掛', async () => {
    for (const testBuild of [false, true]) {
      vi.resetModules()
      const win: Record<string, unknown> = {}
      vi.stubGlobal('window', win)
      vi.doMock('../src/platform/detect.ts', () => ({ detectPlatform: () => 'capacitor' }))
      vi.doMock('../src/platform/buildInfo.ts', () => ({ isTestBuild: async () => testBuild }))
      vi.doMock('../src/platform/phoneSync.ts', () => ({ createPhoneSync: async () => fakeController() }))
      const mod = await import('../src/platform/desktopSync.ts')
      expect(await mod.getDesktopSync()).not.toBeNull()
      if (testBuild) await vi.waitFor(() => expect(win.__lifesyncSyncDebug).toBeTruthy())
      else {
        await new Promise((r) => setTimeout(r, 50))
        expect(win.__lifesyncSyncDebug).toBeUndefined()
      }
      vi.doUnmock('../src/platform/phoneSync.ts')
      vi.doUnmock('../src/platform/detect.ts')
      vi.doUnmock('../src/platform/buildInfo.ts')
    }
  })
})

// ── 第 5 階段：圖庫、完整備份的入口（WP12）──

describe('圖庫、完整備份的入口', () => {
  afterEach(() => {
    vi.doUnmock('../src/platform/galleryStorePlugin.ts')
    vi.resetModules()
  })

  it('createSyncDebugHook 把 extras 原樣接上', async () => {
    const extras = {
      copyLegacyGallery: vi.fn(async () => ({ status: 'noCloudAccess' as const })),
      exportZipTo: vi.fn(async () => ({ ok: false as const, code: 'CANCELLED' as const, message: 'x' })),
      restoreZip: vi.fn(async () => 'restored'),
      restoreFolderBackup: vi.fn(async () => 'folder'),
      cancelFullBackup: vi.fn(async () => {}),
      importFromCache: vi.fn(async () => ({ ok: false as const, code: 'NOT_AVAILABLE', message: 'x' })),
      galleryStatus: vi.fn(async () => null),
      galleryPass: vi.fn(async () => null),
      galleryEnsure: vi.fn(async () => null),
      galleryDownloadAll: vi.fn(async () => null),
      galleryStopDownloadAll: vi.fn(async () => {}),
    }
    const hook = createSyncDebugHook(fakeController(), extras)
    expect(await hook.copyLegacyGallery({ masterPassword: 'other' })).toEqual({ status: 'noCloudAccess' })
    expect(extras.copyLegacyGallery).toHaveBeenCalledWith({ masterPassword: 'other' })
    await hook.exportZipTo('LifeSync_Backup_20261125_093000.zip')
    expect(extras.exportZipTo).toHaveBeenCalledWith('LifeSync_Backup_20261125_093000.zip')
    expect(await hook.restoreZip()).toBe('restored')
    expect(await hook.restoreFolderBackup('C:\\x')).toBe('folder')
    await hook.cancelFullBackup()
    expect(extras.cancelFullBackup).toHaveBeenCalledTimes(1)
    await hook.importFromCache(['a.png'], { rarity: 'R' })
    expect(extras.importFromCache).toHaveBeenCalledWith(['a.png'], { rarity: 'R' })
    await hook.galleryEnsure('a.png', 'unmetered')
    expect(extras.galleryEnsure).toHaveBeenCalledWith('a.png', 'unmetered')
    // 原本的轉接還在
    expect(await hook.syncNow()).toEqual({ status: 'synced', trigger: 'manual' })
  })

  it('isSafeCacheRelPath：只准 cacheDir 底下的相對路徑', () => {
    for (const ok of ['e2e/a.png', 'e2e/貓咪 照片.png', 'x/#1 100%~.jpg']) expect(isSafeCacheRelPath(ok), ok).toBe(true)
    for (const bad of ['', '/data/x.png', '../files/a.png', 'a/../b.png', 'a//b.png', 'a\\b.png', 'a\nb.png', 42, null]) {
      expect(isSafeCacheRelPath(bad), String(bad)).toBe(false)
    }
  })

  it('預設實作：還沒連上雲端時不複製舊圖庫；電腦不能 importFromCache；手機不能還原資料夾備份', async () => {
    const c = fakeController({ getCloudAccess: vi.fn(async () => null) })
    const desktop = defaultSyncDebugExtras(c, 'electron')
    expect(await desktop.copyLegacyGallery()).toEqual({ status: 'noCloudAccess' })
    expect(await desktop.importFromCache(['a.png'])).toMatchObject({ ok: false, code: 'NOT_AVAILABLE' })
    const phone = defaultSyncDebugExtras(c, 'capacitor')
    expect(await phone.restoreFolderBackup('C:\\backup')).toBeNull()
    expect(await phone.importFromCache(['../files/lifesync-data.json'])).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' })
    expect(await phone.importFromCache([])).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' })
    expect(await phone.importFromCache(['a.png'], { poolName: 'a/b' })).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' })
  })

  it('手機 importFromCache：外掛加進圖庫後，照「從相簿加入圖片」的規則建一個卡池（失敗的不放進去）', async () => {
    vi.resetModules()
    const importFromCache = vi.fn(async () => ({
      cancelled: false,
      items: [
        { ok: true, name: 'cat-0123456789abcdef.png', size: 10, sourceName: 'cat.png', type: 'PNG', converted: false, reused: false },
        { ok: false, code: 'TOO_LARGE', message: 'big', sourceName: 'big.png' },
      ],
    }))
    vi.doMock('../src/platform/galleryStorePlugin.ts', async (importOriginal) => ({
      ...(await importOriginal<object>()),
      LifeSyncGallery: { importFromCache },
    }))
    const { defaultSyncDebugExtras: fresh } = await import('../src/platform/syncDebugHook.ts')
    let data = { lotteryPrizes: { N: [], R: [], SR: [], SSR: [], UR: [] } } as unknown as LifeSyncData
    const c = fakeController({ apply: vi.fn((fn: (d: LifeSyncData) => LifeSyncData) => (data = fn(data))) })
    const r = await fresh(c, 'capacitor').importFromCache(['e2e/cat.png', 'e2e/big.png'], { poolName: '測試卡池', rarity: 'SR' })
    expect(importFromCache).toHaveBeenCalledWith({ paths: ['e2e/cat.png', 'e2e/big.png'] })
    expect(r).toMatchObject({ ok: true, names: ['cat-0123456789abcdef.png'], added: 1, failed: 1, failureCodes: ['TOO_LARGE'] })
    const pool = (data.lotteryPrizes as unknown as Record<string, unknown[]>).SR
    expect(pool).toEqual([{ id: (r as { prizeId: string }).prizeId, type: 'image-pool', content: ['gallery\\cat-0123456789abcdef.png'], folderPath: '測試卡池' }])
  })
})
