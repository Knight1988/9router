import { NextResponse } from "next/server";
import { getSettings } from "@/lib/localDb";
import { getSessionUser } from "@/lib/auth/requireRole";
import { getConsistentMachineId } from "@/shared/utils/machineId";

const CLI_TOKEN_HEADER = "x-9r-cli-token";
const CLI_TOKEN_SALT = "9r-cli-auth";

let cachedCliToken = null;
async function getCliToken() {
  if (!cachedCliToken) cachedCliToken = await getConsistentMachineId(CLI_TOKEN_SALT);
  return cachedCliToken;
}

/**
 * Route-level auth re-check. Middleware is the primary gate, but Next.js skips
 * middleware when an on-demand revalidate header matches the build's previewModeId.
 * Re-checking here keeps protected route handlers closed even if middleware is bypassed.
 *
 * Mirrors dashboardGuard: valid session cookie, valid CLI token, or requireLogin=false.
 * Returns { ok: true, user } or { ok: false, response }.
 */
export async function requireRouteAuth(request) {
  const user = await getSessionUser();
  if (user) return { ok: true, user };

  const token = request?.headers?.get?.(CLI_TOKEN_HEADER);
  if (token && token === await getCliToken()) {
    return { ok: true, user: { userId: null, username: "cli", role: "admin" } };
  }

  try {
    const settings = await getSettings();
    if (settings && settings.requireLogin === false) {
      return { ok: true, user: null };
    }
  } catch {
    // Fall through to unauthenticated.
  }

  return { ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
}
