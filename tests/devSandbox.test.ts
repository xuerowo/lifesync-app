import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import {
  APP_BUILD_DIR_NAME,
  BUILD_INPUTS,
  BUILD_OUTPUTS,
  buildChildEnv,
  createSandbox,
  electronArgs,
  ensureSyncTestConfig,
  isBuildUpToDate,
  isSandboxDir,
  parseArgs,
  SandboxArgsError,
  snapshotBuild,
  withBuildLock,
} from '../scripts/dev-sandbox.ts'
import { MOCK_PASSWORD, MOCK_USERNAME } from '../scripts/mock-webdav.ts'

let root: string

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lifesync-sandbox-test-'))
})

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true })
})

describe('dev-sandbox createSandbox', () => {
  it('沒有來源時建立空的沙盒資料夾', () => {
    const dir = createSandbox(null, root)
    expect(path.dirname(dir)).toBe(root)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('複製來源資料、清掉雲端設定，且不改動來源', () => {
    const source = path.join(root, 'source.json')
    const original = JSON.stringify({
      majorTasks: [{ id: 'm' }],
      cloudConfig: { type: 'webdav', url: 'https://dav', username: 'me', password: 'enc', masterPassword: 'enc2', enabled: true },
    }, null, 2)
    fs.writeFileSync(source, original, 'utf-8')

    const dir = createSandbox(source, root)
    const copied = JSON.parse(fs.readFileSync(path.join(dir, 'lifesync-data.json'), 'utf-8'))
    expect(copied.majorTasks).toEqual([{ id: 'm' }])
    expect(copied.cloudConfig).toEqual({
      type: 'webdav', url: '', username: '', password: '', masterPassword: '', enabled: false,
    })
    expect(fs.readFileSync(source, 'utf-8')).toBe(original)
  })

  it('來源無效時丟錯，不留下沙盒資料夾', () => {
    const source = path.join(root, 'bad.json')
    fs.writeFileSync(source, '{ broken', 'utf-8')
    expect(() => createSandbox(source, root)).toThrow(/JSON/)
    expect(() => createSandbox(path.join(root, 'missing.json'), root)).toThrow()
    expect(fs.readdirSync(root)).toEqual(['bad.json'])
  })
})

describe('dev-sandbox isSandboxDir', () => {
  it('只接受暫存資料夾底下、名稱正確的沙盒', () => {
    const dir = createSandbox(null, root)
    expect(isSandboxDir(dir, root)).toBe(true)
    expect(isSandboxDir(root, root)).toBe(false)
    expect(isSandboxDir(path.join(root, 'lifesync-sandbox-missing'), root)).toBe(false)
    const other = path.join(root, 'data')
    fs.mkdirSync(other)
    expect(isSandboxDir(other, root)).toBe(false)
    expect(isSandboxDir(dir, os.tmpdir())).toBe(false)
  })
})

describe('dev-sandbox parseArgs', () => {
  const defaults = { copyFrom: null, reuse: null, browser: false, built: false, noLaunch: false, newSync: false, debugPort: null, help: false }

  it('沒有參數時是預設值；新參數各自打開', () => {
    expect(parseArgs([])).toEqual(defaults)
    expect(parseArgs(['--built', '--new-sync'])).toEqual({ ...defaults, built: true, newSync: true })
    expect(parseArgs(['--no-launch'])).toEqual({ ...defaults, noLaunch: true })
    expect(parseArgs(['--browser', '--new-sync'])).toEqual({ ...defaults, browser: true, newSync: true })
    expect(parseArgs(['-h']).help).toBe(true)
  })

  it('原本的參數照常可用，也能和新參數一起用', () => {
    const source = path.join(root, 'source.json')
    expect(parseArgs(['--copy', source, '--built'])).toEqual({ ...defaults, copyFrom: source, built: true })
    expect(parseArgs(['--copy', source, '--no-launch'])).toEqual({ ...defaults, copyFrom: source, noLaunch: true })
    expect(parseArgs(['--reuse', root, '--built', '--new-sync'])).toEqual({ ...defaults, reuse: root, built: true, newSync: true })
    // --copy-installed 只算出路徑，不讀檔（這裡用假的 APPDATA）
    const fakeAppData = path.join(root, 'appdata')
    expect(parseArgs(['--copy-installed', '--built'], { APPDATA: fakeAppData }).copyFrom).toBe(
      path.join(fakeAppData, 'lifesync-app', 'data', 'lifesync-data.json'),
    )
  })

  it('寫錯或互相衝突時丟 SandboxArgsError', () => {
    for (const argv of [
      ['--what'],
      ['--copy'],
      ['--copy', '--built'],
      ['--reuse'],
      ['--reuse', root, '--copy', path.join(root, 'x.json')],
      ['--built', '--browser'],
      ['--no-launch', '--built'],
      ['--no-launch', '--browser'],
      ['--no-launch', '--new-sync'],
      ['--debug-port', '9301'],
      ['--browser', '--debug-port', '9301'],
      ['--built', '--debug-port'],
      ['--built', '--debug-port', '--new-sync'],
      ['--built', '--debug-port', '80'],
      ['--built', '--debug-port', '70000'],
      ['--built', '--debug-port', '93a1'],
    ]) {
      expect(() => parseArgs(argv), argv.join(' ')).toThrow(SandboxArgsError)
    }
    expect(() => parseArgs(['--copy-installed'], {})).toThrow(SandboxArgsError)
  })
})

describe('dev-sandbox --debug-port', () => {
  it('只和 --built 一起用；Electron 參數多一個 --remote-debugging-port，放在 App 資料夾前面', () => {
    const defaults = parseArgs([])
    expect(parseArgs(['--built', '--new-sync', '--debug-port', '9301'])).toEqual({ ...defaults, built: true, newSync: true, debugPort: 9301 })
    expect(parseArgs(['--reuse', root, '--built', '--debug-port', '9302']).debugPort).toBe(9302)
    const appDir = path.join(root, '.app-build')
    expect(electronArgs(appDir, null)).toEqual([appDir])
    expect(electronArgs(appDir, 9301)).toEqual(['--remote-debugging-port=9301', appDir])
  })
})

describe('dev-sandbox buildChildEnv', () => {
  it('資料放沙盒；LIFESYNC_NEW_SYNC 只在 --new-sync 時設定', () => {
    const base = { PATH: 'p', LIFESYNC_NEW_SYNC: '1', LIFESYNC_DATA_DIR: 'C:\\real' }
    const off = buildChildEnv(base, 'C:\\sandbox', { newSync: false })
    expect(off.LIFESYNC_DATA_DIR).toBe('C:\\sandbox')
    expect(off.PATH).toBe('p')
    expect('LIFESYNC_NEW_SYNC' in off).toBe(false)
    expect(buildChildEnv(base, 'C:\\sandbox', { newSync: true }).LIFESYNC_NEW_SYNC).toBe('1')
    // 不改到傳進來的物件
    expect(base.LIFESYNC_DATA_DIR).toBe('C:\\real')
  })

  it('拿掉會讓程式走錯路的殘留設定', () => {
    const env = buildChildEnv(
      { VITE_DEV_SERVER_URL: 'http://x', ELECTRON_RUN_AS_NODE: '1', LIFESYNC_NO_ELECTRON: '1' },
      'C:\\sandbox',
      { newSync: false },
    )
    expect(Object.keys(env)).toEqual(['LIFESYNC_DATA_DIR'])
  })

  it('測試用雲端設定只在 --new-sync 時指過去；外面殘留的一律拿掉', () => {
    const base = { LIFESYNC_SYNC_TEST_CONFIG: 'C:\\elsewhere.json' }
    expect('LIFESYNC_SYNC_TEST_CONFIG' in buildChildEnv(base, 'C:\\sandbox', { newSync: false, syncTestConfig: 'C:\\t.json' })).toBe(false)
    expect('LIFESYNC_SYNC_TEST_CONFIG' in buildChildEnv(base, 'C:\\sandbox', { newSync: true })).toBe(false)
    expect(buildChildEnv(base, 'C:\\sandbox', { newSync: true, syncTestConfig: 'C:\\t.json' }).LIFESYNC_SYNC_TEST_CONFIG).toBe('C:\\t.json')
  })
})

describe('dev-sandbox ensureSyncTestConfig', () => {
  it('第一次建立：本機假雲端的網址和帳號、隨機的測試用主密碼；之後沿用同一份', () => {
    const file = ensureSyncTestConfig(root)
    expect(path.dirname(file)).toBe(path.join(root, 'lifesync-sync-test'))
    const config = JSON.parse(fs.readFileSync(file, 'utf-8'))
    expect(config).toMatchObject({ url: 'http://127.0.0.1:8765/', username: MOCK_USERNAME, password: MOCK_PASSWORD })
    expect(config.masterPassword).toMatch(/^test-[0-9a-f]{24}$/)
    expect(ensureSyncTestConfig(root)).toBe(file)
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).masterPassword).toBe(config.masterPassword)
  })
})

