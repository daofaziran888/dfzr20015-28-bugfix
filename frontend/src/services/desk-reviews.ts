/**
 * 手机 /desk 现场观察 → 田间巡检（inspection 模块）复查对接。
 *
 * 手机端把「已保存的本机观察」写入 localStorage 发件箱
 * `field-notebook:review-handoffs`（按 observationId 幂等）。
 * 田间巡检工作台打开时，本服务把发件箱对账（reconcile）成 inspection
 * 模块的巡检记录：同一 observationId 只投影一条，手机端重试发送或
 * 工作台多次打开都不会产生重复复查。
 *
 * 投影后的记录保留原始点位、笔记与坐标（deskSite/deskNote/
 * deskPointJson/deskCoordinates），复查人可在「查看原笔记与坐标」
 * 弹窗中重新打开完整内容。
 */
import { listRows, saveRows } from '@/data/local-store'
import { moduleMeta } from '@/data/modules'
import type { EntryRow } from '@/data/types'

export const DESK_REVIEWS_KEY = 'field-notebook:review-handoffs'
export const DESK_SOURCE = 'desk-field-notebook'
export const INSPECTION_KEY = 'inspection'

export type DeskPoint = {
  lat: number
  lon: number
  accuracy: number
}

export type DeskReviewHandoff = {
  id: string
  observationId: string
  dedupeKey?: string | null
  site: string
  note: string
  point?: DeskPoint | null
  observationCreated?: string
  status?: string
  attempts?: number
  createdAt?: string
  updatedAt?: string
}

export function formatDeskCoordinates(point?: DeskPoint | null): string {
  if (!point || typeof point.lat !== 'number' || typeof point.lon !== 'number') {
    return '尚未定位'
  }
  const accuracy = Math.round(Number(point.accuracy ?? 0))
  return `${Number(point.lat).toFixed(5)}, ${Number(point.lon).toFixed(5)}（±${accuracy} 米）`
}

export function readDeskReviews(): DeskReviewHandoff[] {
  if (typeof window === 'undefined' || !window.localStorage) return []
  try {
    const raw = window.localStorage.getItem(DESK_REVIEWS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as DeskReviewHandoff[]) : []
  } catch {
    return []
  }
}

/** 稳定的复查登记编号：DESK- + 观察 id 片段，重试不变。 */
export function deskReviewRegistrationNo(handoff: DeskReviewHandoff): string {
  const tail = String(handoff.observationId || handoff.id || '').replace(/[^a-zA-Z0-9]/g, '').slice(-12)
  return `DESK-${tail.toUpperCase() || 'REVIEW'}`
}

