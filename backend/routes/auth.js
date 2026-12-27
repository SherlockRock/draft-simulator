const express = require("express");
const router = express.Router();
const { OAuth2Client } = require("google-auth-library");
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const helpers = require("../helpers");
const log = require("../utils/logger");
require("dotenv").config();

const REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET;
const JWT_SECRET = process.env.JWT_SECRET;
// The cookies live as long as the JWTs they carry (access 1 d, refresh 30 d).
// Without a maxAge they were session cookies: closing the browser dropped the
// 30-day refresh token, so returning users had to sign in with Google again.
const ACCESS_TOKEN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const REFRESH_TOKEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// clearCookie gets these, never the maxAge ones: Express 4 turns a maxAge
// passed to clearCookie into a future expiry, so the cookie would survive.
const accessTokenClearOptions = {
  httpOnly: true,
  secure: true,
  sameSite: "none",
};
const refreshTokenClearOptions = {
  ...accessTokenClearOptions,
  path: "/api/auth",
};
const accessTokenCookieOptions = {
  ...accessTokenClearOptions,
  maxAge: ACCESS_TOKEN_MAX_AGE_MS,
};
const refreshTokenCookieOptions = {
  ...refreshTokenClearOptions,
  maxAge: REFRESH_TOKEN_MAX_AGE_MS,
};

const oauth2Client = new OAuth2Client(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  `${process.env.FRONTEND_ORIGIN}/oauth2callback`,
);

router.post("/google/callback", async (req, res) => {
  const { code, state } = req.body;

  if (!code) {
    return res.status(400).json({ error: "Code is required" });
  }

  try {
    let tokens;
    try {
      const result = await oauth2Client.getToken(code);
      tokens = result.tokens;
    } catch (error) {
      if (error.response?.data?.error === "invalid_grant") {
        return res.status(400).json({
          error: "invalid_grant",
          message:
            "Authorization code has expired or already been used. Please try logging in again.",
        });
      }

      return res.status(500).json({
        error: "oauth_error",
        message: "Failed to exchange authorization code for tokens",
      });
    }

    oauth2Client.setCredentials(tokens);

    const ticket = await oauth2Client.verifyIdToken({
      idToken: tokens.id_token,
      audience: process.env.GOOGLE_CLIENT_ID,
    });

    const payload = ticket.getPayload();
    let loggedInUser = await User.findOne({
      where: { email: payload.email },
    });

    let isNewUser = false;
    if (loggedInUser) {
      loggedInUser.name = payload.name;
      loggedInUser.email = payload.email;
      loggedInUser.picture = payload.picture;
      await loggedInUser.save();
    } else {
      isNewUser = true;
      loggedInUser = await User.create({
        name: payload.name,
        email: payload.email,
        picture: payload.picture,
      });
    }

    const user = {
      id: loggedInUser.id,
      name: loggedInUser.name,
      email: loggedInUser.email,
      picture: loggedInUser.picture,
      display_name: loggedInUser.display_name,
      keyboard_controls: loggedInUser.keyboard_controls,
    };

    const accessToken = jwt.sign(user, process.env.JWT_SECRET, {
      expiresIn: "1d",
    });
    const refreshToken = jwt.sign(
      { user_id: user.id },
      process.env.REFRESH_TOKEN_SECRET,
      {
        expiresIn: "30d",
      },
    );

    try {
      const encodedRefreshToken = helpers.encrypt(refreshToken);
      await loggedInUser.createUserToken({
        user_id: loggedInUser.id,
        refresh: encodedRefreshToken,
      });
    } catch (error) {
      console.error("Error creating new token:", error);
      return res.status(500).json({ error: "Failed to create session" });
    }

    res.cookie("accessToken", accessToken, accessTokenCookieOptions);
    res.cookie("refreshToken", refreshToken, refreshTokenCookieOptions);

    // Decode and validate state
    let returnTo = "/";
    if (state) {
      try {
        returnTo = Buffer.from(state, "base64").toString();
      } catch (e) {
        console.error("Invalid state parameter:", e);
      }
    }
    res.json({
      user,
      returnTo,
      isNewUser,
    });
  } catch (error) {
    console.error("Error during Google OAuth callback:", error);
    res.status(500).json({ error: "Authentication failed" });
  }
});

