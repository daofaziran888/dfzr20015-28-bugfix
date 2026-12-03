import { $, action, delegate, notify } from "./client.js";
import {
  LEGACY_DRAFT_KEY,
  DRAFT_BOX_KEY,
  REVIEW_OUTBOX_KEY,
  canonicalContentKey,
  commitObservation,
  exportObservations,
  getObservation,
  listObservations,
  updateObservation,
  findObservationsByDraft,
  formatCoordinates,
  formatObservationTime,
  resetNotebookDBConnection,
} from "./notebook-store.js";
import {
  DRAFT_STATE,
  archiveForkSide,
  draftFromForm,
  getDraft,
  listArchives,
  loadDraftBox,
  newDraft,
  removeDraft,
  selectInitialDraft,
  setActiveDraftId,
  upsertDraft,
} from "./drafts.js";
import { handoffObservation } from "./reviews.js";

const form = $("form");
const siteInput = $("site");
const noteInput = $("note");
const locationLabel = $("location");
const draftHint = $("draft-hint");
const itemsEl = $("items");
const draftItemsEl = $("draft-items");
const logSummary = $("log-summary");

function coordinates(point) {
  return formatCoordinates(point);
}

function fillForm(doc) {
  siteInput.value = doc.site || "";
  noteInput.value = doc.note || "";
  locationLabel.textContent = coordinates(doc.point);
  updateDraftHint(doc);
}

function updateDraftHint(doc) {
  if (!draftHint) return;
  if (doc.state === DRAFT_STATE.SAVING) {
    draftHint.textContent = "这笔保存正在办理；若回执未出现就重开页面，仍会恢复同一笔并幂等提交，不会重复入账。";
  } else if (doc.state === DRAFT_STATE.SAVED) {
    draftHint.textContent = "当前草稿对应一笔已保存观察；原样再次提交不会重复，修改内容后保存会另存为新的一笔。";
  } else if (doc.origin === "legacy") {
    draftHint.textContent = "已恢复原草稿：在不同标签页分别改成东垄、西垄并保存，两笔都会独立保留、互不覆盖。";
  } else {
    draftHint.textContent = "未保存的笔记与坐标会自动留在本机，重开或双开都能续填；只有点「保存到本机」后才进入本机日志与导出。";
  }
}

// 本次页面会话正在编辑的草稿文档。
const requestedDraftId = new URLSearchParams(window.location.search).get("draft");
const initial = selectInitialDraft({ requestedId: requestedDraftId });
let currentDraft = initial.draft;
setActiveDraftId(currentDraft.id);
fillForm(currentDraft);

function persistCurrent(patch = {}) {
  currentDraft = { ...currentDraft, ...patch };
  currentDraft = upsertDraft(currentDraft);
  return currentDraft;
}

function readFormIntoDraft() {
  const next = draftFromForm(currentDraft, {
    site: siteInput.value,
    note: noteInput.value,
    point: currentDraft.point,
  });
  currentDraft = next;
  return currentDraft;
}

// 输入即落盘：双开、刷新、崩溃后都能恢复这一侧的笔记与坐标。
let draftPanelTimer = null;
form.addEventListener("input", () => {
  const doc = readFormIntoDraft();
  // 用户改动了内容：从「已保存/保存中」谱系回到编辑态，提交时按新内容判重。
  if (doc.state !== DRAFT_STATE.EDITING) {
    doc.state = DRAFT_STATE.EDITING;
  }
  persistCurrent();
  updateDraftHint(currentDraft);
  updateLogSummary(logSnapshot);
  // 防抖刷新恢复箱：让未保存草稿即时可见、可续填（重渲染只动草稿面板，不影响表单焦点）。
  clearTimeout(draftPanelTimer);
  draftPanelTimer = setTimeout(() => renderDrafts(), 150);
});
window.addEventListener("pagehide", () => {
  try {
    readFormIntoDraft();
    upsertDraft(currentDraft);
  } catch {
    /* 页面关闭时尽力而为 */
  }
});

function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("此设备无法定位，可以手工填写点位"));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      resolve,
      (err) => {
        const messages = {
          1: "定位权限被拒绝，可手工填写点位与坐标",
          2: "当前位置不可用，请稍后重试或手工填写",
          3: "定位超时，请到空旷处重试或手工填写",
        };
        reject(new Error(messages[err.code] || "定位失败，可手工填写"));
      },
      { timeout: 10000, enableHighAccuracy: true },
    );
  });
}

