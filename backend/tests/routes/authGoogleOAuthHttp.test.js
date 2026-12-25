import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { generateKeyPairSync } from "node:crypto";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";

// The Google sign-in flow end to end through the real OAuth2Client, with only
// the network replaced. gaxios (the HTTP client google-auth-library uses) is
// stubbed at its fetch adapter, so request building, response parsing, status
// handling, certificate parsing and id_token signature checks are all real.

const require = createRequire(import.meta.url);
const jwt = require("jsonwebtoken");
const User = require("../../models/User");
const helpers = require("../../helpers");
const { Gaxios } = require(
  require.resolve("gaxios", { paths: [require.resolve("google-auth-library")] }),
);

const CLIENT_ID = "client-123.apps.googleusercontent.com";
const CLIENT_SECRET = "client-secret";
const FRONTEND_ORIGIN = "https://app.example.test";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CERTS_URL = "https://www.googleapis.com/oauth2/v1/certs";
const KID = "test-kid";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function idToken(overrides = {}) {
  return jwt.sign(
    {
      iss: "https://accounts.google.com",
      aud: CLIENT_ID,
      sub: "google-sub-1",
      email: "player@example.com",
      name: "Player One",
      picture: "https://example.test/p.png",
      ...overrides,
    },
    privateKey,
    { algorithm: "RS256", keyid: KID, expiresIn: "1h" },
  );
}

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

let calls = [];
let tokenResponse = () => json(200, {});

function stubNetwork() {
  calls = [];
  vi.spyOn(Gaxios.prototype, "_defaultAdapter").mockImplementation(
    async function (opts) {
      const url = String(opts.url);
      calls.push({ method: opts.method ?? "GET", url, body: opts.body ?? opts.data });
      let res;
      if (url === TOKEN_URL) res = tokenResponse();
      else if (url === CERTS_URL)
        res = json(200, { [KID]: publicKey }, { "cache-control": "max-age=3600" });
      else res = json(404, { error: "unexpected url" });
      const data = await this.getResponseData(opts, res);
      return this.translateResponse(opts, res, data);
    },
  );
}

function buildApp() {
  const routePath = require.resolve("../../routes/auth");
  delete require.cache[routePath];
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/auth", require("../../routes/auth"));
  return app;
}

function existingUser() {
  return {
    id: "u1",
    name: "Old",
    email: "player@example.com",
    picture: null,
    display_name: null,
    keyboard_controls: null,
    save: vi.fn(async () => {}),
    createUserToken: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  process.env.JWT_SECRET = "test-jwt-secret";
  process.env.REFRESH_TOKEN_SECRET = "test-refresh-secret";
  process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
  process.env.GOOGLE_CLIENT_SECRET = CLIENT_SECRET;
  process.env.FRONTEND_ORIGIN = FRONTEND_ORIGIN;
  vi.spyOn(helpers, "encrypt").mockReturnValue("encrypted");
  vi.spyOn(console, "error").mockImplementation(() => {});
  stubNetwork();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Google OAuth callback over the HTTP layer", () => {
  it("exchanges the code, verifies the id_token against Google's certs and signs the user in", async () => {
    tokenResponse = () =>
      json(200, {
        access_token: "ya29.access",
        id_token: idToken(),
        expires_in: 3599,
        token_type: "Bearer",
        scope: "openid email profile",
      });
    const user = existingUser();
    vi.spyOn(User, "findOne").mockResolvedValue(user);

    const res = await request(buildApp())
      .post("/api/auth/google/callback")
      .send({ code: "auth-code", state: Buffer.from("/versus").toString("base64") });

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe("player@example.com");
    expect(res.body.user.name).toBe("Player One");
    expect(res.body.returnTo).toBe("/versus");
    expect(res.body.isNewUser).toBe(false);
    expect(user.save).toHaveBeenCalled();
    expect(user.createUserToken).toHaveBeenCalled();

    const tokenCall = calls.find((c) => c.url === TOKEN_URL);
    expect(tokenCall?.method).toBe("POST");
    const form = new URLSearchParams(String(tokenCall?.body));
    expect(form.get("code")).toBe("auth-code");
    expect(form.get("client_id")).toBe(CLIENT_ID);
    expect(form.get("client_secret")).toBe(CLIENT_SECRET);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("redirect_uri")).toBe(`${FRONTEND_ORIGIN}/oauth2callback`);
    expect(calls.some((c) => c.url === CERTS_URL)).toBe(true);
  });

  it("maps Google's invalid_grant response to a 400 invalid_grant", async () => {
    tokenResponse = () =>
      json(400, { error: "invalid_grant", error_description: "Bad Request" });

    const res = await request(buildApp())
      .post("/api/auth/google/callback")
      .send({ code: "used-code" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_grant");
  });

  it("maps any other token endpoint failure to oauth_error", async () => {
    tokenResponse = () => json(401, { error: "invalid_client" });

    const res = await request(buildApp())
      .post("/api/auth/google/callback")
      .send({ code: "auth-code" });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("oauth_error");
  });

  it("rejects an id_token issued for another client", async () => {
    tokenResponse = () =>
      json(200, { access_token: "a", id_token: idToken({ aud: "someone-else" }) });
    const findOne = vi.spyOn(User, "findOne");

    const res = await request(buildApp())
      .post("/api/auth/google/callback")
      .send({ code: "auth-code" });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Authentication failed");
    expect(findOne).not.toHaveBeenCalled();
  });

  it("rejects an id_token signed with a key Google did not publish", async () => {
    const other = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const forged = jwt.sign(
      { iss: "accounts.google.com", aud: CLIENT_ID, email: "x@example.com" },
      other.privateKey,
      { algorithm: "RS256", keyid: KID, expiresIn: "1h" },
    );
    tokenResponse = () => json(200, { access_token: "a", id_token: forged });
    const findOne = vi.spyOn(User, "findOne");

    const res = await request(buildApp())
      .post("/api/auth/google/callback")
      .send({ code: "auth-code" });

    expect(res.status).toBe(500);
    expect(findOne).not.toHaveBeenCalled();
  });
});