/** 假的專案資料夾：原始碼和建置結果都有，時間可以調 */
function makeFakeProject(dir: string) {
  fs.mkdirSync(path.join(dir, 'src', 'components'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src', 'components', 'A.tsx'), 'a')
  fs.writeFileSync(path.join(dir, 'index.html'), '<html>')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'lifesync-app', type: 'module', main: 'dist-electron/main.js' }))
  fs.mkdirSync(path.join(dir, 'public'))
  fs.writeFileSync(path.join(dir, 'public', 'app-icon.png'), 'icon')
  fs.writeFileSync(path.join(dir, 'public', 'big-image.png'), 'big')
  fs.mkdirSync(path.join(dir, 'dist', 'assets'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'dist', 'index.html'), 'built')
  fs.writeFileSync(path.join(dir, 'dist', 'assets', 'index.js'), 'js')
  fs.mkdirSync(path.join(dir, 'dist-electron'))
  fs.writeFileSync(path.join(dir, 'dist-electron', 'main.js'), 'main')
  fs.writeFileSync(path.join(dir, 'dist-electron', 'preload.js'), 'preload')
}

/** 把整個資料夾（含資料夾本身）的修改時間設成 t（秒） */
function setTimes(target: string, t: number) {
  if (fs.statSync(target).isDirectory()) for (const name of fs.readdirSync(target)) setTimes(path.join(target, name), t)
  fs.utimesSync(target, t, t)
}

