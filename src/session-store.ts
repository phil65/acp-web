/// <reference lib="esnext.disposable" preserve="true" />
import { callSafely } from "./callbacks.js";
import {
  AcpClient,
  type AcpClientOptions,
  type CollectedToolCall,
  type NewSessionOptions,
  type ResumeSessionOptions,
  type ToolCallDiff,
} from "./client.js";
import { MessageParts } from "./message-parts.js";
import {
  AcpError,
  REQUEST_CANCELLED,
  addUsage,
  applyUsageUpdate,
  type AcpTransport,
  type AgentCapabilities,
  type AvailableCommand,
  type CompactionStatus,
  type ContentBlock,
  type Implementation,
  type NoticeSeverity,
  type PromptDelivery,
  type NewSessionResponse,
  type QuotaStatusResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type SessionUpdateNotification,
  type StopReason,
  type Usage,
  type UsageState,
} from "./protocol.js";
import { isToolCallStart } from "./v1-tool-calls.js";

export type AcpSessionStatus = "idle" | "connecting" | "ready" | "streaming" | "error";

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
  role: "user" | "assistant";
  /** For an assistant: all messages of the turn, with a blank line between two. */
  text: string;
  thoughts: string;
  toolCalls: CollectedToolCall[];
  images: { data: string; mimeType: string }[];
  /** Resources a user message carries (embedded, linked or sent as text). */
  resources?: AcpUiResource[];
  stopReason?: StopReason;
  usage?: Usage;
  createdAt: number;
}

/**
 * A notice of the agent (`notice` update): shown until the user closes it, not part of the
 * conversation. One that says the same as one still shown counts up instead of showing twice.
 */
