// Single source: build PROVIDERS + PROVIDER_MODELS from registry/{id}.js (transport + models co-located).
import REGISTRY from "./registry/index.js";
import { PROVIDER_DEFAULTS } from "./schema.js";
import { normalizeModel } from "./models/schema.js";
import { buildTtsProviderModels } from "../config/ttsModels.js";
import { TECHOPENCLAW_MEDIA } from "../config/techopenclawMedia.js";

// oauth block is canonical for these fields; inject into transport so executors reading
// this.config.{clientId,clientSecret,tokenUrl} keep working without duplicating in transport
const OAUTH_INJECT_FIELDS = ["clientId", "clientSecret", "tokenUrl"];

// transport: re-apply shared default (format:"openai") + inject oauth-canonical fields
function buildTransport(transport, oauth) {
  const t = { ...transport };
  if (!t.format) t.format = PROVIDER_DEFAULTS.format;
  if (oauth) {
    for (const f of OAUTH_INJECT_FIELDS) {
      if (t[f] === undefined && oauth[f] !== undefined) t[f] = oauth[f];
    }
  }
  return t;
}

const MEDIA_KEYS = new Set([
  "serviceKinds", "ttsConfig", "sttConfig", "embeddingConfig",
  "imageConfig", "imageToTextConfig", "videoConfig", "musicConfig",
  "searchViaChat", "searchConfig", "fetchConfig", "systemoneConfig",
  "modelsFetcher", "mediaPriority", "hiddenKinds",
]);

export const PROVIDERS = {};
export const PROVIDER_MODELS = {};
export const PROVIDER_OAUTH = {};
export const PROVIDER_MEDIA = {};
for (const entry of REGISTRY) {
  if (entry.transport) {
    PROVIDERS[entry.id] = buildTransport(entry.transport, entry.oauth);
    if (entry.transports) PROVIDERS[entry.id].transports = entry.transports;
  }
  if (entry.models !== undefined) PROVIDER_MODELS[entry.alias || entry.id] = entry.models.map(normalizeModel);
  if (entry.oauth) PROVIDER_OAUTH[entry.id] = entry.oauth;
  // Build PROVIDER_MEDIA from top-level fields (post-migration) + legacy entry.media
  const mediaFields = {};
  for (const k of MEDIA_KEYS) {
    if (entry[k] !== undefined) mediaFields[k] = entry[k];
  }
  if (entry.media) Object.assign(mediaFields, entry.media);
  if (Object.keys(mediaFields).length) PROVIDER_MEDIA[entry.id] = mediaFields;
}

// TTS model/voice tables keyed by special names (openai-tts-models, ...), not provider ids
Object.assign(PROVIDER_MODELS, buildTtsProviderModels());

// Beta-only provider media (tts/image/video) — not in the registry, so wire PROVIDER_MEDIA directly.
PROVIDER_MEDIA.techopenclaw = TECHOPENCLAW_MEDIA;

// Beta-only provider transports not yet in the registry — supplement PROVIDERS directly.
// Format/URL taken from the pre-registry providers.js (open-sse/config/providers.js@beta).
const CLAUDE_API_HEADERS = {
  "Anthropic-Version": "2023-06-01",
  "Anthropic-Beta": "claude-code-20250219,interleaved-thinking-2025-05-14",
};
const CLAUDIBLE_HEADERS = {
  ...CLAUDE_API_HEADERS,
  "User-Agent": "claude-cli/2.1.92 (external, sdk-cli)",
  "X-App": "cli",
};
Object.assign(PROVIDERS, {
  techopenclaw:         { format: "claude",           baseUrl: "https://api.techopenclaw.com/v1/messages",             headers: { ...CLAUDE_API_HEADERS }, stallTimeoutMs: 300_000 },
  "vip-claudible":     { format: "claude",           baseUrl: "https://vip.claudible.io/v1/messages",                 headers: { ...CLAUDIBLE_HEADERS },  stallTimeoutMs: 300_000 },
  "cc-claudible":      { format: "claude",           baseUrl: "https://cc.claudible.io/v1/messages",                  headers: { ...CLAUDIBLE_HEADERS },  stallTimeoutMs: 300_000 },
  "cn-claudible":      { format: "openai",           baseUrl: "https://cn.claudible.io/v1/chat/completions",                                              stallTimeoutMs: 300_000 },
  "minimax-claudible": { format: "claude",           baseUrl: "https://minimax.claudible.io/v1/messages",             headers: { ...CLAUDIBLE_HEADERS },  stallTimeoutMs: 300_000 },
  "claude-claudible":  { format: "claude",           baseUrl: "https://claude.claudible.io/v1/messages",              headers: { ...CLAUDIBLE_HEADERS },  stallTimeoutMs: 300_000 },
  "codex-claudible":   { format: "openai-responses", baseUrl: "https://codex.claudible.io/v1/responses",                                                  stallTimeoutMs: 300_000 },
  "open-claude":       { format: "openai",           baseUrl: "https://open-claude.com/v1/chat/completions",          retry: { 503: 3 },                  stallTimeoutMs: 300_000 },
  "troll-llm":         { format: "claude",           baseUrl: "https://chat.trollllm.xyz/v1/messages",                headers: { ...CLAUDIBLE_HEADERS },  stallTimeoutMs: 300_000 },
});