action($("locate"), "click", async () => {
  const activeDraft = currentDraft;
  const pos = await getPosition();
  if (currentDraft !== activeDraft) return; // 定位期间表单已切换草稿
  currentDraft.point = {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  };
  locationLabel.textContent = coordinates(currentDraft.point);
  persistCurrent();
  notify("定位已加入草稿");
});

function startBlankDraft() {
  const fresh = newDraft({ origin: "new" });
  currentDraft = upsertDraft(fresh);
  setActiveDraftId(fresh.id);
  fillForm(currentDraft);
}

async function refreshLog() {
  const rows = await listObservations();
  renderLog(rows);
  updateLogSummary(rows);
  return rows;
}

function updateLogSummary(rows) {
  if (!logSummary) return;
  const box = loadDraftBox();
  const recoverable = box.drafts.filter(
    (doc) =>
      (doc.site?.trim() || doc.note?.trim() || doc.point) &&
      doc.state !== DRAFT_STATE.SAVED,
  ).length;
  logSummary.textContent =
    `本机日志共 ${rows.length} 笔已保存观察，均可导出、可交田间巡检复查；` +
    `另有 ${recoverable} 笔尚未保存的草稿（不计入导出，也不能被复查领走）。`;
}

function renderLog(rows) {
  const nodes = rows.map((row) => {
    const article = document.createElement("article");
    article.dataset.recordId = row.id;
    article.setAttribute("data-testid", `log-record-${row.id}`);

    const title = document.createElement("strong");
    title.className = "record-site";
    title.textContent = row.site;

    const badge = document.createElement("span");
    badge.className = "badge badge-saved";
    badge.textContent = "已保存 · 可导出";

    const titleRow = document.createElement("div");
    titleRow.className = "record-title-row";
    titleRow.append(title, badge);

    const text = document.createElement("p");
    text.className = "record-note";
    text.textContent = row.note;

    const meta = document.createElement("small");
    meta.className = "record-meta";
    meta.textContent = `${formatObservationTime(row.created)} · ${coordinates(row.point)}`;

    const actions = document.createElement("div");
    actions.className = "controls record-actions";

    const reviewBtn = document.createElement("button");
    reviewBtn.type = "button";
    reviewBtn.className = "secondary";
    reviewBtn.dataset.action = "review";
    reviewBtn.dataset.recordId = row.id;
    reviewBtn.setAttribute("data-testid", `review-button-${row.id}`);
    reviewBtn.textContent = row.review
      ? "重试发送田间巡检复查（不重复）"
      : "交给田间巡检复查";

    const restoreBtn = document.createElement("button");
    restoreBtn.type = "button";
    restoreBtn.className = "secondary";
    restoreBtn.dataset.action = "restore-record";
    restoreBtn.dataset.recordId = row.id;
    restoreBtn.setAttribute("data-testid", `restore-button-${row.id}`);
    restoreBtn.textContent = "恢复笔记与坐标";

    const inspectionLink = document.createElement("a");
    inspectionLink.className = "btn-link";
    inspectionLink.href = `/inspection?deskReview=${encodeURIComponent(row.id)}`;
    inspectionLink.target = "_blank";
    inspectionLink.rel = "noopener";
    inspectionLink.setAttribute("data-testid", `inspection-link-${row.id}`);
    inspectionLink.textContent = "打开田间巡检复查页";

    actions.append(reviewBtn, restoreBtn, inspectionLink);

    article.append(titleRow, text, meta, actions);

    if (row.forkOf) {
      const forkNote = document.createElement("p");
      forkNote.className = "fork-note";
      forkNote.textContent = "本笔与同一草稿的另一处点位分别保存，两份记录均独立保留。";
      article.append(forkNote);
    }
    if (row.review) {
      const reviewState = document.createElement("p");
      reviewState.className = "review-state";
      reviewState.setAttribute("data-testid", `review-state-${row.id}`);
      reviewState.textContent = `已交接田间巡检：${row.review.handoffId || row.review.observationId || ""}（重试 ${Number(row.review.attempts || 1)} 次仍只有一笔复查）`;
      article.append(reviewState);
    }
    return article;
  });

  if (!nodes.length) {
    const empty = document.createElement("p");
    empty.className = "empty-hint";
    empty.textContent = "本机尚无观察记录。填写上方表单并点「保存到本机」后，记录会出现在这里。";
    itemsEl.replaceChildren(empty);
    return;
  }
  itemsEl.replaceChildren(...nodes);
}

