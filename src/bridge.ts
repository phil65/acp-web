import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { isIP } from "node:net";
import { resolve as resolvePath } from "node:path";
import type { Duplex } from "node:stream";
import {
  DECISIONS_CAPABILITY,
  answerDecisionsMethod,
  isDecisionProvider,
  isDecisionsMethod,
  type DecisionSource,
} from "./decisions.js";
import { isV1InitializeResult } from "./v1-compat.js";

/** Names the app in OpenRouter's activity list. */
const APP_HEADERS = { "HTTP-Referer": "https://github.com/phil65/acp-web", "X-OpenRouter-Title": "acp-web" };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** ACP methods whose params carry `mcpServers` (the agent starts these MCP servers for the session). */
const SESSION_SETUP_METHODS = new Set(["session/new", "session/load", "session/resume", "session/fork"]);

export interface AcpBridgeMcpServer {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface AcpBridgeOptions {
  /** Local stdio ACP agent executable (e.g. `"claude-agent-acp"`, `"codex"`, `"gemini"`, `"node"`). */
  agentCommand: string;
  /** Arguments passed to the local stdio ACP agent. */
  agentArgs?: string[];
  /**
   * Optional stdio MCP servers automatically injected into the `mcpServers` of every
   * `session/new`, `session/load`, `session/resume` and `session/fork` request
   * list (e.g. `{ name: "formcad", command: "npx", args: ["formcad", "mcp"] }`).
   */
  mcpServers?: AcpBridgeMcpServer[];
  /**
   * Working directory for the spawned agent process (default: the bridge's own working directory).
   * Reported as `cwd` on `/health`, so web clients can use it as their ACP session `cwd`.
   */
  cwd?: string;
  /** Additional environment variables merged with `process.env`. */
  env?: Record<string, string | undefined>;
  /**
   * Environment variable names removed before spawning the agent (e.g. `["ANTHROPIC_API_KEY"]`
   * so `claude-agent-acp` uses the Claude subscription login instead of billing an API key).
   */
  unsetEnv?: string[];
  /**
   * Answers `client.decide()` for the agent, which needs to know nothing of it: the bridge asks the
   * decision model with this backend or provider, and says so in the agent's capabilities. An agent
   * that offers decisions itself answers them itself. Every client that may connect can use it.
   */
  decisions?: DecisionSource;
  /** Bind host. Defaults to `"127.0.0.1"` (loopback only for safety). */
  host?: string;
  /** TCP port (`0` picks an ephemeral port). Defaults to `4174`. */
  port?: number;
  /**
   * Allowed browser `Origin` values (e.g. `["https://phil65.github.io"]` or `["*"]`).
   * Loopback origins (`http://localhost:*`, `http://127.0.0.1:*`) and origin-less native clients are always allowed.
   */
  allowOrigins?: string[];
  /**
   * An agent is asked to end (SIGTERM) when its client leaves and by `close()`. One that still runs
   * after this many milliseconds is killed. Default 3000.
   */
  killAfterMs?: number;
  /** Optional stderr hook for the spawned ACP agent process. */
  onStderr?: (chunk: string) => void;
  /** Optional connection lifecycle logger. */
  onLog?: (message: string) => void;
}

export interface AcpBridgeHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  /** Absolute working directory of the spawned agents (also reported on `/health`). */
  readonly cwd: string;
  /** Stops listening and ends all agents; resolves when they are gone. */
  close(): Promise<void>;
}

/**
 * Parses a `--mcp` CLI specification such as `"npx formcad mcp"` or `"cad=npx formcad mcp"`
 * into an `AcpBridgeMcpServer` entry.
 */
