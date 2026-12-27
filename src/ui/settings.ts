import type { ByokProvider } from "../byok-agent.js";
import type { ModelInfo } from "../models.js";
import type { FetchLike } from "../protocol.js";

/** How the chat reaches an agent. */
export type AcpChatMode = "byok" | "bridge" | "http";

/** The connection settings the settings panel edits (saved as JSON under `storageKey`). */
export interface AcpChatSettings {
  mode: AcpChatMode;
  /** Id of the `ProviderPreset` used in BYOK mode. */
  provider: string;
  /** BYOK base URL (only edited for a `custom` preset). */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** WebSocket URL of `npx acp-web bridge`. */
  bridgeUrl: string;
  /** Remote ACP Streamable HTTP endpoint. */
  httpUrl: string;
  /** Sent as `X-API-Key` to the remote endpoint when set. */
  httpApiKey: string;
  /**
   * "Suggest completions": ghost text in the composer, when the page offers it (`ghost` option).
   * Default `true`, but `false` with `ghost: { source: "byok" }` (paid requests).
   */
  ghostText: boolean;
}

/** A BYOK provider in the settings panel. */
export interface ProviderPreset {
  id: string;
  label: string;
  /** Wire protocol of `createByokTransport` (default `"openai"`: OpenRouter, OpenAI, Ollama, …). */
  api?: ByokProvider;
  /** Empty for a `custom` preset (the user enters it). */
  baseUrl: string;
  /** Prefer an alias of the provider that goes on with its newest model: a dated id gets retired. */
  defaultModel: string;
  /** A small fast model for ghost-text suggestions (`ghost: { source: "byok" }`). */
  ghostModel?: string;
  /**
   * Shown in the Model option until the provider's own list (`/models`) arrives. When that list
   * lacks `defaultModel`, the first of these that it has takes its place.
   */
  models?: ModelInfo[];
  /** Default `true`; local servers usually run without a key. */
  keyRequired?: boolean;
  keyPlaceholder?: string;
  /** The user enters the base URL and model id. */
  custom?: boolean;
  /** Extra request headers (OpenRouter's app attribution). */
  headers?: (ctx: { appName: string; appUrl?: string }) => Record<string, string>;
}

/** The page's address without its query and hash: they change, and can be private. */
function pageUrl(): string | undefined {
  if (typeof location !== "object" || !/^https?:$/.test(location.protocol)) return undefined;
  return location.origin + location.pathname;
}

export const DEFAULT_PROVIDERS: ProviderPreset[] = [
  {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    // https://openrouter.ai/docs/guides/routing/routers/latest-resolution
    defaultModel: "~anthropic/claude-sonnet-latest",
    models: [
      { id: "~anthropic/claude-sonnet-latest", name: "Claude Sonnet (latest)" },
      { id: "~google/gemini-flash-latest", name: "Gemini Flash (latest)" },
      { id: "~openai/gpt-sol-latest", name: "GPT Sol (latest)" },
      { id: "~deepseek/deepseek-pro-latest", name: "DeepSeek Pro (latest)" },
    ],
    keyPlaceholder: "sk-or-v1-…",
    // https://openrouter.ai/docs/app-attribution: the URL is the app's identity there
    headers: ({ appName, appUrl = pageUrl() }) => ({
      ...(appUrl ? { "HTTP-Referer": appUrl } : {}),
      "X-OpenRouter-Title": appName,
    }),
  },
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    // Not Astra or the newer Sol: they call tools over the Responses API only.
    defaultModel: "gpt-6-luna",
    models: [
      { id: "gpt-6-luna", name: "GPT-6 Luna" },
      { id: "gpt-6-sol", name: "GPT-6 Sol" },
      { id: "gpt-5.4-mini", name: "GPT-5.4 mini" },
    ],
    keyPlaceholder: "sk-…",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    api: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-5-6",
    models: [
      { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
      { id: "claude-opus-5-6", name: "Claude Opus 5.6" },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    ],
    keyPlaceholder: "sk-ant-…",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    api: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-flash-latest",
    models: [
      { id: "gemini-flash-latest", name: "Gemini Flash (latest)" },
      { id: "gemini-helium", name: "Gemini Helium" },
      { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite" },
    ],
    keyPlaceholder: "AIza…",
  },
  {
    id: "ollama",
    label: "Local Ollama",
    baseUrl: "http://localhost:11434/v1",
    defaultModel: "qwen2.5-coder:14b",
    models: [
      { id: "qwen2.5-coder:14b", name: "Qwen 2.5 Coder 14B" },
      { id: "llama3.3", name: "Llama 3.3" },
    ],
    keyRequired: false,
  },
  {
    id: "custom",
    label: "Custom OpenAI-compatible URL",
    baseUrl: "",
    defaultModel: "",
    keyRequired: false,
    custom: true,
  },
];

export const DEFAULT_BRIDGE_URL = "ws://127.0.0.1:4174";

/** The settings of a first visit. */
export function defaultSettings(
  providers: readonly ProviderPreset[] = DEFAULT_PROVIDERS,
  modes: readonly AcpChatMode[] = ["byok", "bridge", "http"],
): AcpChatSettings {
  const first = providers[0];
  return {
    mode: modes[0] ?? "byok",
    provider: first?.id ?? "custom",
    baseUrl: first?.baseUrl ?? "",
    apiKey: "",
    model: first?.defaultModel ?? "",
    bridgeUrl: DEFAULT_BRIDGE_URL,
    httpUrl: "",
    httpApiKey: "",
    ghostText: true,
  };
}

/** What `storage` must offer (`localStorage` does). */
export type SettingsStorage = Pick<Storage, "getItem" | "setItem">;

/**
 * Reads saved settings over `defaults` (fields of the defaults' types only); unreadable or missing
 * storage gives `defaults`.
 */
export function loadSettings(
  storage: SettingsStorage | null | undefined,
  key: string,
  defaults: AcpChatSettings,
): AcpChatSettings {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return { ...defaults };
    const saved = JSON.parse(raw) as Partial<AcpChatSettings>;
    if (!saved || typeof saved !== "object") return { ...defaults };
    const merged = { ...defaults };
    for (const k of Object.keys(defaults) as (keyof AcpChatSettings)[]) {
      if (typeof saved[k] === typeof defaults[k]) (merged as Record<string, unknown>)[k] = saved[k];
    }
    return merged;
  } catch {
    return { ...defaults };
  }
}

