/**
 * 手机 /desk 复查发件箱 → 田间巡检 inspection 对账的幂等测试。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  DESK_REVIEWS_KEY,
  DESK_SOURCE,
  deskReviewToInspectionRow,
  formatDeskCoordinates,
  reconcileDeskReviews,
  readDeskReviews,
} from '@/services/desk-reviews'
import { listRows } from '@/data/local-store'
import type { DeskReviewHandoff } from '@/services/desk-reviews'

function eastHandoff(overrides: Partial<DeskReviewHandoff> = {}): DeskReviewHandoff {
  return {
    id: 'rvw_east',
    observationId: 'obs_east-ridge-0001',
    dedupeKey: 'east-key',
    site: '东垄',
    note: '东垄水稻分蘖正常，叶片浓绿，东南角有少量稻纵卷叶螟。',
    point: { lat: 30.2841, lon: 120.1523, accuracy: 12 },
    observationCreated: '2026-12-03T08:00:00.000Z',
    status: 'pending',
    attempts: 1,
    createdAt: '2026-12-03T08:00:01.000Z',
    updatedAt: '2026-12-03T08:00:01.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  window.localStorage.clear()
})

describe('formatDeskCoordinates', () => {
  it('格式化坐标与精度', () => {
    expect(formatDeskCoordinates({ lat: 30.2841234, lon: 120.1523456, accuracy: 12.6 })).toBe(
      '30.28412, 120.15235（±13 米）',
    )
  })
  it('无坐标时提示尚未定位', () => {
    expect(formatDeskCoordinates(null)).toBe('尚未定位')
    expect(formatDeskCoordinates(undefined)).toBe('尚未定位')
  })
})

describe('deskReviewToInspectionRow', () => {
  it('把东垄观察投影为携带原笔记和坐标的巡检记录', () => {
    const row = deskReviewToInspectionRow(eastHandoff(), 6)
    expect(row.id).toBe(6)
    expect(row.status).toBe('待确认')
    expect(row.source).toBe(DESK_SOURCE)
    expect(row.deskObservationId).toBe('obs_east-ridge-0001')
    expect(String(row.deskSite)).toBe('东垄')
    expect(String(row.deskNote)).toContain('稻纵卷叶螟')
    expect(String(row['现场照片'])).toContain('30.28410')
    expect(String(row['备注说明'])).toContain('东垄')
    expect(String(row['备注说明'])).toContain('30.28410, 120.15230')
    expect(String(row['登记编号'])).toBe('DESK-ASTRIDGE0001')
  })
})

describe('reconcileDeskReviews', () => {
  it('首次对账把东垄交接追加为一条巡检记录（保留种子数据）', () => {
    window.localStorage.setItem(DESK_REVIEWS_KEY, JSON.stringify([eastHandoff()]))
    const result = reconcileDeskReviews()
    expect(result.added).toHaveLength(1)

    const rows = listRows('inspection')
    // 5 条种子 + 1 条手机复查
    expect(rows).toHaveLength(6)
    const deskRows = rows.filter((row) => row.source === DESK_SOURCE)
    expect(deskRows).toHaveLength(1)
    expect(String(deskRows[0].deskSite)).toBe('东垄')
    expect(String(deskRows[0].deskNote)).toContain('稻纵卷叶螟')
    expect(String(deskRows[0].deskCoordinates)).toContain('120.15230')
  })

  it('重复对账（含手机侧重试发送）不会产生第二条复查', () => {
    window.localStorage.setItem(DESK_REVIEWS_KEY, JSON.stringify([eastHandoff({ attempts: 3 })]))
    reconcileDeskReviews()
    // 模拟手机端重试：发件箱仍是同一 observationId 的一笔
    window.localStorage.setItem(
      DESK_REVIEWS_KEY,
      JSON.stringify([eastHandoff({ attempts: 4, updatedAt: '2026-12-03T09:00:00.000Z' })]),
    )
    const second = reconcileDeskReviews()
    expect(second.added).toHaveLength(0)
    const deskRows = listRows('inspection').filter((row) => row.source === DESK_SOURCE)
    expect(deskRows).toHaveLength(1)
  })

  it('东垄、西垄两笔不同观察各投影一条', () => {
    const west = eastHandoff({
      id: 'rvw_west',
      observationId: 'obs_west-ridge-0002',
      site: '西垄',
      note: '西垄低洼处土壤偏湿，叶片有黄化。',
      point: { lat: 30.2901, lon: 120.1402, accuracy: 8 },
    })
    window.localStorage.setItem(DESK_REVIEWS_KEY, JSON.stringify([eastHandoff(), west]))
    reconcileDeskReviews()
    const deskRows = listRows('inspection').filter((row) => row.source === DESK_SOURCE)
    expect(deskRows.map((row) => String(row.deskSite)).sort()).toEqual(['东垄', '西垄'])
  })

  it('发件箱损坏或为空时安全返回', () => {
    window.localStorage.setItem(DESK_REVIEWS_KEY, '{not-json')
    expect(readDeskReviews()).toEqual([])
    expect(reconcileDeskReviews().added).toHaveLength(0)
  })
})
