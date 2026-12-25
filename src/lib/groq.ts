/**
 * Server-only AI client for Construct (Groq primary pool + Gemini fallback).
 *
 * Groq's free tier caps tokens per day per key, so a single key dies partway
 * through a busy day. This module holds a pool of Groq keys and rotates the
 * moment one reports a rate limit. When every Groq key is exhausted (or none
 * are set), it seamlessly fails over to Google Gemini (`GEMINI_API_KEY` /
 * `GEMINI_API_KEYS`) so prepaid/credit balance extends server-builder capacity.
 *
 * Cooldowns live in module memory, which on serverless means "for the life of
 * this instance" — a cold start simply re-probes before moving on.
 */

import "server-only";
import { MODEL } from "./construct-ai";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
const TIMEOUT_MS = 20_000;
/** Fallback cooldown when a provider doesn't tell us how long to wait. */
const DEFAULT_COOLDOWN_MS = 60_000;
/** Cooldown for 402 (prepay credits depleted / pending activation) so recovery is automatic. */
const BILLING_COOLDOWN_MS = 5 * 60_000;
/** Ceiling so a daily-limit response can't park a key for hours on end. */
const MAX_COOLDOWN_MS = 30 * 60_000;

export type GroqMessage = { role: "system" | "user" | "assistant"; content: string };

export type GroqErrorKind = "not_configured" | "timeout" | "upstream" | "rate_limited";

export class GroqError extends Error {
  kind: GroqErrorKind;
  status?: number;
  /** True when the error is a transient model/JSON sampling failure worth retrying. */
  retryable?: boolean;
  /** True when this specific key/org was rejected and should be skipped. */
  keyRejected?: boolean;
  constructor(
    kind: GroqErrorKind,
    message: string,
    status?: number,
    opts?: { retryable?: boolean; keyRejected?: boolean }
  ) {
    super(message);
    this.name = "GroqError";
    this.kind = kind;
    this.status = status;
    this.retryable = opts?.retryable;
    this.keyRejected = opts?.keyRejected;
  }
}

// ── Key pools ───────────────────────────────────────────────────────────────

function parseKeyList(raw: string): string[] {
  const seen = new Set<string>();
  return raw
    .split(/[\s,]+/)
    .map((k) => k.trim())
    .filter((k) => k.length > 20 && !seen.has(k) && seen.add(k));
}

/**
 * Keys come from `GROQ_API_KEYS` (comma/space/newline separated) with
 * `GROQ_API_KEY` kept as the first entry for backwards compatibility.
 */
function loadKeys(): string[] {
  return parseKeyList([process.env.GROQ_API_KEY ?? "", process.env.GROQ_API_KEYS ?? ""].join(","));
}

/** Optional Gemini fallback keys (`GEMINI_API_KEY` / `GEMINI_API_KEYS`). */
function loadGeminiKeys(): string[] {
  return parseKeyList(
    [process.env.GEMINI_API_KEY ?? "", process.env.GEMINI_API_KEYS ?? ""].join(",")
  );
}

function getGeminiModel(): string {
  const raw = (process.env.GEMINI_MODEL ?? "").trim();
  return raw || DEFAULT_GEMINI_MODEL;
}

type KeyState = {
  /** Epoch ms until which this key is rate-limited. */
  cooldownUntil: number;
  /** Set when a key is rejected outright (401/403) — never retried. */
  dead: boolean;
  /** Groq organization this key belongs to, learned from rate-limit responses. */
  org?: string;
};

const state = new Map<string, KeyState>();
const geminiState = new Map<string, KeyState>();
/** Rotating start offsets so load spreads across keys instead of always hitting #1. */
let cursor = 0;
let geminiCursor = 0;

function stateForMap(map: Map<string, KeyState>, key: string): KeyState {
  let s = map.get(key);
  if (!s) {
    s = { cooldownUntil: 0, dead: false };
    map.set(key, s);
  }
  return s;
}

