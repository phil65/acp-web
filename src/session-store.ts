/// <reference lib="esnext.disposable" preserve="true" />
import {
  AcpClient,
  type AcpClientOptions,
  type CollectedToolCall,
  type NewSessionOptions,
} from "./client.js";
import type {
  AcpTransport,
  AgentCapabilities,
  ContentBlock,
  Implementation,
  SessionConfigOption,
  SessionUpdate,
  StopReason,
  Usage,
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
  usage?: Usage;
  createdAt: number;
}

export interface AcpSessionSnapshot {
  status: AcpSessionStatus;
  sessionId: string | null;
  agentInfo: Implementation | null;
  agentCapabilities: AgentCapabilities | null;
  configOptions: SessionConfigOption[];
  messages: readonly AcpUiMessage[];
  usage: Usage | null;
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
  #msgSeq = 1;
  #disposed = false;

  #snapshot: AcpSessionSnapshot = {
    status: "idle",
    sessionId: null,
    agentInfo: null,
    agentCapabilities: null,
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
          agentInfo: initRes.info ?? null,
          agentCapabilities: initRes.capabilities ?? null,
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

    const chunkedMessages = new Set<string>();
    const chunkedThoughts = new Set<string>();
    const messageImages: { data: string; mimeType: string }[] = [];

    try {
      const sid = await this.connect();
      const client = this.#client!;
      this.#setState({ status: "streaming" });

      const turn = await client.prompt(sid, blocks, {
        onUpdate: (u) => {
          this.#options.onUpdate?.(u);
          switch (u.sessionUpdate) {
            case "agent_message_chunk":
              chunkedMessages.add(u.messageId);
              if (u.content.type === "text") {
                const chunk = u.content.text;
                patchAssistant((m) => ({ ...m, text: m.text + chunk }));
              } else if (u.content.type === "image") {
                const img = { data: u.content.data, mimeType: u.content.mimeType };
                messageImages.push(img);
                patchAssistant((m) => ({
                  ...m,
                  images: [...messageImages, ...collectToolImages(m.toolCalls)],
                }));
              }
              break;
            case "agent_message":
              if (!chunkedMessages.has(u.messageId) && Array.isArray(u.content)) {
                let addedText = "";
                let addedImg = false;
                for (const block of u.content) {
                  if (block.type === "text") addedText += block.text;
                  else if (block.type === "image") {
                    messageImages.push({ data: block.data, mimeType: block.mimeType });
                    addedImg = true;
                  }
                }
                if (addedText || addedImg) {
                  patchAssistant((m) => ({
                    ...m,
                    text: m.text + addedText,
                    images: addedImg ? [...messageImages, ...collectToolImages(m.toolCalls)] : m.images,
                  }));
                }
              }
              break;
            case "agent_thought_chunk":
              chunkedThoughts.add(u.messageId);
              if (u.content.type === "text") {
                const chunk = u.content.text;
                patchAssistant((m) => ({ ...m, thoughts: m.thoughts + chunk }));
              }
              break;
            case "agent_thought":
              if (!chunkedThoughts.has(u.messageId) && Array.isArray(u.content)) {
                const addedThought = u.content
                  .filter((b): b is { type: "text"; text: string } => b.type === "text")
                  .map((b) => b.text)
                  .join("");
                if (addedThought) {
                  patchAssistant((m) => ({ ...m, thoughts: m.thoughts + addedThought }));
                }
              }
              break;
            case "tool_call_update":
              patchAssistant((m) => {
                const idx = m.toolCalls.findIndex((t) => t.toolCallId === u.toolCallId);
                const updatedTools = [...m.toolCalls];
                const replacedContent =
                  u.content !== undefined
                    ? (u.content ?? [])
                        .filter(
                          (item): item is { type: "content"; content: ContentBlock } =>
                            item.type === "content",
                        )
                        .map((item) => item.content)
                    : undefined;
                if (idx >= 0) {
                  const prev = updatedTools[idx]!;
                  const nextName = u.name !== undefined ? u.name : prev.name;
                  updatedTools[idx] = {
                    ...prev,
                    name: nextName,
                    title:
                      u.title !== undefined
                        ? (u.title ?? nextName ?? prev.toolCallId)
                        : prev.title,
                    kind: u.kind !== undefined ? u.kind : prev.kind,
                    status: u.status !== undefined ? (u.status ?? "pending") : prev.status,
                    rawInput: u.rawInput !== undefined ? u.rawInput : prev.rawInput,
                    rawOutput: u.rawOutput !== undefined ? u.rawOutput : prev.rawOutput,
                    content: replacedContent !== undefined ? replacedContent : prev.content,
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
                  });
                }
                return {
                  ...m,
                  toolCalls: updatedTools,
                  images: [...messageImages, ...collectToolImages(updatedTools)],
                };
              });
              break;
            case "tool_call_content_chunk":
              if (u.content.type === "content") {
                const block = u.content.content;
                patchAssistant((m) => {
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
                    images: [...messageImages, ...collectToolImages(updatedTools)],
                  };
                });
              }
              break;
            case "config_option_update":
              this.#setState({ configOptions: u.configOptions });
              break;
            case "state_update":
              if (u.state === "idle" && u.usage) {
                const usage = u.usage;
                this.#setState({ usage });
                patchAssistant((m) => ({ ...m, usage }));
              }
              break;
          }
        },
      });

      patchAssistant((m) => ({
        ...m,
        text: m.text || turn.text,
        stopReason: turn.stopReason,
        usage: turn.usage ?? m.usage,
        images: turn.images,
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
    const modelOpt = this.#snapshot.configOptions.find(
      (opt) => opt.type === "select" && opt.category === "model",
    );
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
