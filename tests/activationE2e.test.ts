// scripts/activation-e2e.ts 的參數、判斷規則和安全檢查（真的開沙盒的部分不在這裡測）
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  ACTIVATION_SCENARIO_IDS,
  ActivationArgsError,
  E2E_MOCK_PORT,
  OTHER_MOCK_PORT,
  RUN_ORDER,
  backdateEnabledAt,
  checkCleanupRequests,
  diffTrees,
  e2eCloudConfig,
  emulatorBusyReason,
  otherEmulatorUsers,
  ensureE2eCloudConfig,
  isLifeSyncPath,
  isTestMasterPassword,
  legacyGalleryCopyCheck,
  listTree,
  parseActivationArgs,
  parseProcessJson,
  pickLeftovers,
  probeBeforeFirstDataPut,
  scenarioOrder,
} from '../scripts/activation-e2e.ts'
import type { LoggedRequest } from '../scripts/activation-e2e.ts'
import { galleryCloudName } from '../src/shared/galleryNames.ts'

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-activation-e2e-test-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

let seq = 0
const req = (method: string, p: string, status: number | string = 200): LoggedRequest => ({ seq: ++seq, at: 0, method, path: p, destination: null, status })

describe('參數', () => {
  it('預設全部跑；--only 只跑指定的，照執行順序', () => {
    expect(parseActivationArgs([])).toMatchObject({ only: null, skipBuild: false, keep: false, serial: null })
    expect(scenarioOrder(null)).toEqual(RUN_ORDER)
    expect([...RUN_ORDER].sort()).toEqual([...ACTIVATION_SCENARIO_IDS])
    const o = parseActivationArgs(['--only', 'a9, A1', '--skip-build', '--keep'])
    expect(scenarioOrder(o.only)).toEqual(['A1', 'A9'])
    expect(o).toMatchObject({ skipBuild: true, keep: true })
  })

  it('A5、A6 排在用主沙盒的情境後面（它們會換掉 8766 上的假雲端）', () => {
    const last = RUN_ORDER.slice(-2)
    expect([...last].sort()).toEqual(['A5', 'A6'])
  })

  it('看不懂的參數、不是模擬器的序號都拒絕', () => {
    expect(() => parseActivationArgs(['--only', 'A10'])).toThrow(ActivationArgsError)
    expect(() => parseActivationArgs(['--only'])).toThrow(ActivationArgsError)
    expect(() => parseActivationArgs(['--serial', '1a2b3c'])).toThrow(ActivationArgsError)
    expect(() => parseActivationArgs(['--new-sync'])).toThrow(ActivationArgsError)
    expect(parseActivationArgs(['--serial', 'emulator-5556']).serial).toBe('emulator-5556')
  })
})

describe('測試用雲端設定', () => {
  it('只連 127.0.0.1:8766，絕不是別的測試的 8765', () => {
    expect(E2E_MOCK_PORT).toBe(8766)
    expect(OTHER_MOCK_PORT).toBe(8765)
    const c = e2eCloudConfig(`test-${'a'.repeat(24)}`)
    expect(c.url).toBe('http://127.0.0.1:8766/')
    expect(() => e2eCloudConfig('my-real-password')).toThrow()
  })

  it('建一份、之後沿用同一個主密碼；壞掉的重寫', () => {
    const first = ensureE2eCloudConfig(root)
    expect(first.file).toBe(path.join(root, 'lifesync-activation-e2e-cloud', 'lifesync-sync-test', 'config.json'))
    expect(isTestMasterPassword(first.config.masterPassword)).toBe(true)
    expect(ensureE2eCloudConfig(root).config).toEqual(first.config)
    fs.writeFileSync(first.file, JSON.stringify({ ...first.config, url: 'http://127.0.0.1:8765/' }))
    const rewritten = ensureE2eCloudConfig(root)
    expect(rewritten.config.url).toBe('http://127.0.0.1:8766/')
  })
})