function stateFor(key: string): KeyState {
  return stateForMap(state, key);
}

function geminiStateFor(key: string): KeyState {
  return stateForMap(geminiState, key);
}

function isAvailableIn(map: Map<string, KeyState>, key: string, now: number): boolean {
  const s = stateForMap(map, key);
  return !s.dead && s.cooldownUntil <= now;
}

function isAvailable(key: string, now: number): boolean {
  return isAvailableIn(state, key, now);
}

/**
 * Groq enforces quota per ORGANIZATION, not per key, and names the org in its
 * rate-limit body. Several keys from one account therefore share one budget —
 * rotating between them is pointless, so we cool the whole org at once instead
 * of burning a request probing each key.
 */
function applyOrgCooldown(key: string, body: string, until: number) {
  const org = body.match(/org_[a-z0-9]+/i)?.[0];
  if (!org) return;
  stateFor(key).org = org;
  // A daily cap is account-wide; a per-minute one may clear sooner, so only
  // spread the cooldown when Groq says it's the daily budget.
  if (!/tokens per day|TPD/i.test(body)) return;
  for (const s of state.values()) {
    if (s.org === org) s.cooldownUntil = Math.max(s.cooldownUntil, until);
  }
}

/**
 * Pull the wait time out of a 429. Groq sends a `retry-after` header and also
 * embeds a friendlier "try again in 18m23.76s" in the body.
 */
function parseCooldownMs(retryAfter: string | null, body: string): number {
  const header = Number(retryAfter);
  if (Number.isFinite(header) && header > 0) {
    return Math.min(MAX_COOLDOWN_MS, header * 1000 + 250);
  }
  const m = body.match(/try again in\s+(?:(\d+)m)?([\d.]+)s/i);
  if (m) {
    const mins = Number(m[1] ?? 0);
    const secs = Number(m[2] ?? 0);
    const ms = (mins * 60 + secs) * 1000 + 250;
    if (Number.isFinite(ms) && ms > 0) return Math.min(MAX_COOLDOWN_MS, ms);
  }
  return DEFAULT_COOLDOWN_MS;
}

export function isGroqConfigured(): boolean {
  return loadKeys().length > 0 || loadGeminiKeys().length > 0;
}

/** Diagnostics for the admin/status surfaces — never exposes key material. */
export function groqPoolStatus() {
  const now = Date.now();
  const keys = loadKeys();
  const gKeys = loadGeminiKeys();
  const orgs = new Set(keys.map((k) => stateFor(k).org).filter(Boolean));
  return {
    total: keys.length,
    available: keys.filter((k) => isAvailable(k, now)).length,
    cooling: keys.filter((k) => !stateFor(k).dead && stateFor(k).cooldownUntil > now).length,
    dead: keys.filter((k) => stateFor(k).dead).length,
    // Quota is per-org: N keys in 1 org share one budget and rotation won't help.
    knownOrgs: orgs.size,
    gemini: {
      total: gKeys.length,
      available: gKeys.filter((k) => isAvailableIn(geminiState, k, now)).length,
      cooling: gKeys.filter(
        (k) => !geminiStateFor(k).dead && geminiStateFor(k).cooldownUntil > now
      ).length,
      dead: gKeys.filter((k) => geminiStateFor(k).dead).length,
      model: getGeminiModel(),
    },
  };
}

// ── Groq transport ──────────────────────────────────────────────────────────

