import { FORMATS } from "../../translator/formats.js";
import { needsTranslation } from "../../translator/index.js";
import { createSSETransformStreamWithLogger, createPassthroughStreamWithLogger } from "../../utils/stream.js";
import { pipeWithDisconnect } from "../../utils/streamHandler.js";
import { PROVIDERS } from "../../config/providers.js";
import { HTTP_STATUS, STREAM_STALL_TIMEOUT_MS } from "../../config/runtimeConfig.js";
import { buildAbortedResponsesTerminalBytes } from "../../utils/responsesStreamHelpers.js";
import { buildStreamErrorBytes } from "../../utils/streamHelpers.js";
import { buildRequestDetail, extractRequestConfig, saveUsageStats, formatDoneLine } from "./requestDetail.js";
import { saveRequestDetail } from "@/lib/usageDb.js";
import { createErrorResult } from "../../utils/error.js";
import { logAbnormal, ABNORMAL_SIGNALS, isAbnormalFinishReason } from "../../utils/abnormalLogger.js";
import { recordRequestResult } from "@/lib/smartRouting/healthTracker.js";
import { SSE_HEADERS_CORS as SSE_HEADERS } from "../../utils/sseConstants.js";
import { upstreamResponseHeaders } from "../../utils/upstreamHeaders.js";

// Codex returns Responses API SSE → which client format to translate INTO, by request sourceFormat.
// Gemini-family all map to ANTIGRAVITY decoder; unknown sources fall back to OPENAI.
const CODEX_SOURCE_TO_TARGET = {
  [FORMATS.OPENAI_RESPONSES]: FORMATS.OPENAI_RESPONSES,
  [FORMATS.CLAUDE]: FORMATS.CLAUDE,
  [FORMATS.ANTIGRAVITY]: FORMATS.ANTIGRAVITY,
  [FORMATS.GEMINI]: FORMATS.ANTIGRAVITY,
  [FORMATS.GEMINI_CLI]: FORMATS.ANTIGRAVITY,
};

const EMPTY_STREAM_TIMEOUT_MS = 60_000;
const NO_TIMEOUT_PROVIDERS = new Set(["techopenclaw"]);

/**
 * Detect whether the upstream stream produces meaningful content within timeout.
 * Buffers chunks until onFirstContent fires or timeout/end-of-stream, then
 * returns { result, reader, buffered } so caller can replay and continue.
 */
async function detectContent(transformedBody, timeoutMs, onFirstContentSignal, onProviderErrorSignal) {
  const reader = transformedBody.getReader();
  const buffered = [];
  let settled = false;
  let contentDetected = false;
  let loopResolve;
  const loopDone = new Promise((res) => { loopResolve = res; });

  const result = await new Promise((resolve) => {
    const timer = timeoutMs != null ? setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ kind: "empty", reason: "timeout" });
        // Cancel the reader so the pending read() in the loop exits and loopDone resolves.
        reader.cancel("empty-timeout").catch(() => {});
      }
    }, timeoutMs) : null;

    onFirstContentSignal.callback = () => {
      contentDetected = true;
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ kind: "content" });
      }
    };

    // Resolve as error immediately when upstream sends event: error — before committing HTTP 200
    if (onProviderErrorSignal) {
      onProviderErrorSignal.callback = (errorPayload) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve({ kind: "error", errorPayload });
          // Cancel the reader so the pending read() in the loop exits and loopDone resolves.
          reader.cancel("provider-error").catch(() => {});
        }
      };
    }

    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            clearTimeout(timer);
            if (!settled) {
              settled = true;
              // If we buffered chunks but onFirstContent never fired (race condition:
              // transform flush() completed before detectContent started), treat as content.
              // The transform already filtered via hasValuableContent, so buffered chunks ARE valuable.
              const hasBufferedContent = buffered.length > 0;
              const r = (contentDetected || hasBufferedContent) ? { kind: "content" } : { kind: "empty", reason: "end-of-stream" };
              resolve(r);
            }
            break;
          }
          // Buffer the current chunk first, then check if we should stop buffering.
          // This ensures we don't lose chunks that were enqueued before onFirstContent fired.
          buffered.push(value);
          // Stop buffering once content has been detected — buildReplayStream will
          // continue reading the remainder directly from this reader.
          if (settled) {
            break;
          }
        }
      } catch (err) {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve({ kind: "empty", reason: `read-error: ${err.message}` });
        }
      } finally {
        loopResolve();
      }
    })();
  });

  // Wait for the background loop to fully exit before returning the reader,
  // so buildReplayStream has exclusive access with no concurrent reads.
  await loopDone;

  return { result, reader, buffered };
}