function observationDate(handoff: DeskReviewHandoff): string {
  const iso = handoff.observationCreated || handoff.createdAt || new Date().toISOString()
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return new Date().toISOString().slice(0, 10)
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 把一笔手机观察投影成田间巡检的 EntryRow（字段符合 inspection 元数据）。 */
export function deskReviewToInspectionRow(handoff: DeskReviewHandoff, id: number): EntryRow {
  const coordinates = formatDeskCoordinates(handoff.point)
  const note = String(handoff.note ?? '').trim()
  const site = String(handoff.site ?? '').trim() || '未命名点位'
  const timeText = (() => {
    const iso = handoff.observationCreated || handoff.createdAt
    if (!iso) return ''
    const date = new Date(iso)
    return Number.isNaN(date.getTime()) ? String(iso) : date.toLocaleString()
  })()

  return {
    id,
    status: '待确认',
    pending: true,
    abnormal: false,
    巡检日期: observationDate(handoff),
    作物阶段: `手机点位：${site}`,
    长势评分: '待补采',
    现场照片: coordinates,
    登记编号: deskReviewRegistrationNo(handoff),
    负责人: '手机巡田员',
    生效版本: 'desk-notebook-v2',
    备注说明: [
      `【手机现场观察·复查交接】`,
      `点位：${site}`,
      `观察笔记：${note}`,
      `坐标：${coordinates}`,
      timeText ? `观察时间：${timeText}` : '',
      `来源记录：${handoff.observationId}`,
    ]
      .filter(Boolean)
      .join('\n'),
    source: DESK_SOURCE,
    deskObservationId: handoff.observationId,
    deskHandoffId: handoff.id,
    deskSite: site,
    deskNote: note,
    deskCoordinates: coordinates,
    deskPointJson: handoff.point ? JSON.stringify(handoff.point) : '',
    deskAttempts: Number(handoff.attempts ?? 1),
  }
}

export function parseDeskPoint(row: EntryRow): DeskPoint | null {
  const raw = row.deskPointJson
  if (typeof raw !== 'string' || !raw) return null
  try {
    const point = JSON.parse(raw) as DeskPoint
    if (typeof point?.lat === 'number' && typeof point?.lon === 'number') return point
    return null
  } catch {
    return null
  }
}

export function isDeskReviewRow(row: EntryRow): boolean {
  return String(row?.source ?? '') === DESK_SOURCE && Boolean(row.deskObservationId)
}

/**
 * 对账：把发件箱中尚未进入 inspection 的手机观察追加为巡检记录。
 * 幂等键为 deskObservationId（同时兼容登记编号）。返回新追加的行。
 */
export function reconcileDeskReviews(): { added: EntryRow[]; total: number } {
  const meta = moduleMeta(INSPECTION_KEY)
  void meta // 确保模块元数据已登记（字段契约来源）
  const rows = listRows(INSPECTION_KEY)
  const handoffs = readDeskReviews()

  const knownObservationIds = new Set(
    rows.map((row) => String(row.deskObservationId ?? '')).filter(Boolean),
  )
  const knownRegistrationNos = new Set(rows.map((row) => String(row['登记编号'] ?? '')))

  let nextId = Math.max(0, ...rows.map((row) => Number(row.id) || 0))
  const added: EntryRow[] = []

  for (const handoff of handoffs) {
    if (!handoff || !handoff.observationId || !handoff.site && !handoff.note) continue
    if (knownObservationIds.has(String(handoff.observationId))) continue
    const registrationNo = deskReviewRegistrationNo(handoff)
    if (knownRegistrationNos.has(registrationNo)) {
      // 登记编号已存在但缺少来源标记时，补上来源标记而不是重复追加。
      const existing = rows.find((row) => String(row['登记编号']) === registrationNo)
      if (existing && !existing.deskObservationId) {
        existing.source = DESK_SOURCE
        existing.deskObservationId = handoff.observationId
        existing.deskHandoffId = handoff.id
        existing.deskSite = handoff.site
        existing.deskNote = handoff.note
        existing.deskCoordinates = formatDeskCoordinates(handoff.point)
        existing.deskPointJson = handoff.point ? JSON.stringify(handoff.point) : ''
      }
      continue
    }
    nextId += 1
    const row = deskReviewToInspectionRow(handoff, nextId)
    rows.push(row)
    knownObservationIds.add(String(handoff.observationId))
    knownRegistrationNos.add(registrationNo)
    added.push(row)
  }

  if (added.length > 0 || rows.some((row) => row.source === DESK_SOURCE)) {
    saveRows(INSPECTION_KEY, rows)
  }
  return { added, total: rows.length }
}

/** 按 URL 参数 / 观察 id / 行 id 找到手机复查行，供弹窗自动打开。 */
export function findDeskReviewRow(rows: EntryRow[], query: string | null | undefined): EntryRow | null {
  if (!query) return null
  const q = String(query)
  return (
    rows.find((row) => String(row.deskObservationId ?? '') === q) ??
    rows.find((row) => String(row.deskHandoffId ?? '') === q) ??
    rows.find((row) => String(row.id) === q) ??
    null
  )
}