export function parseMcpCliSpec(spec: string, index = 0): AcpBridgeMcpServer {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error("Empty --mcp specification");
  }
  let explicitName: string | undefined;
  let cmdStr = trimmed;
  const eqIdx = trimmed.indexOf("=");
  const spIdx = trimmed.indexOf(" ");
  if (eqIdx > 0 && (spIdx === -1 || eqIdx < spIdx)) {
    explicitName = trimmed.slice(0, eqIdx).trim();
    cmdStr = trimmed.slice(eqIdx + 1).trim();
  }
  const tokens = splitCommandTokens(cmdStr);
  if (tokens.length === 0) {
    throw new Error(`Invalid --mcp specification: "${spec}"`);
  }
  const [command, ...args] = tokens as [string, ...string[]];
  const runners = new Set(["npx", "bunx", "uvx", "pnpx", "node", "bun", "python", "python3"]);
  const derived =
    explicitName ||
    (runners.has(command) && args[0] && !args[0].startsWith("-")
      ? args[0].replace(/^@[^/]+\//, "").replace(/[^a-zA-Z0-9_-]+/g, "-")
      : command.replace(/^.*[\\/]/, "").replace(/[^a-zA-Z0-9_-]+/g, "-")) ||
    `mcp-${index + 1}`;
  return { name: derived, command, args };
}

function splitCommandTokens(input: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** The spawned agent's environment: `process.env` + `options.env`, minus `options.unsetEnv`. */
export function buildAgentEnv(
  options: Pick<AcpBridgeOptions, "env" | "unsetEnv">,
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base, ...options.env };
  for (const name of options.unsetEnv ?? []) delete env[name];
  return env;
}

/**
 * Returns a warning when the agent looks like Claude Code and `ANTHROPIC_API_KEY` would reach it:
 * Claude Code then bills that key instead of using the Claude subscription login.
 */
export function claudeApiKeyWarning(
  options: Pick<AcpBridgeOptions, "agentCommand" | "agentArgs" | "env" | "unsetEnv">,
  base: Record<string, string | undefined> = process.env,
): string | undefined {
  const words = [options.agentCommand, ...(options.agentArgs ?? [])];
  const looksLikeClaude = words.some((w) => /claude/i.test(w.replace(/^.*[\\/]/, "")));
  if (!looksLikeClaude || !buildAgentEnv(options, base).ANTHROPIC_API_KEY) return undefined;
  return (
    "ANTHROPIC_API_KEY is set, so the Claude agent will bill that API key instead of your " +
    "Claude subscription login. Add --unset-env ANTHROPIC_API_KEY to use the subscription."
  );
}

/**
 * Starts a zero-dependency RFC 6455 WebSocket server that bridges browser `AcpClient`
 * connections (`createWebSocketTransport("ws://127.0.0.1:4174")`) to a local stdio ACP agent.
 */