export interface AcpUiNotice {
  /** Local id, for `dismissNotice()`. */
  id: string;
  severity: NoticeSeverity;
  title: string;
  description?: string;
  /** How often it came. */
  count: number;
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

/** A sent user message the agent has not inserted yet (a steer or queued message waiting). */
export interface AcpPendingMessage {
  /** Local id, for `withdraw()`. */
  id: string;
  text: string;
  images: { data: string; mimeType: string }[];
  resources?: AcpUiResource[];
  /** The delivery it was sent with; `null` for a message that starts a turn. */
  delivery: PromptDelivery | null;
  createdAt: number;
}

export interface AcpSendOptions {
  /** **UNSTABLE** (ACP RFD #1261): `"steer"` or `"queue"` for a message sent while the agent works. */
  delivery?: PromptDelivery;
}

/** Per-call options for `AcpSessionStore.resume()`, merged over `sessionParams`. */
export type AcpResumeOptions = Omit<ResumeSessionOptions, "sessionId">;

export interface AcpSessionSnapshot {
  status: AcpSessionStatus;
  sessionId: string | null;
  agentInfo: Implementation | null;
  agentCapabilities: AgentCapabilities | null;
  /** The `delivery` values the agent supports (`[]` when it supports none). */
  promptDelivery: readonly PromptDelivery[];
  configOptions: SessionConfigOption[];
  /** The agent's slash commands (`session/new` and `available_commands_update`). */
  availableCommands: AvailableCommand[];
  /** The conversation: inserted user messages and the assistant's replies. */
  messages: readonly AcpUiMessage[];
  /** Sent messages not inserted yet, in send order. */
  pending: readonly AcpPendingMessage[];
  /** The agent's context compactions, in the order they began; `after` says where each belongs. */
  compactions: readonly AcpUiCompaction[];
  /** The agent's notices that the user has not closed, oldest first; at most `MAX_NOTICES`. */
  notices: readonly AcpUiNotice[];
  /**
   * What the last completed turn's model calls used: its `token_usage` updates added up, or the
   * idle state's `usage` from an agent that doesn't send those.
   */
  usage: Usage | null;
  /**
   * The agent's `usage_update`s folded together (each one is a patch): tokens in context, the
   * context window, the session's cost so far; a value the agent cleared or never sent is `null`.
   * `null` before the first one and after one that clears everything.
   */
  context: UsageState | null;
  /**
   * **UNSTABLE** (ACP quota status): the agent's quota snapshot (`pools`, in display order),
   * fetched after `initialize` and replaced by every `quota/status_update`. `null` when the agent
   * doesn't advertise `quota`, before the first snapshot, and when it could not be read.
   */
  quota: QuotaStatusResponse | null;
  error: string | null;
}

export interface AcpSessionStoreOptions {
  /** Factory that creates a fresh `AcpTransport` when connecting/reconnecting. */
  createTransport: () => AcpTransport;
  /** Optional `AcpClient` options (`clientInfo`, `mcpServers`, `onPermissionRequest`). */
  clientOptions?: AcpClientOptions;
  /** Optional `session/new` options (`cwd`, `systemPrompt`, `mcpServers`, `_meta`). */
  sessionParams?: NewSessionOptions;
  /** Optional raw `SessionUpdate` observer hook. */
  onUpdate?: (update: SessionUpdate) => void;
}

interface PendingSend {
  id: string;
  blocks: ContentBlock[];
  delivery: PromptDelivery | null;
  controller: AbortController;
  createdAt: number;
  /** The agent has it: it is in the conversation. */
  inserted: boolean;
}

const FINISHED: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** Notices kept at once; an older one goes for a new one. */
export const MAX_NOTICES = 5;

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

function userParts(blocks: readonly ContentBlock[]): {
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

/**
 * Framework-agnostic reactive session controller for building chat UIs on top of `AcpClient`.
 *
 * Implements the `subscribe` / `getSnapshot` contract directly compatible with React's
 * `useSyncExternalStore` (see `acp-web/react`), Vue, Svelte, Solid, or vanilla JS.
 */
export class AcpSessionStore {
  readonly #options: AcpSessionStoreOptions;
  readonly #listeners = new Set<() => void>();

  #client: AcpClient | null = null;
  #connectPromise: Promise<string> | null = null;
  #connectAttempt: object | null = null;
  #msgSeq = 1;
  #disposed = false;
  /** Sent messages not inserted yet, in send order. */
  readonly #sends = new Map<string, PendingSend>();
  /** `send()` calls not settled yet. */
  #outstanding = 0;
  #error: string | null = null;
  /** Bumped by `reset()` / `dispose()`: sends of an earlier generation no longer touch the state. */
  #generation = 0;
  /** The assistant message receiving the agent's output, `null` between turns. */
  #stream: AssistantStream | null = null;
  /**
   * The user messages of this connection: the id the agent gave them and theirs in `messages`. An
   * agent that was restarted may count from the beginning, so older ones don't match any more.
   */
  readonly #userIds = new Map<string, string>();
  /** The session's assistant messages by id: what came earlier can still change. */
  readonly #streams = new Map<string, AssistantStream>();
  /** The content of the messages sent here, by the id the agent gave them. */
  readonly #sent = new Map<string, ContentBlock[]>();
  /** The running turn's `token_usage` updates added up; `null` without any (and between turns). */
  #turnUsage: Usage | null = null;
  /** No turn runs (the last `state_update` was `idle`, or none came yet). */
  #agentIdle = true;
  #noticeSeq = 0;
  /** The agent said right behind `session/new` that it works, but has shown nothing yet. */
  #earlyRun = false;

  #snapshot: AcpSessionSnapshot = {
    status: "idle",
    sessionId: null,
    agentInfo: null,
    agentCapabilities: null,
    promptDelivery: [],
    configOptions: [],
    availableCommands: [],
    messages: [],
    pending: [],
    compactions: [],
    notices: [],
    usage: null,
    context: null,
    quota: null,
    error: null,
  };

  constructor(options: AcpSessionStoreOptions) {
    this.#options = options;
  }

  /** Returns the current immutable UI state snapshot. */
  getSnapshot = (): AcpSessionSnapshot => {
    return this.#snapshot;
  };

  /** Subscribes to state snapshot updates; returns an unsubscribe function. */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #setState(patch: Partial<AcpSessionSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const cb of this.#listeners) callSafely(cb);
  }

