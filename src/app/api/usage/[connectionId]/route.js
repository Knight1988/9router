// Ensure proxyFetch is loaded to patch globalThis.fetch
import "open-sse/index.js";

import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { USAGE_SUPPORTED_PROVIDERS } from "@/shared/constants/providers";
import { getUsageForProvider } from "open-sse/services/usage.js";
import { isUnrecoverableRefreshError } from "open-sse/services/tokenRefresh.js";
import { getExecutor } from "open-sse/executors/index.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { USAGE_APIKEY_PROVIDERS } from "@/shared/constants/providers";
import { setCachedUsage } from "@/lib/usage/quotaCache";
import { isLeaseConnection } from "open-sse/services/minimaxCodeLease.js";
import { releaseRateLimitFromUsage } from "@/sse/services/auth.js";

// Detect auth-expired messages returned by usage providers instead of throwing
const AUTH_EXPIRED_PATTERNS = ["expired", "authentication", "unauthorized", "401", "re-authorize"];
function isAuthExpiredMessage(usage) {
  if (!usage?.message) return false;
  const msg = usage.message.toLowerCase();
  return AUTH_EXPIRED_PATTERNS.some((p) => msg.includes(p));
}

/**
 * Refresh credentials using executor and update database
 * @param {boolean} force - Skip needsRefresh check and always attempt refresh
 * @returns Promise<{ connection, refreshed: boolean }>
 */
export async function refreshAndUpdateCredentials(connection, force = false, proxyOptions = null) {
  // Re-read latest tokens: OpenAI rotates the refresh token on every refresh, and
  // refreshing with a stale snapshot (reuse) revokes the whole session → account logout.
  const latest = connection.id ? await getProviderConnectionById(connection.id) : null;
  if (latest) connection = latest;

  const executor = getExecutor(connection.provider);

  // Build credentials object from connection
  const credentials = {
    accessToken: connection.accessToken,
    refreshToken: connection.refreshToken,
    idToken: connection.idToken,
    expiresAt: connection.expiresAt || connection.tokenExpiresAt,
    lastRefreshAt: connection.lastRefreshAt,
    connectionId: connection.id,
    providerSpecificData: connection.providerSpecificData,
    // For GitHub
    copilotToken: connection.providerSpecificData?.copilotToken,
    copilotTokenExpiresAt: connection.providerSpecificData?.copilotTokenExpiresAt,
  };

  // Check if refresh is needed (skip when force=true)
  const needsRefresh = force || executor.needsRefresh(credentials);

  if (!needsRefresh) {
    return { connection, refreshed: false };
  }

  // Use executor's refreshCredentials method (with optional proxy)
  const refreshResult = await executor.refreshCredentials(credentials, console, proxyOptions);

  // Refresh token reused/invalidated — token family is revoked; do not continue with the dead token.
  if (refreshResult && isUnrecoverableRefreshError(refreshResult)) {
    throw new Error("Refresh token invalid or reused. Please re-authorize the connection.");
  }

  if (!refreshResult) {
    // Refresh failed but we still have an accessToken — try with existing token
    if (connection.accessToken) {
      return { connection, refreshed: false };
    }
    throw new Error("Failed to refresh credentials. Please re-authorize the connection.");
  }

  // Build update object
  const now = new Date().toISOString();
  const updateData = {
    updatedAt: now,
  };

  // Update accessToken if present
  if (refreshResult.accessToken) {
    updateData.accessToken = refreshResult.accessToken;
  }

  // Update refreshToken if present
  if (refreshResult.refreshToken) {
    updateData.refreshToken = refreshResult.refreshToken;
  }

  if (refreshResult.idToken) {
    updateData.idToken = refreshResult.idToken;
  }

  if (refreshResult.lastRefreshAt) {
    updateData.lastRefreshAt = refreshResult.lastRefreshAt;
  }

  // Update token expiry
  if (refreshResult.expiresIn) {
    updateData.expiresAt = new Date(Date.now() + refreshResult.expiresIn * 1000).toISOString();
    updateData.expiresIn = refreshResult.expiresIn;
  } else if (refreshResult.expiresAt) {
    updateData.expiresAt = refreshResult.expiresAt;
  }

  // Handle provider-specific data (copilotToken for GitHub, etc.)
  const providerSpecificUpdates = {
    ...(refreshResult.providerSpecificData || {}),
    ...(refreshResult.copilotToken ? { copilotToken: refreshResult.copilotToken } : {}),
    ...(refreshResult.copilotTokenExpiresAt ? { copilotTokenExpiresAt: refreshResult.copilotTokenExpiresAt } : {}),
  };
  if (Object.keys(providerSpecificUpdates).length > 0) {
    updateData.providerSpecificData = {
      ...(connection.providerSpecificData || {}),
      ...providerSpecificUpdates,
    };
  }

  // Update database
  await updateProviderConnection(connection.id, updateData);

  // Return updated connection
  const updatedConnection = {
    ...connection,
    ...updateData,
    providerSpecificData: updateData.providerSpecificData || connection.providerSpecificData,
  };

  return {
    connection: updatedConnection,
    refreshed: true,
  };
}

/**
 * GET /api/usage/[connectionId] - Get usage data for a specific connection
 */
