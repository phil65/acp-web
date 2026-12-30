#!/usr/bin/env node
import { claudeApiKeyWarning, parseMcpCliSpec, startAcpBridge, type AcpBridgeMcpServer } from "./bridge.js";
import { DEFAULT_DECISION_MODEL } from "./decisions.js";

function printHelp(): void {
  console.log(`acp-web — Browser ACP client & local stdio-to-WebSocket ACP bridge

Usage:
  acp-web bridge --agent <command> [options] [-- <agent-args...>]

Options:
  --agent <cmd>           Local stdio ACP agent executable (e.g. claude-agent-acp, codex, gemini)
  --arg <value>           Argument to pass to the agent (repeatable; or pass after "--")
  --mcp <cmd>             Inject a stdio MCP server into new/loaded sessions (repeatable; e.g. "npx formcad mcp" or "cad=npx formcad mcp")
  --port <number>         WebSocket port (default: 4174)
  --host <address>        Bind host (default: 127.0.0.1)
  --allow-origin <origin> Extra allowed browser Origin (repeatable, or "*" for any)
  --cwd <dir>             Working directory for the spawned agent process
  --unset-env <NAME>      Remove an environment variable before starting the agent (repeatable;
                          e.g. ANTHROPIC_API_KEY so Claude uses your subscription login)
  --decision-model <id>   Decision model for questions that name none. With OPENROUTER_API_KEY in the environment the
                          bridge answers the page's questions to decision models (client.decide), whatever the agent
  --no-decisions          Don't: no page can use that key
  -h, --help              Show this help message

Examples:
  npx acp-web bridge --agent claude-agent-acp --unset-env ANTHROPIC_API_KEY --mcp "npx formcad mcp" --allow-origin https://phil65.github.io
  npx acp-web bridge --agent gemini --arg --experimental-acp --port 4174
`);
}

async function main(argv: string[]): Promise<void> {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    printHelp();
    return;
  }

  const sub = argv[0];
  if (sub !== "bridge") {
    console.error(`Unknown command: ${sub}\n`);
    printHelp();
    process.exitCode = 1;
    return;
  }

  let agentCommand = "";
  const agentArgs: string[] = [];
  const allowOrigins: string[] = [];
  const mcpServers: AcpBridgeMcpServer[] = [];
  let port = 4174;
  let host = "127.0.0.1";
  let cwd: string | undefined;
  const unsetEnv: string[] = [];
  let noDecisions = false;
  let decisionModel: string | undefined;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      agentArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--agent" && argv[i + 1]) {
      agentCommand = argv[++i]!;
    } else if (arg === "--arg" && argv[i + 1]) {
      agentArgs.push(argv[++i]!);
    } else if (arg === "--mcp" && argv[i + 1]) {
      mcpServers.push(parseMcpCliSpec(argv[++i]!, mcpServers.length));
    } else if (arg === "--port" && argv[i + 1]) {
      port = Number(argv[++i]!);
    } else if (arg === "--host" && argv[i + 1]) {
      host = argv[++i]!;
    } else if (arg === "--allow-origin" && argv[i + 1]) {
      allowOrigins.push(argv[++i]!);
    } else if (arg === "--cwd" && argv[i + 1]) {
      cwd = argv[++i]!;
    } else if (arg === "--unset-env" && argv[i + 1]) {
      unsetEnv.push(argv[++i]!);
    } else if (arg === "--no-decisions") {
      noDecisions = true;
    } else if (arg === "--decision-model" && argv[i + 1]) {
      decisionModel = argv[++i]!;
    } else {
      console.error(`Unknown option: ${arg}`);
      process.exitCode = 1;
      return;
    }
  }

  if (!agentCommand) {
    console.error("Error: --agent <command> is required.\n");
    printHelp();
    process.exitCode = 1;
    return;
  }

  const apiKey = noDecisions ? undefined : process.env.OPENROUTER_API_KEY;
  if (decisionModel && !noDecisions && !apiKey) {
    console.error("Error: --decision-model needs OPENROUTER_API_KEY in the environment.");
    process.exitCode = 1;
    return;
  }

  const warning = claudeApiKeyWarning({ agentCommand, agentArgs, unsetEnv });
  if (warning) console.error(`[acp-web bridge] Warning: ${warning}`);

  const handle = await startAcpBridge({
    agentCommand,
    agentArgs,
    unsetEnv,
    mcpServers,
    port,
    host,
    cwd,
    allowOrigins,
    ...(apiKey ? { decisions: { apiKey, model: decisionModel } } : {}),
    onStderr: (chunk) => process.stderr.write(chunk),
    onLog: (msg) => console.error(`[acp-web bridge] ${msg}`),
  });

  console.error(
    `[acp-web bridge] Listening on ${handle.url} -> ${agentCommand}${
      agentArgs.length > 0 ? " " + agentArgs.join(" ") : ""
    }`,
  );
  if (mcpServers.length > 0) {
    console.error(
      `[acp-web bridge] Injecting MCP server(s): ${mcpServers.map((m) => `${m.name} (${m.command} ${(m.args ?? []).join(" ")})`.trim()).join(", ")}`,
    );
  }
  if (apiKey) {
    console.error(
      `[acp-web bridge] Answering decisions with OPENROUTER_API_KEY (${decisionModel ?? DEFAULT_DECISION_MODEL}); --no-decisions turns it off`,
    );
  }
  console.error(`[acp-web bridge] Agent working directory: ${handle.cwd}`);
  if (unsetEnv.length > 0) {
    console.error(`[acp-web bridge] Not passing to the agent: ${unsetEnv.join(", ")}`);
  }
  console.error(
    `[acp-web bridge] Allowed origins: localhost, 127.0.0.1${
      allowOrigins.length > 0 ? ", " + allowOrigins.join(", ") : ""
    }`,
  );

  const shutdown = () => {
    void handle.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
