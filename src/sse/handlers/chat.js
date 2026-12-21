import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS, HEARTBEAT_INTERVAL_MS } from "open-sse/config/runtimeConfig.js";
import { SSE_HEARTBEAT_COMMENT, SSE_HEADERS_CORS } from "open-sse/utils/sseConstants.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { compactBodyIfNeeded } from "open-sse/utils/contextCompactor.js";
import { getOpenClaudeResetsAtMs } from "open-sse/services/openClaudeQuota.js";
import { checkRateLimit } from "../utils/rateLimiter.js";
import { getEffectiveSmartPriority } from "@/lib/smartRouting/getEffectivePriority.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { CLAUDE_COMPACT_HEADER, CLAUDE_COMPACT_TRIGGERS, isValidClaudeCompactModel } from "@/shared/constants/cliTools.js";

function getClaudeCompactModel({ headers, endpoint }, body) {
  const model = headers?.[CLAUDE_COMPACT_HEADER];
  if (!model || !isValidClaudeCompactModel(model)) return null;
  if (!/^\/(?:api\/)?v1\/(?:v1\/)?messages\/?$/.test(endpoint)) return null;
  if (detectClientTool(headers, body) !== "claude") return null;
  if (!CLAUDE_COMPACT_TRIGGERS.includes(headers["x-claude-code-compaction"])) return null;
  const requestClass = headers["x-claude-code-request-class"];
  if (requestClass && requestClass !== "compaction") return null;
  return model.trim();
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: originalModel, contextMarker: originalMarker } = stripModelContextMarker(body.model);
  if (originalMarker) body.model = originalModel;

  const compactModel = getClaudeCompactModel(clientRawRequest, body);
  // This per-client preference is private to the gateway, including on normal turns.
  if (clientRawRequest.headers?.[CLAUDE_COMPACT_HEADER] !== undefined) {
    const headers = { ...clientRawRequest.headers };
    delete headers[CLAUDE_COMPACT_HEADER];
    clientRawRequest = { ...clientRawRequest, headers };
  }
  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!originalModel) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Both targets must be authorized before bypass, combo expansion or credential lookup.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, originalModel);
  if (keyAccessDenied) return keyAccessDenied;

  const { model: modelStr, contextMarker } = compactModel
    ? stripModelContextMarker(compactModel)
    : { model: originalModel, contextMarker: originalMarker };
  if (modelStr !== originalModel) {
    const compactDenied = await enforceKeyAccess(keyAccess, modelStr);
    if (compactDenied) return compactDenied;
    body.model = modelStr;
  }

  // Rate limit per API key (30 req/min sliding window)
  if (apiKey) {
    const { allowed, retryAfter } = checkRateLimit(apiKey);
    if (!allowed) {
      log.warn("RATE_LIMIT", `API key ${log.maskKey(apiKey)} exceeded 30 req/min — retry in ${retryAfter}s`);
      return new Response(
        JSON.stringify({ error: { message: "Rate limit exceeded: 30 requests per minute", type: "rate_limit_error", code: "rate_limit_exceeded" } }),
        { status: 429, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Retry-After": String(retryAfter) } }
      );
    }
  }

  // Auto-compact context if enabled and not an internal compaction call
  if (settings.autoCompactEnabled && !body._isInternalCompaction) {
    try {
      await compactBodyIfNeeded({ body, endpoint: request.url, settings, log });
    } catch (err) {
      log.warn("COMPACT", `Auto-compact failed, continuing with original context: ${err.message}`);
    }
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  const requiredCapabilities = detectRequiredCapabilities(body);

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings), comboModels);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      // Fusion panels do non-streaming synthesis internally — no heartbeat needed.
      return handleFusionChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m, isPanel) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, { skipHeartbeat: true });
        },
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    const comboCfg = comboStrategies[modelStr] || {};
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    // For streaming combo requests, wrap handleComboChat in a heartbeat stream so
    // the client sees activity immediately while model cycling + detectContent() runs.
    // handleSingleModelChat uses skipHeartbeat:true so handleComboChat can still
    // observe real error statuses and cycle to the next model.
    const isStreaming = body.stream !== false;
    const comboResult = handleComboChat({
      body,
      models: augmentedModels,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, { skipHeartbeat: true }),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      sessionId,
      smartPolicy: comboCfg.smartPolicy || "smart",
      sessionSticky: comboCfg.sessionSticky !== false,
      confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
      resolveSmartChoice: comboStrategy === "smart"
        ? (b, m) => resolveSmartChoice({
            body: b,
            models: m,
            routerModel: comboCfg.routerModel,
            log,
          })
        : null,
    });
    return isStreaming ? wrapComboWithHeartbeat(comboResult) : comboResult;
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    });
  }

  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey, { requestedModel: contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null });
}

/**
 * Wrap a combo Response promise (from handleComboChat) in a heartbeat ReadableStream.
 * The heartbeat stream sends ": heartbeat\n\n" comments immediately and every
 * HEARTBEAT_INTERVAL_MS, keeping the client connection alive while model cycling
 * and detectContent() run. Once handleComboChat resolves, the real SSE body is
 * piped through. On failure, an SSE error event is sent before closing.
 *
 * @param {Promise<Response>} comboPromise
 * @returns {Response}
 */
