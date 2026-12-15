/**
 * tools/codex.ts — adapter for OpenAI Codex CLI's ~/.codex/auth.json session.
 *
 * Codex CLI keeps a single JSON session (ChatGPT OAuth tokens or an API key).
 * CODEX_HOME relocates the whole directory, so stateDir follows it too.
 */

import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, copyFileSync, unlinkSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { spawnSync } from "child_process";
import type { AuthSnapshot, AuthSummary, ToolAdapter } from "../core.js";

const CODEX_DIR = process.env.CODEX_HOME || join(homedir(), ".codex");
const AUTH_PATH = join(CODEX_DIR, "auth.json");

interface CodexAuthFile {
  auth_mode?: string;
  OPENAI_API_KEY?: string | null;
  tokens?: {
    id_token?: string;
    access_token?: string;
    refresh_token?: string;
    account_id?: string;
    login_owner_id?: string;
    [k: string]: unknown;
  } | null;
  last_refresh?: string;
  [k: string]: unknown;
}

function readAuth(): CodexAuthFile | null {
  if (!existsSync(AUTH_PATH)) return null;
  try {
    return JSON.parse(readFileSync(AUTH_PATH, "utf8")) as CodexAuthFile;
  } catch (e) {
    throw new Error(`cannot parse ${AUTH_PATH}: ${e}`);
  }
}

function writeAuth(auth: CodexAuthFile): void {
  const tmp = AUTH_PATH + `.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(auth, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
  renameSync(tmp, AUTH_PATH);
  try { chmodSync(AUTH_PATH, 0o600); } catch { /* ignore */ }
}

interface IdClaims {
  email?: string;
  exp?: number;
  sub?: string;
  "https://api.openai.com/auth"?: {
    chatgpt_account_id?: string;
    chatgpt_plan_type?: string;
    chatgpt_subscription_active_until?: string;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

function decodeIdToken(auth: CodexAuthFile | null): IdClaims | null {
  const jwt = auth?.tokens?.id_token;
  if (!jwt) return null;
  const part = jwt.split(".")[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as IdClaims;
  } catch {
    return null;
  }
}

function identity(auth: CodexAuthFile): string | undefined {
  return (
    auth.tokens?.account_id ??
    decodeIdToken(auth)?.["https://api.openai.com/auth"]?.chatgpt_account_id ??
    decodeIdToken(auth)?.email ??
    auth.tokens?.login_owner_id
  );
}

export const codexTool: ToolAdapter = {
  id: "codex",
  displayName: "Codex CLI",
  stateDir: CODEX_DIR,

  readLive(): AuthSnapshot | null {
    return readAuth();
  },

  writeLive(snapshot: AuthSnapshot): void {
    writeAuth(snapshot as CodexAuthFile);
  },

  summarize(snapshot: AuthSnapshot | null): AuthSummary {
    const auth = snapshot as CodexAuthFile | null;
    if (!auth) return { present: false };
    const claims = decodeIdToken(auth);
    const oauth = claims?.["https://api.openai.com/auth"];
    const hasTokens = !!(auth.tokens?.access_token || auth.tokens?.id_token || auth.tokens?.refresh_token);
    const hasApiKey = typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.length > 0;
    if (!hasTokens && !hasApiKey) return { present: false };

    let expires_at: string | undefined;
    let expired: boolean | undefined;
    let expires_in_s: number | null = null;
    if (typeof claims?.exp === "number") {
      const exp = claims.exp * 1000;
      expires_at = new Date(exp).toISOString();
      expires_in_s = Math.floor((exp - Date.now()) / 1000);
      expired = expires_in_s <= 0;
    }
    return {
      present: true,
      label: claims?.email ?? (hasApiKey ? "API key" : identity(auth) ?? "Codex session"),
      email: claims?.email,
      account_id: auth.tokens?.account_id ?? oauth?.chatgpt_account_id,
      plan_type: oauth?.chatgpt_plan_type,
      auth_mode: auth.auth_mode ?? (hasTokens ? "chatgpt" : "apikey"),
      // Access token is short-lived; Codex refreshes it with the refresh token.
      expires_at,
      expired,
      expires_in_s,
      has_refresh_token: !!auth.tokens?.refresh_token,
      last_refresh: auth.last_refresh,
    };
  },

  defaultName(snapshot: AuthSnapshot): string {
    const s = this.summarize(snapshot);
    if (s.email && typeof s.email === "string") {
      const local = s.email.split("@")[0]!.replace(/[^a-zA-Z0-9._+-]/g, "-");
      return local || "default";
    }
    if (s.account_id && typeof s.account_id === "string") return s.account_id.slice(0, 8);
    return "default";
  },

  sameAccount(live: AuthSnapshot, stored: AuthSnapshot): boolean {
    const a = identity(live as CodexAuthFile);
    const b = identity(stored as CodexAuthFile);
    if (a && b) return a === b;
    return false;
  },

  login(): { ok: boolean; message?: string } {
    const login = spawnSync("codex", ["login"], { stdio: "inherit", env: process.env });
    if (login.error || login.status !== 0) {
      return { ok: false, message: `codex login failed (exit ${login.status ?? "spawn error"})` };
    }
    return { ok: true };
  },

  logout(): { ok: boolean; message?: string } {
    const logout = spawnSync("codex", ["logout"], { stdio: "inherit", env: process.env });
    if (logout.error) {
      if (existsSync(AUTH_PATH)) {
        const bak = AUTH_PATH + ".bak-before-add";
        copyFileSync(AUTH_PATH, bak);
        unlinkSync(AUTH_PATH);
      }
      return { ok: true, message: "codex CLI not found on PATH — backed up and cleared auth.json manually" };
    }
    return { ok: true };
  },

  warnings(): string[] {
    return [];
  },
};

export { AUTH_PATH as CODEX_AUTH_PATH };
