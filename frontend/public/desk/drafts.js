/**
 * 草稿恢复箱。
 *
 * 旧版只有一个 localStorage 键 field-notebook-draft，且把草稿 id 直接当作
 * IndexedDB 记录主键——两个标签页恢复同一份原草稿后分别改填东垄/西垄，
 * 后保存的一笔会用同一个主键覆盖先保存的一笔。
 *
 * 新版：
 * - 每份草稿是箱内一条独立文档（DraftDoc），连续输入即落盘，未保存的笔记与
 *   坐标在刷新/重开/双开后都能「继续填写」；
 * - 旧的单草稿键在首次加载时迁移进箱子，同时仍镜像当前草稿，兼容旧读法；
 * - 表单当前草稿由 ACTIVE_DRAFT_KEY 指针 + 状态规则选择，回执未出现的
 *   saving 草稿优先自动恢复，保证「重新打开提交同一笔」可幂等命中。
 */

import {
  ACTIVE_DRAFT_KEY,
  DRAFT_BOX_KEY,
  LEGACY_DRAFT_KEY,
  createId,
  canonicalContentKey,
} from "./notebook-store.js";

export const DRAFT_STATE = {
  EDITING: "editing", // 尚未提交的现场笔记
  SAVING: "saving", // 已发起保存、成功回执可能尚未出现
  SAVED: "saved", // 已对应一笔有效观察记录（仍可重新打开/恢复）
};

function readRaw(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeRaw(key, value) {
  window.localStorage.setItem(key, value);
}

export function newDraft(partial = {}) {
  const now = new Date().toISOString();
  return {
    id: createId("draft"),
    site: "",
    note: "",
    point: null,
    state: DRAFT_STATE.EDITING,
    intentKey: null,
    recordId: null,
    forkOfDraftId: null,
    origin: "new",
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
}

export function loadDraftBox() {
  const raw = readRaw(DRAFT_BOX_KEY);
  if (!raw) return { version: 1, drafts: [], archives: [] };
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return { version: 1, drafts: parsed, archives: [] };
    }
    if (parsed && Array.isArray(parsed.drafts)) {
      return {
        version: 1,
        drafts: parsed.drafts,
        archives: Array.isArray(parsed.archives) ? parsed.archives : [],
      };
    }
    return { version: 1, drafts: [], archives: [] };
  } catch {
    return { version: 1, drafts: [], archives: [] };
  }
}

export function persistDraftBox(box) {
  writeRaw(
    DRAFT_BOX_KEY,
    JSON.stringify({
      version: 1,
      drafts: box.drafts,
      archives: box.archives || [],
    }),
  );
}

/**
 * 冲突分叉侧归档：同一草稿谱系被改成另一个点位并保存时，把先保存那一侧的
 * 笔记与坐标快照留进恢复箱，确保冲突后两侧内容都能重新打开，而不是只弹提示。
 * 按 sourceRecordId 幂等。
 */
export function archiveForkSide(record) {
  if (!record?.id) return null;
  const box = loadDraftBox();
  box.archives = box.archives || [];
  const existing = box.archives.find((item) => item.sourceRecordId === record.id);
  const snapshot = {
    id: createId("archive"),
    sourceRecordId: record.id,
    site: record.site,
    note: record.note,
    point: record.point ?? null,
    dedupeKey: record.dedupeKey || null,
    archivedAt: new Date().toISOString(),
  };
  if (existing) Object.assign(existing, snapshot);
  else box.archives.push(snapshot);
  persistDraftBox(box);
  return snapshot;
}

export function listArchives() {
  return loadDraftBox().archives || [];
}

/**
 * 把旧版单草稿迁移进恢复箱。幂等：按草稿 id 去重，已存在则保留箱内较新内容。
 * 返回迁移后的箱子。
 */