/**
 * Build a replay + remainder stream from buffered chunks + an ongoing reader.
 */
function buildReplayStream(buffered, reader) {
  return new ReadableStream({
    async start(controller) {
      for (const chunk of buffered) {
        controller.enqueue(chunk);
      }
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) { controller.close(); break; }
          controller.enqueue(value);
        }
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } catch { /* noop */ }
    }
  });
}


// Max raw bytes to buffer for empty-completion diagnosis (64KB)
const RAW_CAPTURE_MAX = 64 * 1024;

/**
 * Create a fresh stream diagnostics context to thread through the pipeline.
 * Upstream tap writes counters + raw bytes; SSE transform writes _diagnostics via contentObj.
 */
export function createStreamDiagnostics() {
  return {
    upstream: { chunkCount: 0, totalBytes: 0, firstChunkAt: null, lastChunkAt: null },
    rawCapture: { chunks: [], totalSize: 0, maxSize: RAW_CAPTURE_MAX, truncated: false },
  };
}

/**
 * Consume the raw capture buffer as a UTF-8 string (only call on the empty-completion path).
 * Clears the buffer after reading to free memory.
 */
function drainRawCapture(rawCapture) {
  if (rawCapture.chunks.length === 0) return "[no upstream data received]";
  try {
    const combined = Buffer.concat(rawCapture.chunks.map(c => Buffer.isBuffer(c) ? c : Buffer.from(c)));
    const text = combined.toString("utf-8");
    return rawCapture.truncated ? text + `\n[TRUNCATED — buffer capped at ${RAW_CAPTURE_MAX} bytes]` : text;
  } catch {
    return "[raw capture decode error]";
  } finally {
    rawCapture.chunks = [];
    rawCapture.totalSize = 0;
  }
}

/**
 * Classify why an empty completion occurred based on pipeline diagnostic counters.
 * Returns a short tag used in the console warning and logAbnormal details.
 *
 * Modes:
 *  PROVIDER_EMPTY_BODY   — 0 raw bytes from upstream
 *  PROVIDER_NON_SSE      — bytes received but Content-Type isn't text/event-stream
 *  SSE_PARSE_FAILURE     — bytes received, but 0 SSE lines were successfully parsed
 *  SSE_MARKERS_ONLY      — SSE lines parsed, but no content/tool event ever fired
 *  CONTENT_FILTERED      — content chunks seen but all rejected by hasValuableContent
 *  TRANSLATION_EMPTY     — chunks survived filtering but translation emitted nothing
 *  UNKNOWN               — fallback
 */
function classifyEmptyCompletion(streamDiagnostics, diag, providerContentType) {
  const { upstream } = streamDiagnostics;

  if (upstream.totalBytes === 0) return "PROVIDER_EMPTY_BODY";

  const ct = (providerContentType || "").toLowerCase();
  if (!ct.includes("text/event-stream")) return "PROVIDER_NON_SSE";

  if ((diag?.sseLineCount ?? 0) === 0) return "SSE_PARSE_FAILURE";

  if (!diag?.firstContentFired) return "SSE_MARKERS_ONLY";

  if (diag?.firstContentFired && !diag?.hasEmittedContent) return "CONTENT_FILTERED";

  if (diag?.hasEmittedContent && (diag?.sseEmittedCount ?? 0) === 0) return "TRANSLATION_EMPTY";

  return "UNKNOWN";
}

/**
 * Determine which SSE transform stream to use based on provider/format.
 */
function buildTransformStream({ provider, sourceFormat, targetFormat, userAgent, reqLogger, toolNameMap, customToolNames, model, connectionId, body, onStreamComplete, onTerminal, apiKey, credentials, onFirstContent, onProviderError }) {
  const isDroidCLI = userAgent?.toLowerCase().includes("droid") || userAgent?.toLowerCase().includes("codex-cli");
  // Responses-API providers (e.g. codex) emit Responses SSE → translate into client format
  const isResponsesProvider = PROVIDERS[provider]?.format === FORMATS.OPENAI_RESPONSES;
  const needsCodexTranslation = isResponsesProvider && targetFormat === FORMATS.OPENAI_RESPONSES && !isDroidCLI;

  if (needsCodexTranslation) {
    const codexTarget = CODEX_SOURCE_TO_TARGET[sourceFormat] || FORMATS.OPENAI;
    return createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, codexTarget, provider, reqLogger, toolNameMap, model, connectionId, body, onStreamComplete, apiKey, customToolNames, credentials, onTerminal, onFirstContent, onProviderError);
  }

  if (needsTranslation(targetFormat, sourceFormat)) {
    return createSSETransformStreamWithLogger(targetFormat, sourceFormat, provider, reqLogger, toolNameMap, model, connectionId, body, onStreamComplete, apiKey, customToolNames, credentials, onTerminal, onFirstContent, onProviderError);
  }

  // The passthrough path has no format translation, so the fingerprint's tool
  // rename map (read -> read_client) has to be handed over explicitly —
  // otherwise the client receives a call to a tool it never declared (#4986).
  return createPassthroughStreamWithLogger(provider, reqLogger, model, connectionId, body, onStreamComplete, apiKey, toolNameMap, onTerminal, onFirstContent, sourceFormat, onProviderError);
}

