/** Small DOM helpers of the chat and its log. */

type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = String(value);
    else if (key === "text") el.textContent = String(value);
    else if (key.startsWith("on") && typeof value === "function") {
      el.addEventListener(key.slice(2), value as EventListener);
    } else if (key in el && typeof value !== "string") {
      (el as unknown as Record<string, unknown>)[key] = value;
    } else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children) if (child) el.append(child);
  return el;
}

/** Keeps a scrolling element at its end (see `followEnd`). */
export interface EndFollower {
  /**
   * Back to the end after a change, if the user has not scrolled away from it. A `change` that takes
   * something out runs in here: it moves the position, which is not the user's scrolling.
   */
  follow(change?: () => void): void;
  toEnd(): void;
  /** Follows size changes of `el` (inside the scrolling element) too. */
  observe(el: Element): void;
  unobserve(el: Element): void;
  disconnect(): void;
}

/**
 * `scroller` stays at its end until the user scrolls up, and again once they are back there. The
 * distance alone can't tell: one frame may add a lot. Its own size is followed too. `view` is the
 * window it is shown in.
 */
export function followEnd(scroller: HTMLElement, view: Window & typeof globalThis = window): EndFollower {
  const toBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  let following = true;
  let lastTop = 0;
  const toEnd = () => {
    following = true;
    scroller.scrollTop = scroller.scrollHeight;
    lastTop = scroller.scrollTop;
  };
  const noticeScroll = () => {
    const top = scroller.scrollTop;
    if (top < lastTop) following = toBottom() < 2;
    else if (top > lastTop && toBottom() < 48) following = true;
    lastTop = top;
  };
  const follow = (change?: () => void) => {
    noticeScroll(); // the event comes a frame later, and this would undo the user's scrolling before
    change?.();
    if (following) toEnd();
    else lastTop = scroller.scrollTop;
  };
  scroller.addEventListener("scroll", noticeScroll);
  // Opening a card at the end must not scroll its top away.
  scroller.addEventListener("click", (e) => {
    if ((e.target as Element).closest("summary")) following = false;
  });
  scroller.addEventListener("toggle", () => (following ||= toBottom() < 48), true);
  const resized = typeof view.ResizeObserver === "function" ? new view.ResizeObserver(() => follow()) : null;
  resized?.observe(scroller);
  return {
    follow,
    toEnd,
    observe: (el) => resized?.observe(el),
    unobserve: (el) => resized?.unobserve(el),
    disconnect: () => resized?.disconnect(),
  };
}