  /**
   * Connects to the transport, runs ACP `initialize`, and opens a new session. After the connection
   * was lost it goes on with that session (`session/resume`, without a replay: `messages` are still
   * there). When the agent refuses that, it opens a new one: `sessionId` changes, and the agent
   * does not know the messages before.
   */
  async connect(): Promise<string> {
    if (this.#disposed) {
      throw new Error("AcpSessionStore has been disposed");
    }
    if (this.#client && this.#snapshot.sessionId) {
      return this.#snapshot.sessionId;
    }
    if (this.#connectPromise) return this.#connectPromise;

    this.#setState({ status: "connecting", error: null });

    const generation = this.#generation;
    // Identifies this attempt, so a stale attempt never clears a newer one's promise.
    const attempt = {};
    this.#connectAttempt = attempt;
    this.#connectPromise = (async () => {
      await Promise.resolve(); // so `finally` never runs before `#connectPromise` is assigned
      try {
        if (generation !== this.#generation) throw new Error("AcpSessionStore was reset while connecting");
        const transport = this.#options.createTransport();
        const client = new AcpClient(transport, this.#options.clientOptions);
        this.#client = client;
        client.onQuotaStatus((quota) => {
          if (this.#client === client) this.#setState({ quota });
        });

        // Updates an agent sends right behind its `session/new` answer: they arrive before the
        // answer is handled here, so they wait until the session is known.
        const early: SessionUpdateNotification[] = [];
        const offEarly = client.onUpdate((n) => early.push(n));
        const initRes = await client.initialize();
        // Quota belongs to the connection, not the session: asked for at once, never awaited (a
        // failure only means the quota is unknown).
        if (client.supportsQuota) client.quotaStatus().catch(() => {});
        const lost = this.#snapshot.sessionId;
        const sessRes = await this.#openSession(client, lost);
        const resumed = sessRes.sessionId === lost;
        if (generation !== this.#generation) throw new Error("AcpSessionStore was reset while connecting");
        client.onUpdate((n) => {
          if (n.sessionId === sessRes.sessionId && this.#client === client) this.#onSessionUpdate(n.update);
        });
        offEarly();
        // Another session's messages and tool calls: nothing there changes any more.
        if (!resumed) this.#streams.clear();

        this.#setState({
          status: this.#outstanding > 0 ? "streaming" : "ready",
          sessionId: sessRes.sessionId,
          agentInfo: initRes.info ?? null,
          agentCapabilities: initRes.capabilities ?? null,
          promptDelivery: client.promptDelivery,
          configOptions: sessRes.configOptions ?? (resumed ? this.#snapshot.configOptions : []),
          availableCommands: sessRes.availableCommands ?? (resumed ? this.#snapshot.availableCommands : []),
          error: null,
        });
        client.onClose((err) => this.#onConnectionLost(client, err));
        // Initial options that were set one by one came after the early updates: they stay.
        const optionsSet =
          !resumed && !client.supportsSessionOptions && this.#options.sessionParams?.configOptions?.length;
        for (const { sessionId, update } of early) {
          if (sessionId !== sessRes.sessionId) continue;
          if (update.sessionUpdate === "config_option_update" && optionsSet) continue;
          this.#onSessionUpdate(update);
        }
        return sessRes.sessionId;
      } catch (err) {
        // After `reset()` / `dispose()` the failure belongs to a client that is already gone.
        if (generation !== this.#generation) throw err;
        this.#teardownClient();
        const message = err instanceof Error ? err.message : String(err);
        this.#setState({ status: "error", error: message, pending: [] }); // `send()` says that they were not sent
        throw err;
      } finally {
        if (this.#connectAttempt === attempt) this.#connectPromise = null;
      }
    })();
    return this.#connectPromise;
  }

  /** The session `lost` with the connection, or a new one without it or when the agent refuses it. */
  async #openSession(client: AcpClient, lost: string | null): Promise<NewSessionResponse> {
    const { sessionParams } = this.#options;
    let session: NewSessionResponse | null = null;
    if (lost) {
      // Its options stay as they are, whatever they were at first.
      const { configOptions: _, ...params } = sessionParams ?? {};
      try {
        session = { ...(await client.resumeSession({ ...params, sessionId: lost })), sessionId: lost };
      } catch (err) {
        if (client.closed || !(err instanceof AcpError)) throw err;
      }
    }
    session ??= await client.newSession(sessionParams);
    if (client.closed) throw new Error("ACP transport closed");
    return session;
  }

  /** The conversation stays, and the next `connect()` or `send()` goes on with it. */
  #onConnectionLost(client: AcpClient, err: AcpError): void {
    if (this.#client !== client) return;
    this.#client = null;
    client.dispose();
    // Nothing more comes for the running turn and calls: end them. (A resumed session may still
    // say how a call went.)
    const interrupted = new Set<string>();
    for (const stream of this.#streams.values()) {
      if (!stream.ended && !this.#agentIdle) interrupted.add(stream.assistantId);
      stream.ended = true;
    }
    const messages = this.#snapshot.messages.map((m) => {
      const running = m.toolCalls.some((t) => !FINISHED.has(t.status));
      if (!running && !interrupted.has(m.id)) return m;
      const toolCalls = m.toolCalls.map((t) => (FINISHED.has(t.status) ? t : { ...t, status: "failed" }));
      return { ...m, toolCalls, ...(interrupted.has(m.id) ? { stopReason: "error" } : {}) };
    });
    this.#stream = null;
    this.#userIds.clear();
    this.#turnUsage = null;
    this.#agentIdle = true;
    this.#setState({ status: "error", error: err.message, messages });
  }

  /**
   * Connects to the transport, runs ACP `initialize`, and resumes an existing session
   * (`session/resume`), folding replayed updates into `messages`, `configOptions`,
   * `availableCommands`, `usage`, and `status` (`"streaming"` if the session is still running,
   * `"ready"` if idle).
   *
   * Merges `sessionParams` from the store constructor with `options` (per-call `options` win).
   * Tears down any previous client/session and clears `messages` before replaying. When it fails,
   * `messages` is empty as well: the next `send()` starts a new session.
   */
  async resume(sessionId: string, options: AcpResumeOptions = {}): Promise<string> {
    if (this.#disposed) {
      throw new Error("AcpSessionStore has been disposed");
    }

    this.#teardownClient();
    this.#setState({
      status: "connecting",
      sessionId: null,
      agentInfo: null,
      agentCapabilities: null,
      promptDelivery: [],
      configOptions: [],
      availableCommands: [],
      messages: [],
      pending: [],
      compactions: [],
      notices: [],
      usage: null,
      context: null,
      error: null,
    });

    const generation = this.#generation;
    const attempt = {};
    this.#connectAttempt = attempt;
    this.#connectPromise = (async () => {
      await Promise.resolve(); // so `finally` never runs before `#connectPromise` is assigned
      try {
        if (generation !== this.#generation) throw new Error("AcpSessionStore was reset while connecting");
        const transport = this.#options.createTransport();
        const client = new AcpClient(transport, this.#options.clientOptions);
        this.#client = client;
        client.onQuotaStatus((quota) => {
          if (this.#client === client) this.#setState({ quota });
        });
        // Subscribe before `resumeSession` so every replayed notification folds into state.
        let sawCommandsUpdate = false;
        client.onUpdate((n) => {
          if (n.sessionId === sessionId && this.#client === client) {
            if (n.update.sessionUpdate === "available_commands_update") sawCommandsUpdate = true;
            this.#onSessionUpdate(n.update);
          }
        });

        const initRes = await client.initialize();
        if (client.supportsQuota) client.quotaStatus().catch(() => {});
        const sessRes = await client.resumeSession({
          ...this.#options.sessionParams,
          ...options,
          sessionId,
        });
        if (generation !== this.#generation) throw new Error("AcpSessionStore was reset while connecting");

        this.#setState({
          status: this.#outstanding > 0 || !this.#agentIdle ? "streaming" : "ready",
          sessionId,
          agentInfo: initRes.info ?? null,
          agentCapabilities: initRes.capabilities ?? null,
          promptDelivery: client.promptDelivery,
          configOptions: sessRes.configOptions ?? this.#snapshot.configOptions,
          availableCommands: sawCommandsUpdate ? this.#snapshot.availableCommands : (sessRes.availableCommands ?? []),
          error: null,
        });
        client.onClose((err) => this.#onConnectionLost(client, err));
        return sessionId;
      } catch (err) {
        if (generation !== this.#generation) throw err;
        this.#teardownClient();
        const message = err instanceof Error ? err.message : String(err);
        // What was replayed belongs to a session that the next message does not go to.
        this.#setState({
          status: "error",
          error: message,
          messages: [],
          pending: [],
          compactions: [],
          notices: [],
          configOptions: [],
          availableCommands: [],
          usage: null,
          context: null,
        });
        throw err;
      } finally {
        if (this.#connectAttempt === attempt) this.#connectPromise = null;
      }
    })();
    return this.#connectPromise;
  }

  /**
   * Sends a user message (text or multimodal `ContentBlock[]`). It shows in `pending` until the
   * agent inserts it, then moves to `messages` followed by the assistant's reply, streamed in.
   *
   * While earlier messages are outstanding (the agent is working, or the first connect is still
   * running), `delivery` says where the message goes: `"steer"` joins the running turn, `"queue"`
   * waits for its own turn; it must be one the agent advertises (`promptDelivery`). Without
   * `delivery` it steers when the agent can steer, else it queues; an agent that advertises
   * neither cannot take it while working (`error` is set). On an idle session `delivery` is
   * dropped: the message simply starts a turn. Resolves when the message's turn ended (or it was
   * withdrawn); failures land in `error`. The result says whether the agent took the message: with
   * `false` it is neither in `messages` nor in `pending`, and nothing will send it later.
   */
  async send(content: string | ContentBlock[], options: AcpSendOptions = {}): Promise<boolean> {
    if (this.#disposed) return false;
    // The agent is working while earlier sends are outstanding or a resumed turn is still running;
    // `status` alone is "connecting" during the first connect.
    const working = this.#outstanding > 0 || !this.#agentIdle;
    let delivery: PromptDelivery | undefined;
    if (working && this.#client?.initializeResponse) {
      delivery = this.#pickDelivery(options.delivery, this.#client.promptDelivery);
      if (!delivery) return false;
    }

    const blocks: ContentBlock[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
    const entry: PendingSend = {
      id: `msg_${this.#msgSeq++}`,
      blocks,
      delivery: delivery ?? (working ? (options.delivery ?? null) : null),
      controller: new AbortController(),
      createdAt: Date.now(),
      inserted: false,
    };
    this.#sends.set(entry.id, entry);
    this.#outstanding++;
    this.#error = null;
    this.#setState({ status: "streaming", error: null, pending: this.#pendingView() });

    const generation = this.#generation;
    try {
      const sid = await this.connect();
      // `reset()` / `dispose()` meanwhile: this message belongs to a session that is gone.
      if (generation !== this.#generation || entry.controller.signal.aborted) return false;
      const client = this.#client!;
      if (working && delivery === undefined) {
        // Sent while the first connect was running: the agent's capabilities are known now.
        delivery = this.#pickDelivery(options.delivery, client.promptDelivery);
        if (!delivery) return false;
        entry.delivery = delivery;
        this.#setState({ pending: this.#pendingView() });
      }
      await client.prompt(sid, blocks, {
        ...(delivery ? { delivery } : {}),
        signal: entry.controller.signal,
        onInserted: (messageId) => this.#onInserted(entry, messageId),
      });
    } catch (err) {
      if (generation === this.#generation && !(err instanceof AcpError && err.code === REQUEST_CANCELLED)) {
        this.#error = err instanceof Error ? err.message : String(err);
        this.#setState({ error: this.#error });
      }
    } finally {
      if (generation === this.#generation) this.#settleSend(entry);
    }
    return entry.inserted;
  }

  /**
   * The delivery of a message sent while the agent works: the requested one, else steer when
   * the agent can steer, else queue. An agent that takes neither cannot accept the message now:
   * `error` is set and `undefined` returned.
   */
  #pickDelivery(
    requested: PromptDelivery | undefined,
    supported: readonly PromptDelivery[],
  ): PromptDelivery | undefined {
    const delivery =
      requested ?? (supported.includes("steer") ? "steer" : supported.includes("queue") ? "queue" : undefined);
    if (delivery === undefined) {
      this.#setState({
        error: "The agent is still working and cannot take another message until it is done.",
      });
    }
    return delivery;
  }

  #settleSend(entry: PendingSend): void {
    if (this.#sends.delete(entry.id)) this.#setState({ pending: this.#pendingView() });
    this.#outstanding--;
    if (this.#outstanding > 0) return;
    const error = this.#error;
    this.#error = null;
    this.#setState(
      error !== null
        ? // The agent may work on without this message: that turn can still be cancelled.
          { status: this.#client && !this.#agentIdle ? "streaming" : "error", error }
        : this.#client
          ? { status: this.#agentIdle ? "ready" : "streaming" }
          : { status: this.#snapshot.error === null ? "idle" : "error" }, // lost right after the turn
    );
  }

  /**
   * Withdraws a pending message (by its `pending[].id`) the agent has not inserted yet
   * (`$/cancel_request`). Once it is inserted, withdrawing has no effect.
   */
  withdraw(pendingId: string): void {
    this.#sends.get(pendingId)?.controller.abort();
  }

  /**
   * Cancels the running turn (`session/cancel`). Pending steered and queued messages stay
   * pending: the agent inserts them next. Withdraw them first to drop them too.
   */
  async cancel(): Promise<void> {
    if (this.#client && this.#snapshot.sessionId) {
      await this.#client.cancel(this.#snapshot.sessionId);
    }
  }

  #pendingView(): AcpPendingMessage[] {
    return Array.from(this.#sends.values(), (e) => ({
      id: e.id,
      ...userParts(e.blocks),
      delivery: e.delivery,
      createdAt: e.createdAt,
    }));
  }

  /** The user message with the id the agent gave it, if this connection inserted it. */
  #userMessage(messageId: string): AcpUiMessage | undefined {
    const id = this.#userIds.get(messageId);
    return id === undefined ? undefined : this.#snapshot.messages.find((m) => m.id === id);
  }

  /** The agent answered `session/prompt`: the message is in the conversation. */
  #onInserted(entry: PendingSend, messageId: string): void {
    entry.inserted = true;
    if (!this.#sends.delete(entry.id)) return;
    if (!this.#userMessage(messageId)) {
      this.#appendUserMessage(messageId || entry.id, entry.blocks);
    } else {
      this.#setState({ pending: this.#pendingView() });
    }
    if (messageId) this.#sent.set(messageId, entry.blocks);
  }

  /**
   * A `user_message_chunk` update (typically during `session/resume` or v1 `session/load` replay):
   * appends chunks into the matching user message (by `messageId`, or the trailing user message
   * when `messageId` is empty) or starts a new user message.
   */
  #onUserMessageChunk(messageId: string, content: ContentBlock): void {
    const msgs = this.#snapshot.messages;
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
      this.#setState({ messages: msgs.map((m, i) => (i === matchIdx ? updated : m)) });
      return;
    }
    this.#appendUserMessage(messageId || `msg_${this.#msgSeq++}`, [content]);
  }

  /**
   * A `user_message` update: the agent inserted a message, possibly before answering its
   * `session/prompt` (or one from another client of the same session). For a message that is
   * there already, `content` is its new content.
   */
  #onUserMessage(messageId: string, content?: ContentBlock[] | null): void {
    const msgs = this.#snapshot.messages;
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
      this.#setState({ messages: msgs.map((m) => (m === known ? updated : m)) });
      return;
    }
    // Which pending send this is only shows with its response (`#onInserted`, matched by
    // request): until then it stays in `pending` too, usually for a moment.
    this.#appendUserMessage(messageId, content ?? []);
  }

