import type { CollectedToolCall, ToolCallDiff } from "./client.js";
import { MessageParts } from "./message-parts.js";
import {
  addUsage,
  type CompactionStatus,
  type ContentBlock,
  type IdleStateUpdate,
  type SessionUpdate,
  type StopReason,
  type ToolCallContent,
  type Usage,
} from "./protocol.js";
import { isToolCallStart } from "./v1-tool-calls.js";

/** A resource a user message carries (an ACP `resource` or `resource_link` block, or its text form). */
export interface AcpUiResource {
  uri: string;
  name?: string;
  mimeType?: string;
}

/**
 * `_meta` key of a content block that stands for a resource: `{ uri, name? }`. A `text` block
 * with it is a resource sent as text (to an agent without `embeddedContext`): the UI lists it as
 * that resource instead of showing its text. On a `resource` block it names the resource.
 */
export const RESOURCE_META_KEY = "acp-web/resource";

export interface AcpUiMessage {
  id: string;
  /** `session`: a message between two sessions (`session_message`), such as the task of a subagent. */
  role: "user" | "assistant" | "session";
  /** For an assistant: all messages of the turn, with a blank line between two. */
  text: string;
  thoughts: string;
  toolCalls: CollectedToolCall[];
  images: { data: string; mimeType: string }[];
  /** Resources a user message carries (embedded, linked or sent as text). */
  resources?: AcpUiResource[];
  stopReason?: StopReason;
  usage?: Usage;
  /** Of a `session` message: who sent it and to whom, as far as the agent said. */
  senderSessionId?: string | null;
  recipientSessionId?: string | null;
  createdAt: number;
}

/** A compaction of the agent's context (`compaction_update`), at its place in the conversation. */
export interface AcpUiCompaction {
  /** The agent's `compactionId`. */
  id: string;
  status: CompactionStatus;
  /** What was kept, as Markdown; empty when the agent tells none. */
  summary: string;
  error?: string;
  /** The message it follows; `null` before the first one. */
  after: string | null;
  createdAt: number;
}

const FINISHED: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** The text of content blocks, as a compaction's summary shows it; an agent may send anything. */
const blocksText = (blocks: readonly ContentBlock[] | null | undefined): string =>
  Array.isArray(blocks)
    ? blocks.map((block) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("")
    : "";

interface AssistantStream {
  assistantId: string;
  messages: MessageParts;
  thoughts: MessageParts;
  /** Its turn is over. */
  ended: boolean;
}

function resourceMeta(block: ContentBlock): { uri?: unknown; name?: unknown } | null {
  const meta = block._meta?.[RESOURCE_META_KEY];
  return meta && typeof meta === "object" ? (meta as { uri?: unknown; name?: unknown }) : null;
}

export function userParts(blocks: readonly ContentBlock[]): {
  text: string;
  images: { data: string; mimeType: string }[];
  resources?: AcpUiResource[];
} {
  const texts: string[] = [];
  const images: { data: string; mimeType: string }[] = [];
  const resources: AcpUiResource[] = [];
  for (const b of blocks) {
    const meta = resourceMeta(b);
    const name = typeof meta?.name === "string" ? meta.name : undefined;
    if (b.type === "text") {
      if (meta && typeof meta.uri === "string") resources.push({ uri: meta.uri, ...(name ? { name } : {}) });
      else texts.push(b.text);
    } else if (b.type === "image") {
      images.push({ data: b.data, mimeType: b.mimeType });
      if (meta && typeof meta.uri === "string")
        resources.push({ uri: meta.uri, ...(name ? { name } : {}), mimeType: b.mimeType });
    } else if (b.type === "resource") {
      const mimeType = b.resource.mimeType ?? undefined;
      resources.push({ uri: b.resource.uri, ...(name ? { name } : {}), ...(mimeType ? { mimeType } : {}) });
    } else if (b.type === "resource_link") {
      resources.push({ uri: b.uri, name: b.title ?? b.name, ...(b.mimeType ? { mimeType: b.mimeType } : {}) });
    }
  }
  return { text: texts.join("\n"), images, ...(resources.length ? { resources } : {}) };
}

/**
 * How the Claude and Codex adapters replay an embedded resource: as text, its URI and then
 * `<context ref="URI">…</context>`, in one chunk or two (then the URI ends the text `before`).
 * Gives the URI and the text without it; `null` for anything else, so what a person wrote stays.
 */
const REPLAYED_RESOURCE = /^\s*(?:(\S+)\n)?<context ref="([^"]+)">\n((?:(?!<\/context>)[\s\S])*)<\/context>\s*$/;

