import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

const { devDependencies } = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));

const workDir = mkdtempSync(join(tmpdir(), "acp-web-pack-smoke-"));
let tarballPath = "";

try {
  // 1. Pack actual npm tarball
  const packOut = execFileSync("npm", ["pack", "--json"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  const [{ filename }] = JSON.parse(packOut);
  tarballPath = resolve(rootDir, filename);
  console.log(`Packed ${filename}`);

  // 2. Install into isolated external consumer project
  const consumerDir = join(workDir, "consumer");
  execFileSync("mkdir", ["-p", consumerDir]);
  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify(
      {
        name: "acp-web-consumer-smoke",
        private: true,
        type: "module",
        dependencies: {
          "acp-web": `file:${tarballPath}`,
          "@pierre/highlights": devDependencies["@pierre/highlights"],
        },
      },
      null,
      2,
    ),
  );
  execFileSync("npm", ["install", "--no-audit", "--no-fund"], {
    cwd: consumerDir,
    stdio: "pipe",
  });

  // 3. External TypeScript typecheck under NodeNext AND Bundler with skipLibCheck: false
  const consumerTs = `
import {
  AcpClient,
  AcpSessionStore,
  createByokTransport,
  createHttpSseTransport,
  createWebSocketTransport,
  toolsFromMcpHandler,
  type ByokProvider,
  type SessionUpdate,
} from "acp-web";
import { ByokAcpAgent } from "acp-web/byok";
import { parseMcpCliSpec, startAcpBridge } from "acp-web/bridge";
import { createStdioTransport } from "acp-web/stdio";
import { defineAcpChatElement, mountAcpChat, type AcpChatOptions, type PageTool } from "acp-web/ui";
import { createGhostText, type GhostSource } from "acp-web/ui/ghost";
import {
  createLocalDecisionProvider,
  createWorkerDecisionProvider,
  attachLocalDecisionWorker,
  type LocalDecisionProvider,
} from "acp-web/decisions/local";

export const ui = { mountAcpChat, defineAcpChatElement, createGhostText };
export const localDecisions = { createLocalDecisionProvider, createWorkerDecisionProvider, attachLocalDecisionWorker };
export type LocalProvider = LocalDecisionProvider;
export const ghostSource: GhostSource = ({ text }) => (text.endsWith("hel") ? "lo" : null);
export type UiOptions = AcpChatOptions;
export type Tool = PageTool;

export const check = {
  AcpClient,
  AcpSessionStore,
  ByokAcpAgent,
  createByokTransport,
  createHttpSseTransport,
  createWebSocketTransport,
  toolsFromMcpHandler,
  parseMcpCliSpec,
  startAcpBridge,
  createStdioTransport,
};
export type U = SessionUpdate;
export type P = ByokProvider;
`;
  writeFileSync(join(consumerDir, "check.ts"), consumerTs);

  for (const mode of ["NodeNext", "Bundler"]) {
    const cfg = {
      compilerOptions: {
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        target: "ES2022",
        lib: ["ES2022", "DOM"],
        module: mode === "NodeNext" ? "NodeNext" : "ESNext",
        moduleResolution: mode,
      },
      files: ["check.ts"],
    };
    const cfgPath = join(consumerDir, `tsconfig.${mode}.json`);
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    execFileSync("bun", ["check", "--no-script", "--no-pretty", "-p", cfgPath], { cwd: consumerDir, stdio: "pipe" });
    console.log(`PASS: TypeScript (${mode}, skipLibCheck: false)`);
  }

  // 4. Verify root & ./byok bundle cleanly for browser with ZERO node:* imports
  writeFileSync(
    join(consumerDir, "browser-entry.js"),
    `import { AcpClient, createByokTransport, createHttpSseTransport, createWebSocketTransport } from "acp-web";
import { ByokAcpAgent } from "acp-web/byok";
console.log(AcpClient, ByokAcpAgent, createByokTransport, createHttpSseTransport, createWebSocketTransport);
`,
  );
  execFileSync("bun", ["build", "browser-entry.js", "--target=browser", "--outfile=browser-bundle.js"], {
    cwd: consumerDir,
    stdio: "pipe",
  });
  const bundleText = readFileSync(join(consumerDir, "browser-bundle.js"), "utf8");
  assert.equal(bundleText.includes("node:http"), false, "Browser bundle must not reference node:http");
  assert.equal(
    bundleText.includes("node:child_process"),
    false,
    "Browser bundle must not reference node:child_process",
  );
  assert.equal(bundleText.includes("node:crypto"), false, "Browser bundle must not reference node:crypto");
  console.log(`PASS: Browser bundle clean (${(bundleText.length / 1024).toFixed(1)} KB, zero node:* imports)`);
  // Only acp-web/ui may pull in the Markdown renderer.
  assert.equal(bundleText.includes("WebAssembly"), false, "Core bundle must not include @pierre/words");
  // Root & byok bundles must stay free of the local ONNX/Transformers.js decision engine.
  assert.equal(bundleText.includes("onnxruntime-web"), false, "Core bundle must not include acp-web/decisions/local");
  assert.equal(
    bundleText.includes("@huggingface/transformers"),
    false,
    "Core bundle must not include acp-web/decisions/local",
  );

  // 4b. The chat UI bundles for the browser, with words split into its own chunk (loaded on first use)
  writeFileSync(
    join(consumerDir, "ui-entry.js"),
    `import { mountAcpChat } from "acp-web/ui";\nconsole.log(mountAcpChat);\n`,
  );
  execFileSync("bun", ["build", "ui-entry.js", "--target=browser", "--splitting", "--minify", "--outdir=ui-out"], {
    cwd: consumerDir,
    stdio: "pipe",
  });
  const uiFiles = readdirSync(join(consumerDir, "ui-out"));
  const sizes = uiFiles.map(
    (f) => `${f} ${(readFileSync(join(consumerDir, "ui-out", f)).length / 1024).toFixed(1)} KB`,
  );
  assert.ok(uiFiles.length >= 2, "words should be a separate chunk");
  console.log(`PASS: UI browser bundle (${sizes.join(", ")})`);
  // Ghost text (the `ghost` option) is a chunk of its own, loaded only when the option is set.
  const uiEntry = readFileSync(join(consumerDir, "ui-out", "ui-entry.js"), "utf8");
  assert.equal(uiEntry.includes("LanguageModel"), false, "the default UI bundle must not include acp-web/ui/ghost");
  assert.equal(
    uiEntry.includes("acp-ghost-suggestion"),
    false,
    "the default UI bundle must not include acp-web/ui/ghost",
  );
  const ghostChunk = uiFiles.find((f) =>
    readFileSync(join(consumerDir, "ui-out", f), "utf8").includes("acp-ghost-suggestion"),
  );
  assert.ok(ghostChunk && ghostChunk !== "ui-entry.js", "acp-web/ui/ghost should be its own chunk");
  console.log(`PASS: ghost text is a lazy chunk (${ghostChunk})`);
  // Voice calls are loaded with the first call.
  assert.equal(uiEntry.includes("oai-events"), false, "the default UI bundle must not include the voice calls");
  // The frame for the pages of tools (MCP Apps) is loaded with the first page.
  assert.equal(
    uiEntry.includes("sandbox-proxy-ready"),
    false,
    "the default UI bundle must not include the MCP Apps frame",
  );
  const appChunk = uiFiles.find((f) =>
    readFileSync(join(consumerDir, "ui-out", f), "utf8").includes("sandbox-proxy-ready"),
  );
  assert.ok(appChunk?.startsWith("mcp-app-frame-"), "the MCP Apps frame should be its own chunk");
  // The view of the raw messages is loaded with the `debug` option, when it shows.
  const logChunk = uiFiles.find((f) => readFileSync(join(consumerDir, "ui-out", f), "utf8").includes("log-list"));
  assert.ok(logChunk?.startsWith("log-"), "the message log's view should be its own chunk");

  // 4c. Code highlighting in a bundled app: what the loader names is in the bundle, in lazy chunks
  writeFileSync(join(consumerDir, "highlight-entry.js"), `export { loadHighlights } from "acp-web/ui/highlight";\n`);
  const bundled = join(workDir, "bundled"); // without a node_modules folder that could help out
  execFileSync("bun", ["build", "highlight-entry.js", "--target=browser", "--splitting", `--outdir=${bundled}`], {
    cwd: consumerDir,
    stdio: "pipe",
  });
  assert.ok(readdirSync(bundled).length > 10, "each language should be a chunk of its own");
  const { loadHighlights } = await import(pathToFileURL(join(bundled, "highlight-entry.js")).href);
  const { createHighlighter } = await loadHighlights("core");
  const { default: theme } = await loadHighlights("themes/pierre-dark");
  const { default: language } = await loadHighlights("langs/typescript");
  const highlighter = await createHighlighter({ langs: [language], themes: [theme] });
  const { tokens } = highlighter.codeToTokens("const x = 1;", { lang: "ts", theme: theme.name });
  assert.ok(tokens[0].length > 1, "code should be highlighted");
  console.log("PASS: acp-web/ui/highlight works in a bundle");

  // 5. Runtime ESM check in Node
  writeFileSync(
    join(consumerDir, "runtime-check.mjs"),
    `import assert from "node:assert/strict";
import { AcpClient, createByokTransport } from "acp-web";

const t = createByokTransport({
  apiKey: "k",
  model: "m",
  fetch: async () => new Response(JSON.stringify({
    choices: [{ message: { content: "packed ok" }, finish_reason: "stop" }]
  }), { status: 200, headers: { "content-type": "application/json" } }),
});
const c = new AcpClient(t);
await c.initialize();
const { sessionId } = await c.newSession();
const res = await c.prompt(sessionId, "hi");
assert.equal(res.text, "packed ok");
c.dispose();
console.log("PASS: External Node ESM runtime");
`,
  );
  execFileSync(process.execPath, [join(consumerDir, "runtime-check.mjs")], {
    cwd: consumerDir,
    stdio: "inherit",
  });
} finally {
  if (tarballPath) rmSync(tarballPath, { force: true });
  rmSync(workDir, { recursive: true, force: true });
}
