// scripts/phone-e2e.ts 的參數和安全檢查（真的跑兩台的部分要模擬器，不在這裡測）
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import {
  APK_REL,
  Cleanup,
  E2eArgsError,
  FORBIDDEN_NPM_SCRIPTS,
  GENERATED_GRADLE_FILES,
  SCENARIO_IDS,
  TEST_APP_ID,
  assertAllowedCommand,
  assertAppRelPath,
  assertMockPortFree,
  assertSafeWorkDir,
  assertTestAppId,
  buildCommands,
  canClearAppData,
  chooseDevice,
  isEmulatorSerial,
  isPortFree,
  parseAdbDevices,
  parseE2eArgs,
  pmClearArgs,
  realDataDirs,
  restoreFiles,
  scenariosToRun,
  snapshotFiles,
} from '../scripts/phone-e2e.ts'
import type { DavRequest } from '../scripts/phone-e2e.ts'
import { galleryLogViolations, parseUiDump } from '../scripts/phone-e2e-gallery.ts'

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-phone-e2e-test-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('phone-e2e 參數', () => {
  it('預設：模擬器、要建置、跑全部情境', () => {
    const o = parseE2eArgs([])
    expect(o).toMatchObject({ serial: null, allowPhysical: false, skipBuild: false, avd: 'Medium_Phone_API_36.0', only: null })
    expect(scenariosToRun(o.only)).toEqual([...SCENARIO_IDS])
  })

  it('--only：大小寫不分、一定加上準備步驟 S1、S2，照編號順序', () => {
    const o = parseE2eArgs(['--only', 's8,S7', '--skip-build'])
    expect(o.skipBuild).toBe(true)
    expect(scenariosToRun(o.only)).toEqual(['S1', 'S2', 'S7', 'S8'])
  })

  it('--only 也收第 5 階段的 G1～G11、Z1～Z8（一樣先跑 S1、S2）', () => {
    const o = parseE2eArgs(['--only', 'z8,G1,g11'])
    expect(scenariosToRun(o.only)).toEqual(['S1', 'S2', 'G1', 'G11', 'Z8'])
    expect(SCENARIO_IDS).toContain('G7')
    expect(SCENARIO_IDS).toContain('Z1')
  })

  it('寫錯時丟 E2eArgsError', () => {
    for (const argv of [
      ['--only'],
      ['--only', 'S17'],
      ['--only', 'G12'],
      ['--only', 'Z9'],
      ['--only', ','],
      ['--serial'],
      ['--serial', 'emu 5554'],
      ['--serial', '-d'],
      ['--avd', 'a b'],
      ['--what'],
      // 實體手機一定要明講
      ['--serial', 'R5CT12345'],
      ['--allow-physical'],
    ]) {
      expect(() => parseE2eArgs(argv), argv.join(' ')).toThrow(E2eArgsError)
    }
    expect(() => parseE2eArgs(['--wait-port', 'x'])).toThrow(E2eArgsError)
    expect(parseE2eArgs(['--wait-port', '600']).waitPortS).toBe(600)
    expect(parseE2eArgs([]).waitPortS).toBe(0)
    expect(parseE2eArgs(['--serial', 'emulator-5556']).serial).toBe('emulator-5556')
    expect(parseE2eArgs(['--serial', 'R5CT12345', '--allow-physical'])).toMatchObject({ serial: 'R5CT12345', allowPhysical: true })
  })
})