function wrapComboWithHeartbeat(comboPromise) {
  const encoder = new TextEncoder();
  const heartbeatStream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(SSE_HEARTBEAT_COMMENT));
      const timer = setInterval(() => {
        try { controller.enqueue(encoder.encode(SSE_HEARTBEAT_COMMENT)); } catch { clearInterval(timer); }
      }, HEARTBEAT_INTERVAL_MS);

      Promise.resolve(comboPromise)
        .then(async (finalResponse) => {
          clearInterval(timer);
          if (finalResponse.ok) {
            try {
              const reader = finalResponse.body.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                controller.enqueue(value);
              }
            } catch { /* client disconnected */ }
          } else {
            try {
              const errBody = await finalResponse.clone().json().catch(() => null);
              const errMsg = errBody?.error?.message || errBody?.error || finalResponse.statusText || "All models unavailable";
              const sseError = `data: ${JSON.stringify({ error: { message: errMsg, type: "service_unavailable" } })}\n\n`;
              controller.enqueue(encoder.encode(sseError));
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            } catch { /* ignore */ }
          }
          controller.close();
        })
        .catch(() => { clearInterval(timer); try { controller.close(); } catch { } });
    },
    cancel() { /* cleanup handled by catch branches above */ }
  });
  return new Response(heartbeatStream, { headers: SSE_HEADERS_CORS });
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, { skipHeartbeat = false, requestedModel = null } = {}) {
  const modelInfo = await getModelInfo(modelStr);

  // If provider is null, the model string is not a provider/model pair.
  // Sub-combos are already expanded to leaves by getComboModels before handleComboChat
  // calls handleSingleModelChat, so reaching here with provider=null means the entry
  // is genuinely malformed (not a combo, not a valid alias).
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      const requiredCapabilities = detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): the access decision
      // was made on the outer target; only drop adapter models the key may not call.
      const keyAccess = await getKeyAccessContext(request);
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings), comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: (b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, { skipHeartbeat: true });
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      const isStreaming2 = body.stream !== false;
      const comboResult2 = handleComboChat({
        body,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, { skipHeartbeat: true }),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        sessionId: nestedSessionId,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
      });
      return isStreaming2 ? wrapComboWithHeartbeat(comboResult2) : comboResult2;
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Determine if this is a streaming request. Non-streaming responses return JSON
  // immediately, so no heartbeat is needed. Streaming requests may block for 60-120s
  // on detectContent() while a thinking model generates its first token — heartbeats
  // keep the connection alive during that wait.
  const isStreaming = body.stream !== false;

  if (!isStreaming || skipHeartbeat) {
    // Non-streaming path: unchanged — account fallback returns JSON synchronously.
    // skipHeartbeat=true is used by combo cycling so handleComboChat can observe
    // the real error status and cycle to the next model.
    return _runAccountFallback({ provider, model, body, userAgent, request, clientRawRequest, apiKey, requestedModel });
  }

  // Streaming path: wrap the account fallback loop in a ReadableStream that emits
  // SSE heartbeat comments every HEARTBEAT_INTERVAL_MS while waiting for detectContent().
  // When content is found, the heartbeat stream is replaced by real SSE content.
  // When all accounts are exhausted, an SSE error event is sent before closing.
  const encoder = new TextEncoder();
  const heartbeatStream = new ReadableStream({
    start(controller) {
      // Send the first heartbeat immediately so the client sees bytes right away.
      controller.enqueue(encoder.encode(SSE_HEARTBEAT_COMMENT));
      const timer = setInterval(() => {
        try { controller.enqueue(encoder.encode(SSE_HEARTBEAT_COMMENT)); } catch { clearInterval(timer); }
      }, HEARTBEAT_INTERVAL_MS);

      // Run the account fallback loop in the background. We don't await this so
      // the Response can be returned immediately with the heartbeat stream.
      _runAccountFallback({ provider, model, body, userAgent, request, clientRawRequest, apiKey, requestedModel })
        .then(async (finalResponse) => {
          clearInterval(timer);
          if (finalResponse.ok) {
            try {
              const reader = finalResponse.body.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                controller.enqueue(value);
              }
            } catch { /* client disconnected */ }
          } else {
            // All accounts exhausted — surface error as SSE event so clients can surface it.
            try {
              const errBody = await finalResponse.clone().json().catch(() => null);
              const errMsg = errBody?.error?.message || errBody?.error || finalResponse.statusText || "All accounts unavailable";
              const sseError = `data: ${JSON.stringify({ error: { message: errMsg, type: "service_unavailable" } })}\n\n`;
              controller.enqueue(encoder.encode(sseError));
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            } catch { /* ignore encoding errors */ }
          }
          controller.close();
        })
        .catch(() => { clearInterval(timer); try { controller.close(); } catch { } });
    },
    cancel() {
      // Client disconnected — cleanup is handled by the catch branches above.
    }
  });

  return new Response(heartbeatStream, { headers: SSE_HEADERS_CORS });
}

/**
 * Core account fallback loop — tries provider accounts in sequence, returning the
 * first successful Response or the last error Response when all accounts are exhausted.
 * Used by both the streaming heartbeat wrapper and the non-streaming path.
 */
async function _runAccountFallback({ provider, model, body, userAgent, request, clientRawRequest, apiKey, requestedModel }) {
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  while (true) {
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { requestedModel: requestedModel || model });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const { active, presets } = chatSettings.customPromptConfig || {};
    const promptPreset = chatSettings.customPromptEnabled && presets?.find(p => p.name === active);
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: promptPreset?.system ?? chatSettings.customPrompt ?? "",
      customPromptPairs: promptPreset?.pairs,
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      }
    });

    if (result.success) return result.response;

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;

    // open-claude returns 402 on quota exhaustion; the body has no reset time but the
    // usage API exposes period_reset_at. Plumb it as resetsAtMs so the cooldown matches
    // the actual 2h quota window (capped at MAX_RATE_LIMIT_COOLDOWN_MS = 30 min) instead
    // of the generic 2-minute fallback.
    if (!resetsAtMs && provider === "open-claude" && result.status === 402) {
      resetsAtMs = await getOpenClaudeResetsAtMs(credentials._connection || credentials);
    }

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs)).shouldFallback;

    if (shouldFallback) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return result.response;
  }
}
