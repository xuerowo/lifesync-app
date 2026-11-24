import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import crypto from 'crypto'
import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { createSandbox } from '../scripts/dev-sandbox.ts'
import { DryRunRefusal, resolveSandboxDataFile, runDryRun } from '../scripts/sync-dry-run.ts'
import { generateData } from './syncFixtures.ts'

// 假的系統暫存資料夾：沙盒建在這裡面，測試不碰真的 %TEMP% 底下的沙盒
let tmpRoot: string

beforeEach(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'lifesync-dryrun-test-'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fsp.rm(tmpRoot, { recursive: true, force: true })
})

/** 用合成資料建立一個沙盒（和 dev-sandbox.ts --copy 一樣：從來源檔複製進去） */
function sandboxWith(data: unknown): string {
  const source = path.join(tmpRoot, 'source.json')
  fs.writeFileSync(source, JSON.stringify(data), 'utf-8')
  return createSandbox(source, tmpRoot)
}

function refusalCode(fn: () => unknown): string | null {
  try {
    fn()
    return null
  } catch (e) {
    return e instanceof DryRunRefusal ? e.code : `other:${(e as Error).name}`
  }
}

/** 資料夾裡每個檔案的名稱、大小、修改時間和內容雜湊 */
function snapshot(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name)
      const st = fs.lstatSync(full)
      if (st.isDirectory()) walk(full)
      else out.push(`${path.relative(tmpRoot, full)}|${st.size}|${st.mtimeMs}|${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`)
    }
  }
  walk(dir)
  return out
}

describe('sync-dry-run：只接受 dev-sandbox 建立的沙盒', () => {
  it('不是沙盒的路徑一律拒絕', () => {
    const sandbox = sandboxWith(generateData({ seed: 1, plans: 2 }))
    // 不在暫存資料夾底下（名稱對也不行）
    expect(refusalCode(() => resolveSandboxDataFile(path.join(sandbox, '..', '..', 'lifesync-sandbox-outside'), tmpRoot))).toBe('NOT_SANDBOX')
    // 在暫存資料夾底下，但名稱不是 lifesync-sandbox-
    const other = path.join(tmpRoot, 'lifesync-data')
    fs.mkdirSync(other)
    fs.copyFileSync(path.join(sandbox, 'lifesync-data.json'), path.join(other, 'lifesync-data.json'))
    expect(refusalCode(() => resolveSandboxDataFile(other, tmpRoot))).toBe('NOT_SANDBOX')
    // 沙盒底下更深一層的資料夾
    const nested = path.join(sandbox, 'lifesync-sandbox-nested')
    fs.mkdirSync(nested)
    expect(refusalCode(() => resolveSandboxDataFile(nested, tmpRoot))).toBe('NOT_SANDBOX')
    // 不存在、是檔案不是資料夾
    expect(refusalCode(() => resolveSandboxDataFile(path.join(tmpRoot, 'lifesync-sandbox-missing'), tmpRoot))).toBe('NOT_SANDBOX')
    const fileNamed = path.join(tmpRoot, 'lifesync-sandbox-file')
    fs.writeFileSync(fileNamed, '{}')
    expect(refusalCode(() => resolveSandboxDataFile(fileNamed, tmpRoot))).toBe('NOT_SANDBOX')
    // 真的沙盒可以
    expect(resolveSandboxDataFile(sandbox, tmpRoot)).toBe(path.join(sandbox, 'lifesync-data.json'))
  })

  it('沙盒名稱的資料夾其實是連到別處的捷徑：拒絕', () => {
    const elsewhere = path.join(tmpRoot, 'real-data')
    fs.mkdirSync(elsewhere)
    fs.writeFileSync(path.join(elsewhere, 'lifesync-data.json'), JSON.stringify(generateData({ seed: 2, plans: 1 })))
    const link = path.join(tmpRoot, 'lifesync-sandbox-link')
    fs.symlinkSync(elsewhere, link, 'junction')
    expect(refusalCode(() => resolveSandboxDataFile(link, tmpRoot))).toBe('SANDBOX_IS_LINK')
  })

  it('沙盒裡沒有資料檔、資料檔是硬連結：拒絕', () => {
    const empty = createSandbox(null, tmpRoot)
    expect(refusalCode(() => resolveSandboxDataFile(empty, tmpRoot))).toBe('NO_DATA_FILE')
    const real = path.join(tmpRoot, 'real.json')
    fs.writeFileSync(real, '{}')
    const linked = createSandbox(null, tmpRoot)
    fs.linkSync(real, path.join(linked, 'lifesync-data.json'))
    expect(refusalCode(() => resolveSandboxDataFile(linked, tmpRoot))).toBe('DATA_FILE_HARD_LINK')
  })

  it('不是 JSON 物件的資料檔：拒絕，訊息不帶檔案內容', () => {
    const sandbox = createSandbox(null, tmpRoot)
    fs.writeFileSync(path.join(sandbox, 'lifesync-data.json'), '{"secretWord": 不是JSON')
    try {
      runDryRun(sandbox, { tmpRoot, timingRuns: 1 })
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(DryRunRefusal)
      expect((e as DryRunRefusal).code).toBe('PARSE_ERROR')
      expect((e as Error).message).not.toContain('secretWord')
    }
  })
})

