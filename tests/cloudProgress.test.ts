// src/platform/cloudProgress.ts：進度事件只更新進度文字，晚到的事件不會讓「處理中」卡住
import { describe, it, expect } from 'vitest'
import { subscribeCloudProgress } from '../src/platform/cloudProgress.ts'
import type { CloudProgress } from '../src/types/electronApi.ts'

/** 假的 onCloudProgress：記下回呼，emit 送一個事件 */
function fakeApi() {
  let callback: ((p: CloudProgress) => void) | null = null
  let unsubscribed = 0
  return {
    api: {
      onCloudProgress: (cb: (p: CloudProgress) => void) => {
        callback = cb
        return () => {
          unsubscribed++
          callback = null
        }
      },
    },
    emit: (p: CloudProgress) => callback?.(p),
    get unsubscribed() {
      return unsubscribed
    },
  }
}

describe('subscribeCloudProgress', () => {
  it('事件只更新進度；取消訂閱後不再收到', () => {
    const fake = fakeApi()
    const seen: CloudProgress[] = []
    const stop = subscribeCloudProgress(fake.api, (p) => seen.push(p))
    fake.emit({ current: 1, total: 2, message: '正在下載圖庫：a.png' })
    expect(seen).toEqual([{ current: 1, total: 2, message: '正在下載圖庫：a.png' }])
    stop()
    expect(fake.unsubscribed).toBe(1)
    fake.emit({ current: 2, total: 2, message: 'b' })
    expect(seen).toHaveLength(1)
  })

  it('回覆之後才到的最後一個進度事件，不會把「處理中」打開', () => {
    // 照 SettingsView 的下載圖庫：開始時設處理中，回覆後 finally 關掉；事件晚到
    const fake = fakeApi()
    const state = { isSyncing: false, progress: null as CloudProgress | null }
    subscribeCloudProgress(fake.api, (p) => {
      state.progress = p
    })
    state.isSyncing = true
    // ……主程序做完、回覆先到……
    state.isSyncing = false
    state.progress = null
    // ……最後一個進度事件這時才到
    fake.emit({ current: 6, total: 6, message: '正在下載圖庫：f.png' })
    expect(state.isSyncing).toBe(false)
  })

  it('瀏覽器模式（沒有 electronAPI）什麼都不做', () => {
    const stop = subscribeCloudProgress(undefined, () => {
      throw new Error('不該被呼叫')
    })
    expect(() => stop()).not.toThrow()
  })
})
