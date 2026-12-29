/// <reference lib="esnext.disposable" preserve="true" />
import { callSafely } from "./callbacks.js";
import { AcpClient, type AcpClientOptions, type NewSessionOptions, type ResumeSessionOptions } from "./client.js";
import {
  AcpError,
  REQUEST_CANCELLED,
  applyUsageUpdate,
  type AcpTransport,
  type AgentCapabilities,
  type AvailableCommand,
  type ContentBlock,
  type Implementation,
  type NoticeSeverity,
  type PromptDelivery,
  type NewSessionResponse,
  type QuotaStatusResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type SessionUpdateNotification,
  type StateUpdate,
  type SubagentUpdate,
  type Usage,
  type UsageState,
} from "./protocol.js";
import { Transcript, userParts, type AcpUiCompaction, type AcpUiMessage, type AcpUiResource } from "./transcript.js";

export { RESOURCE_META_KEY } from "./transcript.js";
export type { AcpUiCompaction, AcpUiMessage, AcpUiResource } from "./transcript.js";

export type AcpSessionStatus = "idle" | "connecting" | "ready" | "streaming" | "error";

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
  /** The `sessionId` of the subagent it comes from. */
  subagent?: string;
  /** How often it came. */
  count: number;
  createdAt: number;
}

/**
 * A subagent whose work the agent shows (`subagent_update`): a session of its own, which only its
 * parent gives work. It stays when that work is done, and may get more.
 */
