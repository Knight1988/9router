// Techopenclaw video jobs — OpenAI Videos API shape (https://techopenclaw.com/docs/video).
//   create  → POST {base}                       (collection root, no /generations suffix)
//   poll    → GET  {base}/{id}
// Response bodies are passed through verbatim.

function headers(token, extra = {}) {
  return { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra };
}

export default {
  buildRequest({ config, action, requestId, rawBody, contentType, idempotencyKey, token }) {
    const base = config.baseUrl.replace(/\/$/, "");

    if (requestId) {
      return { method: "GET", url: `${base}/${encodeURIComponent(requestId)}`, headers: headers(token) };
    }
    if (action !== "generations") {
      return { error: `Techopenclaw video supports 'generations' only (got '${action}')` };
    }
    return {
      method: "POST",
      url: base,
      headers: headers(token, {
        ...(contentType ? { "Content-Type": contentType } : {}),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      }),
      body: rawBody,
    };
  },
};
