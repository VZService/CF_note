/**
 * VZSSO 接入：/api/v1/auth/sso-login 发起授权，/api/v1/auth/sso-callback 建号并建立会话
 */
import type { Hono } from "hono";
import { setCookie } from "hono/cookie";
import type { AppContext, AppEnv } from "./api-context";
import { randomToken, SESSION_TOKEN_BYTES } from "./auth-crypto";
import { sha256 } from "./hash-utils";
import { createId, isoNow } from "./entity-utils";
import { ensureUserWorkspace } from "./workspace-provisioning";
import type { DatabaseAdapter } from "./storage-contract";

const SSO_BASE = "https://sso.vzservice.top";
const CLIENT_ID = "47260249AF2082e88033c62687505156dc738161D3DEbe510D1Fde05131c913F";
const SESSION_COOKIE = "edgeever_session";
const SSO_VERIFIER_PREFIX = "sso:v:";

function randomString(len: number): string {
  const bytes = new Uint8Array(Math.ceil(len / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, len);
}

async function challengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const raw = String.fromCharCode(...new Uint8Array(digest));
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function redirectBack(origin: string, msg: string): Response {
  const target = new URL(origin + "/");
  target.searchParams.set("sso_error", msg);
  return new Response(null, { status: 302, headers: { Location: target.toString() } });
}

async function getVerifier(db: DatabaseAdapter, key: string): Promise<string | null> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row ? row.value : null;
}

async function putVerifier(db: DatabaseAdapter, key: string, value: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(key, value, now)
    .run();
}

async function deleteVerifier(db: DatabaseAdapter, key: string): Promise<void> {
  await db.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}

async function ssoFetch(env: any, path: string, init: RequestInit): Promise<Response> {
  if (env.SSO && typeof env.SSO.fetch === "function") {
    return env.SSO.fetch(new Request(SSO_BASE + path, init));
  }
  return fetch(SSO_BASE + path, init);
}

// 读取本站（VNote）在 VZSSO 后台配置的登录模式，缓存到 settings 表 60 秒
export async function getSsoMode(env: any, db: DatabaseAdapter): Promise<"off" | "optional" | "required"> {
  const key = "sso:mode:vnote";
  try {
    const row = await db.prepare("SELECT value, updated_at FROM settings WHERE key = ?").bind(key).first<{ value: string; updated_at: number }>();
    if (row && Date.now() / 1000 - row.updated_at < 60 &&
        ["off", "optional", "required"].includes(row.value)) {
      return row.value as "off" | "optional" | "required";
    }
  } catch (_e) {}

  let mode: "off" | "optional" | "required" = "optional";
  try {
    const res = await ssoFetch(env, "/api/sites/vnote/mode", {});
    if (res.ok) {
      const data = await res.json() as { mode?: string };
      if (data.mode === "off" || data.mode === "optional" || data.mode === "required") mode = data.mode;
    }
  } catch (_e) {}

  try {
    const now = Math.floor(Date.now() / 1000);
    await db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .bind(key, mode, now).run();
  } catch (_e) {}
  return mode;
}

export const registerSsoRoutes = (app: Hono<AppEnv>) => {
  app.get("/api/v1/auth/sso-login", async (c: AppContext) => {
    const url = new URL(c.req.url);
    const origin = url.origin;
    const env = c.env as any;
    const db0 = env.storage && env.storage.db;
    if (db0 && await getSsoMode(env, db0) === "off") return c.redirect(origin + "/", 302);
    const redirectUri = origin + "/api/v1/auth/sso-callback";

    const verifier = randomString(43);
    const challenge = await challengeOf(verifier);
    const state = randomString(24);
    const db = (c.env as unknown as { storage: { db: DatabaseAdapter } }).storage.db;

    await putVerifier(db, SSO_VERIFIER_PREFIX + state, verifier);

    const target = new URL(SSO_BASE + "/identity/v1/view/authorize");
    target.searchParams.set("client_id", CLIENT_ID);
    target.searchParams.set("redirect_uri", redirectUri);
    target.searchParams.set("response_type", "code");
    target.searchParams.set("scope", "openid profile email");
    target.searchParams.set("state", state);
    target.searchParams.set("code_challenge", challenge);
    target.searchParams.set("code_challenge_method", "s256");
    target.searchParams.set("locale", "zh");

    return new Response(null, { status: 302, headers: { Location: target.toString() } });
  });

  app.get("/api/v1/auth/sso-callback", async (c: AppContext) => {
    try {
      const env = c.env as any;
      const url = new URL(c.req.url);
      const origin = url.origin;
      const db = env.storage.db as DatabaseAdapter;

      const err = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (err) return redirectBack(origin, encodeURIComponent(err));
      if (!code || !state) return redirectBack(origin, "missing_params");

      const key = SSO_VERIFIER_PREFIX + state;
      const verifier = await getVerifier(db, key);
      if (!verifier) return redirectBack(origin, "expired");
      await deleteVerifier(db, key);

      const redirectUri = origin + "/api/v1/auth/sso-callback";
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: CLIENT_ID,
        code_verifier: verifier,
      });
      const tokenRes = await ssoFetch(env, "/oauth2/v1/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      if (!tokenRes.ok) return redirectBack(origin, "token_failed:" + tokenRes.status);
      const token = await tokenRes.json() as { access_token: string };

      const infoRes = await ssoFetch(env, "/oauth2/v1/userinfo", {
        headers: { authorization: "Bearer " + token.access_token },
      });
      if (!infoRes.ok) return redirectBack(origin, "userinfo_failed:" + infoRes.status);
      const info = await infoRes.json() as Record<string, unknown>;
      const email = String(info.email || "").toLowerCase();
      if (!email) return redirectBack(origin, "no_email");

      let user = await db
        .prepare("SELECT id, username, display_name FROM users WHERE username = ?")
        .bind(email)
        .first<{ id: string; username: string; display_name: string | null }>();

      if (!user) {
        const now = isoNow();
        const userId = createId("usr");
        const display = String(info.firstName || info.name || email).slice(0, 60);
        await db
          .prepare("INSERT INTO users (id, username, password_hash, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(userId, email, "sso$" + crypto.randomUUID(), display, now, now)
          .run();
        user = { id: userId, username: email, display_name: display };
        await ensureUserWorkspace(db, user.id, user.username, "zh");
      }

      const tokenValue = randomToken(SESSION_TOKEN_BYTES);
      const sessionId = createId("sess");
      const nowIso = isoNow();
      const maxAge = 7 * 24 * 3600;
      const expiresAt = new Date(Date.now() + maxAge * 1000).toISOString();
      const userAgent = c.req.header("User-Agent") ?? null;
      const ip = c.req.header("CF-Connecting-IP");
      const ipHash = ip ? await sha256(ip) : null;

      await db
        .prepare(
          `INSERT INTO sessions (
            id, user_id, token_hash, device_id, user_agent, ip_hash, device_label, ip_address, ip_country, ip_region, expires_at, created_at, last_seen_at, mfa_restricted
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        )
        .bind(sessionId, user.id, await sha256(tokenValue), sessionId, userAgent, ipHash, null, ip ?? null, null, null, expiresAt, nowIso, nowIso)
        .run();

      const resp = new Response(null, {
        status: 302,
        headers: { Location: origin + "/" },
      });
      resp.headers.append(
        "set-cookie",
        `${SESSION_COOKIE}=${tokenValue}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`,
      );
      return resp;
    } catch (e) {
      return redirectBack(new URL(c.req.url).origin, "server_error");
    }
  });
};