export async function startAcpBridge(options: AcpBridgeOptions): Promise<AcpBridgeHandle> {
  const host = options.host ?? "127.0.0.1";
  const agentCwd = resolvePath(options.cwd ?? process.cwd());
  const requestedPort = options.port ?? 4174;
  const allowOrigins = options.allowOrigins ?? [];
  const injectedMcpServers = options.mcpServers ?? [];
  const activeSockets = new Set<Duplex>();
  /** The agents that run, each with its end once it was asked to. */
  const agents = new Map<ChildProcess, Promise<void> | null>();

  function endAgent(child: ChildProcess): Promise<void> {
    const ending = agents.get(child);
    if (ending !== null) return ending ?? Promise.resolve(); // already on its way, or gone
    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    agents.set(child, gone);
    child.stdin?.end();
    child.kill("SIGTERM");
    const timer = setTimeout(() => {
      options.onLog?.("The ACP agent did not end by itself: killing it");
      child.kill("SIGKILL");
    }, options.killAfterMs ?? 3000);
    void gone.then(() => clearTimeout(timer));
    return gone;
  }

  function isOriginAllowed(origin: string | undefined): boolean {
    if (!origin) return true; // Non-browser clients (Node, Bun, CLI)
    if (allowOrigins.includes("*")) return true;
    if (allowOrigins.includes(origin)) return true;
    try {
      const parsed = new URL(origin);
      if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]") {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  /**
   * Whether a request names this machine: by an address, `localhost` or the configured host. A page can
   * point its own name here (DNS rebinding), and a browser then sends no `Origin` with its requests.
   */
  function isHostAllowed(header: string | undefined): boolean {
    if (header === undefined || allowOrigins.includes("*")) return true; // no browser, or open to every page
    let name: string;
    try {
      name = new URL(`http://${header}`).hostname;
    } catch {
      return false;
    }
    const address = name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
    return isIP(address) !== 0 || name === "localhost" || name.endsWith(".localhost") || name === host.toLowerCase();
  }

  const server: Server = createServer((req, res) => {
    if (!isHostAllowed(req.headers.host)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unknown host name: use localhost or the address" }));
      return;
    }
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin)) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      res.setHeader("access-control-allow-methods", "GET, OPTIONS");
      res.setHeader("access-control-allow-headers", "content-type");
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === "/health" || req.url === "/") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          protocol: "acp-ws-bridge",
          agent: options.agentCommand,
          cwd: agentCwd,
          mcpServers: injectedMcpServers.map((m) => m.name),
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const origin = req.headers.origin;
    if (!isOriginAllowed(origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      options.onLog?.(`Rejected WebSocket upgrade from disallowed origin: ${origin}`);
      return;
    }

    const wsKey = req.headers["sec-websocket-key"];
    if (typeof wsKey !== "string" || !wsKey) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const acceptKey = createHash("sha1")
      .update(wsKey + WS_MAGIC_GUID)
      .digest("base64");

    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${acceptKey}`,
        "",
        "",
      ].join("\r\n"),
    );

    activeSockets.add(socket);
    attachAgentSession(socket, head);
  });

  function attachAgentSession(socket: Duplex, head: Buffer): void {
    options.onLog?.(
      `Client connected; spawning ACP agent: ${options.agentCommand} ${(options.agentArgs ?? []).join(" ")}`.trim(),
    );

    const child = spawn(options.agentCommand, options.agentArgs ?? [], {
      cwd: agentCwd,
      env: buildAgentEnv(options),
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (child.pid !== undefined) agents.set(child, null); // else it could not start: "error" follows
    child.on("exit", () => agents.delete(child));

    let closed = false;
    let stdoutBuf = "";
    let initRequestId: string | number | null = null;
    let agentProtocol: "unknown" | "v1" | "v2" = "unknown";
    /** The bridge answers decisions: it was told how, and the agent doesn't offer them. */
    let decides = false;
    const deciding = new Map<unknown, AbortController>();

    const sendToClient = (line: string) => {
      if (!socket.destroyed && !closed) socket.write(encodeWsFrame(0x1, Buffer.from(line, "utf8")));
    };

    /** Passes on what the agent says; its answer to `initialize` also gets what the bridge offers. */
    const forwardAgentLine = (line: string) => sendToClient(initRequestId === null ? line : initialized(line));

    const initialized = (line: string): string => {
      let parsed: { id?: unknown; result?: unknown };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        return line; // not JSON
      }
      if (parsed?.id !== initRequestId || !("result" in parsed || "error" in parsed)) return line;
      initRequestId = null;
      if (!("result" in parsed)) return line;
      const { result } = parsed;
      agentProtocol = isV1InitializeResult(result) ? "v1" : "v2";
      if (!options.decisions || !isRecord(result)) return line;
      const field =
        agentProtocol === "v1" && (isRecord(result.agentCapabilities) || !isRecord(result.capabilities))
          ? "agentCapabilities"
          : "capabilities";
      const capabilities = isRecord(result[field]) ? result[field] : {};
      const meta = isRecord(capabilities._meta) ? capabilities._meta : {};
      decides = false;
      if (meta[DECISIONS_CAPABILITY]) return line;
      decides = true; // before the client can ask
      const cap = isDecisionProvider(options.decisions) && !options.decisions.models ? {} : { models: {} };
      result[field] = { ...capabilities, _meta: { ...meta, [DECISIONS_CAPABILITY]: cap } };
      return JSON.stringify(parsed);
    };

    const decide = async (id: unknown, method: string, params: unknown) => {
      const controller = new AbortController();
      deciding.set(id, controller);
      let answer: { result: unknown } | { error: { code: number; message: string; data?: unknown } };
      try {
        const source = isDecisionProvider(options.decisions!)
          ? options.decisions!
          : { headers: APP_HEADERS, ...options.decisions! };
        answer = { result: await answerDecisionsMethod(source, method, params, controller.signal) };
      } catch (err) {
        const { code, data } = (err ?? {}) as { code?: unknown; data?: unknown };
        const message = err instanceof Error ? err.message : String(err);
        answer = { error: { code: typeof code === "number" ? code : -32603, message, data } };
      }
      if (deciding.get(id) === controller) deciding.delete(id);
      sendToClient(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeSockets.delete(socket);
      for (const controller of deciding.values()) controller.abort();
      void endAgent(child);
      if (!socket.destroyed) {
        socket.end();
      }
    };

    // The agent can exit before it has read everything: without a listener the failed write (EPIPE)
    // would end the bridge, with every other client's session. "close" ends this connection.
    child.stdin?.on("error", (err) => {
      if (!closed) options.onLog?.(`Could not write to the ACP agent: ${err.message}`);
    });

    // Decoded by the streams, which keep a character split across two chunks together
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      let nlIdx: number;
      while ((nlIdx = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, nlIdx).trim();
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        if (!line) continue;
        forwardAgentLine(line);
      }
    });

    child.stdout?.on("end", () => {
      // Forward a final message that was not newline-terminated.
      const line = stdoutBuf.trim();
      stdoutBuf = "";
      if (line) forwardAgentLine(line);
    });

    child.stderr?.on("data", (chunk: string) => {
      options.onStderr?.(chunk);
    });

    child.on("error", (err) => {
      options.onLog?.(`ACP agent process error: ${err.message}`);
      if (!socket.destroyed && !closed) {
        sendWsClose(socket, 1011, err.message.slice(0, 120));
      }
      cleanup();
    });

    // "close" (not "exit"): fires after stdout has ended, so the last message is forwarded first.
    child.on("close", (code) => {
      options.onLog?.(`ACP agent exited (code ${code ?? "null"})`);
      if (!socket.destroyed && !closed) {
        sendWsClose(socket, code === 0 ? 1000 : 1011, `Agent exited (${code ?? "signal"})`);
      }
      cleanup();
    });

    const decoder = createWsFrameDecoder({
      onText(text) {
        if (closed || !child.stdin || child.stdin.destroyed) return;
        const trimmed = text.trim();
        if (!trimmed) return;
        let outgoing = trimmed;
        try {
          const parsed = JSON.parse(trimmed) as {
            id?: unknown;
            method?: string;
            params?: Record<string, unknown>;
          };
          if (
            parsed &&
            parsed.method === "initialize" &&
            (typeof parsed.id === "string" || typeof parsed.id === "number")
          ) {
            initRequestId = parsed.id;
          }
          if (decides && parsed?.method && isDecisionsMethod(parsed.method) && parsed.id !== undefined) {
            void decide(parsed.id, parsed.method, parsed.params);
            return;
          }
          const withdrawn = parsed?.method === "$/cancel_request" ? deciding.get(parsed.params?.requestId) : undefined;
          if (withdrawn) return withdrawn.abort();
          if (
            injectedMcpServers.length > 0 &&
            parsed &&
            typeof parsed.method === "string" &&
            SESSION_SETUP_METHODS.has(parsed.method)
          ) {
            const params = (parsed.params ?? {}) as Record<string, unknown>;
            const existing = Array.isArray(params.mcpServers) ? (params.mcpServers as { name?: string }[]) : [];
            const existingNames = new Set(existing.map((s) => s?.name).filter(Boolean));
            const merged = [...existing];
            const useV1StdioShape = parsed.method === "session/load" || agentProtocol === "v1";
            for (const srv of injectedMcpServers) {
              if (existingNames.has(srv.name)) continue;
              const entry: Record<string, unknown> = {
                ...(useV1StdioShape ? {} : { type: "stdio" }),
                name: srv.name,
                command: srv.command,
                args: srv.args ?? [],
                env: srv.env ? Object.entries(srv.env).map(([name, value]) => ({ name, value })) : [],
              };
              merged.push(entry as { name?: string });
            }
            parsed.params = { ...params, mcpServers: merged };
            outgoing = JSON.stringify(parsed);
          }
        } catch {
          // Forward raw text as-is if not JSON
        }
        // Write one JSON-RPC line per message to the stdio ACP agent.
        child.stdin.write(`${outgoing}\n`);
      },
      onPing(payload) {
        if (!socket.destroyed && !closed) {
          socket.write(encodeWsFrame(0xa, payload));
        }
      },
      onClose() {
        if (!socket.destroyed && !closed) {
          sendWsClose(socket, 1000, "");
        }
        cleanup();
      },
    });

    if (head.length > 0) {
      decoder.push(head);
    }

    socket.on("data", (chunk: Buffer) => {
      decoder.push(chunk);
    });
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const url = `ws://${host}:${actualPort}`;

  return {
    url,
    host,
    cwd: agentCwd,
    port: actualPort,
    async close() {
      const gone = Array.from(agents.keys(), endAgent);
      for (const s of activeSockets) {
        try {
          sendWsClose(s, 1001, "bridge shutting down");
          s.destroy();
        } catch {
          // ignore
        }
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await Promise.all(gone);
    },
  };
}

// -----------------------------------------------------------------------------
// Minimal zero-dependency RFC 6455 frame encoder & decoder
// -----------------------------------------------------------------------------

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendWsClose(socket: Duplex, code: number, reason: string): void {
  const reasonBuf = Buffer.from(reason, "utf8");
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  socket.write(encodeWsFrame(0x8, payload));
}

function createWsFrameDecoder(handlers: {
  onText: (text: string) => void;
  onPing: (payload: Buffer) => void;
  onClose: () => void;
}): { push(chunk: Buffer): void } {
  let buffer: Buffer = Buffer.alloc(0);
  let fragmentedOpcode: number | null = null;
  let fragmentedChunks: Buffer[] = [];

  return {
    push(chunk: Buffer) {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

      while (buffer.length >= 2) {
        const b0 = buffer[0]!;
        const b1 = buffer[1]!;
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          payloadLen = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }

        const maskLen = masked ? 4 : 0;
        const totalLen = offset + maskLen + payloadLen;
        if (buffer.length < totalLen) return;

        let payload = buffer.subarray(offset + maskLen, totalLen);
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i]! ^ mask[i & 3]!;
          }
          payload = unmasked;
        } else {
          payload = Buffer.from(payload);
        }

        buffer = buffer.subarray(totalLen);

        if (opcode === 0x8) {
          handlers.onClose();
          return;
        }
        if (opcode === 0x9) {
          handlers.onPing(payload);
          continue;
        }
        if (opcode === 0xa) {
          continue; // pong
        }

        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            if (opcode === 0x1) handlers.onText(payload.toString("utf8"));
          } else {
            fragmentedOpcode = opcode;
            fragmentedChunks = [payload];
          }
        } else if (opcode === 0x0 && fragmentedOpcode !== null) {
          fragmentedChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragmentedChunks);
            if (fragmentedOpcode === 0x1) {
              handlers.onText(full.toString("utf8"));
            }
            fragmentedOpcode = null;
            fragmentedChunks = [];
          }
        }
      }
    },
  };
}