function renderDrafts() {
  const box = loadDraftBox();
  const docs = [...box.drafts]
    .filter((doc) => doc.site?.trim() || doc.note?.trim() || doc.point)
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  const archives = listArchives();

  const nodes = [];
  for (const doc of docs) {
    const node = document.createElement("div");
    node.className = "draft-card";
    node.dataset.draftId = doc.id;
    node.setAttribute("data-testid", `draft-card-${doc.id}`);

    const head = document.createElement("div");
    head.className = "draft-head";
    const title = document.createElement("strong");
    title.textContent = doc.site?.trim() || "（未命名点位）";
    const badge = document.createElement("span");
    const stateLabel =
      doc.state === DRAFT_STATE.SAVING
        ? "保存中 · 回执待确认"
        : doc.state === DRAFT_STATE.SAVED
          ? "已保存为日志记录"
          : "未保存草稿";
    badge.className = `badge badge-${doc.state}`;
    badge.textContent = stateLabel;
    head.append(title, badge);

    const note = document.createElement("p");
    note.className = "draft-note";
    note.textContent = doc.note?.trim() || "（还没有观察笔记）";

    const meta = document.createElement("small");
    meta.className = "record-meta";
    meta.textContent = `${formatObservationTime(doc.updatedAt)} · ${coordinates(doc.point)}`;

    const actions = document.createElement("div");
    actions.className = "controls";
    const continueBtn = document.createElement("button");
    continueBtn.type = "button";
    continueBtn.className = "secondary";
    continueBtn.dataset.action = "continue-draft";
    continueBtn.dataset.draftId = doc.id;
    continueBtn.setAttribute("data-testid", `continue-draft-${doc.id}`);
    continueBtn.textContent =
      doc.state === DRAFT_STATE.SAVED ? "重新打开这笔并核对" : "重新打开续填";

    const discardBtn = document.createElement("button");
    discardBtn.type = "button";
    discardBtn.className = "secondary danger";
    discardBtn.dataset.action = "discard-draft";
    discardBtn.dataset.draftId = doc.id;
    discardBtn.setAttribute("data-testid", `discard-draft-${doc.id}`);
    discardBtn.textContent = "删除这份草稿";

    actions.append(continueBtn, discardBtn);
    node.append(head, note, meta, actions);
    nodes.push(node);
  }

  // 冲突分叉侧归档：每一侧的笔记与坐标都可一键恢复到表单。
  for (const archive of archives) {
    const node = document.createElement("div");
    node.className = "draft-card archive-card";
    node.dataset.archiveId = archive.id;
    node.setAttribute("data-testid", `fork-archive-${archive.sourceRecordId}`);

    const head = document.createElement("div");
    head.className = "draft-head";
    const title = document.createElement("strong");
    title.textContent = `冲突保留侧：${archive.site}`;
    const badge = document.createElement("span");
    badge.className = "badge badge-fork";
    badge.textContent = "分叉记录 · 可恢复";
    head.append(title, badge);

    const note = document.createElement("p");
    note.className = "draft-note";
    note.textContent = archive.note;

    const meta = document.createElement("small");
    meta.className = "record-meta";
    meta.textContent = `${formatObservationTime(archive.archivedAt)} · ${coordinates(archive.point)}`;

    const actions = document.createElement("div");
    actions.className = "controls";
    const restoreBtn = document.createElement("button");
    restoreBtn.type = "button";
    restoreBtn.className = "secondary";
    restoreBtn.dataset.action = "restore-record";
    restoreBtn.dataset.recordId = archive.sourceRecordId;
    restoreBtn.setAttribute("data-testid", `archive-restore-${archive.sourceRecordId}`);
    restoreBtn.textContent = "恢复这一侧笔记与坐标";
    actions.append(restoreBtn);

    node.append(head, note, meta, actions);
    nodes.push(node);
  }

  if (!nodes.length) {
    const empty = document.createElement("p");
    empty.className = "empty-hint";
    empty.textContent = "暂无需要恢复的草稿。填写内容会自动保存在本机。";
    draftItemsEl.replaceChildren(empty);
  } else {
    draftItemsEl.replaceChildren(...nodes);
  }
  updateLogSummary(logSnapshot);
}