  /** Appends an inserted user message; the agent's next output starts a new assistant message. */
  #appendUserMessage(messageId: string, blocks: ContentBlock[]): void {
    let id = messageId;
    while (this.#snapshot.messages.some((m) => m.id === id)) id = `msg_${this.#msgSeq++}`;
    this.#userIds.set(messageId, id);
    const userMsg: AcpUiMessage = {
      id,
      role: "user",
      ...userParts(blocks),
      thoughts: "",
      toolCalls: [],
      createdAt: Date.now(),
    };
    this.#setState({
      pending: this.#pendingView(),
      messages: [...this.#snapshot.messages, userMsg],
    });
    this.#stream = null;
  }

  /** Closes a notice. */
  dismissNotice = (id: string): void => {
    const notices = this.#snapshot.notices.filter((notice) => notice.id !== id);
    if (notices.length !== this.#snapshot.notices.length) this.#setState({ notices });
  };

  #onNotice(severity: NoticeSeverity, title: string, description?: string): void {
    if (typeof title !== "string" || !title) return;
    const { notices } = this.#snapshot;
    const same = notices.find((n) => n.severity === severity && n.title === title && n.description === description);
    if (same) {
      this.#setState({ notices: notices.map((n) => (n === same ? { ...n, count: n.count + 1 } : n)) });
      return;
    }
    const notice: AcpUiNotice = {
      id: `notice_${this.#noticeSeq++}`,
      severity,
      title,
      ...(description ? { description } : {}),
      count: 1,
      createdAt: Date.now(),
    };
    this.#setState({ notices: [...notices, notice].slice(-MAX_NOTICES) });
  }

  /** Changes a compaction; the first update with an id puts it behind what has come so far. */
  #patchCompaction(id: string, patch: (compaction: AcpUiCompaction) => AcpUiCompaction): void {
    if (typeof id !== "string" || !id) return;
    const { compactions, messages } = this.#snapshot;
    if (compactions.some((c) => c.id === id)) {
      this.#setState({ compactions: compactions.map((c) => (c.id === id ? patch(c) : c)) });
      return;
    }
    const first: AcpUiCompaction = {
      id,
      status: "in_progress",
      summary: "",
      after: messages.at(-1)?.id ?? null,
      createdAt: Date.now(),
    };
    this.#setState({ compactions: [...compactions, patch(first)] });
    // What the agent says from here on comes behind it.
    this.#stream = null;
  }

  #startAssistantMessage(): AssistantStream {
    if (this.#earlyRun) this.#onRunning();
    const id = `msg_${this.#msgSeq++}`;
    const stream = { assistantId: id, messages: new MessageParts(), thoughts: new MessageParts(), ended: false };
    this.#stream = stream;
    this.#streams.set(id, stream);
    this.#setState({
      messages: [
        ...this.#snapshot.messages,
        { id, role: "assistant", text: "", thoughts: "", toolCalls: [], images: [], createdAt: Date.now() },
      ],
    });
    return stream;
  }

  #patchAssistant(updater: (cur: AcpUiMessage) => AcpUiMessage, stream = this.#currentStream()): void {
    const id = stream.assistantId;
    this.#setState({ messages: this.#snapshot.messages.map((m) => (m.id === id ? updater(m) : m)) });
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
    const { messages } = this.#snapshot;
    for (let i = messages.length - 1; i >= 0; i--) {
      const call = messages[i]!.toolCalls.find((t) => t.toolCallId === toolCallId);
      const stream = call && this.#streams.get(messages[i]!.id);
      if (!stream) continue;
      // An agent that does not keep to that and uses the id of a finished call again: a new call.
      const again = stream.ended && FINISHED.has(call.status) && (status === "pending" || status === "in_progress");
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
    if (known?.ended && (!messageId || !this.#agentIdle)) known = undefined;
    if (content === undefined || (!known && !content?.length)) return;
    const stream = known ?? this.#currentStream();
    stream[kind].replace(messageId, content);
    this.#showParts(stream, true);
  }

  /** The agent works on a turn. */
  #onRunning(): void {
    this.#earlyRun = false;
    if (this.#agentIdle) {
      this.#agentIdle = false;
      this.#turnUsage = null;
    }
    // Also after a message that failed: another client's turn, or the agent goes on by itself.
    const { status } = this.#snapshot;
    if (this.#client && (status === "ready" || (status === "error" && this.#snapshot.sessionId)))
      this.#setState({ status: "streaming", error: null });
  }

  #onSessionUpdate(u: SessionUpdate): void {
    callSafely(this.#options.onUpdate, u);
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
        }
        break;
      case "config_option_update":
        this.#setState({ configOptions: u.configOptions });
        break;
      case "available_commands_update":
        this.#setState({ availableCommands: u.availableCommands ?? [] });
        break;
      case "usage_update":
        this.#setState({ context: applyUsageUpdate(this.#snapshot.context, u) });
        break;
      case "notice":
        this.#onNotice(u.severity, u.title, u.description || undefined);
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
        if (!this.#agentIdle) this.#turnUsage = addUsage(this.#turnUsage, u.usage);
        break;
      case "state_update":
        if (u.state === "idle") {
          // The turn's `token_usage` updates are its usage; the idle state's `usage` only
          // from an agent that sent none (one in transition sends both, for the same tokens).
          const usage = this.#turnUsage ?? u.usage;
          // A message steered in last may have got no output of its own: the turn ends with the
          // assistant message before it.
          let last = this.#stream;
          for (const stream of this.#streams.values()) {
            if (!this.#stream && !stream.ended) last = stream;
            stream.ended = true;
          }
          if (last) {
            const stopReason = u.stopReason ?? "end_turn";
            this.#patchAssistant((m) => ({ ...m, stopReason, ...(usage ? { usage } : {}) }), last);
          }
          const nextStatus =
            this.#outstanding === 0 && this.#snapshot.status === "streaming" ? ("ready" as const) : undefined;
          if (usage || nextStatus) {
            this.#setState({
              ...(usage ? { usage } : {}),
              ...(nextStatus ? { status: nextStatus } : {}),
            });
          }
          // The turn is over: anything after it (the next turn) starts a new assistant message.
          this.#stream = null;
          this.#turnUsage = null;
          this.#agentIdle = true;
          this.#earlyRun = false;
        } else {
          // Nobody asked for a turn right behind `session/new`: it must not block `send()` before
          // it shows something, its end may never come.
          this.#earlyRun =
            this.#connectPromise !== null && this.#snapshot.sessionId !== null && !this.#snapshot.messages.length;
          if (!this.#earlyRun) this.#onRunning();
        }
        break;
    }
  }

  #currentStream(): AssistantStream {
    return this.#stream ?? this.#startAssistantMessage();
  }

  /**
   * **UNSTABLE**: asks the agent for its quota snapshot again (e.g. when a quota panel opens);
   * the result lands in `quota`. Does nothing for an agent without `quota`; failures are ignored.
   */
  async refreshQuota(): Promise<void> {
    const client = this.#client;
    if (!client?.supportsQuota) return;
    await client.quotaStatus().catch(() => {});
  }

  /** Updates an ACP session config option (e.g. `"model"`). */
  async setConfigOption(configId: string, value: string | boolean): Promise<void> {
    const sid = await this.connect();
    const res = await this.#client!.setConfigOption(sid, configId, value);
    if (res?.configOptions) {
      this.#setState({ configOptions: res.configOptions });
    }
  }

  /** Convenience shortcut for switching the active model via `session/set_config_option`. */
  async setModel(modelId: string): Promise<void> {
    await this.connect();
    const modelOpt = this.#snapshot.configOptions.find((opt) => opt.type === "select" && opt.category === "model");
    return this.setConfigOption(modelOpt?.configId ?? "model", modelId);
  }

  /** Closes the current session, clears UI messages, and resets to `"idle"`. */
  reset(): void {
    this.#teardownClient();
    this.#setState({
      status: "idle",
      sessionId: null,
      agentInfo: null,
      agentCapabilities: null,
      promptDelivery: [],
      configOptions: [],
      availableCommands: [],
      messages: [],
      pending: [],
      compactions: [],
      notices: [],
      usage: null,
      context: null,
      quota: null,
      error: null,
    });
  }

  #teardownClient(): void {
    this.#generation++;
    this.#connectPromise = null;
    this.#connectAttempt = null;
    this.#sends.clear(); // closing the connection drops them on the agent too
    this.#userIds.clear();
    this.#outstanding = 0;
    this.#error = null;
    this.#stream = null;
    this.#streams.clear();
    this.#sent.clear();
    this.#earlyRun = false;
    this.#turnUsage = null;
    this.#agentIdle = true;
    if (this.#client) {
      try {
        this.#client.dispose();
      } catch {
        // ignore
      }
      this.#client = null;
    }
  }

  /**
   * The connected client (`null` without a connection, or until the session goes on; another one
   * after each reconnect), for what
   * the store has no method for, e.g. an agent's extension methods.
   */
  get client(): AcpClient | null {
    return this.isConnected && this.#snapshot.status !== "connecting" ? this.#client : null;
  }

  /** Whether there is a connection now. After a loss it is `false`, while `sessionId` stays. */
  get isConnected(): boolean {
    return this.#client !== null && this.#snapshot.sessionId !== null;
  }

  /** `true` once `dispose()` has been called; a disposed store can no longer connect. */
  get isDisposed(): boolean {
    return this.#disposed;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#teardownClient();
    this.#listeners.clear();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}
