// Techopenclaw gateway media endpoints (OpenAI-format). One key serves chat, tts, image and video.
// Shared by open-sse (PROVIDER_MEDIA) and the dashboard provider table (src/shared/constants/providers.js).
const TECHOPENCLAW_API = "https://api.techopenclaw.com/v1";

export const TECHOPENCLAW_MEDIA = {
  serviceKinds: ["llm", "tts", "image", "video"],
  ttsConfig: {
    baseUrl: `${TECHOPENCLAW_API}/audio/speech`,
    authType: "apikey",
    authHeader: "bearer",
    format: "openai",
  },
  imageConfig: { baseUrl: `${TECHOPENCLAW_API}/images/generations` },
  videoConfig: { baseUrl: `${TECHOPENCLAW_API}/videos` },
};