// 最近一次日志快照，供草稿面板刷新摘要时使用。
let logSnapshot = [];

async function refreshAll() {
  try {
    logSnapshot = await refreshLog();
  } catch (error) {
    notify(error instanceof Error ? error.message : "本机日志读取失败", true);
  }
  renderDrafts();
}

action(form, "submit", async () => {
  const site = siteInput.value;
  const note = noteInput.value;
  if (!site.trim() || !note.trim()) {
    throw new Error("请填写点位和笔记");
  }

  // 1) 先把「本次保存意图」 durable 落盘（saving），回执未出现就重开也能恢复。
  currentDraft.site = site;
  currentDraft.note = note;
  currentDraft.state = DRAFT_STATE.SAVING;
  currentDraft.intentKey = canonicalContentKey({
    site,
    note,
    point: currentDraft.point,
  });
  persistCurrent();
  setActiveDraftId(currentDraft.id);

  // 2) 识别同一草稿谱系下是否已存在另一条（分叉）记录——双开分别填东西垄的场景。
  let forkSide = null;
  try {
    const lineage = await findObservationsByDraft(currentDraft.id);
    const other = lineage.find((row) => row.dedupeKey !== currentDraft.intentKey);
    if (other) forkSide = other;
  } catch {
    // 谱系查询失败不阻断保存，唯一指纹仍保证不覆盖、不重复。
  }
  if (forkSide) {
    // 先保存的那一侧（如东垄）归档进恢复箱，冲突后其笔记与坐标随时可恢复。
    try {
      archiveForkSide(forkSide);
    } catch {
      /* 归档失败不影响主记录，日志本身仍可恢复 */
    }
  }

  // 3) 幂等提交：内容指纹 + 唯一索引，同笔重试只返回既有记录。
  const result = await commitObservation({
    site,
    note,
    point: currentDraft.point,
    draftId: currentDraft.id,
    forkOf: forkSide ? forkSide.id : null,
  });
  const { record, duplicated } = result;

  // 4) 回写草稿状态。
  currentDraft.state = DRAFT_STATE.SAVED;
  currentDraft.recordId = record.id;
  currentDraft.intentKey = record.dedupeKey;
  persistCurrent();

  await refreshAll();
  broadcast({ type: "records-changed", recordId: record.id, duplicated });

  if (duplicated) {
    notify(`「${record.site}」这笔保存此前已入账，本次重新提交未产生重复记录。`);
  } else if (forkSide) {
    notify(
      `已保存「${record.site}」。同一草稿另一处「${forkSide.site}」的现场笔记和坐标已独立保留，并收入「草稿与恢复」，两份记录互不替换。`,
    );
  } else {
    notify(`已保存在这台设备：${record.site}（可导出、可交田间巡检复查）`);
  }

  // 5) 表单切换到一份新的空白草稿；刚保存的内容仍留在草稿恢复箱与日志中。
  startBlankDraft();
});

async function restoreRecordToForm(id) {
  const record = await getObservation(id);
  if (!record) throw new Error("没有找到这笔已保存观察");
  const doc = newDraft({
    id: `draft-restore-${record.id}`,
    site: record.site,
    note: record.note,
    point: record.point ?? null,
    state: DRAFT_STATE.SAVED,
    intentKey: record.dedupeKey,
    recordId: record.id,
    origin: "restore",
  });
  currentDraft = upsertDraft(doc);
  setActiveDraftId(doc.id);
  fillForm(currentDraft);
  form.scrollIntoView({ behavior: "smooth", block: "start" });
  notify(`已恢复「${record.site}」的现场笔记和坐标；原样提交不会重复，修改后保存会另存一笔。`);
  return record;
}

// 日志列表的动态按钮：复查交接 / 恢复到表单。
delegate(itemsEl, "click", "button[data-action]", {
  review: async (button) => {
    const id = button.dataset.recordId;
    const record = await getObservation(id);
    if (!record) throw new Error("没有找到这笔已保存观察");
    const { handoff, created } = handoffObservation(record);
    await updateObservation(id, {
      review: {
        handoffId: handoff.id,
        observationId: record.id,
        attempts: handoff.attempts,
        handedAt: handoff.updatedAt,
      },
    });
    await refreshAll();
    broadcast({ type: "review-changed", observationId: id });
    notify(
      created
        ? `已把「${record.site}」交给田间巡检复查；打开「田间巡检复查页」可查看原笔记和坐标。`
        : `「${record.site}」的复查已发送过（重试第 ${handoff.attempts} 次），只对应一条有效复查记录。`,
    );
  },
  "restore-record": async (button) => {
    await restoreRecordToForm(button.dataset.recordId);
  },
});

