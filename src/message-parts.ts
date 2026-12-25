import type { ContentBlock } from "./protocol.js";

interface Part {
  text: string;
  images: { data: string; mimeType: string }[];
}

/**
 * The content of a turn's messages (or thoughts), kept per `messageId`: chunks may come mixed,
 * and `text` puts a blank line between two messages, so the end of one and the start of the next
 * don't become one Markdown line.
 */
export class MessageParts {
  readonly #parts = new Map<string, Part>();
  #newest: Part | null = null;
  #text = "";

  /** All messages' text, in the order they began. */
  get text(): string {
    return this.#text;
  }

  get images(): Part["images"] {
    return Array.from(this.#parts.values()).flatMap((part) => part.images);
  }

  /** Adds a chunk to its message. */
  append(messageId: string, block: ContentBlock): void {
    const part = this.#parts.get(messageId) ?? this.#start(messageId);
    if (block.type === "image") part.images.push({ data: block.data, mimeType: block.mimeType });
    if (block.type !== "text" || !block.text) return;
    const starts = part.text === "";
    part.text += block.text;
    if (part === this.#newest) this.#text += (starts && this.#text ? "\n\n" : "") + block.text;
    else this.#join();
  }

  has(messageId: string): boolean {
    return this.#parts.has(messageId);
  }

  /** The message's full content: it replaces what came before, chunks included. */
  replace(messageId: string, blocks: readonly ContentBlock[] | null): void {
    const part = this.#parts.get(messageId) ?? this.#start(messageId);
    part.text = "";
    part.images = [];
    for (const block of blocks ?? []) {
      if (block.type === "text") part.text += block.text;
      else if (block.type === "image") part.images.push({ data: block.data, mimeType: block.mimeType });
    }
    this.#join();
  }

  #start(messageId: string): Part {
    const part: Part = { text: "", images: [] };
    this.#parts.set(messageId, part);
    this.#newest = part;
    return part;
  }

  #join(): void {
    this.#text = Array.from(this.#parts.values(), (part) => part.text)
      .filter(Boolean)
      .join("\n\n");
  }
}
