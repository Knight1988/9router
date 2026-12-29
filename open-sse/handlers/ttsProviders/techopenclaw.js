// Techopenclaw TTS — OpenAI-format /v1/audio/speech with `language` and engine `settings` extensions.
// Model string: "tts-model" or "tts-model/voice" (voice may also come from body.voice, string or { id }).
import { PROVIDER_MEDIA, PROVIDER_MODELS } from "../../providers/index.js";
import { fetchWithRetry } from "../../utils/retry.js";
import { parseModelVoice, responseToBase64, throwUpstreamError } from "./_base.js";

const TTS_RETRY_OPTS = { maxRetries: 2, baseDelay: 1000 };

export default {
  async synthesize(text, model, credentials, _responseFormat, { language, options = {} } = {}) {
    if (!credentials?.apiKey) throw new Error("Techopenclaw API key required");

    const cfg = PROVIDER_MEDIA.techopenclaw.ttsConfig;
    const ttsModels = (PROVIDER_MODELS.techopenclaw || []).filter((m) => (m.kind || m.type) === "tts");
    // Body voice: a name/id string, or { id } for a cloned voice. Model-string voice wins.
    const bodyVoice = options.voice;
    const { modelId, voiceId } = parseModelVoice(model, ttsModels[0]?.id || "", typeof bodyVoice === "string" ? bodyVoice : "", ttsModels);
    const voice = voiceId || (bodyVoice?.id ? { id: bodyVoice.id } : "");
    if (!voice) throw new Error("Techopenclaw TTS requires a voice (model \"tts-model/voice\" or body.voice)");

    const body = { model: modelId, input: text, voice };
    if (language) body.language = language;
    if (options.speed !== undefined) body.speed = options.speed;
    if (options.settings && typeof options.settings === "object") body.settings = options.settings;

    const { result: res } = await fetchWithRetry(cfg.baseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${credentials.apiKey}` },
      body: JSON.stringify(body),
    }, TTS_RETRY_OPTS);
    if (!res.ok) await throwUpstreamError(res);
    return responseToBase64(res, "mp3");
  },
};
