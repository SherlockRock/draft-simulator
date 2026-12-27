import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequire } from "node:module";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";

const require = createRequire(import.meta.url);
const jwt = require("jsonwebtoken");
const User = require("../../models/User");
const helpers = require("../../helpers");

const JWT_SECRET = "test-jwt-secret";
const REFRESH_SECRET = "test-refresh-secret";
const DAY_S = 24 * 60 * 60;

function loadRouter() {
  const routePath = require.resolve("../../routes/auth");
  delete require.cache[routePath];
  return require("../../routes/auth");
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/auth", loadRouter());
  return app;
}

function setCookie(res, name) {
  const all = res.headers["set-cookie"] ?? [];
  return all.find((c) => c.startsWith(`${name}=`));
}

function maxAgeOf(cookie) {
  const match = /;\s*Max-Age=(\d+)/i.exec(cookie);
  return match ? Number(match[1]) : null;
}

function expiresOf(cookie) {
  const match = /;\s*Expires=([^;]+)/i.exec(cookie);
  return match ? new Date(match[1]).getTime() : null;
}

beforeEach(() => {
  vi.restoreAllMocks();
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.REFRESH_TOKEN_SECRET = REFRESH_SECRET;
});

describe("auth cookies persist across browser restarts", () => {
  it("Google sign-in sets a 1-day access cookie and a 30-day refresh cookie", async () => {
    const { OAuth2Client } = require("google-auth-library");
    vi.spyOn(OAuth2Client.prototype, "getToken").mockResolvedValue({
      tokens: { id_token: "id-token" },
    });
    vi.spyOn(OAuth2Client.prototype, "verifyIdToken").mockResolvedValue({
      getPayload: () => ({ email: "test@example.com", name: "Test", picture: null }),
    });
    vi.spyOn(User, "findOne").mockResolvedValue({
      id: "u1",
      name: "Test",
      email: "test@example.com",
      picture: null,
      display_name: null,
      keyboard_controls: null,
      save: async () => {},
      createUserToken: async () => {},
    });
    vi.spyOn(helpers, "encrypt").mockReturnValue("encrypted");

    const res = await request(buildApp())
      .post("/api/auth/google/callback")
      .send({ code: "auth-code" });

    expect(res.status).toBe(200);
    const access = setCookie(res, "accessToken");
    const refresh = setCookie(res, "refreshToken");
    expect(maxAgeOf(access)).toBe(DAY_S);
    expect(maxAgeOf(refresh)).toBe(30 * DAY_S);
    expect(refresh).toMatch(/Path=\/api\/auth/);
    expect(refresh).toMatch(/HttpOnly/i);
    expect(refresh).toMatch(/SameSite=None/i);
  });

  it("refresh-token sets a persistent access cookie that lives one day", async () => {
    const refreshToken = jwt.sign({ user_id: "u1" }, REFRESH_SECRET, {
      expiresIn: "30d",
    });
    vi.spyOn(User, "findOne").mockResolvedValue({
      id: "u1",
      name: "Test",
      email: "test@example.com",
      picture: null,
      display_name: null,
      keyboard_controls: null,
      getUserTokens: async () => [{ id: 1, refresh: "encrypted" }],
    });
    vi.spyOn(helpers, "decrypt").mockReturnValue(refreshToken);

    const res = await request(buildApp())
      .get("/api/auth/refresh-token")
      .set("Cookie", `refreshToken=${refreshToken}`);

    expect(res.status).toBe(200);
    const access = setCookie(res, "accessToken");
    expect(access).toBeDefined();
    expect(maxAgeOf(access)).toBe(DAY_S);
    expect(access).toMatch(/HttpOnly/i);
    expect(access).toMatch(/Secure/i);
    expect(access).toMatch(/SameSite=None/i);
  });

  it("revoke clears both cookies with an expiry in the past", async () => {
    const res = await request(buildApp()).post("/api/auth/revoke");

    expect(res.status).toBe(200);
    const refresh = setCookie(res, "refreshToken");
    const access = setCookie(res, "accessToken");
    for (const cookie of [refresh, access]) {
      expect(cookie).toBeDefined();
      // A maxAge here would make Express 4 set a future expiry and the
      // cookie would survive the clear.
      expect(maxAgeOf(cookie)).toBeNull();
      expect(expiresOf(cookie)).toBeLessThan(Date.now());
    }
    expect(refresh).toMatch(/Path=\/api\/auth/);
    expect(access).toMatch(/Path=\//);
  });
});