describe('phone-e2e 安全規則', () => {
  it('只准測試版 App', () => {
    expect(TEST_APP_ID).toBe('com.lifesync.app.test')
    expect(assertTestAppId('com.lifesync.app.test')).toBe('com.lifesync.app.test')
    for (const id of ['com.lifesync.app', 'com.lifesync.app.wp9.test', 'com.android.chrome', '']) {
      expect(() => assertTestAppId(id), id).toThrow()
    }
  })

  it('裝置：只自動挑 emulator-*，實體手機一定要 --serial 加 --allow-physical', () => {
    const devices = parseAdbDevices(
      'List of devices attached\nemulator-5554\tdevice product:sdk_gphone64_x86_64\nR5CT12345\tdevice usb:1-1\nemulator-5556\toffline\n\n',
    )
    expect(devices).toEqual([
      { serial: 'emulator-5554', state: 'device' },
      { serial: 'R5CT12345', state: 'device' },
      { serial: 'emulator-5556', state: 'offline' },
    ])
    // 自動挑：實體手機不算
    expect(chooseDevice(devices, { serial: null, allowPhysical: false })).toEqual({ serial: 'emulator-5554', physical: false })
    expect(chooseDevice([{ serial: 'R5CT12345', state: 'device' }], { serial: null, allowPhysical: true })).toBeNull()
    // 好幾台模擬器要指定
    expect(() => chooseDevice([{ serial: 'emulator-5554', state: 'device' }, { serial: 'emulator-5556', state: 'device' }], { serial: null, allowPhysical: false })).toThrow('--serial')
    expect(() => chooseDevice(devices, { serial: 'R5CT12345', allowPhysical: false })).toThrow('--allow-physical')
    expect(chooseDevice(devices, { serial: 'R5CT12345', allowPhysical: true })).toEqual({ serial: 'R5CT12345', physical: true })
    expect(() => chooseDevice(devices, { serial: 'emulator-5556', allowPhysical: false })).toThrow('offline')
    expect(() => chooseDevice(devices, { serial: 'emulator-9999', allowPhysical: false })).toThrow('找不到')
    expect(isEmulatorSerial('emulator-5554')).toBe(true)
    expect(isEmulatorSerial('emulator-5554x')).toBe(false)
    expect(isEmulatorSerial('192.168.0.2:5555')).toBe(false)
  })

  it('pm clear：只在模擬器、只清測試版 App；實體手機絕不清', () => {
    const emu = { serial: 'emulator-5554', physical: false }
    const phone = { serial: 'R5CT12345', physical: true }
    expect(pmClearArgs(emu, TEST_APP_ID)).toEqual(['-s', 'emulator-5554', 'shell', 'pm', 'clear', 'com.lifesync.app.test'])
    expect(canClearAppData(phone)).toBe(false)
    expect(() => pmClearArgs(phone, TEST_APP_ID)).toThrow('實體手機')
    // 序號長得像模擬器但標成實體手機（--allow-physical 指定的）也不清
    expect(() => pmClearArgs({ serial: 'emulator-5554', physical: true }, TEST_APP_ID)).toThrow()
    expect(() => pmClearArgs(emu, 'com.lifesync.app')).toThrow()
  })

  it('讀寫的資料夾一定在系統暫存資料夾裡，而且不是真正的資料夾', () => {
    expect(assertSafeWorkDir(path.join(root, 'x'), { tmpRoot: root, realDirs: [] })).toBe(path.join(root, 'x'))
    expect(() => assertSafeWorkDir(path.join(os.homedir(), 'x'), { tmpRoot: root, realDirs: [] })).toThrow('暫存資料夾')
    expect(() => assertSafeWorkDir(root, { tmpRoot: root, realDirs: [] })).toThrow()
    // 暫存資料夾本身被設在真正的資料夾裡也擋得住
    const real = path.join(root, 'lifesync-app')
    expect(() => assertSafeWorkDir(path.join(real, 'data', 'x'), { tmpRoot: root, realDirs: [real] })).toThrow('真正的資料夾')
    expect(() => assertSafeWorkDir(path.join(real.toUpperCase(), 'x'), { tmpRoot: root, realDirs: [real] })).toThrow()
  })

  it('真正的資料夾：專案的 data\\（worktree 時也含主專案的）和 %APPDATA%\\lifesync-app', () => {
    const main = path.resolve('D:/Projects/lifesync-app')
    const wt = path.join(main, '.claude', 'worktrees', 'agent-x')
    expect(realDataDirs({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, wt)).toEqual([
      path.join(wt, 'data'),
      path.join(main, 'data'),
      path.resolve('C:\\Users\\u\\AppData\\Roaming\\lifesync-app'),
    ])
    expect(realDataDirs({}, main)).toEqual([path.join(main, 'data')])
  })

  it('8765 有人在用就不跑', async () => {
    await expect(assertMockPortFree(8765, async () => false)).rejects.toThrow('8765')
    await expect(assertMockPortFree(8765, async () => true)).resolves.toBeUndefined()
    // 真的佔住一個連接埠
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as net.AddressInfo).port
    expect(await isPortFree(port)).toBe(false)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    expect(await isPortFree(port)).toBe(true)
  })

  it('建置只用 npm run android:apk；npm run dev／server／dev:all 一律拒絕', () => {
    expect(buildCommands()).toEqual([{ command: 'npm', args: ['run', 'android:apk'] }])
    for (const cmd of buildCommands()) expect(assertAllowedCommand(cmd)).toBe(cmd)
    expect(FORBIDDEN_NPM_SCRIPTS).toEqual(['dev', 'server', 'dev:all'])
    for (const script of FORBIDDEN_NPM_SCRIPTS) {
      expect(() => assertAllowedCommand({ command: 'npm', args: ['run', script] }), script).toThrow()
    }
    // 原始碼裡也不會出現這幾個指令
    const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'phone-e2e.ts'), 'utf-8')
    expect(source).not.toMatch(/['"]run['"],\s*['"](dev|server|dev:all)['"]/)
    expect(APK_REL).toBe(path.join('android', 'app', 'build', 'outputs', 'apk', 'dev', 'debug', 'app-dev-debug.apk'))
  })

  it('App 檔案路徑：只准安全的字元、不准 ..、不准帶 shell 符號', () => {
    for (const ok of ['files/lifesync-data.json', 'files/backups', 'no_backup', 'files/sync-savepoints']) expect(assertAppRelPath(ok)).toBe(ok)
    for (const bad of ['../x', 'files/../../etc', '/data/x', 'files/a b', 'files/x;rm', 'files/$(x)', 'a/b/c/d/e', '']) {
      expect(() => assertAppRelPath(bad), bad).toThrow()
    }
  })

  it('cap sync 改寫的 Gradle 檔：記下來、改回去（本來沒有的刪掉、沒變的不動）', () => {
    expect(GENERATED_GRADLE_FILES).toEqual([path.join('android', 'capacitor.settings.gradle'), path.join('android', 'app', 'capacitor.build.gradle')])
    fs.mkdirSync(path.join(root, 'a'))
    fs.writeFileSync(path.join(root, 'a', 'one.gradle'), 'original')
    fs.writeFileSync(path.join(root, 'two.gradle'), 'same')
    const snap = snapshotFiles(root, [path.join('a', 'one.gradle'), 'two.gradle', 'three.gradle'])
    fs.writeFileSync(path.join(root, 'a', 'one.gradle'), 'rewritten by cap sync')
    fs.writeFileSync(path.join(root, 'three.gradle'), 'new')
    expect(restoreFiles(root, snap)).toEqual([path.join('a', 'one.gradle'), 'three.gradle'])
    expect(fs.readFileSync(path.join(root, 'a', 'one.gradle'), 'utf-8')).toBe('original')
    expect(fs.readFileSync(path.join(root, 'two.gradle'), 'utf-8')).toBe('same')
    expect(fs.existsSync(path.join(root, 'three.gradle'))).toBe(false)
    expect(restoreFiles(root, snap)).toEqual([])
  })

  it('收尾：後加的先做，一件失敗其他照做，只做一次', async () => {
    const order: string[] = []
    const c = new Cleanup()
    c.add('a', () => void order.push('a'))
    c.add('b', () => {
      throw new Error('boom')
    })
    const remove = c.add('c', () => void order.push('c'))
    c.add('d', async () => void order.push('d'))
    remove()
    const failed = await c.runAll(() => {})
    expect(order).toEqual(['d', 'a'])
    expect(failed).toEqual(['b'])
    expect(await c.runAll(() => {})).toEqual([])
  })
})