// 草稿恢复箱按钮：继续填写 / 删除 / 恢复冲突分叉侧。
delegate(draftItemsEl, "click", "button[data-action]", {
  "continue-draft": async (button) => {
    const id = button.dataset.draftId;
    const doc = getDraft(id);
    if (!doc) throw new Error("这份草稿已不存在");
    currentDraft = doc;
    setActiveDraftId(doc.id);
    fillForm(currentDraft);
    form.scrollIntoView({ behavior: "smooth", block: "start" });
    notify(`已重新打开草稿「${doc.site?.trim() || "未命名点位"}」，可继续填写或提交。`);
  },
  "discard-draft": async (button) => {
    const id = button.dataset.draftId;
    removeDraft(id);
    if (currentDraft.id === id) {
      startBlankDraft();
    }
    renderDrafts();
    notify("已删除这份未保存草稿");
  },
  "restore-record": async (button) => {
    await restoreRecordToForm(button.dataset.recordId);
  },
});

action($("refresh-drafts"), "click", async () => {
  renderDrafts();
  await refreshLog();
  notify("草稿与日志已刷新");
});

action($("export"), "click", async () => {
  const rows = await exportObservations();
  const payload = rows; // 保持导出为记录数组，兼容既有读取方
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "field-notebook.json";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  notify(`导出入口已生成 ${rows.length} 笔可导出记录；未保存草稿不在其中。`);
  broadcast({ type: "exported", count: rows.length });
});

// 跨标签页协同：一个标签保存/交接后，其他标签的日志与草稿自动刷新。
const channel =
  typeof BroadcastChannel !== "undefined"
    ? new BroadcastChannel("field-notebook-dual")
    : null;
function broadcast(message) {
  try {
    channel?.postMessage(message);
  } catch {
    /* ignore */
  }
}
channel?.addEventListener("message", (event) => {
  const type = event.data?.type;
  if (type === "records-changed" || type === "review-changed") {
    void refreshAll();
  }
});
window.addEventListener("storage", (event) => {
  if (event.key === DRAFT_BOX_KEY) renderDrafts();
  if (event.key === REVIEW_OUTBOX_KEY) void refreshLog();
  if (event.key === LEGACY_DRAFT_KEY) {
    // 另一标签镜像了旧键；不抢占当前表单，仅刷新恢复箱。
    renderDrafts();
  }
});
window.addEventListener("focus", () => {
  void refreshAll();
});

// 供自动化校验与外部脚本使用的稳定接口（不依赖 DOM 选择器）。
window.fieldNotebook = Object.freeze({
  version: 2,
  listRecords: listObservations,
  exportRecords: exportObservations,
  exportJSON: async () => JSON.stringify(await exportObservations(), null, 2),
  commitObservation,
  listDrafts: () => loadDraftBox().drafts,
  listHandoffs: () => {
    try {
      return JSON.parse(window.localStorage.getItem(REVIEW_OUTBOX_KEY) || "[]");
    } catch {
      return [];
    }
  },
  async handoffRecord(id) {
    const record = await getObservation(id);
    if (!record) throw new Error(`记录不存在：${id}`);
    return handoffObservation(record);
  },
  async reopenDraft(id) {
    const doc = getDraft(id);
    if (!doc) throw new Error(`草稿不存在：${id}`);
    currentDraft = doc;
    setActiveDraftId(doc.id);
    fillForm(currentDraft);
    return doc;
  },
  async resetAllForTest() {
    window.localStorage.removeItem(DRAFT_BOX_KEY);
    window.localStorage.removeItem(LEGACY_DRAFT_KEY);
    window.localStorage.removeItem(REVIEW_OUTBOX_KEY);
    window.localStorage.removeItem("field-notebook:active-draft");
    await resetNotebookDBConnection();
    await new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase("field-notebook-v1");
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      req.onblocked = () => resolve();
    });
  },
});

void refreshAll().catch((error) => notify(error.message, true));

if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
