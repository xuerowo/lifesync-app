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

describe('sync-dry-run：第一次同步時 fixups 會改多少（A47）', () => {
  it('合乎規則的資料：直接數都是 0，fixups 什麼都不改', () => {
    const report = runDryRun(sandboxWith(generateData({ seed: 6, plans: 5, tasksPerPlan: 3, history: 20 })), { tmpRoot, timingRuns: 1 })
    expect(report.invariants).toMatchObject({
      activeTasksUnderArchivedPlan: 0,
      archivedTasksWithActivePlan: 0,
      archivedStillPriority: 0,
      priority: { activePriorityTasks: 0, outOfPlace: 0, duplicateValues: 0, missingNumbers: 0 },
      dimensionsOverGoalLimit: 0,
      duplicateCompletions: 0,
    })
    const zero = { revive: 0, oneCopyPerId: 0, oneTimeCompletion: 0, q13Archive: 0, q13Restore: 0, a21PriorityClear: 0, priorityRenumber: 0, other: 0 }
    expect(report.fixups?.contentOnly).toMatchObject({ changed: false, byKind: zero, notices: {}, idempotent: true })
    expect(report.fixups?.firstSyncAlone).toMatchObject({ byKind: zero, notices: {}, contentEqualsContentOnly: true })
    expect(report.fixups?.firstSyncSecondDevice).toMatchObject({ byKind: zero, notices: {}, contentEqualsContentOnly: true })
  })

  it('原本就違反規則的資料：直接數和 fixups 各種整理的筆數對得上，報告不帶 id', () => {
    const data = generateData({ seed: 5, plans: 8, tasksPerPlan: 4, history: 20 })
    const activePlans = new Set(data.majorTasks.map((p) => p.id))
    const archivedPlan = data.archivedTasks[0]
    const activePlan = data.majorTasks[0]
    expect(archivedPlan && activePlan).toBeTruthy()

    // 一筆搬到已完成的計畫底下（Q13 收起來）、三筆優先順位 2、2、5（重新編號改兩筆）
    const underActive = data.subTasks.filter((t) => t.majorTaskId !== undefined && activePlans.has(t.majorTaskId))
    expect(underActive.length).toBeGreaterThanOrEqual(4)
    const [moved, p1, p2, p3] = underActive
    // 一筆跟著計畫收起來、計畫卻在進行中（Q13 放回）；一筆已完成的歸檔任務還標成優先（A21）
    const restoreIdx = data.archivedSubTasks.findIndex((t) => !!t.archivedWithPlanId)
    const a21Idx = data.archivedSubTasks.findIndex((t) => t.completed && !t.archivedWithPlanId)
    expect(restoreIdx).toBeGreaterThanOrEqual(0)
    expect(a21Idx).toBeGreaterThanOrEqual(0)

    const prio: Record<string, number> = { [p1.id]: 2, [p2.id]: 2, [p3.id]: 5 }
    const subTasks = data.subTasks.map((t) => {
      if (t.id === moved.id) return { ...t, majorTaskId: archivedPlan.id }
      if (t.id in prio) return { ...t, isPriority: true, priorityOrder: prio[t.id] }
      return t
    })
    const archivedSubTasks = data.archivedSubTasks.map((t, i) => {
      if (i === restoreIdx) return { ...t, majorTaskId: activePlan.id, archivedWithPlanId: activePlan.id }
      if (i === a21Idx) return { ...t, isPriority: true, priorityOrder: 0 }
      return t
    })
    const goals = { ...data.goals, health: [...data.goals.health, { id: 'extra-goal-id', title: '第四個目標', order: 4 }] }
    const report = runDryRun(sandboxWith({ ...data, subTasks, archivedSubTasks, goals }), { tmpRoot, timingRuns: 1 })

    expect(report.conversion.ok).toBe(true)
    expect(report.invariants).toMatchObject({
      activeTasksUnderArchivedPlan: 1,
      archivedTasksWithActivePlan: 1,
      archivedStillPriority: 1,
      priority: { activePriorityTasks: 3, outOfPlace: 2, duplicateValues: 1, missingNumbers: 2, notPositiveInteger: 0 },
      dimensionsOverGoalLimit: 1,
      duplicateCompletions: 0,
    })
    const expected = { revive: 0, oneCopyPerId: 0, oneTimeCompletion: 0, q13Archive: 1, q13Restore: 1, a21PriorityClear: 1, priorityRenumber: 2, other: 0 }
    expect(report.fixups?.contentOnly).toMatchObject({
      changed: true,
      byKind: expected,
      notices: { goalsOverLimit: 1 },
      idempotent: true,
      completionCountsUnchanged: true,
      lotteryTicketsUnchanged: true,
    })
    for (const sync of [report.fixups?.firstSyncAlone, report.fixups?.firstSyncSecondDevice]) {
      expect(sync).toMatchObject({ changed: true, byKind: expected, notices: { goalsOverLimit: 1 }, contentEqualsContentOnly: true })
    }

    const text = JSON.stringify(report)
    for (const t of [moved, p1, p2, p3, archivedPlan, activePlan, archivedSubTasks[restoreIdx], archivedSubTasks[a21Idx]]) {
      expect(text).not.toContain(t.id)
      expect(text).not.toContain(t.title)
    }
    expect(text).not.toContain('extra-goal-id')
  })
})
