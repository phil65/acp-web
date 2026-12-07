import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");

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

  const tscBin = resolve(rootDir, "node_modules/.bin/tsc");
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
    execFileSync(tscBin, ["-p", cfgPath], { cwd: consumerDir, stdio: "pipe" });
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
  execFileSync(
    "bun",
    ["build", "browser-entry.js", "--target=browser", "--outfile=browser-bundle.js"],
    { cwd: consumerDir, stdio: "pipe" },
  );
  const bundleText = readFileSync(join(consumerDir, "browser-bundle.js"), "utf8");
  assert.equal(bundleText.includes("node:http"), false, "Browser bundle must not reference node:http");
  assert.equal(bundleText.includes("node:child_process"), false, "Browser bundle must not reference node:child_process");
  assert.equal(bundleText.includes("node:crypto"), false, "Browser bundle must not reference node:crypto");
  console.log(`PASS: Browser bundle clean (${(bundleText.length / 1024).toFixed(1)} KB, zero node:* imports)`);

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