async function once(
  messages: GroqMessage[],
  json: boolean,
  signal: AbortSignal,
  key: string
): Promise<string> {
  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: MODEL,
      messages,
      temperature: 0.7,
      max_tokens: 3500,
      // MODEL is a reasoning model: without this, reasoning burns ~1200 of the
      // output tokens and can truncate the JSON mid-object.
      reasoning_effort: "low",
      ...(json ? { response_format: { type: "json_object" } } : {}),
    }),
    signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");

    if (res.status === 429) {
      const ms = parseCooldownMs(res.headers.get("retry-after"), body);
      const until = Date.now() + ms;
      stateFor(key).cooldownUntil = until;
      applyOrgCooldown(key, body, until);
      throw new GroqError("rate_limited", `Key rate-limited for ${Math.round(ms / 1000)}s`, 429);
    }
    if (
      res.status === 401 ||
      res.status === 403 ||
      (res.status === 400 &&
        /organization_restricted|invalid_api_key|api_key_invalid|account_deactivated|suspended/i.test(
          body
        ))
    ) {
      // An invalid, revoked, or restricted key will never recover — stop using it.
      stateFor(key).dead = true;
      throw new GroqError("upstream", `Groq rejected a key (${res.status})`, res.status, {
        keyRejected: true,
      });
    }
    if (res.status === 400 && /json_validate_failed|failed_generation/i.test(body)) {
      // Groq's server-side JSON validator rejects occasional model samples with 400.
      // That's a sampling hiccup, not a malformed request — retry instead of failing fast.
      throw new GroqError(
        "upstream",
        `Groq JSON validation failed (400): ${body.slice(0, 200)}`,
        400,
        { retryable: true }
      );
    }

    throw new GroqError(
      "upstream",
      `Groq responded ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
      res.status
    );
  }

  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  const raw = data.choices?.[0]?.message?.content;
  const content = raw ? (json ? stripJsonFences(raw) : raw) : "";
  if (!content) throw new GroqError("upstream", "Groq returned an empty response.");
  return content;
}

// ── Gemini transport ────────────────────────────────────────────────────────

function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

async function onceGemini(
  messages: GroqMessage[],
  json: boolean,
  signal: AbortSignal,
  key: string
): Promise<string> {
  const model = getGeminiModel();
  const systemText = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const contents = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));

  const generationConfig: Record<string, unknown> = {
    temperature: 0.7,
    maxOutputTokens: 4096,
    ...(json ? { responseMimeType: "application/json" } : {}),
  };
  // Keep 2.5 Flash fast and prevent hidden thinking tokens from truncating JSON.
  if (/gemini-2\.5-flash/i.test(model)) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const res = await fetch(`${GEMINI_BASE_URL}/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key,
    },
    body: JSON.stringify({
      ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
      contents,
      generationConfig,
    }),
    signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");

    if (res.status === 429) {
      const ms = parseCooldownMs(res.headers.get("retry-after"), body);
      geminiStateFor(key).cooldownUntil = Date.now() + ms;
      throw new GroqError(
        "rate_limited",
        `Gemini key rate-limited for ${Math.round(ms / 1000)}s`,
        429
      );
    }
    if (res.status === 402) {
      // Prepayment credits depleted or pending activation — cool down rather
      // than permanently killing the key so topping up recovers automatically.
      geminiStateFor(key).cooldownUntil = Date.now() + BILLING_COOLDOWN_MS;
      throw new GroqError("rate_limited", "Gemini prepayment credits exhausted (402)", 402);
    }
    if (res.status === 401 || res.status === 403) {
      geminiStateFor(key).dead = true;
      throw new GroqError("upstream", `Gemini rejected a key (${res.status})`, res.status);
    }

    throw new GroqError(
      "upstream",
      `Gemini responded ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
      res.status
    );
  }

  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
  };
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const raw = parts
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
  const content = json ? stripJsonFences(raw) : raw;
  if (!content) throw new GroqError("upstream", "Gemini returned an empty response.");
  return content;
}

async function attemptWith(
  fn: (
    messages: GroqMessage[],
    json: boolean,
    signal: AbortSignal,
    key: string
  ) => Promise<string>,
  messages: GroqMessage[],
  json: boolean,
  key: string
): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    return await fn(messages, json, ctrl.signal, key);
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") {
      throw new GroqError("timeout", "The model took too long to respond.");
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function callPool(
  keys: string[],
  poolState: Map<string, KeyState>,
  getCursor: () => number,
  setCursor: (next: number) => void,
  fn: (
    messages: GroqMessage[],
    json: boolean,
    signal: AbortSignal,
    key: string
  ) => Promise<string>,
  messages: GroqMessage[],
  json: boolean,
  label: string
): Promise<string> {
  const now = Date.now();
  const start = getCursor();
  // Start where we left off so traffic spreads rather than hammering key #1.
  const ordered = keys.map((_, i) => keys[(start + i) % keys.length]);
  const usable = ordered.filter((k) => isAvailableIn(poolState, k, now));
  // If everything is cooling down, still try them all — a cooldown is an
  // estimate, and being wrong is cheaper than refusing to serve the request.
  const candidates = usable.length ? usable : ordered.filter((k) => !stateForMap(poolState, k).dead);

  if (candidates.length === 0) {
    throw new GroqError("rate_limited", `All ${label} keys are rate-limited or invalid.`, 429);
  }

  let lastError: unknown = null;

  for (let i = 0; i < candidates.length; i++) {
    const key = candidates[i];
    try {
      const out = await attemptWith(fn, messages, json, key);
      setCursor((keys.indexOf(key) + 1) % keys.length);
      return out;
    } catch (e) {
      lastError = e;

      if (e instanceof GroqError && e.kind === "rate_limited") continue; // next key
      if (e instanceof GroqError && (e.keyRejected || e.status === 401 || e.status === 403))
        continue;

      // Transient: one retry on this same key before rotating.
      const transient =
        e instanceof GroqError &&
        (e.kind === "timeout" ||
          e.retryable ||
          (e.kind === "upstream" && (e.status ?? 500) >= 500));
      if (transient) {
        try {
          const out = await attemptWith(fn, messages, json, key);
          setCursor((keys.indexOf(key) + 1) % keys.length);
          return out;
        } catch (e2) {
          lastError = e2;
          continue;
        }
      }

      // Anything else (e.g. a malformed request) will fail identically on every
      // key, so fail fast rather than burning the whole pool.
      throw e;
    }
  }

  if (lastError instanceof GroqError) throw lastError;
  throw new GroqError("upstream", `Every ${label} key failed.`, 502);
}

/**
 * Call Construct's AI provider pool: rotates through Groq keys first (free tier),
 * and seamlessly falls over to Gemini keys (`GEMINI_API_KEY` / `GEMINI_API_KEYS`)
 * when Groq keys are exhausted or unavailable.
 */
export async function callGroq(
  messages: GroqMessage[],
  opts: { json?: boolean } = {}
): Promise<string> {
  const groqKeys = loadKeys();
  const geminiKeys = loadGeminiKeys();
  if (groqKeys.length === 0 && geminiKeys.length === 0) {
    throw new GroqError("not_configured", "No AI API keys are set.");
  }

  const json = !!opts.json;
  let groqError: unknown = null;

  if (groqKeys.length > 0) {
    try {
      return await callPool(
        groqKeys,
        state,
        () => cursor,
        (n) => {
          cursor = n;
        },
        once,
        messages,
        json,
        "Groq"
      );
    } catch (e) {
      groqError = e;
      // Don't fall over on a deterministic 400 bad-request from Groq.
      const isBadRequest =
        e instanceof GroqError &&
        e.kind === "upstream" &&
        e.status === 400 &&
        !e.retryable &&
        !e.keyRejected;
      if (geminiKeys.length === 0 || isBadRequest) {
        throw e;
      }
    }
  }

  try {
    return await callPool(
      geminiKeys,
      geminiState,
      () => geminiCursor,
      (n) => {
        geminiCursor = n;
      },
      onceGemini,
      messages,
      json,
      "Gemini"
    );
  } catch (e) {
    if (e instanceof GroqError) throw e;
    if (groqError instanceof GroqError) throw groqError;
    throw e;
  }
}