describe('dev-sandbox isBuildUpToDate', () => {
  it('建置結果比原始碼新才算最新', () => {
    const project = path.join(root, 'project')
    fs.mkdirSync(project)
    makeFakeProject(project)
    setTimes(project, 1000)
    for (const rel of BUILD_OUTPUTS) fs.utimesSync(path.join(project, rel), 2000, 2000)
    expect(isBuildUpToDate(project).upToDate).toBe(true)

    // 改了深層的原始碼
    fs.utimesSync(path.join(project, 'src', 'components', 'A.tsx'), 3000, 3000)
    expect(isBuildUpToDate(project)).toEqual({ upToDate: false, reason: 'src 比建置結果新' })
    fs.utimesSync(path.join(project, 'src', 'components', 'A.tsx'), 1000, 1000)

    // 刪掉檔案：只有資料夾的時間會變
    fs.utimesSync(path.join(project, 'src', 'components'), 3000, 3000)
    expect(isBuildUpToDate(project).upToDate).toBe(false)
    fs.utimesSync(path.join(project, 'src', 'components'), 1000, 1000)

    // 只要有一個建置結果比原始碼舊（例如只有 dev 模式更新了 dist-electron，dist 還是舊的）就要重建
    fs.utimesSync(path.join(project, 'dist', 'index.html'), 500, 500)
    expect(isBuildUpToDate(project).upToDate).toBe(false)
    fs.utimesSync(path.join(project, 'dist', 'index.html'), 2000, 2000)
    expect(isBuildUpToDate(project).upToDate).toBe(true)

    fs.rmSync(path.join(project, 'dist-electron', 'preload.js'))
    expect(isBuildUpToDate(project)).toEqual({ upToDate: false, reason: '還沒有建置結果（缺 dist-electron/preload.js）' })
  })

  it('要檢查的原始碼包含畫面、主程序和設定檔', () => {
    for (const rel of ['src', 'electron', 'public', 'index.html', 'vite.config.ts', 'package.json']) expect(BUILD_INPUTS).toContain(rel)
  })
})

