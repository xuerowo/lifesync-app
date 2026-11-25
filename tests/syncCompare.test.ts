import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import crypto from 'crypto'
import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { encodeLsync } from '../src/sync/cloudFile.ts'
import type { CloudDoc } from '../src/sync/model.ts'
import {
  ADB_GALLERY_SCRIPT,
  CompareArgsError,
  adbGalleryArgs,
  adbReadArgs,
  compareGalleries,
  parseAdbGalleryOutput,
  compareSandboxes,
  compareSides,
  diffPaths,
  formatReport,
  parseArgs,
  parseSide,
  resolveMockDav,
  sideLabel,
} from '../scripts/sync-compare.ts'

const PASSWORD = 'test-only-master-password'
const DATA_SET = '0123456789abcdef'
const DEV_A = 'aaaaaaaaaaaa'
const DEV_B = 'bbbbbbbbbbbb'

let root: string

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'lifesync-sync-compare-test-'))
})

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true })
})

type Content = Record<string, unknown>

const baseContent = (): Content => ({
  subTasks: [{ id: 't1', title: 'secret-title-one', completionCount: 2 }],
  notes: [{ id: 'n1', title: 'note', content: 'private words' }],
  lotteryTickets: 3,
})

const sharedMeta = (deviceId: string, saveNo: number, clockMs: string) => ({
  formatVersion: 1,
  dataSetId: DATA_SET,
  deviceId,
  saveNo,
  clock: `${clockMs}-0000-${deviceId}`,
  floor: `000000001-0000-${DEV_A}`,
  stamps: { 'task:t1': { title: `000000002-0000-${DEV_A}` } },
  created: { 'note:n1': `000000003-0000-${DEV_B}` },
  pos: {},
  deleted: { 'task:old': { [DEV_A]: `000000004-0000-${DEV_A}` } },
  counters: { '@settings.lotteryTickets': { b: 1, c: { [DEV_A]: [1, `000000005-0000-${DEV_A}`], [DEV_B]: [1, `000000006-0000-${DEV_B}`] } } },
})

/** 一台的資料檔：內容 + 只屬於這台的欄位 + _sync（含 base） */
function dataFile(content: Content, deviceId: string, saveNo: number, clockMs: string, extra: Content = {}) {
  return {
    ...content,
    cloudConfig: { url: `http://127.0.0.1/${deviceId}`, enabled: false },
    rewardFolderPath: `C:\\${deviceId}`,
    ...extra,
    _sync: { ...sharedMeta(deviceId, saveNo, clockMs), base: content },
  }
}

function writeSandbox(name: string, data: unknown): string {
  const dir = path.join(root, name)
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'lifesync-data.json'), JSON.stringify(data), 'utf-8')
  return dir
}

