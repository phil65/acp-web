/// <reference lib="esnext.disposable" preserve="true" />
import {
  AcpClient,
  type AcpClientOptions,
  type CollectedToolCall,
} from "./client.js";
import type {
  AcpTransport,
  ConfigOption,
  ContentBlock,
  ImplementationInfo,
  NewSessionParams,
  SessionUpdate,
  StopReason,
  UsageInfo,
} from "./protocol.js";

export type AcpSessionStatus = "idle" | "connecting" | "ready" | "streaming" | "error";

export interface AcpUiMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  thoughts: string;
  toolCalls: CollectedToolCall[];
  images: { data: string; mimeType: string }[];
  stopReason?: StopReason;
  usage?: UsageInfo;
  createdAt: number;
}

export interface AcpSessionSnapshot {
  status: AcpSessionStatus;
  sessionId: string | null;
  agentInfo: ImplementationInfo | null;
  configOptions: ConfigOption[];
  messages: readonly AcpUiMessage[];
  usage: UsageInfo | null;
  error: string | null;
}

export interface AcpSessionStoreOptions {
  /** Factory that creates a fresh `AcpTransport` when connecting/reconnecting. */
  createTransport: () => AcpTransport;
  /** Optional `AcpClient` options (`clientInfo`, `mcpHandlers`, `onPermissionRequest`). */
  clientOptions?: AcpClientOptions;
  /** Optional `session/new` params (`cwd`, `systemPrompt`, `model`, `mcpServers`). */
  sessionParams?: NewSessionParams;
  /** Optional raw `SessionUpdate` observer hook. */
  onUpdate?: (update: SessionUpdate) => void;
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
  #msgSeq = 1;
  #disposed = false;

  #snapshot: AcpSessionSnapshot = {
    status: "idle",
    sessionId: null,
    agentInfo: null,
    configOptions: [],
    messages: [],
    usage: null,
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
    for (const cb of this.#listeners) cb();
  }

  /** Connects to the transport, runs ACP `initialize`, and opens a new session. */
  async connect(): Promise<string> {
    if (this.#disposed) {
      throw new Error("AcpSessionStore has been disposed");
    }
    if (this.#client && this.#snapshot.sessionId) {
      return this.#snapshot.sessionId;
    }
    if (this.#connectPromise) return this.#connectPromise;

    this.#setState({ status: "connecting", error: null });

    this.#connectPromise = (async () => {
      try {
        const transport = this.#options.createTransport();
        const client = new AcpClient(transport, this.#options.clientOptions);
        this.#client = client;

        const initRes = await client.initialize();
        const sessRes = await client.newSession(this.#options.sessionParams);

        this.#setState({
          status: "ready",
          sessionId: sessRes.sessionId,
          agentInfo: initRes.agentInfo ?? null,
          configOptions: sessRes.configOptions ?? [],
          error: null,
        });
        return sessRes.sessionId;
      } catch (err) {
        this.#teardownClient();
        const message = err instanceof Error ? err.message : String(err);
        this.#setState({ status: "error", error: message });
        throw err;
      } finally {
        this.#connectPromise = null;
      }
    })();