describe('dev-sandbox snapshotBuild', () => {
  it('把建置結果複製進沙盒的 .app-build，換掉舊的複本，不改動專案', () => {
    const project = path.join(root, 'project')
    fs.mkdirSync(project)
    makeFakeProject(project)
    const sandbox = createSandbox(null, root)
    fs.mkdirSync(path.join(sandbox, APP_BUILD_DIR_NAME, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(sandbox, APP_BUILD_DIR_NAME, 'dist', 'old.js'), 'old')
    const before = fs.readFileSync(path.join(project, 'package.json'), 'utf-8')

    const appDir = snapshotBuild(project, sandbox)
    expect(appDir).toBe(path.join(sandbox, APP_BUILD_DIR_NAME))
    expect(fs.readFileSync(path.join(appDir, 'dist', 'assets', 'index.js'), 'utf-8')).toBe('js')
    expect(fs.readFileSync(path.join(appDir, 'dist-electron', 'main.js'), 'utf-8')).toBe('main')
    expect(fs.existsSync(path.join(appDir, 'dist', 'old.js'))).toBe(false)
    // 只帶視窗圖示，不帶整個 public/
    expect(fs.readdirSync(path.join(appDir, 'public'))).toEqual(['app-icon.png'])
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf-8'))
    expect(pkg).toEqual({ name: 'lifesync-app-sandbox', type: 'module', main: 'dist-electron/main.js' })
    expect(fs.readFileSync(path.join(project, 'package.json'), 'utf-8')).toBe(before)
  })
})

describe('dev-sandbox withBuildLock', () => {
  it('同時要鎖時一個做完另一個才開始，做完會放掉鎖', async () => {
    const lock = path.join(root, 'build.lock')
    const order: string[] = []
    const job = (name: string) => async () => {
      order.push(`${name} start`)
      await new Promise((r) => setTimeout(r, 50))
      order.push(`${name} end`)
      return name
    }
    const onWait = vi.fn()
    const results = await Promise.all([
      withBuildLock(lock, job('a'), { pollMs: 10 }),
      withBuildLock(lock, job('b'), { pollMs: 10, onWait }),
    ])
    expect(results).toEqual(['a', 'b'])
    expect(order).toEqual(['a start', 'a end', 'b start', 'b end'])
    expect(onWait).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(lock)).toBe(false)
  })

  it('出錯也會放掉鎖', async () => {
    const lock = path.join(root, 'build.lock')
    await expect(withBuildLock(lock, async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(fs.existsSync(lock)).toBe(false)
  })

  it('拿鎖的程序已經不在時清掉舊鎖；還在時等到逾時', async () => {
    const lock = path.join(root, 'build.lock')
    fs.writeFileSync(lock, '424242')
    expect(await withBuildLock(lock, async () => 'ok', { isAlive: () => false })).toBe('ok')

    fs.writeFileSync(lock, '424242')
    await expect(withBuildLock(lock, async () => 'never', { isAlive: () => true, pollMs: 5, timeoutMs: 30 })).rejects.toThrow(/等太久/)
    expect(fs.readFileSync(lock, 'utf-8')).toBe('424242')
  })
})

describe('dev-sandbox 直接執行（--no-launch）', () => {
  const script = path.resolve(__dirname, '..', 'scripts', 'dev-sandbox.ts')
  // 系統暫存資料夾指到測試資料夾，沙盒就建在這裡面
  const run = (args: string[]) =>
    spawnSync(process.execPath, [script, ...args], {
      env: { ...process.env, TEMP: root, TMP: root, TMPDIR: root },
      encoding: 'utf-8',
      timeout: 30_000,
    })

  it('只建立沙盒、stdout 只印路徑就結束，來源不變', () => {
    const source = path.join(root, 'fixture.json')
    const original = JSON.stringify({ majorTasks: [{ id: 'x' }], cloudConfig: { url: 'https://dav', enabled: true } })
    fs.writeFileSync(source, original, 'utf-8')

    const result = run(['--no-launch', '--copy', source])
    expect(result.status).toBe(0)
    const dir = result.stdout.trim()
    expect(dir.split(/\r?\n/)).toHaveLength(1)
    expect(isSandboxDir(dir, root)).toBe(true)
    expect(result.stderr).toContain(dir)
    const copied = JSON.parse(fs.readFileSync(path.join(dir, 'lifesync-data.json'), 'utf-8'))
    expect(copied.majorTasks).toEqual([{ id: 'x' }])
    expect(copied.cloudConfig).toMatchObject({ url: '', enabled: false })
    // 沒有啟動程式，所以也沒有 Electron 的設定資料夾或建置複本
    expect(fs.readdirSync(dir)).toEqual(['lifesync-data.json'])
    expect(fs.readFileSync(source, 'utf-8')).toBe(original)
  })

  it('--reuse 加 --no-launch 印出同一個沙盒', () => {
    const dir = createSandbox(null, root)
    const result = run(['--reuse', dir, '--no-launch'])
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe(dir)
  })

  it('參數衝突時結束碼是 1，不建立沙盒', () => {
    const result = run(['--no-launch', '--built'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--no-launch')
    expect(fs.readdirSync(root)).toEqual([])
  })
})
