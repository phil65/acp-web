import { spawn } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import { buildAgentEnv, claudeApiKeyWarning } from "./bridge.js";
import type { AcpTransport, JsonRpcMessage } from "./protocol.js";

export interface StdioTransportOptions {
  /** The ACP agent executable (e.g. `"claude-agent-acp"`, `"codex-acp"`, `"agy"`). */
  command: string;
  /** Its arguments (e.g. `["acp"]`). */
  args?: string[];
  /** Working directory of the agent process (default: the current one). */
  cwd?: string;
  /** Variables merged over `process.env` for the agent. */
  env?: Record<string, string | undefined>;
  /**
   * Variable names removed from the agent's environment, e.g. `["ANTHROPIC_API_KEY"]` so
   * `claude-agent-acp` uses the Claude subscription login instead of billing an API key.
   */
  unsetEnv?: string[];
  /** The agent's stderr, as it comes (default: dropped). */
  onStderr?: (chunk: string) => void;
  /** Warnings about the setup, e.g. an `ANTHROPIC_API_KEY` that reaches a Claude agent (default: `console.warn`). */
  onWarning?: (message: string) => void;
}

/**
 * An {@link AcpTransport} to a spawned agent process. Its types name no Node types, so a
 * consumer needs no `@types/node`.
 */
export interface StdioTransport extends AcpTransport {
  /** The agent's process id (`undefined` if it could not be started). */
  readonly pid: number | undefined;
  /** Resolves with the exit code (or `null` after a signal) once the process has closed. */
  readonly exited: Promise<number | null>;
}

/**
 * Spawns a local ACP agent and speaks ACP with it over stdio (one JSON-RPC message per line).
 * Node only: for browsers use `createWebSocketTransport` with `acp-web bridge`.
 *
 * ```ts
 * import { AcpClient } from "acp-web";
 * import { createStdioTransport } from "acp-web/stdio";
 *
 * const client = new AcpClient(
 *   createStdioTransport({ command: "claude-agent-acp", unsetEnv: ["ANTHROPIC_API_KEY"] }),
 * );
 * ```
 */
export function createStdioTransport(options: StdioTransportOptions): StdioTransport {
  const warning = claudeApiKeyWarning({
    agentCommand: options.command,
    agentArgs: options.args,
    env: options.env,
    unsetEnv: options.unsetEnv,
  });
  if (warning) (options.onWarning ?? console.warn)(warning);

  const child = spawn(options.command, options.args ?? [], {
    cwd: resolvePath(options.cwd ?? process.cwd()),
    env: buildAgentEnv(options) as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const messageHandlers = new Set<(message: JsonRpcMessage) => void>();
  const closeHandlers = new Set<(reason?: unknown) => void>();
  let closed = false;
  let closing = false;
  let closeReason: unknown;
  let buffer = "";

  const emitLine = (raw: string) => {
    const line = raw.trim();
    if (!line) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return; // not a protocol line (some agents log to stdout)
    }
    for (const handler of messageHandlers) handler(message);
  };

  const finish = (reason?: unknown) => {
    if (closed) return;
    closed = true;
    closeReason = reason;
    for (const handler of closeHandlers) handler(reason);
  };

  // The agent can exit before it has read everything: without a listener the failed write (EPIPE)
  // would end this process. "close" follows and reports the exit.
  child.stdin?.on("error", () => {});

  // Decoded by the streams, which keep a character split across two chunks together
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      emitLine(line);
    }
  });
  child.stdout?.on("end", () => {
    // A last message without a newline
    emitLine(buffer);
    buffer = "";
  });
  child.stderr?.on("data", (chunk: string) => options.onStderr?.(chunk));

  let spawnError: Error | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", (err) => {
      spawnError = err;
      reject(err);
    });
  });
  // An unawaited `ready` must not crash the process on a spawn error
  ready.catch(() => {});

  // "close" (not "exit"): it fires after stdout has ended, so the last message is delivered first
  const exited = new Promise<number | null>((resolve) => {
    child.on("close", (code) => {
      finish(spawnError ?? (code === 0 || code === null ? undefined : new Error(`Agent exited with code ${code}`)));
      resolve(code);
    });
  });

  return {
    pid: child.pid,
    exited,
    ready,
    send(message: JsonRpcMessage) {
      if (closed || closing || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
        throw new Error("The agent process has closed");
      }
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },
    onClose(handler) {
      if (closed) {
        handler(closeReason);
        return () => {};
      }
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    close() {
      closing = true;
      if (child.exitCode === null && !child.killed) {
        child.stdin?.end();
        child.kill("SIGTERM");
      }
    },
  };
}