describe('A4：探測要在第一次資料 PUT 之前', () => {
  it('MKCOL → 探測 PUT → .lsync.tmp PUT：通過', () => {
    const r = probeBeforeFirstDataPut([
      req('PROPFIND', '/LifeSync'),
      req('MKCOL', '/LifeSync'),
      req('MKCOL', '/LifeSync/sync'),
      req('PUT', '/LifeSync/sync/dev-1.probe', 201),
      req('COPY', '/LifeSync/sync/dev-1.probe'),
      req('DELETE', '/LifeSync/sync/dev-1.probe-2'),
      req('PUT', '/LifeSync/sync/dev-1.lsync.tmp', 201),
    ])
    expect(r.ok).toBe(true)
    expect(r.probePut?.path).toBe('/LifeSync/sync/dev-1.probe')
    expect(r.firstDataPut?.path).toBe('/LifeSync/sync/dev-1.lsync.tmp')
  })

  it('沒有探測、探測在後面、探測前就寫了別的：不通過', () => {
    expect(probeBeforeFirstDataPut([req('PUT', '/LifeSync/sync/dev-1.lsync')]).ok).toBe(false)
    expect(probeBeforeFirstDataPut([req('PUT', '/LifeSync/sync/dev-1.lsync'), req('PUT', '/LifeSync/sync/dev-1.probe')]).ok).toBe(false)
    const early = probeBeforeFirstDataPut([req('PUT', '/LifeSync/gallery/x.e2ee'), req('PUT', '/LifeSync/sync/dev-1.probe'), req('PUT', '/LifeSync/sync/dev-1.lsync')])
    expect(early.ok).toBe(false)
    expect(early.writesBeforeProbe.map((r) => r.path)).toEqual(['/LifeSync/gallery/x.e2ee'])
  })

  it('/LifeSync 的判斷不會把 /LifeSyncOther 算進去', () => {
    expect(isLifeSyncPath('/LifeSync')).toBe(true)
    expect(isLifeSyncPath('/LifeSync/sync/a.lsync')).toBe(true)
    expect(isLifeSyncPath('/LifeSyncOther')).toBe(false)
    expect(isLifeSyncPath('/lifesync_backup_e2ee.dat')).toBe(false)
  })
})

describe('A9：清理只准刪單一檔案', () => {
  const before = new Set(['/lifesync_backup_e2ee.dat', '/gallery/a.png.e2ee'])

  it('刪清理前就有的檔：沒問題', () => {
    const r = checkCleanupRequests([req('PROPFIND', '/gallery'), req('DELETE', '/gallery/a.png.e2ee', 204), req('DELETE', '/lifesync_backup_e2ee.dat', 204)], before)
    expect(r.notFiles).toEqual([])
    expect(r.otherWrites).toEqual([])
    expect(r.deletes).toEqual(['/gallery/a.png.e2ee', '/lifesync_backup_e2ee.dat'])
  })

  it('刪資料夾、刪不認得的路徑、任何寫入：抓出來', () => {
    const r = checkCleanupRequests([req('DELETE', '/gallery'), req('DELETE', '/LifeSync'), req('PUT', '/x'), req('MOVE', '/gallery/a.png.e2ee')], before)
    expect(r.notFiles).toEqual(['/gallery', '/LifeSync'])
    expect(r.otherWrites.map((x) => x.method)).toEqual(['PUT', 'MOVE'])
  })

  it('enabledAt 往前調；格式不對、不是開著的不改', () => {
    const now = Date.UTC(2026, 10, 25)
    const setting = { v: 1, enabled: true, enabledAt: now - 1000, disabledAt: null, activation: { completedAt: now } }
    const r = backdateEnabledAt(JSON.stringify(setting), now, 8)
    expect(r.setting.enabledAt).toBe(now - 8 * 24 * 60 * 60 * 1000)
    expect(JSON.parse(r.text)).toEqual({ ...setting, enabledAt: now - 8 * 24 * 60 * 60 * 1000 })
    expect(() => backdateEnabledAt(JSON.stringify({ ...setting, enabled: false }), now, 8)).toThrow()
    expect(() => backdateEnabledAt(JSON.stringify({ ...setting, extra: 1 }), now, 8)).toThrow()
  })
})

describe('重新啟動後留下的 Electron', () => {
  it('只挑指令列含沙盒資料夾的 electron.exe', () => {
    const sandbox = path.join(os.tmpdir(), 'lifesync-sandbox-20261125-000000-abc')
    const list = parseProcessJson(
      JSON.stringify([
        { ProcessId: 1, Name: 'electron.exe', CommandLine: `"electron.exe" --remote-debugging-port=9 ${sandbox.toUpperCase()}\\.app-build` },
        { ProcessId: 2, Name: 'electron.exe', CommandLine: '"electron.exe" C:\\other\\app' },
        { ProcessId: 3, Name: 'node.exe', CommandLine: `node dev-sandbox.ts --reuse ${sandbox}` },
        { ProcessId: 4, Name: 'electron.exe', CommandLine: null },
      ]),
    )
    expect(list).toHaveLength(4)
    expect(pickLeftovers(list, sandbox).map((p) => p.pid)).toEqual([1])
  })

  it('一個物件、空字串也讀得懂；太短的片段一律不挑', () => {
    expect(parseProcessJson('')).toEqual([])
    expect(parseProcessJson(JSON.stringify({ ProcessId: 7, Name: 'electron.exe', CommandLine: 'x' }))).toEqual([{ pid: 7, name: 'electron.exe', commandLine: 'x' }])
    expect(pickLeftovers([{ pid: 1, name: 'electron.exe', commandLine: 'C:\\' }], 'C:\\')).toEqual([])
  })
})

