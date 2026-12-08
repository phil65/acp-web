# Roadmap: ideas not built yet

## AI SDK adapter and in-browser models (`acp-web/ai-sdk`)

Status: idea, not started (2026-12-09). Owner: document as a possible future option.

**What:** a subpath `acp-web/ai-sdk` with `createAiSdkTransport({ model, ... })`, turning any
Vercel AI SDK `LanguageModel` into an ACP agent (like `createByokTransport`, but the model calls
go through the AI SDK's `streamText` with tools). `ai` would be an optional peer dependency;
the root entrypoint stays dependency-free.

**Why:** every AI SDK provider without maintaining adapters ourselves, and in particular models
running in the browser, through existing AI SDK providers (checked on npm 2026-12-09):

| Package | Runs |
| --- | --- |
| `@browser-ai/core` | the browser's built-in model (Chrome / Edge Prompt API, Gemini Nano), no download |
| `@browser-ai/web-llm` | WebLLM (WebGPU) |
| `@browser-ai/transformers-js` | transformers.js (the engine ghost-prompt uses) |

(formerly `@built-in-ai/*`.)

**Open question before building:** how well these providers do tool calling. An agent like the
formcad playground's needs several tool calls in a row; ghost-prompt's 350-700M models are fine
for ghost text but not for that. Something around Qwen3-4B (~2.5 GB download) is a realistic
minimum, so in-browser models are a "try without an account" mode, not a replacement.

**Model choice:** the AI SDK has no general way to list models (only its own gateway:
`gateway.getAvailableModels()`), so the adapter takes its Model option from `availableModels` or a
`discoverModels` source, as the BYOK agent does; for in-browser models a small catalog.

**Alternative without the AI SDK:** an in-browser engine behind a `fetch` that answers
`POST /chat/completions` (streaming, tool calls) and `GET /models` (the catalog), passed to
`createByokTransport({ fetch })`. Nothing else changes, but we would maintain the engine glue.

**Shared with ghost-prompt (later):** worker lifecycle, download progress, Cache Storage handling.
The model use differs (chat with tools here, completion with logits tricks there).