    return this.#connectPromise;
  }

  /** Sends a user prompt (text or multimodal `ContentBlock[]`) and streams assistant updates into `messages`. */
  async send(content: string | ContentBlock[]): Promise<void> {
    if (this.#disposed) return;
    if (this.#snapshot.status === "streaming") return;

    const blocks: ContentBlock[] =
      typeof content === "string" ? [{ type: "text", text: content }] : content;
    const userText = blocks
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    const userImages = blocks
      .filter((b): b is { type: "image"; data: string; mimeType: string } => b.type === "image")
      .map((b) => ({ data: b.data, mimeType: b.mimeType }));

    const userMsg: AcpUiMessage = {
      id: `msg_${this.#msgSeq++}`,
      role: "user",
      text: userText,
      thoughts: "",
      toolCalls: [],
      images: userImages,
      createdAt: Date.now(),
    };
    const assistantId = `msg_${this.#msgSeq++}`;
    const assistantMsg: AcpUiMessage = {
      id: assistantId,
      role: "assistant",
      text: "",
      thoughts: "",
      toolCalls: [],
      images: [],
      createdAt: Date.now(),
    };

    this.#setState({
      status: "streaming",
      error: null,
      messages: [...this.#snapshot.messages, userMsg, assistantMsg],
    });

    const patchAssistant = (updater: (cur: AcpUiMessage) => AcpUiMessage) => {
      const next = this.#snapshot.messages.map((m) => (m.id === assistantId ? updater(m) : m));
      this.#setState({ messages: next });
    };

    try {
      const sid = await this.connect();
      const client = this.#client!;
      this.#setState({ status: "streaming" });

      const turn = await client.prompt(sid, blocks, {
        onUpdate: (u) => {
          this.#options.onUpdate?.(u);
          switch (u.sessionUpdate) {
            case "agent_message_chunk":
              if (u.content.type === "text") {
                const chunk = u.content.text;
                patchAssistant((m) => ({ ...m, text: m.text + chunk }));
              } else if (u.content.type === "image") {
                const img = { data: u.content.data, mimeType: u.content.mimeType };
                patchAssistant((m) => ({ ...m, images: [...m.images, img] }));
              }
              break;
            case "agent_thought_chunk":
              if (u.content.type === "text") {
                const chunk = u.content.text;
                patchAssistant((m) => ({ ...m, thoughts: m.thoughts + chunk }));
              }
              break;
            case "tool_call":
              patchAssistant((m) => ({
                ...m,
                toolCalls: [
                  ...m.toolCalls,
                  {
                    toolCallId: u.toolCallId,
                    title: u.title,
                    status: u.status,
                    rawInput: u.rawInput,
                    content: [],
                  },
                ],
              }));
              break;
            case "tool_call_update":
              patchAssistant((m) => {
                const idx = m.toolCalls.findIndex((t) => t.toolCallId === u.toolCallId);
                const newContent = u.content ? u.content.map((c) => c.content) : [];
                const newImages = newContent
                  .filter((b): b is { type: "image"; data: string; mimeType: string } => b.type === "image")
                  .map((b) => ({ data: b.data, mimeType: b.mimeType }));
                const updatedTools = [...m.toolCalls];
                if (idx >= 0) {
                  const prev = updatedTools[idx]!;
                  updatedTools[idx] = {
                    ...prev,
                    title: u.title ?? prev.title,
                    status: u.status ?? prev.status,
                    rawInput: u.rawInput !== undefined ? u.rawInput : prev.rawInput,
                    rawOutput: u.rawOutput !== undefined ? u.rawOutput : prev.rawOutput,
                    content: [...prev.content, ...newContent],
                  };
                } else {
                  updatedTools.push({
                    toolCallId: u.toolCallId,
                    title: u.title ?? u.toolCallId,
                    status: u.status ?? "in_progress",
                    rawInput: u.rawInput,
                    rawOutput: u.rawOutput,
                    content: newContent,
                  });
                }
                return {
                  ...m,
                  toolCalls: updatedTools,
                  images: newImages.length > 0 ? [...m.images, ...newImages] : m.images,
                };
              });
              break;
            case "config_option_update":
              this.#setState({ configOptions: u.configOptions });
              break;
            case "usage_update":
              this.#setState({ usage: u.usage });
              patchAssistant((m) => ({ ...m, usage: u.usage }));
              break;
          }
        },
      });

      patchAssistant((m) => ({
        ...m,
        text: m.text || turn.text,
        stopReason: turn.stopReason,
        usage: turn.usage ?? m.usage,
      }));
      this.#setState({
        status: "ready",
        usage: turn.usage ?? this.#snapshot.usage,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#setState({ status: "error", error: message });
    }
  }

  /** Cancels any in-flight streaming turn. */
  async cancel(): Promise<void> {
    if (this.#client && this.#snapshot.sessionId) {
      await this.#client.cancel(this.#snapshot.sessionId);
    }
  }

  /** Updates an ACP session config option (e.g. `"model"`). */
  async setConfigOption(configId: string, value: string): Promise<void> {
    const sid = await this.connect();
    const res = await this.#client!.setConfigOption(sid, configId, value);
    if (res?.configOptions) {
      this.#setState({ configOptions: res.configOptions });
    }
  }

  /** Convenience shortcut for switching the active model via `session/set_config_option`. */
  setModel(modelId: string): Promise<void> {
    return this.setConfigOption("model", modelId);
  }

  /** Closes the current session, clears UI messages, and resets to `"idle"`. */
  reset(): void {
    this.#teardownClient();
    this.#setState({
      status: "idle",
      sessionId: null,
      agentInfo: null,
      configOptions: [],
      messages: [],
      usage: null,
      error: null,
    });
  }

  #teardownClient(): void {
    if (this.#client) {
      try {
        this.#client.dispose();
      } catch {
        // ignore
      }
      this.#client = null;
    }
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