describe('A7：模擬器有沒有人在用', () => {
  it('有連接埠轉送、測試版 App 開著、8765 有人用 → 有人在用', () => {
    expect(emulatorBusyReason({ forwards: '', appRunning: false, otherMockPortBusy: false })).toBeNull()
    expect(emulatorBusyReason({ forwards: 'emulator-5554 tcp:9333 localabstract:webview_devtools_remote_1\n', appRunning: false, otherMockPortBusy: false })).toContain('連接埠轉送')
    expect(emulatorBusyReason({ forwards: '', appRunning: true, otherMockPortBusy: false })).toContain('com.lifesync.app.test')
    expect(emulatorBusyReason({ forwards: '', appRunning: false, otherMockPortBusy: true })).toContain('8765')
    expect(emulatorBusyReason({ forwards: '', appRunning: false, otherMockPortBusy: false, otherE2e: ['phone-e2e.ts'] })).toContain('phone-e2e.ts')
  })

  it('otherEmulatorUsers：只挑 node.exe 跑手機測試／Android 建置的，不含自己', () => {
    const list = [
      { pid: 1, name: 'node.exe', commandLine: 'node scripts\\phone-e2e.ts --only P1' },
      { pid: 2, name: 'node.exe', commandLine: 'node scripts/activation-e2e.ts --only A7 phone-e2e.ts' },
      { pid: 3, name: 'node.exe', commandLine: 'node D:\\x\\scripts\\Android-Gradle.ts assembleDevDebug' },
      { pid: 4, name: 'electron.exe', commandLine: 'electron pomodoro-e2e.ts' },
      { pid: 5, name: 'node.exe', commandLine: 'node vite' },
    ]
    expect(otherEmulatorUsers(list, 2)).toEqual(['phone-e2e.ts', 'android-gradle.ts'])
    expect(otherEmulatorUsers([], 2)).toEqual([])
  })
})

describe('檔案樹和舊圖庫複製的比對', () => {
  it('列出檔案和資料夾，比得出多、少、內容不同', () => {
    fs.mkdirSync(path.join(root, 'gallery'))
    fs.writeFileSync(path.join(root, 'a.dat'), 'x')
    fs.writeFileSync(path.join(root, 'gallery', 'b.e2ee'), 'y')
    const t1 = listTree(root)
    expect([...t1.files.keys()].sort()).toEqual(['/a.dat', '/gallery/b.e2ee'])
    expect([...t1.dirs]).toEqual(['/gallery'])
    expect(diffTrees(t1.files, listTree(root).files)).toEqual([])
    fs.writeFileSync(path.join(root, 'a.dat'), 'z')
    fs.rmSync(path.join(root, 'gallery', 'b.e2ee'))
    fs.writeFileSync(path.join(root, 'c'), '')
    expect(diffTrees(t1.files, listTree(root).files).sort()).toEqual(['內容變了 /a.dat', '多了 /c', '少了 /gallery/b.e2ee'])
  })

  it('舊圖庫每張都要在新圖庫（換名後）有一模一樣的內容', () => {
    fs.mkdirSync(path.join(root, 'gallery'))
    fs.mkdirSync(path.join(root, 'LifeSync', 'gallery'), { recursive: true })
    for (const [name, body] of [['a.png', 'A'], ['b.png', 'B'], ['c.png', 'C']]) fs.writeFileSync(path.join(root, 'gallery', `${name}.e2ee`), body)
    fs.writeFileSync(path.join(root, 'LifeSync', 'gallery', `${galleryCloudName('a.png')}.e2ee`), 'A')
    fs.writeFileSync(path.join(root, 'LifeSync', 'gallery', `${galleryCloudName('b.png')}.e2ee`), 'b')
    const r = legacyGalleryCopyCheck(root)
    expect(r).toEqual({ total: 3, same: ['a.png'], missing: ['c.png'], different: ['b.png'] })
  })
})
