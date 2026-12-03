/**
 * 手机现场观察 · 本机存储层
 *
 * 关键约束（双开/重复提交修复）：
 * 1. 每一笔「已保存观察」都有独立的记录主键 id（obs_*），不再借用草稿 id，
 *    因此同一草稿在两个标签页里分别改成东垄、西垄时，两笔记录互不覆盖。
 * 2. dedupeKey 是「同一份保存内容」的稳定指纹（点位+笔记+坐标），并在
 *    IndexedDB 上建唯一索引。同一笔保存因回执未出现而重新提交（含重开页面后
 *    再提交、跨标签页并发提交）时，只会命中已有记录，不会多存一条。
 * 3. draftId 记录这条观察来自哪一份草稿谱系，用于识别「同一草稿分叉成两个点位」
 *    的冲突并保留两侧。
 */

export const NOTEBOOK_DB_NAME = "field-notebook-v1";
export const NOTEBOOK_DB_VERSION = 2;
export const OBSERVATION_STORE = "observations";

/** 旧版单草稿键（历史版本与外部脚本可能仍在读写，保留为当前草稿镜像）。 */
export const LEGACY_DRAFT_KEY = "field-notebook-draft";
/** 新版多草稿恢复箱：{ version, drafts: DraftDoc[] }。 */
export const DRAFT_BOX_KEY = "field-notebook:drafts-v1";
/** 当前表单正在编辑的草稿 id 指针。 */
export const ACTIVE_DRAFT_KEY = "field-notebook:active-draft";
/** 交给「田间巡检」复查的发件箱（按 observationId 幂等）。 */
export const REVIEW_OUTBOX_KEY = "field-notebook:review-handoffs";
/** Vue 工作台共享的业务数据键（仅在需要时由复查对接层读取）。 */
export const PATROL_ENTRIES_KEY = "field-patrol:entries";

