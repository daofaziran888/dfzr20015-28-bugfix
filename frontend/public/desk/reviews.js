/**
 * 手机本机日志 → 田间巡检复查 的交接发件箱。
 *
 * 只允许对「已经提交到 IndexedDB 的有效观察记录」发起交接；草稿不经过这里，
 * 因此尚未保存的观察不可能被复查领走。
 *
 * 幂等：以 observationId 为唯一键。同一条东垄观察无论点击多少次「交给田间
 * 巡检复查」、是否重开页面后重试，发件箱里都只有一笔交接；Vue 侧对账时也会
 * 按 deskObservationId 去重，最终只产生一条有效复查记录。
 */

import { REVIEW_OUTBOX_KEY, createId } from "./notebook-store.js";

function readOutbox() {
  try {
    const raw = window.localStorage.getItem(REVIEW_OUTBOX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeOutbox(items) {
  window.localStorage.setItem(REVIEW_OUTBOX_KEY, JSON.stringify(items));
}

export function listReviewHandoffs() {
  return readOutbox();
}

export function getReviewHandoff(observationId) {
  return readOutbox().find((item) => item.observationId === observationId) ?? null;
}

/**
 * 把一笔已保存观察交给田间巡检。
 * @param {object} record IndexedDB 中的观察记录
 * @returns {{handoff:object, created:boolean}}
 */
export function handoffObservation(record) {
  if (!record || !record.id) {
    throw new Error("只有已保存的现场观察才能交给田间巡检复查");
  }
  const items = readOutbox();
  const now = new Date().toISOString();
  const existing = items.find((item) => item.observationId === record.id);
  if (existing) {
    existing.attempts = Number(existing.attempts || 1) + 1;
    existing.updatedAt = now;
    existing.status = existing.status || "pending";
    writeOutbox(items);
    return { handoff: existing, created: false };
  }

  const handoff = {
    id: createId("rvw"),
    observationId: record.id,
    dedupeKey: record.dedupeKey || null,
    site: record.site,
    note: record.note,
    point: record.point ?? null,
    observationCreated: record.created || now,
    status: "pending",
    attempts: 1,
    createdAt: now,
    updatedAt: now,
  };
  items.push(handoff);
  writeOutbox(items);
  return { handoff, created: true };
}