function replayedResource(content: ContentBlock, before: string): { uri: string; before: string } | null {
  const match = content.type === "text" ? REPLAYED_RESOURCE.exec(content.text) : null;
  if (!match) return null;
  const uri = match[2]!;
  if (match[1] !== undefined) return match[1] === uri ? { uri, before } : null;
  const text = before.trimEnd();
  return text.endsWith(uri) ? { uri, before: text.slice(0, -uri.length) } : null;
}

/** `userParts` of a message the agent sent back, which may have its resources as text. */
function echoedParts(blocks: readonly ContentBlock[]): ReturnType<typeof userParts> {
  const kept: ContentBlock[] = [];
  const uris: string[] = [];
  for (const block of blocks) {
    const last = kept.at(-1);
    const replayed = replayedResource(block, last?.type === "text" ? last.text : "");
    if (!replayed) {
      kept.push(block);
      continue;
    }
    if (last?.type === "text") kept[kept.length - 1] = { ...last, text: replayed.before };
    uris.push(replayed.uri);
  }
  const parts = userParts(kept);
  return uris.length ? { ...parts, resources: [...(parts.resources ?? []), ...uris.map((uri) => ({ uri }))] } : parts;
}

/** Whether `content` is the user's message `sent` coming back: the same text, however it is split. */
function isEcho(content: readonly ContentBlock[], sent: readonly ContentBlock[]): boolean {
  const squash = (text: string) => text.replace(/\s+/g, "");
  const texts = (blocks: readonly ContentBlock[]) =>
    squash(blocks.map((block) => (block.type === "text" ? block.text : "")).join(""));
  return (
    content.length > 0 &&
    (texts(content) === texts(sent) || squash(echoedParts(content).text) === squash(userParts(sent).text))
  );
}

/** `blocks` with one more chunk of the message: text goes on with the text before it. */
function withChunk(blocks: readonly ContentBlock[], chunk: ContentBlock): ContentBlock[] {
  const last = blocks.at(-1);
  return chunk.type === "text" && last?.type === "text" && !resourceMeta(chunk) && !resourceMeta(last)
    ? [...blocks.slice(0, -1), { ...last, text: last.text + chunk.text }]
    : [...blocks, chunk];
}

/** The sessions a tool call's content names; `undefined` without any. */
function sessionRefs(content: readonly ToolCallContent[] | null | undefined): string[] | undefined {
  const sessions = (content ?? []).flatMap((item) => (item.type === "session" ? [item.sessionId] : []));
  return sessions.length ? sessions : undefined;
}

function collectToolImages(toolCalls: readonly CollectedToolCall[]): { data: string; mimeType: string }[] {
  const out: { data: string; mimeType: string }[] = [];
  for (const tc of toolCalls) {
    for (const block of tc.content) {
      if (block.type === "image") {
        out.push({ data: block.data, mimeType: block.mimeType });
      }
    }
  }
  return out;
}

/** What an outgoing or incoming message between two sessions is made of (`session_message`). */
interface SessionMessage {
  /** Its id in `messages`. */
  id: string;
  blocks: ContentBlock[];
}

/** The conversation of one session, as UIs show it. */
export interface TranscriptState {
  messages: readonly AcpUiMessage[];
  compactions: readonly AcpUiCompaction[];
}

export interface TranscriptOptions {
  /** Called with what changed. */
  change: (patch: Partial<TranscriptState>) => void;
  /** Called before the agent's output starts a new assistant message. */
  output?: () => void;
}

/**
 * Folds a session's updates into its conversation. Each session has its own, the one that the user
 * talks to as well as each of its subagents: message and tool call ids are scoped to their session.
 */