export function migrateLegacyDraft(box = loadDraftBox()) {
  const legacyRaw = readRaw(LEGACY_DRAFT_KEY);
  if (!legacyRaw) return box;
  let legacy;
  try {
    legacy = JSON.parse(legacyRaw);
  } catch {
    return box;
  }
  if (!legacy || typeof legacy !== "object") return box;

  const id = typeof legacy.id === "string" && legacy.id ? legacy.id : createId("draft");
  const existing = box.drafts.find((item) => item.id === id);
  const now = new Date().toISOString();
  const migrated = newDraft({
    id,
    site: String(legacy.site ?? ""),
    note: String(legacy.note ?? ""),
    point: legacy.point && typeof legacy.point === "object" ? legacy.point : null,
    state: DRAFT_STATE.EDITING,
    origin: "legacy",
    createdAt: now,
    updatedAt: now,
  });

  if (!existing) {
    box.drafts.push(migrated);
    persistDraftBox(box);
  } else if (!existing.site && !existing.note && (migrated.site || migrated.note)) {
    // 箱内是空壳而旧键里有恢复内容时，用旧内容补齐。
    existing.site = migrated.site;
    existing.note = migrated.note;
    existing.point = migrated.point;
    existing.updatedAt = now;
    persistDraftBox(box);
  }
  return box;
}

export function upsertDraft(doc) {
  const box = loadDraftBox();
  const index = box.drafts.findIndex((item) => item.id === doc.id);
  const next = { ...doc, updatedAt: new Date().toISOString() };
  if (index >= 0) box.drafts[index] = next;
  else box.drafts.push(next);
  persistDraftBox(box);
  mirrorLegacy(next);
  return next;
}

export function getDraft(id) {
  if (!id) return null;
  return loadDraftBox().drafts.find((item) => item.id === id) ?? null;
}

export function removeDraft(id) {
  const box = loadDraftBox();
  box.drafts = box.drafts.filter((item) => item.id !== id);
  persistDraftBox(box);
  if (readRaw(ACTIVE_DRAFT_KEY) === id) {
    writeRaw(ACTIVE_DRAFT_KEY, "");
  }
}

/** 旧读法（以及旧测试/旧脚本）仍从这个键恢复当前草稿。 */
export function mirrorLegacy(doc) {
  try {
    writeRaw(
      LEGACY_DRAFT_KEY,
      JSON.stringify({
        id: doc.id,
        site: doc.site || "",
        note: doc.note || "",
        point: doc.point ?? null,
      }),
    );
  } catch {
    /* 镜像失败不影响主流程 */
  }
}

export function setActiveDraftId(id) {
  try {
    writeRaw(ACTIVE_DRAFT_KEY, id || "");
  } catch {
    /* ignore */
  }
}

export function getActiveDraftId() {
  return readRaw(ACTIVE_DRAFT_KEY) || "";
}

function hasContent(doc) {
  return Boolean(
    (doc.site && doc.site.trim()) ||
      (doc.note && doc.note.trim()) ||
      doc.point,
  );
}

function byUpdatedDesc(a, b) {
  return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
}

/**
 * 页面打开时选择要载入表单的草稿：
 * 1. URL ?draft=id 指定（从恢复列表点「继续填写」）；
 * 2. 回执未出现的 saving 草稿（重开后重新提交同一笔）；
 * 3. 活动指针指向且仍有内容的草稿；
 * 4. 最近编辑过的有内容草稿；
 * 5. 最近一条草稿或新建空白草稿。
 */
export function selectInitialDraft({ requestedId = null } = {}) {
  const box = migrateLegacyDraft();
  const drafts = [...box.drafts].sort(byUpdatedDesc);

  if (requestedId) {
    const requested = drafts.find((item) => item.id === requestedId);
    if (requested) return { draft: requested, box };
  }

  const saving = drafts.find((item) => item.state === DRAFT_STATE.SAVING);
  if (saving) return { draft: saving, box };

  const activeId = getActiveDraftId();
  const active = activeId ? drafts.find((item) => item.id === activeId) : null;
  if (active && hasContent(active)) return { draft: active, box };

  const edited = drafts.find((item) => item.state === DRAFT_STATE.EDITING && hasContent(item));
  if (edited) return { draft: edited, box };

  const latest = drafts[0];
  if (latest && hasContent(latest)) return { draft: latest, box };

  const fresh = newDraft({ origin: "new" });
  box.drafts.push(fresh);
  persistDraftBox(box);
  return { draft: fresh, box };
}

/** 用表单当前值构造草稿更新，并刷新幂等指纹。 */
export function draftFromForm(draft, { site, note, point }) {
  return {
    ...draft,
    site: site ?? draft.site ?? "",
    note: note ?? draft.note ?? "",
    point: point === undefined ? draft.point : point,
    intentKey: canonicalContentKey({
      site: site ?? draft.site ?? "",
      note: note ?? draft.note ?? "",
      point: point === undefined ? draft.point : point,
    }),
  };
}