// Beta-only providers not yet in the registry — supplement model lists directly
Object.assign(PROVIDER_MODELS, {
  techopenclaw: [
    { id: "claude-opus-4-8", name: "Claude Opus 4.8" },
    { id: "claude-opus-4-7", name: "Claude Opus 4.7" },
    { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { id: "gpt-5.4", name: "GPT-5.4" },
    { id: "glm-5.2", name: "GLM 5.2" },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    { id: "gpt-5.5", name: "GPT-5.5" },
    { id: "claude-sonnet-5", name: "Claude Sonnet 5" },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
    { id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
    { id: "claude-opus-5", name: "Claude Opus 5" },
    { id: "claude-fable-5-1", name: "Claude Fable 5.1" },
    { id: "kimi-k3", name: "Kimi K3" },
    { id: "glm-5.3", name: "GLM 5.3" },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
    { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
    { id: "gpt-6-astra", name: "GPT-6 Astra" },
    { id: "grok-4.7", name: "Grok 4.7" },
    { id: "gpt-6-sol", name: "GPT-6 Sol" },
    { id: "gpt-6-luna", name: "GPT-6 Luna" },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    { id: "gemini-flash-3.8-high", name: "Gemini Flash 3.8 High" },
    { id: "gemini-4-argon", name: "Gemini 4 Argon" },
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
    { id: "claude-fable-5-2", name: "Claude Fable 5.2" },
    { id: "deepseek-v4.1-flash-1017-uncensored", name: "DeepSeek V4.1 Flash 1017 Uncensored" },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    { id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
    { id: "gpt-6.2-astra", name: "GPT-6.2 Astra" },
    { id: "gemma-4-26b-a4b-it-uncensored", name: "Gemma 4 26B A4B IT Uncensored" },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "glm-5.4", name: "GLM 5.4" },
    { id: "glm-5.3-flash-uncensored", name: "GLM 5.3 Flash Uncensored" },
    { id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
    { id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214" },
    { id: "deepseek-v4.1-flash-1214-uncensored", name: "DeepSeek V4.1 Flash 1214 Uncensored" },
    { id: "kimi-k3.1-pro-uncensored", name: "Kimi K3.1 Pro Uncensored" },
    { id: "claude-opus-5-6", name: "Claude Opus 5.6" },
    { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
    { id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017" },
    { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite" },
    { id: "hy4-flash", name: "Hy4 Flash" },
    { id: "kimi-k3.2-flash", name: "Kimi K3.2 Flash" },
    { id: "minimax-m3.1-flash", name: "MiniMax M3.1 Flash" },
    { id: "claude-fable-5-tier3", name: "Claude Fable 5 (Tier 3)" },
    { id: "claude-fable-5-1-tier3", name: "Claude Fable 5.1 (Tier 3)" },
    { id: "claude-haiku-5-5-tier3", name: "Claude Haiku 5.5 (Tier 3)" },
    { id: "claude-haiku-5-5-standard", name: "Claude Haiku 5.5 (Standard)" },
    { id: "claude-opus-4-8-tier3", name: "Claude Opus 4.8 (Tier 3)" },
    { id: "claude-opus-5-tier3", name: "Claude Opus 5 (Tier 3)" },
    { id: "claude-opus-5-5-tier3", name: "Claude Opus 5.5 (Tier 3)" },
    { id: "claude-opus-5-5-standard", name: "Claude Opus 5.5 (Standard)" },
    { id: "claude-opus-5-6-tier3", name: "Claude Opus 5.6 (Tier 3)" },
    { id: "claude-sonnet-5-tier3", name: "Claude Sonnet 5 (Tier 3)" },
    { id: "claude-sonnet-5-5-tier3", name: "Claude Sonnet 5.5 (Tier 3)" },
    { id: "claude-sonnet-5-6-tier3", name: "Claude Sonnet 5.6 (Tier 3)" },
    { id: "deepseek-v4-flash-tier3", name: "DeepSeek V4 Flash (Tier 3)" },
    { id: "deepseek-v4-pro-tier3", name: "DeepSeek V4 Pro (Tier 3)" },
    { id: "deepseek-v4.1-flash-tier3", name: "DeepSeek V4.1 Flash (Tier 3)" },
    { id: "deepseek-v4.1-flash-1017-tier3", name: "DeepSeek V4.1 Flash 1017 (Tier 3)" },
    { id: "deepseek-v4.1-flash-1017-standard", name: "DeepSeek V4.1 Flash 1017 (Standard)" },
    { id: "deepseek-v4.1-flash-1214-tier3", name: "DeepSeek V4.1 Flash 1214 (Tier 3)" },
    { id: "deepseek-v4.1-flash-1214-uncensored-tier3", name: "DeepSeek V4.1 Flash 1214 Uncensored (Tier 3)" },
    { id: "deepseek-v4.1-flash-standard", name: "DeepSeek V4.1 Flash (Standard)" },
    { id: "gemini-3.5-flash-lite-tier3", name: "Gemini 3.5 Flash Lite (Tier 3)" },
    { id: "gemini-3.8-flash-tier3", name: "Gemini 3.8 Flash (Tier 3)" },
    { id: "gemini-4-argon-tier3", name: "Gemini 4 Argon (Tier 3)" },
    { id: "gemini-4-carbon-tier3", name: "Gemini 4 Carbon (Tier 3)" },
    { id: "gemini-4-helium-tier3", name: "Gemini 4 Helium (Tier 3)" },
    { id: "gemini-4-hydrogen-tier3", name: "Gemini 4 Hydrogen (Tier 3)" },
    { id: "gemini-4-neon-tier3", name: "Gemini 4 Neon (Tier 3)" },
    { id: "glm-5.3-tier3", name: "GLM 5.3 (Tier 3)" },
    { id: "glm-5.3-flash-tier3", name: "GLM 5.3 Flash (Tier 3)" },
    { id: "glm-5.4-tier3", name: "GLM 5.4 (Tier 3)" },
    { id: "gpt-5.6-luna-tier3", name: "GPT-5.6 Luna (Tier 3)" },
    { id: "gpt-5.6-sol-tier3", name: "GPT-5.6 Sol (Tier 3)" },
    { id: "gpt-5.6-terra-tier3", name: "GPT-5.6 Terra (Tier 3)" },
    { id: "gpt-6-astra-tier3", name: "GPT-6 Astra (Tier 3)" },
    { id: "gpt-6-luna-tier3", name: "GPT-6 Luna (Tier 3)" },
    { id: "gpt-6.1-sol-tier3", name: "GPT-6.1 Sol (Tier 3)" },
    { id: "gpt-6.2-sol-tier3", name: "GPT-6.2 Sol (Tier 3)" },
    { id: "gpt-6.2-sol-standard", name: "GPT-6.2 Sol (Standard)" },
    { id: "gpt-6.3-astra-tier3", name: "GPT-6.3 Astra (Tier 3)" },
    { id: "hy4-flash-tier3", name: "Hy4 Flash (Tier 3)" },
    { id: "kimi-k3.1-pro-uncensored-tier3", name: "Kimi K3.1 Pro Uncensored (Tier 3)" },
    { id: "kimi-k3.2-flash-tier3", name: "Kimi K3.2 Flash (Tier 3)" },
    { id: "minimax-m3.1-flash-tier3", name: "MiniMax M3.1 Flash (Tier 3)" },
    { id: "minimax-m4-tier3", name: "MiniMax M4 (Tier 3)" },
    { id: "tts-avevoice", name: "TTS Avevoice", kind: "tts" },
    { id: "tts-avevoice-1.5-max", name: "TTS Avevoice 1.5 Max", kind: "tts" },
    { id: "tts-avevoice-fast", name: "TTS Avevoice Fast", kind: "tts" },
    { id: "tts-avevoice-1.5-mini", name: "TTS Avevoice 1.5 Mini", kind: "tts" },
    { id: "tts-eleven-v4", name: "TTS Eleven V4", kind: "tts" },
    { id: "tts-eleven-v3", name: "TTS Eleven V3", kind: "tts" },
    { id: "tts-eleven-multilingual-v2", name: "TTS Eleven Multilingual V2", kind: "tts" },
    { id: "tts-eleven-v4-turbo", name: "TTS Eleven V4 Turbo", kind: "tts" },
    { id: "tts-eleven-flash-v2.5", name: "TTS Eleven Flash V2.5", kind: "tts" },
    { id: "tts-eleven-turbo-v2.5", name: "TTS Eleven Turbo V2.5", kind: "tts" },
    { id: "tts-eleven-turbo-v2", name: "TTS Eleven Turbo V2", kind: "tts" },
    { id: "tts-eleven-flash-v2", name: "TTS Eleven Flash V2", kind: "tts" },
    { id: "gpt-image-2.5-flare", name: "GPT Image 2.5 Flare", kind: "image" },
    { id: "gpt-image-2", name: "GPT Image 2", kind: "image" },
    { id: "seedream-4.5", name: "Seedream 4.5", kind: "image" },
    { id: "seedream-4.7", name: "Seedream 4.7", kind: "image" },
    { id: "seedream-5.5", name: "Seedream 5.5", kind: "image" },
    { id: "seedream-5-pro", name: "Seedream 5 Pro", kind: "image" },
    { id: "gpt-image-2.6", name: "GPT Image 2.6", kind: "image" },
    { id: "gpt-image-2.6-flare", name: "GPT Image 2.6 Flare", kind: "image" },
    { id: "gpt-image-2.6-sunburst", name: "GPT Image 2.6 Sunburst", kind: "image" },
    { id: "midjourney", name: "Midjourney", kind: "image" },
    { id: "nano-banana-full", name: "Nano Banana Full", kind: "image" },
    { id: "kling-o1-image", name: "Kling O1 Image", kind: "image" },
    { id: "kling-3-omni-image", name: "Kling 3 Omni Image", kind: "image" },
    { id: "nano-banana-3", name: "Nano Banana 3", kind: "image" },
    { id: "ideogram-4.5", name: "Ideogram 4.5", kind: "image" },
    { id: "kling-image-4.0", name: "Kling Image 4.0", kind: "image" },
    { id: "minimax-h3-image", name: "MiniMax H3 Image", kind: "image" },
    { id: "nano-banana-2.1", name: "Nano Banana 2.1", kind: "image" },
    { id: "seedream-5.0-flash", name: "Seedream 5.0 Flash", kind: "image" },
    { id: "muse-image-tier3", name: "Muse Image (Tier 3)", kind: "image" },
    { id: "seedance_2.0_fast", name: "Seedance 2.0 Fast", kind: "video" },
    { id: "seedance_2.5", name: "Seedance 2.5", kind: "video" },
    { id: "Veo-3.1", name: "Veo 3.1", kind: "video" },
    { id: "Omni-Flash-1.2", name: "Omni Flash 1.2", kind: "video" },
    { id: "grok-imagine-video", name: "Grok Imagine Video", kind: "video" },
    { id: "grok-imagine-video-1.5", name: "Grok Imagine Video 1.5", kind: "video" },
    { id: "seedance_2.5_mango", name: "Seedance 2.5 Mango", kind: "video" },
    { id: "seedance_2.5_flash", name: "Seedance 2.5 Flash", kind: "video" },
    { id: "seedance_2.0_mini", name: "Seedance 2.0 Mini", kind: "video" },
    { id: "seedance_2.0_noface", name: "Seedance 2.0 Noface", kind: "video" },
    { id: "minimax-h3", name: "MiniMax H3", kind: "video" },
    { id: "wan-3.0", name: "Wan 3.0", kind: "video" },
    { id: "seedance_2.0_pro", name: "Seedance 2.0 Pro", kind: "video" },
    { id: "flux-3", name: "Flux 3", kind: "video" },
    { id: "kling-4.0", name: "Kling 4.0", kind: "video" },
    { id: "veo-3.1-fast", name: "Veo 3.1 Fast", kind: "video" },
    { id: "veo-3.1-relaxed", name: "Veo 3.1 Relaxed", kind: "video" },
    { id: "Omni-Flash-1.1", name: "Omni Flash 1.1", kind: "video" },
    { id: "minimax-h3-max", name: "MiniMax H3 Max", kind: "video" },
    { id: "minimax-h3-max-turbo", name: "MiniMax H3 Max Turbo", kind: "video" },
    { id: "minimax-h3-highspeed", name: "MiniMax H3 Highspeed", kind: "video" },
    { id: "happywan", name: "Happywan", kind: "video" },
    { id: "happywan-prime", name: "Happywan Prime", kind: "video" },
    { id: "wan-3.0-prime", name: "Wan 3.0 Prime", kind: "video" },
    { id: "kling-3.0", name: "Kling 3.0", kind: "video" },
    { id: "kling-3-omni", name: "Kling 3 Omni", kind: "video" },
    { id: "kling-2.6", name: "Kling 2.6", kind: "video" },
    { id: "kling-2.5-turbo", name: "Kling 2.5 Turbo", kind: "video" },
    { id: "ltx-2.5-pro", name: "LTX 2.5 Pro", kind: "video" },
    { id: "ltx-2.5-fast", name: "LTX 2.5 Fast", kind: "video" },
    { id: "flux-3.1-video", name: "Flux 3.1 Video", kind: "video" },
    { id: "happy-horse-1.1", name: "Happy Horse 1.1", kind: "video" },
    { id: "minimax-h3-v0.1", name: "MiniMax H3 V0.1", kind: "video" },
    { id: "grok-imagine-video-1.5-lite", name: "Grok Imagine Video 1.5 Lite", kind: "video" },
    { id: "muse-video", name: "Muse Video", kind: "video" },
  ],
  "vip-claudible": [
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
    { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5 (2025-10-01)" },
    { id: "claude-opus-4-6", name: "Claude Opus 4.6" },
    { id: "claude-opus-4-7", name: "Claude Opus 4.7" },
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { id: "claudible", name: "Claudible" },
  ],
  "cc-claudible": [
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
    { id: "claude-opus-4-7", name: "Claude Opus 4.7" },
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
  ],
  "cn-claudible": [
    { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    { id: "glm-5.1", name: "GLM 5.1" },
    { id: "kimi-k2.6", name: "Kimi K2.6" },
    { id: "qwen3.6-plus", name: "Qwen 3.6 Plus" },
  ],
  "minimax-claudible": [
    { id: "MiniMax-CodingPlan", name: "MiniMax CodingPlan" },
    { id: "MiniMax-M2.7", name: "MiniMax M2.7" },
    { id: "MiniMax-M2.7-highspeed", name: "MiniMax M2.7 Highspeed" },
  ],
  "claude-claudible": [
    { id: "gpt-5.4", name: "GPT 5.4" },
    { id: "gpt-5.4-mini", name: "GPT 5.4 Mini" },
    { id: "gpt-5.5", name: "GPT 5.5" },
  ],
  "codex-claudible": [
    { id: "codex-auto-review", name: "Codex Auto Review" },
    { id: "gpt-5.3-codex", name: "GPT 5.3 Codex" },
    { id: "gpt-5.4", name: "GPT 5.4" },
    { id: "gpt-5.4-mini", name: "GPT 5.4 Mini" },
    { id: "gpt-5.5", name: "GPT 5.5" },
  ],
  "open-claude": [
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { id: "claude-opus-4-7", name: "Claude Opus 4.7" },
  ],
  "troll-llm": [
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
    { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    { id: "claude-opus-4-7", name: "Claude Opus 4.7" },
  ],
});
