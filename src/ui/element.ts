import { mountAcpChat, type AcpChat, type AcpChatOptions } from "./chat.js";

/** `<acp-chat>`: the chat as a custom element (see `defineAcpChatElement`). */
export interface AcpChatElement extends HTMLElement {
  /** Options used when the element connects (set them before adding it to the page). */
  options: AcpChatOptions;
  /** The mounted chat (`null` until the element is in the page). */
  readonly chat: AcpChat | null;
}

/**
 * Registers `<acp-chat>` (or `tagName`). Attributes: `title`, `system-prompt`, `storage-key`,
 * `theme` (`auto` | `light` | `dark`), `closable`, `open`, `debug`. Everything else goes in the `options`
 * property; `element.chat` is the `AcpChat` handle (`addTool`, `send`, …).
 */
export function defineAcpChatElement(tagName = "acp-chat"): CustomElementConstructor {
  const existing = customElements.get(tagName);
  if (existing) return existing;
  class Element extends HTMLElement implements AcpChatElement {
    // Declared, not initialized: a field initializer would replace `options` set on the element
    // before it was defined (upgraded), e.g. `<acp-chat>` in the page's HTML.
    declare options: AcpChatOptions;
    #chat: AcpChat | null = null;
    constructor() {
      super();
      this.options ??= {};
    }
    get chat(): AcpChat | null {
      return this.#chat;
    }
    connectedCallback(): void {
      if (this.#chat) return;
      const attr = (name: string) => this.getAttribute(name) ?? undefined;
      const theme = attr("theme");
      this.#chat = mountAcpChat(this, {
        title: attr("title"),
        systemPrompt: attr("system-prompt"),
        storageKey: attr("storage-key"),
        theme: theme === "light" || theme === "dark" ? theme : undefined,
        closable: this.hasAttribute("closable") || undefined,
        open: this.hasAttribute("open") || undefined,
        debug: this.hasAttribute("debug") || undefined,
        ...this.options,
      });
    }
    disconnectedCallback(): void {
      // A move (remove + insert in one task) keeps the chat; a removal ends it.
      queueMicrotask(() => {
        if (!this.isConnected) {
          this.#chat?.destroy();
          this.#chat = null;
        }
      });
    }
  }
  customElements.define(tagName, Element);
  return Element;
}