describe('G7：圖庫不該有的請求', () => {
  const req = (over: Partial<DavRequest>): DavRequest => ({
    method: 'GET',
    path: '/LifeSync/gallery/a.png.e2ee',
    destination: null,
    overwrite: null,
    targetExisted: false,
    destinationExisted: null,
    status: 200,
    at: 1000,
    ...over,
  })

  it('正常的上傳、下載、刪自己的暫存檔、從舊圖庫 COPY 過來：沒問題', () => {
    const ok = [
      req({ method: 'PUT', path: '/LifeSync/gallery/a.png.e2ee.0123456789ab.tmp', status: 201 }),
      req({ method: 'PUT', path: '/LifeSync/gallery/a.png.e2ee.0123456789ab.tmp', targetExisted: true, status: 204 }),
      req({ method: 'MOVE', path: '/LifeSync/gallery/a.png.e2ee.0123456789ab.tmp', destination: '/LifeSync/gallery/a.png.e2ee', overwrite: 'F', destinationExisted: false, status: 201 }),
      req({ method: 'MOVE', path: '/LifeSync/gallery/b.png.e2ee.0123456789ab.tmp', destination: '/LifeSync/gallery/b.png.e2ee', overwrite: 'F', destinationExisted: true, status: 412 }),
      req({ method: 'DELETE', path: '/LifeSync/gallery/b.png.e2ee.0123456789ab.tmp', status: 204 }),
      req({ method: 'PUT', path: '/LifeSync/gallery/c.png.e2ee', targetExisted: false, status: 201 }),
      req({ method: 'COPY', path: '/gallery/old.png.e2ee', destination: '/LifeSync/gallery/old.png.e2ee', overwrite: 'F', destinationExisted: false, status: 201 }),
      req({ method: 'PROPFIND', path: '/gallery', status: 207 }),
      req({ method: 'GET', path: '/gallery/old.png.e2ee' }),
    ]
    expect(galleryLogViolations(ok)).toEqual([])
  })

  it('蓋掉、刪掉、搬走正式檔，寫舊圖庫：一律抓出來（舊版沙盒上傳的時段不算）', () => {
    const bad = [
      req({ method: 'DELETE', path: '/LifeSync/gallery/a.png.e2ee', status: 204 }),
      req({ method: 'PUT', path: '/LifeSync/gallery/a.png.e2ee', targetExisted: true, status: 204 }),
      req({ method: 'MOVE', path: '/LifeSync/gallery/a.png.e2ee', destination: '/LifeSync/gallery/b.png.e2ee', overwrite: 'F', destinationExisted: false, status: 201 }),
      req({ method: 'COPY', path: '/gallery/x.png.e2ee', destination: '/LifeSync/gallery/x.png.e2ee', overwrite: 'T', destinationExisted: true, status: 204 }),
      req({ method: 'PUT', path: '/gallery/x.png.e2ee', status: 201 }),
      req({ method: 'MOVE', path: '/LifeSync/gallery/y.tmp', destination: '/gallery/y.png.e2ee', overwrite: 'F', status: 201 }),
    ]
    const v = galleryLogViolations(bad)
    expect(v.length).toBeGreaterThanOrEqual(6)
    expect(v.join('\n')).toMatch(/刪了正式檔/)
    expect(v.join('\n')).toMatch(/PUT 蓋了已經存在的正式檔/)
    expect(v.join('\n')).toMatch(/搬走了正式檔/)
    expect(v.join('\n')).toMatch(/沒帶 Overwrite: F/)
    expect(v.join('\n')).toMatch(/蓋掉了已經存在的正式檔/)
    expect(v.join('\n')).toMatch(/寫了根目錄的舊圖庫/)
    // 舊版沙盒「上傳圖庫」的時段不算
    expect(galleryLogViolations([req({ method: 'PUT', path: '/gallery/x.png.e2ee', at: 5000 })], [[4000, 6000]])).toEqual([])
  })
})

describe('uiautomator 畫面的解析', () => {
  it('取出文字、說明、位置（XML 跳脫字元還原）', () => {
    const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="SAVE" resource-id="android:id/button1" class="android.widget.Button" package="com.google.android.documentsui" content-desc="" bounds="[800,2200][1056,2348]" /><node text="a &amp; b &quot;c&quot; &#20013;" content-desc="Show roots" package="x" bounds="[0,0][10,20]"></node></hierarchy>`
    const nodes = parseUiDump(xml)
    expect(nodes).toHaveLength(2)
    expect(nodes[0]).toMatchObject({ text: 'SAVE', pkg: 'com.google.android.documentsui', bounds: [800, 2200, 1056, 2348] })
    expect(nodes[1]).toMatchObject({ text: 'a & b "c" 中', desc: 'Show roots' })
  })
})