/** Earlier `defaultModel`s of `DEFAULT_PROVIDERS` that the providers have retired, or are about to. */
const RETIRED_DEFAULTS: Record<string, string> = {
  openrouter: "anthropic/claude-sonnet-4",
  openai: "gpt-4.1",
  anthropic: "claude-sonnet-4-20250514",
  gemini: "gemini-2.5-pro",
};

/** Replaces a retired default that was saved with the settings by the preset's current one. */
export function replaceRetiredModel(settings: AcpChatSettings, providers: readonly ProviderPreset[]): void {
  const preset = findPreset(providers, settings.provider);
  if (!preset || !DEFAULT_PROVIDERS.includes(preset)) return;
  if (settings.model === RETIRED_DEFAULTS[preset.id]) settings.model = preset.defaultModel;
}

export function saveSettings(
  storage: SettingsStorage | null | undefined,
  key: string,
  settings: AcpChatSettings,
): void {
  try {
    storage?.setItem(key, JSON.stringify(settings));
  } catch {
    // storage full or blocked: the settings still apply to this page
  }
}

/**
 * Saves the fields `changed` of `settings` and keeps what is stored for the others, which another
 * tab may have changed. A model goes with its provider: it is not saved into another one's settings.
 */
export function saveChangedSettings(
  storage: SettingsStorage | null | undefined,
  key: string,
  settings: AcpChatSettings,
  changed: readonly (keyof AcpChatSettings)[],
): void {
  const stored = loadSettings(storage, key, settings);
  const sameProvider =
    changed.includes("provider") || (stored.provider === settings.provider && stored.baseUrl === settings.baseUrl);
  for (const field of changed) {
    if (field !== "model" || sameProvider) Object.assign(stored, { [field]: settings[field] });
  }
  saveSettings(storage, key, stored);
}

export function findPreset(providers: readonly ProviderPreset[], id: string): ProviderPreset | undefined {
  return providers.find((p) => p.id === id);
}

export function keyRequired(preset: ProviderPreset | undefined): boolean {
  return preset?.keyRequired !== false;
}

/** Whether the settings can connect without asking for more (a BYOK key, a remote URL). */
export function settingsReady(settings: AcpChatSettings, providers: readonly ProviderPreset[]): boolean {
  if (settings.mode === "byok") {
    const preset = findPreset(providers, settings.provider);
    if (preset?.custom && !settings.baseUrl.trim()) return false;
    return Boolean(settings.apiKey.trim()) || !keyRequired(preset);
  }
  if (settings.mode === "http") return Boolean(settings.httpUrl.trim());
  return true;
}

/** The bridge's `/health` URL for its WebSocket URL (`ws://host:port` -> `http://host:port/health`). */
export function bridgeHealthUrl(wsUrl: string): string {
  return `${wsUrl.replace(/^ws(s?):\/\//, "http$1://").replace(/\/+$/, "")}/health`;
}

export interface BridgeHealth {
  ok: boolean;
  agent?: string;
  cwd?: string;
}

/** Asks a running `acp-web bridge` for its health; `null` when it can't be reached. */
export async function probeBridge(wsUrl: string, fetchImpl: FetchLike = fetch): Promise<BridgeHealth | null> {
  try {
    const res = await fetchImpl(bridgeHealthUrl(wsUrl));
    const data = (await res.json()) as BridgeHealth;
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/**
 * The bridge agent's working directory (reported on `/health`), used as the ACP session `cwd`: a
 * web page can't know paths on the user's machine. Falls back to `/`.
 */
export async function bridgeSessionCwd(wsUrl: string, fetchImpl?: FetchLike): Promise<string> {
  const health = await probeBridge(wsUrl, fetchImpl);
  const cwd = health?.cwd;
  return typeof cwd === "string" && /^(\/|[A-Za-z]:[\\/])/.test(cwd) ? cwd : "/";
}

/** The command shown in the bridge settings, allowing this page's origin. */
export function defaultBridgeCommand(origin: string): string {
  return `npx acp-web bridge --agent claude-agent-acp --unset-env ANTHROPIC_API_KEY --allow-origin ${origin}`;
}
