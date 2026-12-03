<template>
  <section class="page" :data-module="meta.key">
    <header class="page-head">
      <div>
        <h2>{{ meta.name }}</h2>
        <p class="page-desc">{{ meta.desc }}</p>
      </div>
      <div class="page-actions">
        <button class="btn primary" data-testid="open-create" type="button" @click="openCreate">
          登记{{ meta.entity }}
        </button>
        <button class="btn" data-testid="export" type="button" @click="exportRows">
          导出{{ meta.name }}清单
        </button>
      </div>
    </header>

    <div v-if="deskReviewCount > 0" class="desk-review-banner" data-testid="desk-review-banner">
      手机现场观察复查：已接收 {{ deskReviewCount }} 笔来自 /desk 本机日志的观察，
      可在对应行点「查看原笔记与坐标」，依据有效记录办理补采。
    </div>

    <div class="stat-row">
      <article v-for="item in stats" :key="item.label" class="stat-card">
        <span class="stat-label">{{ item.label }}</span>
        <strong class="stat-value">{{ item.value }}</strong>
      </article>
    </div>

    <p class="status-legend">
      <span v-for="item in statusSummary" :key="item.status" class="legend-item">
        {{ item.status }}：{{ item.count }}
      </span>
    </p>

    <form class="filter-bar" @submit.prevent="reload">
      <label v-for="field in filterFields" :key="field" class="filter-item">
        <span>{{ field }}</span>
        <input v-model="filters[field]" :data-testid="`filter-${field}`" :placeholder="`按${field}检索`" />
      </label>
      <button class="btn" data-testid="query" type="submit">查询</button>
      <button class="btn ghost" data-testid="reset" type="button" @click="resetFilters">重置条件</button>
    </form>

    <div class="table-scroll"><table class="data-table">
      <thead>
        <tr>
          <th v-for="column in meta.fields" :key="column">{{ column }}</th>
          <th>当前状态</th>
          <th>可执行动作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="String(row.id)" :data-testid="`row-${row.id}`" :data-status="String(row.status)" :data-desk-review="isDeskReviewRow(row) ? 'true' : 'false'">
          <td v-for="column in meta.fields" :key="column">{{ row[column] ?? '—' }}</td>
          <td>{{ row.status }}</td>
          <td class="row-actions">
            <button
              v-if="isDeskReviewRow(row)"
              class="link desk-detail-link"
              type="button"
              :data-testid="`desk-detail-${row.id}`"
              @click="openDeskDetail(row)"
            >
              查看原笔记与坐标
            </button>
            <button
              v-for="action in meta.actions"
              :key="action"
              class="link"
              type="button"
              :data-testid="`action-${row.id}-${action}`"
              @click="runAction(action, row)"
            >
              {{ action }}
            </button>
          </td>
        </tr>
        <tr v-if="!rows.length">
          <td :colspan="meta.fields.length + 2" class="empty-state">
            暂无{{ meta.name }}数据，可先登记{{ meta.entity }}
          </td>
        </tr>
      </tbody>
    </table></div>

    <div v-if="showCreate" class="modal-backdrop" data-testid="create-modal">
      <form class="modal" @submit.prevent="submitCreate">
        <h3>{{ createTitle }}</h3>
        <label v-for="field in meta.fields" :key="field" class="create-field">
          <span>{{ field }}</span>
          <input v-model="createValues[field]" :data-testid="`create-${field}`" :required="meta.fields.slice(0, 3).includes(field)" />
        </label>
        <div class="page-actions">
          <button class="btn" type="button" @click="showCreate = false">取消</button>
          <button class="btn primary" data-testid="submit-create" type="submit" :disabled="creating">
            {{ creating ? '提交中…' : '确认登记' }}
          </button>
        </div>
      </form>
    </div>

    <div v-if="deskDetail" class="modal-backdrop" data-testid="desk-detail-modal" @click.self="closeDeskDetail">
      <section class="modal desk-detail-modal" role="dialog" aria-modal="true" aria-label="手机现场观察原笔记与坐标">
        <h3>手机现场观察 · 原笔记与坐标</h3>
        <dl class="desk-detail-list">
          <div><dt>点位名称</dt><dd data-testid="desk-detail-site">{{ String(deskDetail.deskSite ?? '—') }}</dd></div>
          <div><dt>观察笔记</dt><dd class="pre-wrap" data-testid="desk-detail-note">{{ String(deskDetail.deskNote ?? '—') }}</dd></div>
          <div><dt>坐标</dt><dd data-testid="desk-detail-coordinates">{{ String(deskDetail.deskCoordinates ?? '尚未定位') }}</dd></div>
          <div><dt>登记编号</dt><dd>{{ String(deskDetail['登记编号'] ?? '—') }}</dd></div>
          <div><dt>观察时间</dt><dd>{{ String(deskDetail['巡检日期'] ?? '—') }}</dd></div>
        </dl>
        <p class="desk-detail-tip">这笔记录来自手机 /desk 本机日志的有效已保存观察；同一笔重试发送只对应这一条复查。</p>
        <div class="page-actions">
          <a class="btn" data-testid="desk-open-log" href="/desk/" target="_blank" rel="noopener">打开手机本机日志</a>
          <button class="btn" type="button" data-testid="desk-supplement" @click="startSupplementFromDetail">依据此观察办理补采</button>
          <button class="btn primary" type="button" data-testid="desk-detail-close" @click="closeDeskDetail">关闭</button>
        </div>
      </section>
    </div>

    <footer class="page-foot">
      <span>共 {{ total }} 条{{ meta.name }}记录</span>
      <span v-if="errorMessage" class="error-text">{{ errorMessage }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'

import {
  createEntry,
  downloadEntries,
  listEntries,
  moduleMeta,
  runAction as applyAction,
} from '@/api/local-service'
import type { EntryRow } from '@/data/types'
import {
  DESK_REVIEWS_KEY,
  findDeskReviewRow,
  isDeskReviewRow,
  reconcileDeskReviews,
} from '@/services/desk-reviews'

const props = defineProps<{ moduleKey: string }>()
const route = useRoute()
const meta = moduleMeta(props.moduleKey)
const rows = ref<EntryRow[]>([])
const total = ref(0)
const errorMessage = ref('')
const filters = ref<Record<string, string>>({})
const filterFields = meta.fields.slice(0, 3)
const showCreate = ref(false)
const creating = ref(false)
const createValues = ref<Record<string, string>>({})
const createTitle = ref(`登记${meta.entity}`)
const deskDetail = ref<EntryRow | null>(null)
const deskReviewCount = ref(0)
const stats = computed(() => [
  { label: meta.metrics[0], value: total.value },
  { label: meta.metrics[1], value: rows.value.filter((row) => row.status === meta.statuses[1]).length },
  {
    label: meta.metrics[2],
    value: rows.value.filter((row) => row.status === (meta.statuses.includes('已确认') ? '已确认' : meta.statuses[meta.statuses.length - 1])).length,
  },
])
const statusSummary = computed(() =>
  meta.statuses.map((status) => ({
    status,
    count: rows.value.filter((row) => String(row.status) === status).length,
  })),
)

function resetFilters() {
  filters.value = {}
  void reload()
}

async function exportRows() {
  errorMessage.value = ''
  try {
    await downloadEntries(meta.key, filters.value)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

function emptyCreateValues(): Record<string, string> {
  return Object.fromEntries(meta.fields.map((field) => [field, '']))
}

function openCreate() {
  createValues.value = emptyCreateValues()
  createTitle.value = `登记${meta.entity}`
  errorMessage.value = ''
  showCreate.value = true
}

function openDeskDetail(row: EntryRow) {
  deskDetail.value = row
}

function closeDeskDetail() {
  deskDetail.value = null
}

/** 依据手机观察预填补采登记：日期、点位阶段、坐标照片与备注引用。 */
function startSupplementFromDetail() {
  const source = deskDetail.value
  if (!source) return
  const values = emptyCreateValues()
  const today = new Date().toISOString().slice(0, 10)
  values['巡检日期'] = today
  values['作物阶段'] = `补采·${String(source.deskSite ?? '')}`
  values['长势评分'] = ''
  values['现场照片'] = String(source.deskCoordinates ?? '')
  values['登记编号'] = `SUPP-${String(source.deskObservationId ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(-8).toUpperCase()}`
  values['负责人'] = String(source['负责人'] ?? '手机巡田员')
  values['生效版本'] = 'v1.0'
  values['备注说明'] = `依据手机观察 ${String(source.deskObservationId ?? '')} 补采；原笔记：${String(source.deskNote ?? '')}`
  createValues.value = values
  createTitle.value = '依据手机观察办理补采'
  deskDetail.value = null
  showCreate.value = true
}

async function submitCreate() {
  creating.value = true
  errorMessage.value = ''
  try {
    const result = await createEntry(meta.key, createValues.value)
    if (!result.ok) throw new Error(result.message)
    showCreate.value = false
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '登记失败'
  } finally {
    creating.value = false
  }
}

async function runAction(action: string, row: EntryRow) {
  errorMessage.value = ''
  try {
    const result = await applyAction(meta.key, Number(row.id), action)
    if (!result.ok) throw new Error(result.message)
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '操作失败'
  }
}

let requestNumber = 0
async function reload() {
  const current = ++requestNumber
  errorMessage.value = ''
  try {
    const payload = await listEntries(meta.key, filters.value)
    if (current !== requestNumber) return
    rows.value = payload.items
    total.value = payload.total
    deskReviewCount.value = payload.items.filter((row) => isDeskReviewRow(row)).length
    const queryTarget = findDeskReviewRow(payload.items, route.query.deskReview as string | undefined)
    if (queryTarget) deskDetail.value = queryTarget
  } catch (error) {
    if (current === requestNumber) errorMessage.value = error instanceof Error ? error.message : '业务列表读取失败'
  }
}

/** 手机端在另一标签页发送复查时，发件箱变化会触发对账与刷新。 */
function onStorageChange(event: StorageEvent) {
  if (event.key === DESK_REVIEWS_KEY && meta.key === 'inspection') {
    reconcileDeskReviews()
    void reload()
  }
}

onMounted(async () => {
  if (meta.key === 'inspection') {
    try {
      reconcileDeskReviews()
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : '手机复查记录对账失败'
    }
    window.addEventListener('storage', onStorageChange)
  }
  await reload()
})

onBeforeUnmount(() => {
  window.removeEventListener('storage', onStorageChange)
})
</script>

<style scoped>
.desk-review-banner {
  margin: 12px 0;
  padding: 10px 14px;
  border: 1px solid #9fc7bb;
  background: #e9f4f0;
  color: #166554;
  border-radius: 10px;
  font-weight: 600;
}
.desk-detail-link {
  font-weight: 700;
  white-space: nowrap;
}
.desk-detail-modal {
  max-width: 560px;
}
.desk-detail-list {
  margin: 0;
  display: grid;
  gap: 10px;
}
.desk-detail-list > div {
  display: grid;
  grid-template-columns: 96px 1fr;
  gap: 8px;
  border-bottom: 1px solid var(--border-color, #e2e8f0);
  padding-bottom: 8px;
}
.desk-detail-list dt {
  font-weight: 700;
  color: #4d6367;
}
.desk-detail-list dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.pre-wrap {
  white-space: pre-wrap;
}
.desk-detail-tip {
  color: #4d6367;
  font-size: 0.92rem;
}
</style>