export function createId(prefix = "id") {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}_${random}`;
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

/**
 * 同一份保存内容的幂等指纹。
 * 坐标保留到 6 位小数（约 0.1 米），精度取整，避免恢复后浮点抖动导致误判。
 */
export function canonicalContentKey(input) {
  const point = input?.point ?? null;
  const normalizedPoint = point
    ? [
        round(point.lat, 6),
        round(point.lon, 6),
        Math.round(Number(point.accuracy ?? 0)),
      ]
    : null;
  return JSON.stringify({
    s: String(input?.site ?? "").trim(),
    n: String(input?.note ?? "").trim(),
    p: normalizedPoint,
  });
}

export function formatCoordinates(point) {
  if (!point) return "尚未定位";
  const lat = Number(point.lat).toFixed(5);
  const lon = Number(point.lon).toFixed(5);
  const accuracy = Math.round(Number(point.accuracy ?? 0));
  return `${lat}, ${lon}（±${accuracy} 米）`;
}

export function formatObservationTime(iso) {
  const date = iso ? new Date(iso) : new Date();
  return Number.isNaN(date.getTime()) ? String(iso || "") : date.toLocaleString();
}

let dbPromise = null;

/** 仅供测试/重置：关闭并丢弃缓存连接，下次调用重新打开。 */
export async function resetNotebookDBConnection() {
  const cached = dbPromise;
  dbPromise = null;
  if (cached) {
    try {
      const db = await cached;
      db.close();
    } catch {
      /* 连接尚未建立或已关闭 */
    }
  }
}

export function openNotebookDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(NOTEBOOK_DB_NAME, NOTEBOOK_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      let store;
      if (!db.objectStoreNames.contains(OBSERVATION_STORE)) {
        store = db.createObjectStore(OBSERVATION_STORE, { keyPath: "id" });
      } else {
        store = request.transaction.objectStore(OBSERVATION_STORE);
      }
      if (!store.indexNames.contains("dedupeKey")) {
        // 唯一索引是重复提交的最终防线：并发事务也不能写入同一指纹的两条记录。
        store.createIndex("dedupeKey", "dedupeKey", { unique: true });
      }
      if (!store.indexNames.contains("draftId")) {
        store.createIndex("draftId", "draftId", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("本机存储不可用"));
    request.onblocked = () => reject(new Error("本机存储被其他页面占用，请关闭多余标签页后重试"));
  });
  return dbPromise;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("本机存储操作失败"));
  });
}

export async function listObservations() {
  const db = await openNotebookDB();
  const rows = await requestToPromise(
    db.transaction(OBSERVATION_STORE, "readonly").objectStore(OBSERVATION_STORE).getAll(),
  );
  return (rows || []).sort((a, b) =>
    String(b.created || "").localeCompare(String(a.created || "")),
  );
}

export async function getObservation(id) {
  const db = await openNotebookDB();
  return requestToPromise(
    db.transaction(OBSERVATION_STORE, "readonly").objectStore(OBSERVATION_STORE).get(id),
  );
}

async function findByIndex(indexName, value) {
  const db = await openNotebookDB();
  const store = db.transaction(OBSERVATION_STORE, "readonly").objectStore(OBSERVATION_STORE);
  return requestToPromise(store.index(indexName).get(value));
}

export function findObservationByContentKey(dedupeKey) {
  return findByIndex("dedupeKey", dedupeKey);
}

export async function findObservationsByDraft(draftId) {
  if (!draftId) return [];
  const db = await openNotebookDB();
  const rows = await requestToPromise(
    db
      .transaction(OBSERVATION_STORE, "readonly")
      .objectStore(OBSERVATION_STORE)
      .index("draftId")
      .getAll(draftId),
  );
  return rows || [];
}

function addObservationRow(db, record) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OBSERVATION_STORE, "readwrite");
    const request = tx.objectStore(OBSERVATION_STORE).add(record);
    // 在请求级别拿原始错误：唯一索引冲突时 request.error.name 为 ConstraintError，
    // 上层据此回读既有记录，实现并发下的幂等。
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error || new Error("观察记录写入失败"));
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(tx.error || request.error || new Error("观察记录写入被中止"));
  });
}

/**
 * 幂等保存一笔现场观察。
 *
 * @param {{site:string,note:string,point?:object|null,draftId?:string|null,forkOf?:string|null,created?:string}} input
 * @returns {Promise<{record:object, duplicated:boolean}>}
 *   duplicated=true 表示同内容记录已存在（重试），返回的是既有记录，不会新增。
 */
export async function commitObservation(input) {
  const site = String(input.site ?? "").trim();
  const note = String(input.note ?? "").trim();
  if (!site || !note) {
    throw new Error("请填写点位和笔记");
  }
  const point = input.point ?? null;
  const dedupeKey = canonicalContentKey({ site, note, point });

  const existing = await findObservationByContentKey(dedupeKey);
  if (existing) {
    return { record: existing, duplicated: true };
  }

  const now = new Date().toISOString();
  const record = {
    id: createId("obs"),
    schema: 2,
    site,
    note,
    point,
    dedupeKey,
    draftId: input.draftId ?? null,
    forkOf: input.forkOf ?? null,
    created: input.created || now,
    savedAt: now,
    status: "saved",
    review: input.review ?? null,
  };

  const db = await openNotebookDB();
  try {
    await addObservationRow(db, record);
    return { record, duplicated: false };
  } catch (error) {
    // 并发双开时两个事务可能同时未查到指纹，唯一索引会拦下第二个。
    if (error?.name === "ConstraintError") {
      const winner = await findObservationByContentKey(dedupeKey);
      if (winner) return { record: winner, duplicated: true };
    }
    throw error;
  }
}

/** 局部更新已保存记录（目前用于回写复查交接状态）。 */
export async function updateObservation(id, patch) {
  const db = await openNotebookDB();
  const current = await getObservation(id);
  if (!current) throw new Error("没有找到这笔已保存的观察记录");
  const next = { ...current, ...patch, id: current.id };
  await new Promise((resolve, reject) => {
    const tx = db.transaction(OBSERVATION_STORE, "readwrite");
    tx.objectStore(OBSERVATION_STORE).put(next);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error("记录更新被中止"));
    tx.onerror = () => reject(tx.error || new Error("记录更新失败"));
  });
  return next;
}

/** 导出用：只取已提交的有效记录（草稿不在 IndexedDB，天然不会被导出）。 */
export async function exportObservations() {
  const rows = await listObservations();
  return rows
    .filter((row) => row.status === "saved")
    .map((row) => ({
      id: row.id,
      site: row.site,
      note: row.note,
      point: row.point ?? null,
      created: row.created,
      savedAt: row.savedAt ?? row.created,
      draftId: row.draftId ?? null,
      forkOf: row.forkOf ?? null,
      review: row.review ?? null,
    }));
}
