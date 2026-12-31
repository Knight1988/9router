/**
 * Unit tests for requireRouteAuth — the route-level auth re-check used as a
 * second gate behind dashboard middleware (middleware is skipped by Next.js
 * when x-prerender-revalidate matches previewModeId).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({
  user: { userId: "u1", username: "admin", role: "admin" },
  settings: { requireLogin: true },
  cliToken: "cli-token-value",
}));

vi.mock("@/lib/auth/requireRole", () => ({
  getSessionUser: vi.fn(async () => state.user),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => state.settings),
}));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: vi.fn(async () => state.cliToken),
}));

const { requireRouteAuth } = await import("../../src/lib/auth/requireRouteAuth.js");

function req(headers = {}) {
  return new Request("http://localhost/api/settings", { headers });
}

beforeEach(() => {
  state.user = { userId: "u1", username: "admin", role: "admin" };
  state.settings = { requireLogin: true };
  vi.clearAllMocks();
});

describe("requireRouteAuth", () => {
  it("accepts a valid session cookie", async () => {
    const result = await requireRouteAuth(req());
    expect(result.ok).toBe(true);
    expect(result.user).toEqual({ userId: "u1", username: "admin", role: "admin" });
  });

  it("accepts the CLI token when no session cookie is present", async () => {
    state.user = null;
    const result = await requireRouteAuth(req({ "x-9r-cli-token": "cli-token-value" }));
    expect(result.ok).toBe(true);
    expect(result.user).toMatchObject({ username: "cli", role: "admin" });
  });

  it("rejects a wrong CLI token", async () => {
    state.user = null;
    const result = await requireRouteAuth(req({ "x-9r-cli-token": "wrong" }));
    expect(result.ok).toBe(false);
    expect(result.response.status).toBe(401);
  });

  it("allows unauthenticated requests when requireLogin is disabled", async () => {
    state.user = null;
    state.settings = { requireLogin: false };
    const result = await requireRouteAuth(req());
    expect(result.ok).toBe(true);
  });

  it("returns 401 when unauthenticated and requireLogin is enabled", async () => {
    state.user = null;
    const result = await requireRouteAuth(req({ "x-prerender-revalidate": "deadbeef" }));
    expect(result.ok).toBe(false);
    expect(result.response.status).toBe(401);
    expect(await result.response.json()).toEqual({ error: "Unauthorized" });
  });
});