/**
 * Handle streaming response — pipe provider SSE through transform stream to client.
 * Guards against empty streams by waiting for first content before committing.
 */
export async function handleStreamingResponse({ providerResponse, provider, model, sourceFormat, targetFormat, userAgent, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest, onRequestSuccess, reqLogger, toolNameMap, customToolNames, streamController, onStreamComplete, onTerminal, streamDetailId, pxpipe, reqTag, log, credentials, streamDiagnostics }) {
  // Allow callers (e.g. unit tests) that don't pass a diagnostics object
  if (!streamDiagnostics) streamDiagnostics = createStreamDiagnostics();

  // When upstream returns HTML/text instead of SSE (e.g. Cloudflare 5xx error
  // page), piping it through the SSE transform stream causes Next.js
  // "failed to pipe response" and crashes the chat router. Read the body,
  // pull a short human-readable message from the <title>, sanitize it, and
  // return a clean JSON error instead. The message is stripped of HTML tags
  // and clamped so untrusted upstream text never reaches the client verbatim
  // (the UI may render error.message as HTML).
  const upstreamContentType = (providerResponse.headers.get('content-type') || '').toLowerCase();
  // Ollama's native streaming protocol is NDJSON, not SSE (verified live:
  // ollama.com/api/chat HTTP 200 application/x-ndjson with healthy token
  // chunks). Only exempt ollama-family providers — other upstreams returning
  // ndjson are still an anomaly and stay blocked like HTML error pages.
  const isOllamaNdjson = upstreamContentType.includes('application/x-ndjson')
    && PROVIDERS[provider]?.format === FORMATS.OLLAMA;
  if (upstreamContentType && !isOllamaNdjson && !upstreamContentType.includes('text/event-stream') && !upstreamContentType.includes('application/json')) {
    const bodyText = await providerResponse.text().catch(() => '');
    const titleMatch = bodyText.match(/<title>([^<]+)<\/title>/i);
    const sanitizedTitle = (titleMatch?.[1] || '').replace(/<[^>]*>/g, '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
    const shortMsg = sanitizedTitle
      || (bodyText.length < 200 ? bodyText.replace(/<[^>]*>/g, '').trim().slice(0, 160) : `Upstream returned non-SSE response (${upstreamContentType})`);
    const status = providerResponse.status || 502;
    if (log?.errorLine) log.errorLine(reqTag, "✗", `BLOCKED ${status} · ${provider}/${model} · non-SSE (${upstreamContentType})\n    ${shortMsg}`);
    else console.warn(`[STREAM] ${provider} | ${model} | blocked pipe: ${shortMsg} [${status}]`);
    streamController?.handleError?.(new Error(`upstream non-SSE: ${status}`));
    return {
      success: false,
      response: new Response(JSON.stringify({ error: { message: `[${status}]: ${shortMsg}` } }), {
        status,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      }),
    };
  }

  // Signal fired by the SSE transform when first meaningful content is enqueued
  const onFirstContentSignal = { callback: null };
  const onFirstContent = () => {
    if (onFirstContentSignal.callback) onFirstContentSignal.callback();
  };

  // Signal fired by the SSE transform when upstream sends event: error + data payload
  const onProviderErrorSignal = { callback: null };
  const onProviderError = (errorPayload) => {
    if (onProviderErrorSignal.callback) onProviderErrorSignal.callback(errorPayload);
  };

  const providerContentType = providerResponse.headers?.get?.("content-type") || null;
  const providerStatus = providerResponse.status ?? null;

  // Wrap onStreamComplete to inject pipeline diagnostics before the handler sees contentObj
  const wrappedOnStreamComplete = onStreamComplete ? (contentObj, usage, ttftAt) => {
    if (contentObj) {
      contentObj._streamDiagnostics = streamDiagnostics;
      contentObj._streamMeta = { sourceFormat, targetFormat, providerStatus, providerContentType };
    }
    onStreamComplete(contentObj, usage, ttftAt);
  } : null;

  const transformStream = buildTransformStream({
    provider, sourceFormat, targetFormat, userAgent, reqLogger, toolNameMap, model, connectionId, body,
    onStreamComplete: wrappedOnStreamComplete, apiKey, customToolNames, credentials, onTerminal, onFirstContent, onProviderError
  });

  // Terminal bytes when the stream aborts after HTTP 200 was already sent, so the
  // client sees a real error instead of a silently truncated stream.
  // Responses passthrough keeps its own response.failed shape; every other client
  // format gets the OpenAI error frame + [DONE], or `event: error` for Claude.
  const isResponsesPassthrough = sourceFormat === FORMATS.OPENAI_RESPONSES && targetFormat === FORMATS.OPENAI_RESPONSES;
  const onAbortTerminal = isResponsesPassthrough
    ? buildAbortedResponsesTerminalBytes
    : (message) => buildStreamErrorBytes(HTTP_STATUS.GATEWAY_TIMEOUT, message, sourceFormat);
  const stallTimeoutMs = PROVIDERS[provider]?.stallTimeoutMs || STREAM_STALL_TIMEOUT_MS;
  const transformedBody = pipeWithDisconnect(providerResponse, transformStream, streamController, onAbortTerminal, stallTimeoutMs, streamDiagnostics);
  const timeoutMs = NO_TIMEOUT_PROVIDERS.has(provider)
    ? null
    : (PROVIDERS[provider]?.firstContentTimeoutMs ?? EMPTY_STREAM_TIMEOUT_MS);
  const { result: guardResult, reader, buffered } = await detectContent(transformedBody, timeoutMs, onFirstContentSignal, onProviderErrorSignal);

  // Upstream sent event: error — surface as a proper error so account fallback / combo cycling retries
  if (guardResult.kind === "error") {
    reader.cancel("provider-error").catch(() => {});
    const err = guardResult.errorPayload;
    const errType = err?.error?.type || "provider_error";
    const errMsg = err?.error?.message || "Provider returned an SSE error event";
    // 429 for rate-limit/quota errors, 502 for everything else
    const httpStatus = (errType === "rate_limit_error" || errType === "overloaded_error") ? 429 : 502;

    const rawBody = drainRawCapture(streamDiagnostics.rawCapture);
    logAbnormal({
      signal: ABNORMAL_SIGNALS.PROVIDER_ERROR,
      provider,
      model,
      connectionId,
      endpoint: clientRawRequest?.endpoint || null,
      latencyMs: Date.now() - requestStartTime,
      details: {
        errorType: errType,
        errorMessage: errMsg,
        httpStatus,
        sseError: err,
        upstream: { ...streamDiagnostics.upstream },
        streamConfig: { sourceFormat, targetFormat, providerStatus, providerContentType },
      },
      clientRequest: clientRawRequest,
      translatedRequest: translatedBody,
      targetRequest: finalBody ? { url: null, headers: null, body: finalBody } : null,
      providerResponseBody: rawBody,
    });
    recordRequestResult(`${provider}/${model}`, ABNORMAL_SIGNALS.PROVIDER_ERROR, false);
    // Do NOT call onRequestSuccess — account stays in cooldown, combo cycling skips it
    return createErrorResult(httpStatus, `${provider}/${model}: ${errMsg}`);
  }

  if (guardResult.kind === "empty") {
    const reason = guardResult.reason === "timeout" ? "timeout waiting for first content" : "stream ended with no content";
    try { reader.cancel("empty-stream").catch(() => {}); } catch {}

    const rawBody = drainRawCapture(streamDiagnostics.rawCapture);
    logAbnormal({
      signal: ABNORMAL_SIGNALS.EMPTY_STREAM,
      provider,
      model,
      connectionId,
      endpoint: clientRawRequest?.endpoint || null,
      latencyMs: Date.now() - requestStartTime,
      details: {
        reason: guardResult.reason,
        upstream: { ...streamDiagnostics.upstream },
        streamConfig: { sourceFormat, targetFormat, providerStatus, providerContentType },
      },
      clientRequest: clientRawRequest,
      translatedRequest: translatedBody,
      targetRequest: finalBody ? { url: null, headers: null, body: finalBody } : null,
      providerResponseBody: rawBody,
    });
    recordRequestResult(`${provider}/${model}`, ABNORMAL_SIGNALS.EMPTY_STREAM, false);

    if (onRequestSuccess) {
      // Do NOT call onRequestSuccess — empty stream is a failure, keep account cooldown active
    }
    return createErrorResult(502, `Empty stream from ${provider}/${model}: ${reason}`);
  }

  // onRequestSuccess is deferred to onStreamComplete so empty completions can suppress it

  const clientStream = buildReplayStream(buffered, reader);

  saveRequestDetail(buildRequestDetail({
    provider, model, connectionId,
    latency: { ttft: 0, total: Date.now() - requestStartTime },
    tokens: { prompt_tokens: 0, completion_tokens: 0 },
    request: extractRequestConfig(body, stream),
    providerRequest: finalBody || translatedBody || null,
    providerResponse: "[Streaming - raw response not captured]",
    response: { content: "[Streaming in progress...]", thinking: null, type: "streaming" },
    pxpipe,
    status: "success"
  }, { id: streamDetailId })).catch(err => {
    console.error("[RequestDetail] Failed to save streaming request:", err.message);
  });

  return {
    success: true,
    response: new Response(clientStream, { headers: { ...SSE_HEADERS, ...upstreamResponseHeaders(providerResponse.headers) } })
  };
}

/**
 * Build onStreamComplete callback for streaming usage tracking.
 */
export function buildOnStreamComplete({ provider, model, connectionId, apiKey, requestStartTime, body, stream, finalBody, translatedBody, clientRawRequest, onRequestSuccess, pxpipe, reqTag, log, streamDiagnostics }) {
  const streamDetailId = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

  const onStreamComplete = (contentObj, usage, ttftAt) => {
    const latency = {
      ttft: ttftAt ? ttftAt - requestStartTime : Date.now() - requestStartTime,
      total: Date.now() - requestStartTime
    };
    const safeContent = contentObj?.content || "[Empty streaming response]";
    const safeThinking = contentObj?.thinking || null;
    const finishReason = contentObj?.finishReason || null;

    if (contentObj?.emptyStream) {
      console.warn(`[STREAM] WARNING: Empty stream from ${provider}/${model} (connection=${connectionId}). Possible format mismatch — provider may be returning a different format than expected.`);
    }

    // Detect empty completion: stream succeeded structurally but produced no tokens and no content.
    // This happens when upstream returns SSE markers (role, ping) but no actual text/tool output.
    // Suppress onRequestSuccess so the account cooldown is NOT cleared — combo cycling will skip it.
    const outTokens = usage?.completion_tokens ?? usage?.output_tokens ?? 0;
    const hasContent = safeContent && safeContent !== "[Empty streaming response]" && safeContent.trim().length > 0;
    const hasThinking = safeThinking && safeThinking.trim().length > 0;
    const hasToolCalls = contentObj?.toolCalls?.length > 0 || contentObj?.tool_calls?.length > 0;
    if (outTokens === 0 && !hasContent && !hasThinking && !hasToolCalls) {
      const promptTokens = usage?.prompt_tokens ?? usage?.input_tokens ?? 0;
      const totalTokens = usage?.total_tokens ?? (promptTokens + outTokens);
      const thinkingLen = safeThinking ? safeThinking.length : 0;

      // Pipeline diagnostics captured by pipeWithDisconnect's upstream tap
      const streamMeta = contentObj?._streamMeta;
      const diag = contentObj?._diagnostics;
      const upstream = streamDiagnostics?.upstream || {};
      const providerContentType = streamMeta?.providerContentType || null;
      const failureMode = classifyEmptyCompletion(streamDiagnostics || { upstream: {} }, diag, providerContentType);

      // Drain raw capture (clears buffer after reading)
      const rawBody = streamDiagnostics ? drainRawCapture(streamDiagnostics.rawCapture) : null;

      // Enhanced console warning — immediately actionable for live monitoring
      const evtSummary = diag?.eventTypeCounts
        ? Object.entries(diag.eventTypeCounts).map(([k, v]) => `${k}:${v}`).join(",") || "none"
        : "n/a";
      const emptyStreamFlag = contentObj?.emptyStream ? " emptyStreamFlag=true" : "";
      console.warn(
        `[EMPTY_COMPLETION] ${provider}/${model} conn=${connectionId} | ` +
        `mode=${failureMode} | ` +
        `upstream: ${upstream.chunkCount ?? "?"}chunks ${upstream.totalBytes ?? "?"}B ct=${providerContentType ?? "?"} | ` +
        `sse: ${diag?.sseLineCount ?? "?"}lines→${diag?.sseEmittedCount ?? "?"}emitted events={${evtSummary}} | ` +
        `filter: ${diag?.parseFailCount ?? "?"}parse-fail ${diag?.filterRejectCount ?? "?"}rejected | ` +
        `format: ${streamMeta?.sourceFormat ?? "?"}→${streamMeta?.targetFormat ?? "?"} | ` +
        `tokens: in=${promptTokens} out=${outTokens} total=${totalTokens} | ` +
        `thinkingLen=${thinkingLen} finish=${finishReason ?? "(none)"}${emptyStreamFlag} | ` +
        `Stream closed normally — client unaware of failure`
      );

      logAbnormal({
        signal: ABNORMAL_SIGNALS.EMPTY_COMPLETION,
        provider,
        model,
        connectionId,
        endpoint: clientRawRequest?.endpoint || null,
        latencyMs: latency.total,
        details: {
          failureMode,
          outTokens, hasContent: false, hasToolCalls: false, finishReason,
          promptTokens, totalTokens, thinkingLen,
          emptyStreamFlag: !!contentObj?.emptyStream,
          // Pipeline diagnostics
          upstream: {
            chunkCount: upstream.chunkCount ?? 0,
            totalBytes: upstream.totalBytes ?? 0,
            firstChunkAt: upstream.firstChunkAt ?? null,
            lastChunkAt: upstream.lastChunkAt ?? null,
          },
          sse: {
            lineCount: diag?.sseLineCount ?? null,
            emittedCount: diag?.sseEmittedCount ?? null,
            eventTypeCounts: diag?.eventTypeCounts ?? null,
            firstContentFired: diag?.firstContentFired ?? null,
            hasEmittedContent: diag?.hasEmittedContent ?? null,
            parseFailCount: diag?.parseFailCount ?? null,
            filterRejectCount: diag?.filterRejectCount ?? null,
          },
          streamConfig: {
            sourceFormat: streamMeta?.sourceFormat ?? null,
            targetFormat: streamMeta?.targetFormat ?? null,
            providerStatus: streamMeta?.providerStatus ?? null,
            providerContentType,
          },
          // What the client actually received
          clientSaw: {
            httpStatus: 200,
            format: "text/event-stream",
            streamClosedNormally: true,
            clientUnawareOfFailure: true,
            contentPreview: safeContent.slice(0, 200) || "(empty)"
          }
        },
        clientRequest: clientRawRequest,
        translatedRequest: translatedBody,
        targetRequest: finalBody ? { url: null, headers: null, body: finalBody } : null,
        providerResponseBody: rawBody,
        clientResponseBody: safeContent
      });
      recordRequestResult(`${provider}/${model}`, ABNORMAL_SIGNALS.EMPTY_COMPLETION, false);
      // Do NOT call onRequestSuccess — preserves account error state so combo cycling skips it next round
      return;
    }

    // Check for abnormal finish_reason
    if (finishReason && isAbnormalFinishReason(finishReason)) {
      logAbnormal({
        signal: ABNORMAL_SIGNALS.BAD_FINISH_REASON,
        provider,
        model,
        connectionId,
        endpoint: clientRawRequest?.endpoint || null,
        latencyMs: latency.total,
        details: { finishReason, outTokens, hasContent, hasToolCalls },
        clientRequest: clientRawRequest,
        translatedRequest: translatedBody,
        targetRequest: finalBody ? { url: null, headers: null, body: finalBody } : null,
        clientResponseBody: safeContent
      });
    }

    // Confirm success — clear account error state
    if (onRequestSuccess) onRequestSuccess();
    recordRequestResult(`${provider}/${model}`, "success", true);

    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency,
      tokens: usage || { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: finalBody || translatedBody || null,
      providerResponse: safeContent,
      response: { content: safeContent, thinking: safeThinking, type: "streaming" },
      pxpipe,
      status: "success"
    }, { id: streamDetailId })).catch(err => {
      console.error("[RequestDetail] Failed to update streaming content:", err.message);
    });

    // Persist stream usage to DB (no console line; the "📊 done" line below is authoritative)
    saveUsageStats({ provider, model, tokens: usage, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, label: "STREAM USAGE", silent: true });
    if (log?.line) log.line(reqTag, "📊", formatDoneLine({ usage, latency }));
  };

  return { onStreamComplete, streamDetailId };
}