describe('sync-dry-run：只讀不寫、只回報數字', () => {
  it('跑完沙盒和暫存資料夾裡的檔案一個都沒變，也沒有呼叫任何寫入', () => {
    const data = generateData({ seed: 3, plans: 4, tasksPerPlan: 3, history: 30, rewards: 5, pomodoros: 4, notes: 3 })
    const sandbox = sandboxWith(data)
    const before = snapshot(tmpRoot)
    const writes = [
      vi.spyOn(fs, 'writeFileSync'),
      vi.spyOn(fs, 'writeFile'),
      vi.spyOn(fs, 'appendFileSync'),
      vi.spyOn(fs, 'mkdirSync'),
      vi.spyOn(fs, 'mkdtempSync'),
      vi.spyOn(fs, 'rmSync'),
      vi.spyOn(fs, 'unlinkSync'),
      vi.spyOn(fs, 'renameSync'),
      vi.spyOn(fs, 'copyFileSync'),
      vi.spyOn(fs, 'cpSync'),
      vi.spyOn(fs, 'createWriteStream'),
    ]
    // readFileSync 底下也會 openSync，只要是唯讀開檔就可以
    const opens = vi.spyOn(fs, 'openSync')
    const report = runDryRun(sandbox, { tmpRoot, timingRuns: 3 })
    for (const spy of writes) expect(spy).not.toHaveBeenCalled()
    for (const call of opens.mock.calls) expect(call[1] ?? 'r').toBe('r')
    expect(snapshot(tmpRoot)).toEqual(before)

    expect(report.conversion.ok).toBe(true)
    expect(report.recordsPerGroup.task).toBe(data.subTasks.length + data.archivedSubTasks.length)
    expect(report.legacy.duplicateIds.distinctIds).toBe(0)
    expect(report.roundTrip?.materializeEqualsOriginal).toBe(true)
    expect(report.roundTrip?.reloadEqualsOriginal).toBe(true)
    expect(report.roundTrip?.reloadNoNewStamps).toBe(true)
    for (const v of Object.values(report.counts?.completionByDimension ?? {})) expect(v.equal).toBe(true)
    expect(report.counts?.lotteryTickets.equal).toBe(true)
    expect(report.size?.afterConversionBytes).toBeGreaterThan(report.size?.todayBytes ?? Infinity)
    expect(report.timing?.smallChangeStamped).toBe(true)
    expect(report.timing?.noChangeStampedNothing).toBe(true)

    // 報告裡沒有任何資料內容（名稱、id）
    const text = JSON.stringify(report)
    for (const t of [...data.subTasks, ...data.majorTasks, ...data.taskHistory]) {
      expect(text).not.toContain(t.id)
      if ('title' in t && t.title) expect(text).not.toContain(t.title)
    }
  })

  it('舊資料有重複的 id：轉換拒絕，只回報代碼和筆數，不帶 id', () => {
    const data = generateData({ seed: 4, plans: 2, tasksPerPlan: 2, history: 0 })
    const dupId = 'dup-id-should-not-leak'
    const task = { ...data.subTasks[0], id: dupId }
    const sandbox = sandboxWith({
      ...data,
      subTasks: [task, ...data.subTasks.slice(1)],
      archivedSubTasks: [{ ...task }],
    })
    const report = runDryRun(sandbox, { tmpRoot, timingRuns: 1 })
    expect(report.conversion).toEqual({ ok: false, code: 'LEGACY_DUPLICATE_IDS' })
    expect(report.legacy.duplicateIds).toMatchObject({ distinctIds: 1, occurrences: 2, collections: ['task'], acrossLists: 1, withinOneList: 0, identicalCopies: 1 })
    expect(report.size).toBeUndefined()
    expect(JSON.stringify(report)).not.toContain(dupId)
  })
})