router.get("/refresh-token", async (req, res) => {
  // Deliberately not logging req.cookies here — it carries the refresh token.
  const refreshToken = req.cookies.refreshToken;
  if (!refreshToken) {
    return res.status(403).json({ error: "No refresh token provided" });
  }
  try {
    const decoded = jwt.verify(refreshToken, REFRESH_TOKEN_SECRET);

    let loggedInUser = await User.findOne({
      where: { id: decoded.user_id },
    });
    if (!loggedInUser) {
      res.status(403).json({ error: "User not found" });
    } else {
      const userTokens = await loggedInUser.getUserTokens();
      let found = false;
      for (const token of userTokens) {
        try {
          const tokenDecrypted = helpers.decrypt(token.refresh);
          if (refreshToken === tokenDecrypted) {
            found = true;
            break;
          }
        } catch (decryptError) {
          console.error("Skipping invalid stored refresh token:", {
            userId: loggedInUser.id,
            tokenId: token.id,
            error: decryptError.message,
          });
          await token.destroy();
        }
      }
      if (!found || new Date(decoded.exp * 1000) < new Date(Date.now())) {
        res.status(403).json({ error: "Expired or invalid token" });
      } else {
        const user = {
          id: loggedInUser.id,
          name: loggedInUser.name,
          email: loggedInUser.email,
          picture: loggedInUser.picture,
          display_name: loggedInUser.display_name,
          keyboard_controls: loggedInUser.keyboard_controls,
        };
        const newToken = jwt.sign(user, JWT_SECRET, {
          expiresIn: "1d",
        });
        res.cookie("accessToken", newToken, accessTokenCookieOptions);
        res.status(200).json({ user });
      }
    }
  } catch (err) {
    console.error("Error verifying refresh token:", err);
    res.status(403).json({ error: "Invalid or expired token" });
  }
});

router.post("/revoke", async (req, res) => {
  const refreshToken = req.cookies.refreshToken;
  res.clearCookie("refreshToken", refreshTokenClearOptions);
  res.clearCookie("accessToken", accessTokenClearOptions);

  try {
    if (!refreshToken) {
      return res.status(200).json({ message: "No refresh token to revoke" });
    }

    log.debug("Revoking refresh token for user");
    let userId = null;
    try {
      const reqDecoded = jwt.verify(refreshToken, REFRESH_TOKEN_SECRET, {
        ignoreExpiration: true,
      });
      userId = reqDecoded.user_id ?? null;
    } catch {
      return res.status(200).json({ message: "Tokens revoked successfully" });
    }

    if (!userId) {
      return res.status(200).json({ message: "Tokens revoked successfully" });
    }

    const loggedInUser = await User.findOne({
      where: { id: userId },
    });

    if (loggedInUser) {
      const userTokens = await loggedInUser.getUserTokens();

      for (const token of userTokens) {
        try {
          const dbTokenDecrypted = helpers.decrypt(token.refresh);

          if (refreshToken === dbTokenDecrypted) {
            await token.destroy();
            break;
          }
        } catch (decryptError) {
          console.error("Skipping invalid stored refresh token during revoke:", {
            userId: loggedInUser.id,
            tokenId: token.id,
            error: decryptError.message,
          });
          await token.destroy();
        }
      }
    }

    res.status(200).json({ message: "Tokens revoked successfully" });
  } catch (e) {
    console.error("Error revoking refresh token:", e);
    res.status(200).json({ message: "Tokens revoked successfully" });
  }
});

module.exports = router;