export class Transcript {
  readonly #options: TranscriptOptions;
  #state: TranscriptState = { messages: [], compactions: [] };
  #msgSeq = 1;
  /** The assistant message receiving the agent's output, `null` between turns. */
  #stream: AssistantStream | null = null;
  /**
   * The user messages of this connection: the id the agent gave them and theirs in `messages`. An
   * agent that was restarted may count from the beginning, so older ones don't match any more.
   */
  readonly #userIds = new Map<string, string>();
  /** The messages between sessions of this connection, by the id the agent gave them. */
  readonly #sessionMessages = new Map<string, SessionMessage>();
  /** The session's assistant messages by id: what came earlier can still change. */
  readonly #streams = new Map<string, AssistantStream>();
  /** The content of the messages sent here, by the id the agent gave them. */
  readonly #sent = new Map<string, ContentBlock[]>();
  /** The calls that only this client shows as cancelled: the agent may still say how they went. */
  readonly #assumedCancelled = new Set<string>();
  /** The running turn's `token_usage` updates added up; `null` without any (and between turns). */
  #turnUsage: Usage | null = null;
  /** No turn runs (the last `state_update` was `idle`, or none came yet). */
  #idle = true;

  constructor(options: TranscriptOptions) {
    this.#options = options;
  }

  get state(): TranscriptState {
    return this.#state;
  }

  get idle(): boolean {
    return this.#idle;
  }

  /** A new local id, for a message without one of the agent's. */
  nextId(): string {
    return `msg_${this.#msgSeq++}`;
  }

