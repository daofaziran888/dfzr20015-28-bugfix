/**
 * 手机 /desk 双开覆盖与重复提交幂等的核心不变量测试。
 * 直接驱动 public/desk 下的纯 ES 模块（与页面同源代码），
 * IndexedDB 用 fake-indexeddb，localStorage 由 happy-dom 提供。
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  DRAFT_BOX_KEY,
  LEGACY_DRAFT_KEY,
  REVIEW_OUTBOX_KEY,
  canonicalContentKey,
  commitObservation,
  listObservations,
  openNotebookDB,
  resetNotebookDBConnection,
} from '../../public/desk/notebook-store.js'
import {
  archiveForkSide,
  migrateLegacyDraft,
  newDraft,
  selectInitialDraft,
  upsertDraft,
} from '../../public/desk/drafts.js'
import { handoffObservation, listReviewHandoffs } from '../../public/desk/reviews.js'

beforeEach(async () => {
  window.localStorage.clear()
  await resetNotebookDBConnection()
  await new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase('field-notebook-v1')
    req.onsuccess = () => resolve(null)
    req.onerror = () => reject(req.error)
    req.onblocked = () => resolve(null)
  })
})

describe('canonicalContentKey', () => {
  it('东垄与西垄内容指纹不同', () => {
    const east = canonicalContentKey({ site: '东垄', note: '东笔记', point: null })
    const west = canonicalContentKey({ site: '西垄', note: '西笔记', point: null })
    expect(east).not.toBe(west)
  })

  it('同一笔保存（含空白差异与坐标浮点抖动）指纹相同', () => {
    const a = canonicalContentKey({
      site: '  东垄 ',
      note: '东垄笔记',
      point: { lat: 30.28412341, lon: 120.15234512, accuracy: 12.2 },
    })
    const b = canonicalContentKey({
      site: '东垄',
      note: '东垄笔记',
      point: { lat: 30.28412311, lon: 120.15234549, accuracy: 12.4 },
    })
    expect(a).toBe(b)
  });
})

describe('commitObservation 双开不覆盖', () => {
  it('同一草稿谱系分别保存东垄、西垄 => 两笔独立记录', async () => {
    const east = await commitObservation({
      site: '东垄',
      note: '东垄水稻正常，坐标东点。',
      point: { lat: 30.28, lon: 120.15, accuracy: 10 },
      draftId: 'draft-origin',
    })
    expect(east.duplicated).toBe(false)
    const west = await commitObservation({
      site: '西垄',
      note: '西垄低洼偏湿，坐标西点。',
      point: { lat: 30.29, lon: 120.14, accuracy: 12 },
      draftId: 'draft-origin',
      forkOf: east.record.id,
    })
    expect(west.duplicated).toBe(false)
    expect(west.record.id).not.toBe(east.record.id)

    const rows = await listObservations()
    expect(rows).toHaveLength(2)
    const sites = rows.map((row) => row.site).sort()
    expect(sites).toEqual(['东垄', '西垄'])
    // 两笔的笔记与坐标都完整保留
    const eastRow = rows.find((row) => row.site === '东垄')
    const westRow = rows.find((row) => row.site === '西垄')
    expect(eastRow.note).toContain('东点')
    expect(eastRow.point.lon).toBeCloseTo(120.15, 5)
    expect(westRow.note).toContain('西点')
    expect(westRow.point.lat).toBeCloseTo(30.29, 5)
    expect(westRow.forkOf).toBe(east.record.id)
  })

  it('同一笔保存在回执未出现时重新提交 => 只有一条记录', async () => {
    const payload = {
      site: '东垄',
      note: '同一份原现场笔记，第一次提交尚未显示结果。',
      point: { lat: 30.2841, lon: 120.1523, accuracy: 12 },
      draftId: 'draft-retry',
    }
    const first = await commitObservation(payload)
    const second = await commitObservation(payload)
    const third = await commitObservation({ ...payload, site: '东垄' })
    expect(first.duplicated).toBe(false)
    expect(second.duplicated).toBe(true)
    expect(third.duplicated).toBe(true)
    expect(second.record.id).toBe(first.record.id)
    expect(third.record.id).toBe(first.record.id)

    const rows = await listObservations()
    expect(rows).toHaveLength(1)
    expect(rows[0].site).toBe('东垄')
  })

  it('缺少点位或笔记时拒绝保存', async () => {
    await expect(commitObservation({ site: '', note: 'x' })).rejects.toThrow('请填写点位和笔记')
    await expect(commitObservation({ site: '东垄', note: '' })).rejects.toThrow('请填写点位和笔记')
  })

  it('两个标签页并发提交同一笔内容（都未先查到）也只落一条', async () => {
    const payload = {
      site: '东垄',
      note: '并发同一笔原笔记',
      point: { lat: 30.28, lon: 120.15, accuracy: 10 },
      draftId: 'draft-race',
    }
    const [a, b] = await Promise.all([commitObservation(payload), commitObservation(payload)])
    const ids = new Set([a.record.id, b.record.id])
    // 至多一个新建，另一个命中唯一索引后回读既有记录；两条返回指向同一记录。
    expect(ids.size).toBe(1)
    const rows = await listObservations()
    expect(rows).toHaveLength(1)
  })

  it('数据库升级后存在 dedupeKey 唯一索引', async () => {
    const db = await openNotebookDB()
    const store = db.objectStoreNames.contains('observations')
    expect(store).toBe(true)
    const tx = db.transaction('observations', 'readonly')
    const indexNames = Array.from(tx.objectStore('observations').indexNames)
    expect(indexNames).toContain('dedupeKey')
    expect(indexNames).toContain('draftId')
    tx.abort()
  })
})

describe('草稿恢复箱', () => {
  it('旧单草稿键迁移后可被两个恢复入口读到，且输入持续落盘', () => {
    window.localStorage.setItem(
      LEGACY_DRAFT_KEY,
      JSON.stringify({
        id: 'draft-original',
        site: '原草稿点位',
        note: '原来的现场笔记与坐标',
        point: { lat: 31.1, lon: 121.2, accuracy: 20 },
      }),
    )
    const box = migrateLegacyDraft()
    expect(box.drafts.some((d) => d.id === 'draft-original')).toBe(true)

    const { draft } = selectInitialDraft()
    expect(draft.id).toBe('draft-original')
    expect(draft.note).toBe('原来的现场笔记与坐标')
    expect(draft.point.lat).toBe(31.1)

    // 标签页 B 改成西垄并持续保存
    const west = upsertDraft({ ...draft, site: '西垄', note: '西垄续填内容' })
    expect(west.site).toBe('西垄')
    const rawBox = JSON.parse(window.localStorage.getItem(DRAFT_BOX_KEY))
    expect(rawBox.drafts.find((d) => d.id === 'draft-original').note).toBe('西垄续填内容')
    // 旧键镜像仍可用
    expect(JSON.parse(window.localStorage.getItem(LEGACY_DRAFT_KEY)).site).toBe('西垄')
  })

  it('saving 草稿优先于空白活动草稿被重新打开', () => {
    const saving = newDraft({
      id: 'draft-saving',
      site: '东垄',
      note: '回执未出现的那一笔',
      state: 'saving',
    })
    upsertDraft(saving)
    const blank = newDraft({ id: 'draft-blank' })
    upsertDraft(blank)
    window.localStorage.setItem('field-notebook:active-draft', 'draft-blank')

    const { draft } = selectInitialDraft()
    expect(draft.id).toBe('draft-saving')
  })

  it('冲突分叉侧归档保留先保存一侧的笔记与坐标', () => {
    const eastRecord = {
      id: 'obs-east-side',
      site: '东垄',
      note: '东垄侧笔记',
      point: { lat: 30.28, lon: 120.15, accuracy: 10 },
      dedupeKey: 'k-east',
    }
    const archive = archiveForkSide(eastRecord)
    expect(archive.sourceRecordId).toBe('obs-east-side')
    const box = JSON.parse(window.localStorage.getItem(DRAFT_BOX_KEY))
    expect(box.archives).toHaveLength(1)
    expect(box.archives[0].note).toBe('东垄侧笔记')
    // 幂等
    archiveForkSide(eastRecord)
    expect(JSON.parse(window.localStorage.getItem(DRAFT_BOX_KEY)).archives).toHaveLength(1)
  })
})

describe('复查交接发件箱幂等', () => {
  it('同一东垄记录多次交接只产生一笔 handoff', () => {
    const record = { id: 'obs-east-review', site: '东垄', note: '东垄笔记', point: null, dedupeKey: 'k' }
    const first = handoffObservation(record)
    const second = handoffObservation(record)
    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.handoff.attempts).toBe(2)
    const items = listReviewHandoffs()
    expect(items).toHaveLength(1)
    expect(items[0].observationId).toBe('obs-east-review')

    const west = handoffObservation({ ...record, id: 'obs-west-review', site: '西垄' })
    expect(west.created).toBe(true)
    expect(listReviewHandoffs()).toHaveLength(2)
    expect(window.localStorage.getItem(REVIEW_OUTBOX_KEY)).toContain('obs-east-review')
  })

  it('未保存的草稿对象不能发起交接（函数只接受记录形态由 UI 保证来源）', () => {
    expect(() => handoffObservation(null)).toThrow('只有已保存的现场观察')
  })
})