/** 這台會上傳的雲端檔 */
async function writeCloudFile(davDir: string, data: Record<string, unknown>, password = PASSWORD, mutate?: (doc: CloudDoc) => void) {
  const { cloudConfig: _c, rewardFolderPath: _r, _sync, ...content } = data as Record<string, unknown> & { _sync: Record<string, unknown> }
  const { base: _b, ...shared } = _sync
  const doc = { ...content, _sync: shared } as unknown as CloudDoc
  mutate?.(doc)
  const dir = path.join(davDir, 'LifeSync', 'sync')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${(doc._sync as { deviceId: string }).deviceId}.lsync`), await encodeLsync(doc, password))
}

async function setup(options: { contentB?: Content; dataB?: (d: ReturnType<typeof dataFile>) => void } = {}) {
  const dataA = dataFile(baseContent(), DEV_A, 7, '00000000a')
  const dataB = dataFile(options.contentB ?? baseContent(), DEV_B, 12, '00000000b')
  options.dataB?.(dataB)
  const dirA = writeSandbox('lifesync-sandbox-a', dataA)
  const dirB = writeSandbox('lifesync-sandbox-b', dataB)
  const davDir = path.join(root, 'dav')
  await writeCloudFile(davDir, dataA)
  await writeCloudFile(davDir, dataB)
  return { dataA, dataB, dirA, dirB, davDir }
}

describe('sync-compare diffPaths', () => {
  it('只列出不一樣的路徑；陣列長度、只有一邊有的鍵也列出來', () => {
    expect(diffPaths({ a: 1, b: [1, 2] }, { a: 1, b: [1, 2] })).toEqual([])
    expect(diffPaths({ a: 1, b: [1, 2], c: 1 }, { a: 2, b: [1], d: 1 })).toEqual(['a', 'b.length', 'c (only in A)', 'd (only in B)'])
    // 鍵的先後不算差異
    expect(diffPaths({ x: { p: 1, q: 2 } }, { x: { q: 2, p: 1 } })).toEqual([])
  })
})

describe('sync-compare compareSandboxes', () => {
  it('內容、共用同步資訊、雲端檔都一樣時 ok；只屬於這台的欄位和 deviceId／saveNo／clock 不算差異', async () => {
    const { dirA, dirB, davDir } = await setup()
    const r = await compareSandboxes(dirA, dirB, { cloudDavDir: davDir, masterPassword: PASSWORD, expectTickets: 3 })
    expect(r.problems).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.content.identical).toBe(true)
    expect(r.sharedMeta).toMatchObject({ identical: true, sameDataSet: true, counters: 1, deletionMarks: 1 })
    expect(r.sides.map((s) => [s.tickets, s.ticketCounterTotal, s.baseMatchesContent])).toEqual([[3, 3, true], [3, 3, true]])
    expect(r.tickets).toEqual({ equal: true, expected: 3, matchesExpected: true })
    expect(r.cloud?.files.map((f) => [f.owner, f.decoded, f.contentEqualsA, f.sharedMetaEqualsA, f.equalsOwnersUpload])).toEqual([
      ['A', true, true, true, true],
      ['B', true, true, true, true],
    ])
    expect(formatReport(r)).toContain('RESULT: identical')
  })

  it('內容不一樣時列出路徑，但不印出內容本身', async () => {
    const contentB = baseContent()
    ;(contentB.subTasks as Content[])[0].title = 'secret-title-two'
    const { dirA, dirB } = await setup({ contentB })
    const r = await compareSandboxes(dirA, dirB)
    expect(r.ok).toBe(false)
    expect(r.content.diffPaths).toEqual(['subTasks[0].title'])
    const text = formatReport(r)
    expect(text).toContain('subTasks[0].title')
    expect(text).not.toContain('secret-title')
    expect(text).not.toContain('private words')
  })

  it('共用同步資訊（計數器、刪除記號）不一樣時列出路徑', async () => {
    const { dirA, dirB } = await setup({
      dataB: (d) => {
        d._sync.counters['@settings.lotteryTickets'].c[DEV_B] = [2, `000000007-0000-${DEV_B}`]
        ;(d._sync as { deleted: unknown }).deleted = {}
      },
    })
    const r = await compareSandboxes(dirA, dirB)
    expect(r.sharedMeta.identical).toBe(false)
    expect(r.sharedMeta.diffPaths).toEqual([
      'counters.@settings.lotteryTickets.c.bbbbbbbbbbbb[0]',
      'counters.@settings.lotteryTickets.c.bbbbbbbbbbbb[1]',
      'deleted.task:old (only in A)',
    ])
    // B 的券數（3）和它的計數器加總（4）對不上
    expect(r.sides[1].ticketsMatchCounter).toBe(false)
    expect(r.problems).toContain('B: lotteryTickets differs from its ticket counter total')
  })

  it('base 和內容不一樣（有還沒蓋戳記的修改）、券數和記帳不符時報出來', async () => {
    const { dirA, dirB } = await setup({
      dataB: (d) => {
        d._sync.base = { ...d._sync.base, lotteryTickets: 9 }
      },
    })
    const r = await compareSandboxes(dirA, dirB, { expectTickets: 5 })
    expect(r.sides[1].baseMatchesContent).toBe(false)
    expect(r.sides[1].baseDiffPaths).toEqual(['lotteryTickets'])
    expect(r.tickets.matchesExpected).toBe(false)
    expect(r.problems).toEqual(expect.arrayContaining(['B: _sync.base differs from content (unsaved or unstamped changes)', 'tickets differ from the expected ledger']))
  })

  it('雲端：自己的檔案和現在會上傳的不一樣、解不開、少了一台的檔案時報出來', async () => {
    const { dataA, dirA, dirB, davDir } = await setup()
    // A 的雲端檔是舊的（saveNo 不同）→ 再同步一次會上傳
    await writeCloudFile(davDir, dataA, PASSWORD, (doc) => {
      ;(doc._sync as { saveNo: number }).saveNo = 6
    })
    let r = await compareSandboxes(dirA, dirB, { cloudDavDir: davDir, masterPassword: PASSWORD })
    const fileA = r.cloud?.files.find((f) => f.owner === 'A')
    expect(fileA).toMatchObject({ decoded: true, contentEqualsA: true, sharedMetaEqualsA: true, equalsOwnersUpload: false })
    expect(fileA?.diffPaths).toContain('vs-A-upload:_sync.saveNo')
    expect(r.ok).toBe(false)

    r = await compareSandboxes(dirA, dirB, { cloudDavDir: davDir, masterPassword: 'wrong-password' })
    expect(r.cloud?.files.every((f) => !f.decoded && f.error === 'LSYNC_WRONG_PASSWORD')).toBe(true)

    fs.rmSync(path.join(davDir, 'LifeSync', 'sync', `${DEV_B}.lsync`))
    r = await compareSandboxes(dirA, dirB, { cloudDavDir: davDir, masterPassword: PASSWORD })
    expect(r.cloud?.ownFilesFound).toEqual({ A: true, B: false })
    expect(r.problems).toContain("cloud: B's device file not found")
  })

  it('換過代號：retired 是這台自己的（不算差異），舊代號留在雲端的檔停在換之前，只要解得開', async () => {
    const OLD_B = 'cccccccccccc'
    const { dataB, dirA, dirB, davDir } = await setup({
      dataB: (d) => {
        ;(d._sync as { retired?: string[] }).retired = [OLD_B]
      },
    })
    // B 的雲端檔也要帶 retired（那是 B 現在會上傳的）
    await writeCloudFile(davDir, dataB)
    // 舊代號的檔：內容是換代號前的（少一筆筆記）
    const stale = dataFile({ ...baseContent(), notes: [] }, OLD_B, 3, '000000009')
    await writeCloudFile(davDir, stale)
    let r = await compareSandboxes(dirA, dirB, { cloudDavDir: davDir, masterPassword: PASSWORD })
    expect(r.problems).toEqual([])
    expect(r.cloud?.files.map((f) => [f.deviceId, f.owner, f.decoded])).toEqual([
      [DEV_A, 'A', true],
      [DEV_B, 'B', true],
      [OLD_B, 'retired', true],
    ])
    // 解不開的舊代號檔照樣報出來
    r = await compareSandboxes(dirA, dirB, { cloudDavDir: davDir, masterPassword: 'wrong-password' })
    expect(r.problems).toContain(`cloud ${OLD_B}.lsync: not decoded (LSYNC_WRONG_PASSWORD)`)
  })

  it('還沒轉換（沒有 _sync）時報出來', async () => {
    const dirA = writeSandbox('lifesync-sandbox-a', baseContent())
    const dirB = writeSandbox('lifesync-sandbox-b', baseContent())
    const r = await compareSandboxes(dirA, dirB)
    expect(r.content.identical).toBe(true)
    expect(r.ok).toBe(false)
    expect(r.problems).toEqual(expect.arrayContaining(['A: not converted (no _sync)', 'B: not converted (no _sync)']))
  })
})

describe('sync-compare 參數與假雲端資料夾', () => {
  it('parseArgs：兩個沙盒、選項；寫錯時丟 CompareArgsError', () => {
    const a = path.join(root, 'a')
    const b = path.join(root, 'b')
    expect(parseArgs([a, b, '--cloud', 'x', '--expect-tickets', '-8'], root)).toEqual({
      sideA: { kind: 'sandbox', dir: a },
      sideB: { kind: 'sandbox', dir: b },
      cloud: 'x',
      config: path.join(root, 'lifesync-sync-test', 'config.json'),
      expectTickets: -8,
      gallery: null,
    })
    expect(parseArgs([a, b, '--gallery'], root).gallery).toBe('all')
    expect(parseArgs([a, b, '--gallery-referenced'], root).gallery).toBe('referenced')
    for (const argv of [[a], [a, b, '--expect-tickets', 'x'], [a, b, '--cloud'], [a, b, '--what']]) {
      expect(() => parseArgs(argv, root), argv.join(' ')).toThrow(CompareArgsError)
    }
  })

  it('parseArgs：一邊可以是 adb:com.lifesync.app.test[@序號]（不當成路徑）', () => {
    const a = path.join(root, 'a')
    expect(parseArgs([a, 'adb:com.lifesync.app.test'], root)).toMatchObject({
      sideA: { kind: 'sandbox', dir: a },
      sideB: { kind: 'adb', appId: 'com.lifesync.app.test', serial: null },
    })
    expect(parseArgs(['adb:com.lifesync.app.test@emulator-5554', a], root).sideA).toEqual({ kind: 'adb', appId: 'com.lifesync.app.test', serial: 'emulator-5554' })
    expect(parseSide('adb:com.lifesync.app.test@192.168.1.5:5555')).toEqual({ kind: 'adb', appId: 'com.lifesync.app.test', serial: '192.168.1.5:5555' })
  })

  it('parseSide：adb 只准測試版 App（正式版是用戶真正的資料），序號不能帶空白、選項或 shell 字元', () => {
    for (const bad of [
      'adb:com.lifesync.app',
      'adb:com.lifesync.app.wp9.test',
      'adb:',
      'adb:com.lifesync.app.test@',
      'adb:com.lifesync.app.test@-d',
      'adb:com.lifesync.app.test@emu 5554',
      'adb:com.lifesync.app.test@x;rm',
      'adb:com.lifesync.app.test@a$(b)',
    ]) {
      expect(() => parseSide(bad), bad).toThrow(CompareArgsError)
    }
    expect(sideLabel(parseSide('adb:com.lifesync.app.test@emulator-5554'))).toBe('adb:com.lifesync.app.test@emulator-5554')
  })

  it('adb 那邊：只用 exec-out run-as … cat files/lifesync-data.json 讀（不寫），讀到的和沙盒一樣比較', async () => {
    const { dataB, dirA, davDir } = await setup()
    expect(adbReadArgs({ kind: 'adb', appId: 'com.lifesync.app.test', serial: 'emulator-5554' })).toEqual([
      '-s',
      'emulator-5554',
      'exec-out',
      'run-as',
      'com.lifesync.app.test',
      'cat',
      'files/lifesync-data.json',
    ])
    expect(adbReadArgs({ kind: 'adb', appId: 'com.lifesync.app.test', serial: null })).toEqual(['exec-out', 'run-as', 'com.lifesync.app.test', 'cat', 'files/lifesync-data.json'])
    expect(() => adbReadArgs({ kind: 'adb', appId: 'com.lifesync.app', serial: null })).toThrow(CompareArgsError)
    const calls: string[][] = []
    const runAdb = (args: string[]) => {
      calls.push(args)
      return Buffer.from(String.fromCharCode(0xfeff) + JSON.stringify(dataB), 'utf-8')
    }
    const r = await compareSides({ kind: 'sandbox', dir: dirA }, parseSide('adb:com.lifesync.app.test@emulator-5554'), { cloudDavDir: davDir, masterPassword: PASSWORD }, runAdb)
    expect(r.problems).toEqual([])
    expect(r.sides[1].deviceId).toBe(DEV_B)
    expect(calls).toHaveLength(1)
  })

  it('adb 那邊：run-as 失敗（印出錯誤訊息，不是 JSON）時丟錯，訊息不含輸出內容', async () => {
    const { dirA } = await setup()
    const runAdb = () => Buffer.from("run-as: package not debuggable: com.lifesync.app.test secret-output\n")
    const error = await compareSides({ kind: 'sandbox', dir: dirA }, parseSide('adb:com.lifesync.app.test'), {}, runAdb).catch((e: Error) => e)
    expect((error as Error).message).toBe('could not read lifesync-data.json from adb:com.lifesync.app.test')
  })

  it('resolveMockDav：只接受暫存資料夾底下的 lifesync-mock-webdav-…（或它的 dav）', () => {
    const mock = path.join(root, 'lifesync-mock-webdav-xyz')
    fs.mkdirSync(path.join(mock, 'dav'), { recursive: true })
    expect(resolveMockDav(mock, root)).toBe(path.join(mock, 'dav'))
    expect(resolveMockDav(path.join(mock, 'dav'), root)).toBe(path.join(mock, 'dav'))
    const other = path.join(root, 'other')
    fs.mkdirSync(path.join(other, 'dav'), { recursive: true })
    expect(resolveMockDav(other, root)).toBeNull()
    expect(resolveMockDav(mock, os.homedir())).toBeNull()
  })
})

describe('sync-compare --gallery（圖庫的檔名和 SHA-256）', () => {
  const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex')
  const writeGallery = (dir: string, files: Record<string, string>) => {
    fs.mkdirSync(path.join(dir, 'gallery'), { recursive: true })
    for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'gallery', n), c)
  }
  const IMAGES = { '貓咪 照片.png': 'cat', '#1 100%~.jpg': 'odd', 'shared.png': 'same' }

  it('兩邊一樣時 ok；暫存檔（.tmp、.part）不算', async () => {
    const { dirA, dirB, davDir } = await setup()
    writeGallery(dirA, { ...IMAGES, '.import-0123456789abcdef.download.tmp': 'half' })
    writeGallery(dirB, { ...IMAGES, 'x.png.0123456789ab.tmp': 'half', 'y.png.part': 'p' })
    const r = await compareSandboxes(dirA, dirB, { cloudDavDir: davDir, masterPassword: PASSWORD, gallery: 'all' })
    expect(r.problems).toEqual([])
    expect(r.gallery).toMatchObject({ scope: 'all', countA: 3, countB: 3, same: 3, onlyA: [], onlyB: [], differ: [] })
    expect(formatReport(r)).toContain('gallery (all): A 3, B 3, same 3')
  })

  it('只有一邊有、內容不一樣都報出來；沒加 --gallery 時不看', async () => {
    const { dirA, dirB } = await setup()
    writeGallery(dirA, { ...IMAGES, 'only-a.png': 'a', 'zz.png': 'A' })
    writeGallery(dirB, { ...IMAGES, 'shared.png': 'changed', 'only-b.png': 'B' })
    const r = await compareSandboxes(dirA, dirB, { gallery: 'all' })
    expect(r.gallery).toMatchObject({ onlyA: ['only-a.png', 'zz.png'], onlyB: ['only-b.png'], differ: ['shared.png'], same: 2 })
    expect(r.problems).toEqual(expect.arrayContaining(['gallery: 2 file(s) only in A', 'gallery: 1 file(s) only in B', 'gallery: 1 file(s) differ (SHA-256)']))
    const plain = await compareSandboxes(dirA, dirB, {})
    expect(plain.gallery).toBeNull()
  })

  it('檔名只差大小寫算兩個檔（手機分大小寫）', () => {
    const a = parseAdbGalleryOutput(`1 ${sha('A')}  ./Cat.JPG\n`)
    const b = parseAdbGalleryOutput(`1 ${sha('A')}  ./cat.jpg\n`)
    expect(compareGalleries(a, b, 'all')).toMatchObject({ onlyA: ['Cat.JPG'], onlyB: ['cat.jpg'], same: 0 })
  })

  it('referenced：只比資料用到的圖（另一台沒下載的其他圖不算），兩邊都沒有的另外列', async () => {
    const prizes = { N: [{ id: 'p', type: 'image-pool', content: ['gallery\\貓咪 照片.png', 'gallery\\沒有的.png'] }] }
    const content = { ...baseContent(), lotteryPrizes: prizes }
    const { dirA, dirB } = await setup({ contentB: content })
    writeGallery(dirA, IMAGES)
    writeGallery(dirB, { '貓咪 照片.png': 'cat' })
    const r = await compareSandboxes(dirA, dirB, { gallery: 'referenced' })
    expect(r.gallery).toMatchObject({ scope: 'referenced', countA: 1, countB: 1, same: 1, onlyA: [], onlyB: [], missingBoth: ['沒有的.png'] })
    expect(r.problems.filter((p) => p.startsWith('gallery'))).toEqual([])
  })

  it('手機那邊：exec-out run-as … sh -c 只讀 files/gallery；輸出看不懂時丟錯（不含內容）', async () => {
    expect(adbGalleryArgs({ kind: 'adb', appId: 'com.lifesync.app.test', serial: 'emulator-5554' })).toEqual([
      '-s',
      'emulator-5554',
      'exec-out',
      `run-as com.lifesync.app.test sh -c '${ADB_GALLERY_SCRIPT}'`,
    ])
    // 單引號會讓 adb 那一層的 shell 引號斷掉；不准有寫入、刪除
    expect(ADB_GALLERY_SCRIPT).not.toContain("'")
    expect(ADB_GALLERY_SCRIPT).not.toMatch(/\b(rm|mv|cp|tee|dd|touch|mkdir)\b/)
    expect(ADB_GALLERY_SCRIPT.replace('2>/dev/null', '')).not.toContain('>')
    expect(() => adbGalleryArgs({ kind: 'adb', appId: 'com.lifesync.app', serial: null })).toThrow(CompareArgsError)
    const out = [`3 ${sha('cat')}  ./貓咪 照片.png`, `3 ${sha('odd')}  ./#1 100%~.jpg`, `4 ${sha('same')}  ./shared.png`, `4 ${sha('half')}  ./a.png.0123456789ab.tmp`, ''].join('\n')
    const listing = parseAdbGalleryOutput(out)
    expect([...listing.keys()]).toEqual(['貓咪 照片.png', '#1 100%~.jpg', 'shared.png'])
    expect(() => parseAdbGalleryOutput('run-as: package not debuggable secret\n')).toThrow('could not read the phone gallery listing (run-as failed or an unexpected line)')

    const { dataB, dirA } = await setup()
    writeGallery(dirA, IMAGES)
    const runAdb = (args: string[]) => Buffer.from(args.includes('cat') ? JSON.stringify(dataB) : out, 'utf-8')
    const r = await compareSides({ kind: 'sandbox', dir: dirA }, parseSide('adb:com.lifesync.app.test'), { gallery: 'all' }, runAdb)
    expect(r.gallery).toMatchObject({ same: 3, onlyA: [], onlyB: [], differ: [] })
  })
})