export async function GET(request, { params }) {
  let connection;
  try {
    const { connectionId } = await params;
    const queryMonitorToken = request.nextUrl.searchParams.get("monitorToken")?.trim();
    const force = new URL(request.url).searchParams.get("force") === "1";

    // Get connection from database
    connection = await getProviderConnectionById(connectionId);
    if (!connection) {
      return Response.json({ error: "Connection not found" }, { status: 404 });
    }

    // Use query param token, or fall back to saved monitor token from DB
    const monitorToken = queryMonitorToken
      || connection.providerSpecificData?.monitorToken || null;

    const usageSupported = USAGE_SUPPORTED_PROVIDERS.includes(connection.provider);

    if (!usageSupported) {
      return Response.json({ message: `Usage API not implemented for ${connection.provider}` });
    }

    // Allow OAuth connections, plus whitelisted apikey providers (glm/minimax/kiro/...)
    // API-key providers can still expose usage dashboards. An optional monitor token
    // lets Open Claude use a dedicated bearer without changing the saved connection.
    // For open-claude, saved monitorCreds (username+password) also satisfy this check.
    // Some providers (e.g. troll-llm) use API key as bearer for usage endpoints.
    // Kiro's headless api-key flow persists authType "api_key" (underscore) while
    // generic apikey providers persist "apikey" — accept both spellings below.
    const isOAuth = connection.authType === "oauth";
    const isApikeyAuth =
      connection.authType === "apikey" || connection.authType === "api_key";
    const isApikeyEligible =
      connection.authType === "apikey" &&
      USAGE_APIKEY_PROVIDERS.includes(connection.provider);
    const hasOpenClaudeMonitorCreds = connection.provider === "open-claude" && !!connection.providerSpecificData?.monitorCreds?.username;
    const providerUsesApiKeyForUsage = ["troll-llm"].includes(connection.provider) && !!connection.apiKey;
    // Lease connections borrow the desktop app's token inside the usage handler.
    const isLease = isLeaseConnection(connection);

    if (!isOAuth && !isApikeyEligible && !isLease && !monitorToken && !connection.accessToken && !hasOpenClaudeMonitorCreds && !providerUsesApiKeyForUsage) {
      return Response.json({ message: "Usage not available for this connection" });
    }

    // Resolve connection proxy config; force strictProxy=false so quota/refresh fall back to direct on failure
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData);
    const proxyOptions = {
      connectionProxyEnabled: proxyConfig.connectionProxyEnabled === true,
      connectionProxyUrl: proxyConfig.connectionProxyUrl || "",
      connectionNoProxy: proxyConfig.connectionNoProxy || "",
      vercelRelayUrl: proxyConfig.vercelRelayUrl || "",
      strictProxy: false,
    };

    // Refresh OAuth credentials when needed. API-key providers skip refresh.
    if (isOAuth && !monitorToken) {
      try {
        const result = await refreshAndUpdateCredentials(connection, false, proxyOptions);
        connection = result.connection;
      } catch (refreshError) {
        console.error("[Usage API] Credential refresh failed:", refreshError);
        return Response.json({
          error: `Credential refresh failed: ${refreshError.message}`
        }, { status: 401 });
      }
    }

    // Override accessToken with monitor token when provided
    const effectiveConnection = monitorToken
      ? { ...connection, accessToken: monitorToken }
      : providerUsesApiKeyForUsage && !connection.accessToken
        ? { ...connection, accessToken: connection.apiKey }
        : connection;

    // Persist a freshly obtained Open Claude session back to the DB
    const onSessionRefreshed = async (newSession) => {
      try {
        await updateProviderConnection(connection.id, {
          providerSpecificData: {
            ...connection.providerSpecificData,
            monitorSession: newSession,
          },
        });
      } catch (err) {
        console.warn("[Usage] Failed to persist open-claude session:", err.message);
      }
    };

    // A 429-limited account needs a fresh read (not the cached one) to prove its quota is back.
    const isRateLimited = Number(connection.errorCode) === 429;
    const readOptions = { force: force || isRateLimited, onSessionRefreshed };
    const readStartedAt = Date.now();

    // Fetch usage from provider API
    let usage = await getUsageForProvider(effectiveConnection, proxyOptions, readOptions);

    // If provider returned an auth-expired message instead of throwing,
    // force-refresh token and retry once (only for OAuth)
    if (isOAuth && isAuthExpiredMessage(usage) && connection.refreshToken && !monitorToken) {
      try {
        const retryResult = await refreshAndUpdateCredentials(connection, true, proxyOptions);
        connection = retryResult.connection;
        usage = await getUsageForProvider(effectiveConnection, proxyOptions, readOptions);
      } catch (retryError) {
        console.warn(`[Usage] ${connection.provider}: force refresh failed: ${retryError.message}`);
      }
    }

    // Write through to the shared server-side quota cache so SmartRouting and
    // the snapshot endpoint see the freshest data after a manual per-connection refresh.
    try {
      setCachedUsage(connection.id, usage, null);
    } catch {
      // non-fatal
    }
    if (isRateLimited) {
      try {
        await releaseRateLimitFromUsage(connection.id, usage, readStartedAt);
      } catch (error) {
        console.warn(`[Usage] ${connection.provider}: failed to release 429 lock: ${error.message}`);
      }
    }

    return Response.json(usage);
  } catch (error) {
    const provider = connection?.provider ?? "unknown";
    console.warn(`[Usage] ${provider}: ${error.message}`);
    return Response.json({ error: error.message }, { status: 500 });
  }
}
