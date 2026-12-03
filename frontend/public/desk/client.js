export const $ = (id) => document.getElementById(id);

export function notify(message, error = false) {
  const status = $("status");
  if (!status) return;
  status.textContent = message;
  status.classList.toggle("error", error);
}

export async function api(path, data) {
  const response = await fetch(
    path,
    data === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        },
  );
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(
      typeof body.detail === "string"
        ? body.detail
        : `请求失败（${response.status}）`,
    );
  }
  return response.json();
}

/**
 * 统一的动作包装：阻止默认提交、防重复进入、把异常送到状态条。
 * busy 状态挂在元素上，同一按钮在异步完成前的重复点击会被忽略。
 */
export function action(element, event, fn) {
  if (!element) return;
  let busy = false;
  element.addEventListener(event, async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    element.setAttribute("aria-busy", "true");
    try {
      await fn(e);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true);
    } finally {
      busy = false;
      element.removeAttribute("aria-busy");
    }
  });
}

/**
 * 事件委托：容器内带 data-action 的按钮被点击时，按 action 名分发。
 * 动态重渲染列表后无需重新绑定；每个按钮自身有 in-flight 防重。
 */
export function delegate(container, eventName, selector, handlers) {
  container.addEventListener(eventName, async (event) => {
    const target = event.target.closest(selector);
    if (!target || !container.contains(target)) return;
    const name = target.dataset.action;
    const handler = handlers[name];
    if (!handler) return;
    event.preventDefault();
    if (target.disabled || target.dataset.busy === "1") return;
    target.dataset.busy = "1";
    target.setAttribute("aria-busy", "true");
    try {
      await handler(target, event);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true);
    } finally {
      delete target.dataset.busy;
      target.removeAttribute("aria-busy");
    }
  });
}

export function list(items, render, empty) {
  const container = $("items");
  const nodes = items.map((item) => {
    const article = document.createElement("article");
    render(article, item);
    return article;
  });
  container.replaceChildren(...(nodes.length ? nodes : [empty]));
}

/** 通用列表渲染（草稿箱使用独立容器）。 */
export function renderList(container, items, render, emptyText) {
  const nodes = items.map((item) => {
    const node = document.createElement("div");
    render(node, item);
    return node;
  });
  if (!nodes.length) {
    const empty = document.createElement("p");
    empty.className = "empty-hint";
    empty.textContent = emptyText;
    container.replaceChildren(empty);
  } else {
    container.replaceChildren(...nodes);
  }
}