export interface AcpUiSubagent {
  sessionId: string;
  /** The session that it works for: the store's own or another subagent's. */
  parentSessionId: string;
  title: string | null;
  /** Its role or purpose, Markdown. */
  description: string | null;
  /** Its directory; `null`: its parent's. */
  cwd: string | null;
  /**
   * What the agent last said about its work. `null`: nothing is known now, such as after the
   * connection was lost or in a replayed conversation.
   */
  state: StateUpdate | null;
  /** Whether `cancelSubagent()` can stop its work. */
  cancellable: boolean;
  /** Its conversation. It begins with its task, a message with the role `session`. */
  messages: readonly AcpUiMessage[];
  compactions: readonly AcpUiCompaction[];
  /** Its options (model, …), only to show: the client can't change them. */
  configOptions: readonly SessionConfigOption[];
  context: UsageState | null;
  /** The message of its parent that it follows; `null` before the first one. */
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
  /**
   * The agent's subagents and theirs, in the order they were announced; `parentSessionId` and
   * `after` say where each belongs. A subagent's work is only here, not in `messages`.
   */
  subagents: readonly AcpUiSubagent[];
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
  /** Optional raw `SessionUpdate` observer hook, for the session itself (not its subagents). */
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

/** Whether an optional capability is there: an object, usually `{}`. */
const isMarker = (value: unknown): boolean => typeof value === "object" && value !== null && !Array.isArray(value);

/** Notices kept at once; an older one goes for a new one. */
export const MAX_NOTICES = 5;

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
  #disposed = false;
  /** Sent messages not inserted yet, in send order. */
  readonly #sends = new Map<string, PendingSend>();
  /** `send()` calls not settled yet. */
  #outstanding = 0;
  #error: string | null = null;
  /** Bumped by `reset()` / `dispose()`: sends of an earlier generation no longer touch the state. */
  #generation = 0;
  readonly #transcript = new Transcript({
    // A new message may be one that was pending until now.
    change: (patch) => {
      const more = patch.messages && patch.messages.length !== this.#snapshot.messages.length;
      this.#setState({ ...patch, ...(more ? { pending: this.#pendingView() } : {}) });
    },
    output: () => {
      if (this.#earlyRun) this.#onRunning();
    },
  });
  /** The subagents of the session that is open, by session id. */
  readonly #subagents = new Map<string, Transcript>();
  /** The sessions whose past is still coming (`resume()` with a replay). */
  readonly #replaying = new Set<string>();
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
    subagents: [],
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
          if (this.#client === client) this.#route(n, sessRes.sessionId);
        });
        offEarly();
        // Another session's messages, tool calls and subagents: nothing there changes any more.
        if (!resumed) {
          this.#transcript.endToolCalls();
          this.#subagents.clear();
        }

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
        for (const n of early) {
          const own = n.sessionId === sessRes.sessionId;
          if (own && n.update.sessionUpdate === "config_option_update" && optionsSet) continue;
          this.#route(n, sessRes.sessionId);
        }
        return sessRes.sessionId;
      } catch (err) {
        // After `reset()` / `dispose()` the failure belongs to a client that is already gone.
        if (generation !== this.#generation) throw err;
        this.#teardownClient(); // the subagents stay: the next attempt may go on with their session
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
    // Nothing more comes for the running turn and calls: end them. How a subagent's work went is
    // not known: it stays as it is.
    const messages = this.#transcript.interrupt();
    for (const transcript of this.#subagents.values()) transcript.disconnect();
    const subagents = this.#snapshot.subagents.map((s) => ({ ...s, state: null, cancellable: false }));
    this.#setState({ status: "error", error: err.message, messages, subagents });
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
    this.#transcript.reset();
    this.#subagents.clear();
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
      subagents: [],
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
        const { replayFrom } = { ...this.#options.sessionParams, ...options } as AcpResumeOptions;
        if (replayFrom) this.#replaying.add(sessionId);
        client.onUpdate((n) => {
          if (this.#client !== client) return;
          if (n.sessionId === sessionId && n.update.sessionUpdate === "available_commands_update")
            sawCommandsUpdate = true;
          this.#route(n, sessionId);
        });

        const initRes = await client.initialize();
        if (client.supportsQuota) client.quotaStatus().catch(() => {});
        const sessRes = await client.resumeSession({
          ...this.#options.sessionParams,
          ...options,
          sessionId,
        });
        if (generation !== this.#generation) throw new Error("AcpSessionStore was reset while connecting");
        this.#replaying.clear(); // the past comes before the answer

        this.#setState({
          status: this.#outstanding > 0 || !this.#transcript.idle ? "streaming" : "ready",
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
        this.#transcript.reset();
        this.#subagents.clear();
        this.#setState({
          status: "error",
          error: message,
          messages: [],
          pending: [],
          compactions: [],
          subagents: [],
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
    const working = this.#outstanding > 0 || !this.#transcript.idle;
    let delivery: PromptDelivery | undefined;
    if (working && this.#client?.initializeResponse) {
      delivery = this.#pickDelivery(options.delivery, this.#client.promptDelivery);
      if (!delivery) return false;
    }

    const blocks: ContentBlock[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
    const entry: PendingSend = {
      id: this.#transcript.nextId(),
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
          { status: this.#client && !this.#transcript.idle ? "streaming" : "error", error }
        : this.#client
          ? { status: this.#transcript.idle ? "ready" : "streaming" }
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

  /**
   * Stops the work of a subagent (`session/cancel` for its session), and nothing else. Only one that
   * is `cancellable`: for another one it does nothing.
   */
  async cancelSubagent(sessionId: string): Promise<void> {
    if (this.#client && this.#snapshot.subagents.find((s) => s.sessionId === sessionId)?.cancellable)
      await this.#client.cancel(sessionId);
  }

  #pendingView(): AcpPendingMessage[] {
    return Array.from(this.#sends.values(), (e) => ({
      id: e.id,
      ...userParts(e.blocks),
      delivery: e.delivery,
      createdAt: e.createdAt,
    }));
  }

  /** The agent answered `session/prompt`: the message is in the conversation. */
  #onInserted(entry: PendingSend, messageId: string): void {
    entry.inserted = true;
    if (!this.#sends.delete(entry.id)) return;
    if (!this.#transcript.inserted(messageId, entry.id, entry.blocks)) this.#setState({ pending: this.#pendingView() });
  }

  /** Closes a notice. */
  dismissNotice = (id: string): void => {
    const notices = this.#snapshot.notices.filter((notice) => notice.id !== id);
    if (notices.length !== this.#snapshot.notices.length) this.#setState({ notices });
  };

  #onNotice(severity: NoticeSeverity, title: string, description?: string, subagent?: string): void {
    if (typeof title !== "string" || !title) return;
    const { notices } = this.#snapshot;
    const same = notices.find(
      (n) => n.severity === severity && n.title === title && n.description === description && n.subagent === subagent,
    );
    if (same) {
      this.#setState({ notices: notices.map((n) => (n === same ? { ...n, count: n.count + 1 } : n)) });
      return;
    }
    const notice: AcpUiNotice = {
      id: `notice_${this.#noticeSeq++}`,
      severity,
      title,
      ...(description ? { description } : {}),
      ...(subagent ? { subagent } : {}),
      count: 1,
      createdAt: Date.now(),
    };
    this.#setState({ notices: [...notices, notice].slice(-MAX_NOTICES) });
  }

  /** The agent works on a turn. */
  #onRunning(): void {
    this.#earlyRun = false;
    this.#transcript.running();
    // Also after a message that failed: another client's turn, or the agent goes on by itself.
    const { status } = this.#snapshot;
    if (this.#client && (status === "ready" || (status === "error" && this.#snapshot.sessionId)))
      this.#setState({ status: "streaming", error: null });
  }

  /** Hands an update to the conversation it belongs to: the session's own or a subagent's. */
  #route({ sessionId, update }: SessionUpdateNotification, own: string): void {
    const subagent = this.#subagents.get(sessionId);
    if (sessionId !== own && !subagent) return;
    if (update.sessionUpdate === "subagent_update") this.#onSubagent(sessionId, update, own);
    if (sessionId === own) this.#onSessionUpdate(update);
    else this.#onSubagentUpdate(sessionId, subagent!, update);
    if (update.sessionUpdate === "replay_complete") {
      this.#replaying.delete(sessionId);
      subagent?.breakMessage(); // what it says from here on is new
    }
  }

  #patchSubagent(sessionId: string, patch: Partial<AcpUiSubagent>): void {
    this.#setState({
      subagents: this.#snapshot.subagents.map((s) => (s.sessionId === sessionId ? { ...s, ...patch } : s)),
    });
  }

  /** `parent` announces a subagent, or says something new about it. */
  #onSubagent(parent: string, u: SubagentUpdate, own: string): void {
    const { sessionId } = u;
    if (typeof sessionId !== "string" || !sessionId || sessionId === own || sessionId === parent) return;
    if (!this.#subagents.has(sessionId)) {
      const transcript = new Transcript({ change: (patch) => this.#patchSubagent(sessionId, patch) });
      this.#subagents.set(sessionId, transcript);
      if (this.#replaying.has(parent)) this.#replaying.add(sessionId);
      const above = this.#subagents.get(parent) ?? this.#transcript;
      const subagent: AcpUiSubagent = {
        sessionId,
        parentSessionId: parent,
        title: null,
        description: null,
        cwd: null,
        state: null,
        cancellable: false,
        ...transcript.state,
        configOptions: [],
        context: null,
        after: above.state.messages.at(-1)?.id ?? null,
        createdAt: Date.now(),
      };
      // One of an earlier session may have had the same id.
      const others = this.#snapshot.subagents.filter((s) => s.sessionId !== sessionId);
      this.#setState({ subagents: [...others, subagent] });
      above.breakMessage(); // what the parent says next comes behind it
    } else if (this.#snapshot.subagents.find((s) => s.sessionId === sessionId)?.parentSessionId !== parent) {
      return; // a subagent never moves to another parent
    }
    // While the parent's past is replayed, neither says how it is now.
    const current = !this.#replaying.has(parent);
    this.#patchSubagent(sessionId, {
      ...(u.title !== undefined ? { title: u.title } : {}),
      ...(u.description !== undefined ? { description: u.description } : {}),
      ...(u.cwd !== undefined ? { cwd: u.cwd } : {}),
      ...(current && u.capabilities !== undefined ? { cancellable: isMarker(u.capabilities?.cancel) } : {}),
    });
    if (current && u.state !== undefined) this.#onSubagentState(sessionId, u.state);
  }

  /** A subagent's state, which comes twice: on its own session and on its parent's. */
  #onSubagentState(sessionId: string, state: StateUpdate | null): void {
    const transcript = this.#subagents.get(sessionId)!;
    if (state?.state === "idle") {
      transcript.end(state);
      if (state.stopReason === "cancelled") transcript.cancelToolCalls(state);
    } else if (state?.state === "running" || state?.state === "requires_action") {
      transcript.running();
    }
    this.#patchSubagent(sessionId, { state });
  }

  #onSubagentUpdate(sessionId: string, transcript: Transcript, u: SessionUpdate): void {
    switch (u.sessionUpdate) {
      case "state_update": {
        const { sessionUpdate: _, ...state } = u;
        this.#onSubagentState(sessionId, state as StateUpdate);
        break;
      }
      case "config_option_update":
        if (!this.#replaying.has(sessionId)) this.#patchSubagent(sessionId, { configOptions: u.configOptions });
        break;
      case "usage_update": {
        const before = this.#snapshot.subagents.find((s) => s.sessionId === sessionId)?.context ?? null;
        this.#patchSubagent(sessionId, { context: applyUsageUpdate(before, u) });
        break;
      }
      case "notice":
        this.#onNotice(u.severity, u.title, u.description || undefined, sessionId);
        break;
      default:
        transcript.handle(u);
    }
  }

  #onSessionUpdate(u: SessionUpdate): void {
    callSafely(this.#options.onUpdate, u);
    switch (u.sessionUpdate) {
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
      case "state_update":
        if (u.state === "idle") {
          const usage = this.#transcript.end(u);
          const nextStatus =
            this.#outstanding === 0 && this.#snapshot.status === "streaming" ? ("ready" as const) : undefined;
          if (usage || nextStatus) {
            this.#setState({
              ...(usage ? { usage } : {}),
              ...(nextStatus ? { status: nextStatus } : {}),
            });
          }
          this.#earlyRun = false;
        } else {
          // Nobody asked for a turn right behind `session/new`: it must not block `send()` before
          // it shows something, its end may never come.
          this.#earlyRun =
            this.#connectPromise !== null && this.#snapshot.sessionId !== null && !this.#snapshot.messages.length;
          if (!this.#earlyRun) this.#onRunning();
        }
        break;
      default:
        this.#transcript.handle(u);
    }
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
    this.#transcript.reset();
    this.#subagents.clear();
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
      subagents: [],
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
    this.#transcript.endSession();
    this.#replaying.clear();
    this.#outstanding = 0;
    this.#error = null;
    this.#earlyRun = false;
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