  #set(patch: Partial<TranscriptState>): void {
    this.#state = { ...this.#state, ...patch };
    this.#options.change(patch);
  }

  /** Forgets the conversation, without a call of `change`. */
  reset(): void {
    this.#state = { messages: [], compactions: [] };
    this.endSession();
  }

  /** The session is over; its conversation stays as it is. */
  endSession(): void {
    this.#stream = null;
    this.#streams.clear();
    this.#userIds.clear();
    this.#sessionMessages.clear();
    this.#sent.clear();
    this.#assumedCancelled.clear();
    this.#turnUsage = null;
    this.#idle = true;
  }

  /** Another session goes on below this conversation: its tool calls don't change any more. */
  endToolCalls(): void {
    this.#streams.clear();
  }

  /**
   * The connection is gone. A resumed session may still say how a call went. Returns the ids of the
   * messages whose turn was running.
   */
  disconnect(): ReadonlySet<string> {
    const interrupted = new Set<string>();
    for (const stream of this.#streams.values()) {
      if (!stream.ended && !this.#idle) interrupted.add(stream.assistantId);
      stream.ended = true;
    }
    this.#stream = null;
    this.#userIds.clear();
    this.#sessionMessages.clear();
    this.#turnUsage = null;
    this.#idle = true;
    return interrupted;
  }

  /**
   * Ends the running turn and calls, for which nothing more comes over a lost connection, without a
   * call of `change`. Returns the messages.
   */
  interrupt(): readonly AcpUiMessage[] {
    const interrupted = this.disconnect();
    const messages = this.#state.messages.map((m) => {
      const running = m.toolCalls.some((t) => !FINISHED.has(t.status));
      if (!running && !interrupted.has(m.id)) return m;
      const toolCalls = m.toolCalls.map((t) => (FINISHED.has(t.status) ? t : { ...t, status: "failed" }));
      return { ...m, toolCalls, ...(interrupted.has(m.id) ? { stopReason: "error" } : {}) };
    });
    this.#state = { ...this.#state, messages };
    return messages;
  }

  /** The agent works on a turn. */
  running(): void {
    if (!this.#idle) return;
    this.#idle = false;
    this.#turnUsage = null;
  }

  /** The turn is over. Returns what its model calls used. */
  end(state: IdleStateUpdate): Usage | null {
    // The turn's `token_usage` updates are its usage; the idle state's `usage` only
    // from an agent that sent none (one in transition sends both, for the same tokens).
    const usage = this.#turnUsage ?? state.usage ?? null;
    // A message steered in last may have got no output of its own: the turn ends with the
    // assistant message before it.
    let last = this.#stream;
    for (const stream of this.#streams.values()) {
      if (!this.#stream && !stream.ended) last = stream;
      stream.ended = true;
    }
    if (last) {
      const stopReason = state.stopReason ?? "end_turn";
      this.#patchAssistant((m) => ({ ...m, stopReason, ...(usage ? { usage } : {}) }), last);
    }
    // Anything after it (the next turn) starts a new assistant message.
    this.#stream = null;
    this.#turnUsage = null;
    this.#idle = true;
    return usage;
  }

  /**
   * Shows the calls that a cancelled turn left unfinished as cancelled, but not the `background`
   * work, which goes on. A terminal's call can't be told from the others: with one, none changes.
   */
  cancelToolCalls({ background }: IdleStateUpdate): void {
    if (background?.some((work) => work.type === "terminal")) return;
    const goesOn = new Set(background?.map((work) => (work.type === "tool_call" ? work.toolCallId : "")));
    const open = (t: CollectedToolCall) => !FINISHED.has(t.status) && !goesOn.has(t.toolCallId);
    const { messages } = this.#state;
    const cancelled = messages.flatMap((m) => m.toolCalls.filter(open));
    if (cancelled.length === 0) return;
    for (const call of cancelled) this.#assumedCancelled.add(call.toolCallId);
    this.#set({
      messages: messages.map((m) =>
        m.toolCalls.some(open)
          ? { ...m, toolCalls: m.toolCalls.map((t) => (open(t) ? { ...t, status: "cancelled" } : t)) }
          : m,
      ),
    });
  }

  /** What the agent says next comes behind what is there, not in the message before it. */
  breakMessage(): void {
    this.#stream = null;
  }

  /** A message sent here is in the conversation; `false` when the agent had shown it already. */
  inserted(messageId: string, fallbackId: string, blocks: ContentBlock[]): boolean {
    const known = this.#userMessage(messageId) !== undefined;
    if (!known) this.#appendUserMessage(messageId || fallbackId, blocks);
    if (messageId) this.#sent.set(messageId, blocks);
    return !known;
  }

  /** The user message with the id the agent gave it, if this connection inserted it. */
  #userMessage(messageId: string): AcpUiMessage | undefined {
    const id = this.#userIds.get(messageId);
    return id === undefined ? undefined : this.#state.messages.find((m) => m.id === id);
  }

  /**
   * A `user_message_chunk` update (typically during `session/resume` or v1 `session/load` replay):
   * appends chunks into the matching user message (by `messageId`, or the trailing user message
   * when `messageId` is empty) or starts a new user message.
   */
  #onUserMessageChunk(messageId: string, content: ContentBlock): void {
    const msgs = this.#state.messages;
    const matchIdx = messageId
      ? msgs.indexOf(this.#userMessage(messageId)!)
      : msgs.length > 0 && msgs[msgs.length - 1]!.role === "user"
        ? msgs.length - 1
        : -1;
    const replayed = replayedResource(content, msgs[matchIdx]?.text ?? "");
    const part = replayed ? { text: "", images: [], resources: [{ uri: replayed.uri }] } : userParts([content]);
    if (matchIdx >= 0) {
      const prev = msgs[matchIdx]!;
      const nextResources =
        prev.resources || part.resources ? [...(prev.resources ?? []), ...(part.resources ?? [])] : undefined;
      const updated: AcpUiMessage = {
        ...prev,
        text: replayed ? replayed.before : prev.text + part.text,
        images: part.images.length ? [...prev.images, ...part.images] : prev.images,
        ...(nextResources ? { resources: nextResources } : {}),
      };
      this.#set({ messages: msgs.map((m, i) => (i === matchIdx ? updated : m)) });
      return;
    }
    this.#appendUserMessage(messageId || this.nextId(), [content]);
  }

  /**
   * A `user_message` update: the agent inserted a message, possibly before answering its
   * `session/prompt` (or one from another client of the same session). For a message that is
   * there already, `content` is its new content.
   */
  #onUserMessage(messageId: string, content?: ContentBlock[] | null): void {
    const msgs = this.#state.messages;
    const known = this.#userMessage(messageId);
    if (known) {
      if (content === undefined) return;
      const sent = this.#sent.get(messageId);
      const echoed = echoedParts(content ?? []);
      // An echo may lack the images, and have the resources as text.
      const own = sent && isEcho(content ?? [], sent) ? userParts(sent) : null;
      const { resources, ...parts } = own
        ? { ...own, images: echoed.images.length ? echoed.images : own.images }
        : echoed;
      const { resources: before, ...rest } = known;
      // The agent may send a resource back without the name that only this page knew.
      const named = resources?.map((r) => (r.name ? r : { ...before?.find((b) => b.uri === r.uri), ...r }));
      const updated: AcpUiMessage = { ...rest, ...parts, ...(named ? { resources: named } : {}) };
      this.#set({ messages: msgs.map((m) => (m === known ? updated : m)) });
      return;
    }
    // Which pending send this is only shows with its response (`#onInserted`, matched by
    // request): until then it stays in `pending` too, usually for a moment.
    this.#appendUserMessage(messageId, content ?? []);
  }

  /** Appends an inserted user message; the agent's next output starts a new assistant message. */
  #appendUserMessage(messageId: string, blocks: ContentBlock[]): void {
    const id = this.#freeId(messageId);
    this.#userIds.set(messageId, id);
    this.#append({ id, role: "user", ...userParts(blocks), thoughts: "", toolCalls: [], createdAt: Date.now() });
  }

  #freeId(wanted: string): string {
    let id = wanted;
    while (this.#state.messages.some((m) => m.id === id)) id = this.nextId();
    return id;
  }

  #append(message: AcpUiMessage): void {
    this.#set({ messages: [...this.#state.messages, message] });
    this.#stream = null;
  }

  /**
   * A message between two sessions: the first update with an id puts it into the conversation. The
   * participants are patch fields: left out they stay, `null` clears them.
   */
  #onSessionMessage(
    messageId: string,
    content: (blocks: ContentBlock[]) => ContentBlock[],
    ends: Pick<AcpUiMessage, "senderSessionId" | "recipientSessionId"> = {},
  ): void {
    if (typeof messageId !== "string") return;
    const known = this.#sessionMessages.get(messageId);
    const entry = known ?? { id: this.#freeId(messageId || this.nextId()), blocks: [] };
    entry.blocks = content(entry.blocks);
    const patch = {
      ...userParts(entry.blocks),
      ...(ends.senderSessionId !== undefined ? { senderSessionId: ends.senderSessionId } : {}),
      ...(ends.recipientSessionId !== undefined ? { recipientSessionId: ends.recipientSessionId } : {}),
    };
    if (known) {
      this.#set({
        messages: this.#state.messages.map((m) => {
          if (m.id !== entry.id) return m;
          const { resources: _, ...rest } = m;
          return { ...rest, ...patch };
        }),
      });
      return;
    }
    this.#sessionMessages.set(messageId, entry);
    this.#append({ id: entry.id, role: "session", ...patch, thoughts: "", toolCalls: [], createdAt: Date.now() });
  }

  /** Changes a compaction; the first update with an id puts it behind what has come so far. */
  #patchCompaction(id: string, patch: (compaction: AcpUiCompaction) => AcpUiCompaction): void {
    if (typeof id !== "string" || !id) return;
    const { compactions, messages } = this.#state;
    if (compactions.some((c) => c.id === id)) {
      this.#set({ compactions: compactions.map((c) => (c.id === id ? patch(c) : c)) });
      return;
    }
    const first: AcpUiCompaction = {
      id,
      status: "in_progress",
      summary: "",
      after: messages.at(-1)?.id ?? null,
      createdAt: Date.now(),
    };
    this.#set({ compactions: [...compactions, patch(first)] });
    // What the agent says from here on comes behind it.
    this.#stream = null;
  }

  #startAssistantMessage(): AssistantStream {
    this.#options.output?.();
    const id = this.nextId();
    const stream = { assistantId: id, messages: new MessageParts(), thoughts: new MessageParts(), ended: false };
    this.#stream = stream;
    this.#streams.set(id, stream);
    this.#set({
      messages: [
        ...this.#state.messages,
        { id, role: "assistant", text: "", thoughts: "", toolCalls: [], images: [], createdAt: Date.now() },
      ],
    });
    return stream;
  }

  #patchAssistant(updater: (cur: AcpUiMessage) => AcpUiMessage, stream = this.#currentStream()): void {
    const id = stream.assistantId;
    this.#set({ messages: this.#state.messages.map((m) => (m.id === id ? updater(m) : m)) });
  }

  /** Shows what the assistant message's parts say now; `images` when those may have changed. */
  #showParts(stream: AssistantStream, images: boolean): void {
    this.#patchAssistant(
      (m) => ({
        ...m,
        text: stream.messages.text,
        thoughts: stream.thoughts.text,
        ...(images ? { images: [...stream.messages.images, ...collectToolImages(m.toolCalls)] } : {}),
      }),
      stream,
    );
  }

  /** The assistant message a message or thought of the agent is in, if it came before. */
  #streamWith(kind: "messages" | "thoughts", messageId: string): AssistantStream | undefined {
    if (this.#stream?.[kind].has(messageId)) return this.#stream;
    return [...this.#streams.values()].reverse().find((stream) => stream[kind].has(messageId));
  }

  /**
   * The assistant message to put a tool call update in. Ids are unique in a session, so the call may
   * be in an earlier message: it goes on in the background after its turn, or a message was
   * steered in while it ran. `starts`: the agent said that it is a new call, so an earlier message
   * has another one that had the same id.
   */
  #streamForTool(toolCallId: string, status?: string | null, starts = false): AssistantStream {
    const { messages } = this.#state;
    for (let i = messages.length - 1; i >= 0; i--) {
      const call = messages[i]!.toolCalls.find((t) => t.toolCallId === toolCallId);
      const stream = call && this.#streams.get(messages[i]!.id);
      if (!stream) continue;
      // An agent that does not keep to that and uses the id of a finished call again: a new call.
      const over = FINISHED.has(call.status) && !this.#assumedCancelled.has(toolCallId);
      const again = stream.ended && over && (status === "pending" || status === "in_progress");
      return again || (starts && stream !== this.#stream) ? this.#currentStream() : stream;
    }
    return this.#currentStream();
  }

  /** A chunk goes on with its message, also behind a steered one, but not with one of an earlier turn. */
  #onAgentChunk(kind: "messages" | "thoughts", messageId: string, content: ContentBlock): void {
    let stream = this.#streamWith(kind, messageId);
    if (!stream || stream.ended) stream = this.#currentStream();
    stream[kind].append(messageId, content);
    this.#showParts(stream, content.type === "image");
  }

  /**
   * A full message replaces what came for its id, also after its turn. Without `content` it changes
   * nothing. While a later turn runs it is a message of that one: agents may count their messages
   * anew in each turn (or send no ids), and an answer must not replace an earlier one.
   */
  #onAgentMessage(kind: "messages" | "thoughts", messageId: string, content?: ContentBlock[] | null): void {
    let known = this.#streamWith(kind, messageId);
    if (known?.ended && (!messageId || !this.#idle)) known = undefined;
    if (content === undefined || (!known && !content?.length)) return;
    const stream = known ?? this.#currentStream();
    stream[kind].replace(messageId, content);
    this.#showParts(stream, true);
  }

  #currentStream(): AssistantStream {
    return this.#stream ?? this.#startAssistantMessage();
  }

  /** Folds in an update that belongs to the conversation; the others change nothing here. */
  handle(u: SessionUpdate): void {
    switch (u.sessionUpdate) {
      case "user_message_chunk":
        this.#onUserMessageChunk(u.messageId, u.content);
        break;
      case "user_message":
        this.#onUserMessage(u.messageId, u.content);
        break;
      case "agent_message_chunk":
        this.#onAgentChunk("messages", u.messageId, u.content);
        break;
      case "agent_message":
        this.#onAgentMessage("messages", u.messageId, u.content);
        break;
      case "agent_thought_chunk":
        this.#onAgentChunk("thoughts", u.messageId, u.content);
        break;
      case "agent_thought":
        this.#onAgentMessage("thoughts", u.messageId, u.content);
        break;
      case "tool_call_update": {
        const stream = this.#streamForTool(u.toolCallId, u.status, isToolCallStart(u));
        this.#patchAssistant((m) => {
          const idx = m.toolCalls.findIndex((t) => t.toolCallId === u.toolCallId);
          const updatedTools = [...m.toolCalls];
          const replacedContent =
            u.content !== undefined
              ? (u.content ?? [])
                  .filter((item): item is { type: "content"; content: ContentBlock } => item.type === "content")
                  .map((item) => item.content)
              : undefined;
          const sessions = sessionRefs(u.content);
          const replacedDiffs =
            u.content !== undefined
              ? (u.content ?? []).filter((item): item is ToolCallDiff => item.type === "diff")
              : undefined;
          if (idx >= 0) {
            const prev = updatedTools[idx]!;
            const nextName = u.name !== undefined ? u.name : prev.name;
            updatedTools[idx] = {
              ...prev,
              name: nextName,
              title: u.title !== undefined ? (u.title ?? nextName ?? prev.toolCallId) : prev.title,
              kind: u.kind !== undefined ? u.kind : prev.kind,
              status: u.status !== undefined ? (u.status ?? "pending") : prev.status,
              rawInput: u.rawInput !== undefined ? u.rawInput : prev.rawInput,
              rawOutput: u.rawOutput !== undefined ? u.rawOutput : prev.rawOutput,
              content: replacedContent !== undefined ? replacedContent : prev.content,
              ...(replacedDiffs !== undefined
                ? replacedDiffs.length > 0
                  ? { diffs: replacedDiffs }
                  : {}
                : prev.diffs
                  ? { diffs: prev.diffs }
                  : {}),
              ...(u.content !== undefined ? { sessions } : {}),
            };
          } else {
            updatedTools.push({
              toolCallId: u.toolCallId,
              name: u.name,
              title: u.title ?? u.name ?? u.toolCallId,
              kind: u.kind,
              status: u.status ?? "pending",
              rawInput: u.rawInput,
              rawOutput: u.rawOutput,
              content: replacedContent ?? [],
              ...(replacedDiffs?.length ? { diffs: replacedDiffs } : {}),
              ...(sessions ? { sessions } : {}),
            });
          }
          return {
            ...m,
            toolCalls: updatedTools,
            images: [...stream.messages.images, ...collectToolImages(updatedTools)],
          };
        }, stream);
        break;
      }
      case "tool_call_content_chunk":
        if (u.content.type === "diff") {
          const diff = u.content;
          this.#patchAssistant((m) => {
            const idx = m.toolCalls.findIndex((t) => t.toolCallId === u.toolCallId);
            const updatedTools = [...m.toolCalls];
            if (idx >= 0) {
              const prev = updatedTools[idx]!;
              updatedTools[idx] = { ...prev, diffs: [...(prev.diffs ?? []), diff] };
            } else {
              updatedTools.push({
                toolCallId: u.toolCallId,
                title: u.toolCallId,
                status: "in_progress",
                content: [],
                diffs: [diff],
              });
            }
            return { ...m, toolCalls: updatedTools };
          }, this.#streamForTool(u.toolCallId));
        } else if (u.content.type === "content") {
          const stream = this.#streamForTool(u.toolCallId);
          const block = u.content.content;
          this.#patchAssistant((m) => {
            const idx = m.toolCalls.findIndex((t) => t.toolCallId === u.toolCallId);
            const updatedTools = [...m.toolCalls];
            if (idx >= 0) {
              const prev = updatedTools[idx]!;
              updatedTools[idx] = { ...prev, content: [...prev.content, block] };
            } else {
              updatedTools.push({
                toolCallId: u.toolCallId,
                title: u.toolCallId,
                status: "in_progress",
                content: [block],
              });
            }
            return {
              ...m,
              toolCalls: updatedTools,
              images: [...stream.messages.images, ...collectToolImages(updatedTools)],
            };
          }, stream);
        } else if (u.content.type === "session") {
          const { sessionId } = u.content;
          this.#patchAssistant(
            (m) => ({
              ...m,
              toolCalls: m.toolCalls.map((t) =>
                t.toolCallId === u.toolCallId ? { ...t, sessions: [...(t.sessions ?? []), sessionId] } : t,
              ),
            }),
            this.#streamForTool(u.toolCallId),
          );
        }
        break;
      case "compaction_update":
        this.#patchCompaction(u.compactionId, (c) => ({
          ...c,
          ...(u.status !== undefined ? { status: u.status ?? "in_progress" } : {}),
          ...(u.summary !== undefined ? { summary: blocksText(u.summary) } : {}),
          ...(u.error !== undefined ? { error: u.error ?? undefined } : {}),
        }));
        break;
      case "compaction_summary_chunk":
        this.#patchCompaction(u.compactionId, (c) => ({ ...c, summary: c.summary + blocksText([u.content]) }));
        break;
      case "token_usage":
        // New model calls of the running turn. Between turns they belong to no turn.
        if (!this.#idle) this.#turnUsage = addUsage(this.#turnUsage, u.usage);
        break;
      case "session_message":
        this.#onSessionMessage(u.messageId, (blocks) => (u.content === undefined ? blocks : (u.content ?? [])), u);
        break;
      case "session_message_chunk":
        this.#onSessionMessage(u.messageId, (blocks) => withChunk(blocks, u.content));
        break;
    }
  }
}
