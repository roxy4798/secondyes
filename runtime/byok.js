// byok.js - persistent browser-side BYOK profile storage.
//
// Keys never go in URLs. Profiles are stored in localStorage, and on loopback
// hosts only we mirror them to a host cookie so settings follow nsDeploy across
// localhost/127.0.0.1 ports. Do not enable cookie mirroring for non-local hosts:
// cookies are sent to the serving host on every request. The setup applied in a
// tab is also kept in that tab's sessionStorage, so other tabs cannot change it.

import { normalizeModelName } from "./model.js";

const STORE_KEY = "nsweb-byok-profiles-v1";
const COOKIE_NAME = "nsweb_byok_profiles_v1";
const TAB_KEY_ITEM = "nsweb-byok-tab-key";
// Older pages and the service's shared-key script keep a key here with no router.
const LOOSE_KEY_ITEM = "nsweb-byok-key";
const TAB_ROUTER_ITEM = "nsweb-byok-router";
const TAB_MODEL_ITEM = "nsweb-byok-model";
const VERSION = 1;
const COOKIE_MAX_AGE = 60 * 60 * 24 * 180; // 180 days
const COOKIE_VALUE_LIMIT = 3800;
const MAX_PROFILES = 12;

/* A saved router may only point at a provider this site's CSP already
   allows, at a local Ollama on its usual port, or at this site's own
   /byok/v1 path. Anything else (for example https://evil.example/v1)
   is not saved at all, so a key can never be paired with it later and
   the visitor is told at save time instead of hitting a CSP error. */
export const BYOK_ROUTER_HOSTS = [
  "api.openai.com",
  "openrouter.ai",
  "api.groq.com",
  "generativelanguage.googleapis.com",
  "api.otari.ai",
  "eu.api.otari.ai",
  "api.anthropic.com",
];

export const BYOK_ROUTER_PATHS = {
  "api.openai.com": ["/v1"],
  "openrouter.ai": ["/api/v1"],
  "api.groq.com": ["/openai/v1"],
  "generativelanguage.googleapis.com": ["/v1beta/openai"],
  "api.otari.ai": ["/api/v1"],
  "eu.api.otari.ai": ["/api/v1"],
  "api.anthropic.com": ["/v1"],
};

export function isAllowedByokRouter(router) {
  const value = String(router || "").trim();
  if (!value) return true;
  if (value === "/byok/v1") return true;
  let url;
  try {
    url = new URL(value, typeof location !== "undefined" ? location.origin : undefined);
  } catch {
    return false;
  }
  if (url.username || url.password || url.search || url.hash) return false;
  const path = url.pathname.replace(/\/$/, "") || "/";
  if (typeof location !== "undefined" && url.origin === location.origin) {
    return path === "/byok/v1";
  }
  /* Same strictness as section 08: plain https on the default port
     only, and only the provider's own base path (or its chat
     completions path). A key can never be paired with a lookalike
     port or path on a provider host. */
  if (url.protocol === "https:" && (!url.port || url.port === "443")) {
    const bases = BYOK_ROUTER_PATHS[url.hostname];
    if (bases) return bases.some((base) => path === base || path === base + "/chat/completions");
    return false;
  }
  const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
  return loopback && url.protocol === "http:" && url.port === "11434" &&
    (path === "/v1" || path === "/v1/chat/completions");
}

const emptyStore = () => ({ version: VERSION, selectedId: "", updatedAt: "", profiles: [] });

export function loadByokStore() {
  const local = readLocalStore();
  const cookie = readCookieStore();
  return newerStore(local, cookie) || emptyStore();
}

export function getSelectedByokProfile(store = loadByokStore()) {
  if (!store.selectedId) return null;
  return store.profiles.find((p) => p.id === store.selectedId) || null;
}

export function upsertByokProfile(profile, { select = true } = {}) {
  const store = loadByokStore();
  const now = new Date().toISOString();
  const id = profile.id || newProfileId();
  const existing = store.profiles.find((p) => p.id === id) || {};
  const next = normalizeProfile({ ...existing, ...profile, id, updatedAt: now });
  if (!next) return { store, profile: null, persisted: false };

  const profiles = [next, ...store.profiles.filter((p) => p.id !== id)]
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
    .slice(0, MAX_PROFILES);
  const nextStore = {
    version: VERSION,
    selectedId: select ? id : store.selectedId,
    updatedAt: now,
    profiles,
  };
  const persisted = saveByokStore(nextStore);
  next.persisted = persisted;
  return { store: nextStore, profile: next, persisted };
}

export function deleteByokProfile(id) {
  const store = loadByokStore();
  const profiles = store.profiles.filter((p) => p.id !== id);
  const nextStore = {
    version: VERSION,
    selectedId: store.selectedId === id ? (profiles[0]?.id || "") : store.selectedId,
    updatedAt: new Date().toISOString(),
    profiles,
  };
  nextStore.persisted = saveByokStore(nextStore);
  return nextStore;
}

export function selectByokProfile(id) {
  const store = loadByokStore();
  const selectedId = store.profiles.some((p) => p.id === id) ? id : "";
  const nextStore = { ...store, selectedId, updatedAt: new Date().toISOString() };
  nextStore.persisted = saveByokStore(nextStore);
  return nextStore;
}

export function guessByokProfileName({ router, model } = {}) {
  const hay = `${router || ""} ${model || ""}`.toLowerCase();
  if (/localhost|127\.0\.0\.1|\[::1\]|:11434|:12434|ollama|docker/.test(hay)) return "Local LLM";
  if (/anthropic|claude/.test(hay)) return "Anthropic";
  if (/openrouter/.test(hay)) return "OpenRouter";
  if (/openai|gpt-/.test(hay)) return "OpenAI";
  return model || "LLM setup";
}

export function resolveByokRouter(router) {
  const value = String(router || "").trim();
  if (!value) return "";
  if (value.startsWith("/") && typeof location !== "undefined") {
    try { return new URL(value, location.origin).toString().replace(/\/$/, ""); } catch {}
  }
  return value;
}

export function portableByokRouter(router) {
  const value = String(router || "").trim();
  if (!value || typeof location === "undefined") return value;
  try {
    const url = new URL(value, location.origin);
    const path = url.pathname.replace(/\/$/, "");
    if (url.origin === location.origin && path === "/byok/v1") {
      return "/byok/v1";
    }
  } catch {}
  return value;
}

export function canUseByokCookie() {
  if (typeof location === "undefined") return false;
  const host = location.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

// Keep the key, router and model of the setup applied in this tab. Router and
// model are stored even when empty, so the tab never takes them from another
// setup. A null setup clears the tab's copy, and the saved profile applies again.
export function saveTabByokSetup(setup) {
  clearTabByokSetup();
  if (!setup) return;
  if (!isAllowedByokRouter(setup.router)) return;
  try {
    if (setup.key) {
      sessionStorage.setItem(TAB_KEY_ITEM, setup.key);
      // The service's shared-key script compares its cookie with this slot and reloads
      // when they differ. Boot ignores the slot while this tab has an applied setup.
      sessionStorage.setItem(LOOSE_KEY_ITEM, setup.key);
    }
    sessionStorage.setItem(TAB_MODEL_ITEM, setup.model || "");
    // Written last, because it marks the setup as complete.
    sessionStorage.setItem(TAB_ROUTER_ITEM, setup.router || "");
  } catch {
    // Never leave part of a setup behind.
    clearTabByokSetup();
  }
}

// Remove this tab's applied setup and any loose key.
function clearTabByokSetup() {
  // Each item separately, so one failure does not keep the others.
  for (const name of [TAB_ROUTER_ITEM, TAB_MODEL_ITEM, TAB_KEY_ITEM, LOOSE_KEY_ITEM]) {
    try { sessionStorage.removeItem(name); } catch {}
  }
}

// Return the key, router and model this tab uses, always from one source. A setup
// applied in this tab comes first, so another tab or port cannot pair its key with
// a different router. A loose key has no router of its own, so it goes only to
// this site's default router. Otherwise the saved profile applies as a whole.
export function loadTabByokSetup(savedProfile = getSelectedByokProfile()) {
  let key = "";
  let router = null;
  let model = "";
  let looseKey = "";
  try {
    key = sessionStorage.getItem(TAB_KEY_ITEM) || "";
    router = sessionStorage.getItem(TAB_ROUTER_ITEM);
    model = sessionStorage.getItem(TAB_MODEL_ITEM) || "";
    looseKey = sessionStorage.getItem(LOOSE_KEY_ITEM) || "";
  } catch {}
  // The router item marks a setup applied in this tab, even when it is empty.
  if (router !== null) {
    const resolved = resolveByokRouter(router);
    if (!isAllowedByokRouter(resolved)) return { key: "", router: "", model: "" };
    return { key, router: resolved, model };
  }
  if (looseKey) return { key: looseKey, router: "", model: "" };
  return {
    key: savedProfile?.key || "",
    router: resolveByokRouter(savedProfile?.router || ""),
    model: savedProfile?.model || "",
  };
}

/* Returns true only when the store really persisted. A quota or
   storage failure must never be reported to the visitor as saved. */
function saveByokStore(store) {
  const normalized = normalizeStore(store);
  let localOk = false;
  try { localStorage.setItem(STORE_KEY, JSON.stringify(normalized)); localOk = true; } catch {}
  const cookieOk = writeCookieStore(normalized);
  return localOk || cookieOk;
}

function readLocalStore() {
  try { return normalizeStore(JSON.parse(localStorage.getItem(STORE_KEY) || "null")); } catch { return null; }
}

function readCookieStore() {
  if (!canUseByokCookie() || typeof document === "undefined") return null;
  const prefix = `${COOKIE_NAME}=`;
  const part = document.cookie.split("; ").find((c) => c.startsWith(prefix));
  if (!part) return null;
  try { return normalizeStore(JSON.parse(decodeURIComponent(part.slice(prefix.length)))); } catch { return null; }
}

function writeCookieStore(store) {
  if (!canUseByokCookie() || typeof document === "undefined") return false;
  const value = encodeURIComponent(JSON.stringify(store));
  const attrs = `Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
  if (value.length <= COOKIE_VALUE_LIMIT) {
    document.cookie = `${COOKIE_NAME}=${value}; ${attrs}`;
    return document.cookie.split("; ").some((c) => c.startsWith(`${COOKIE_NAME}=`));
  }
  document.cookie = `${COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`;
  return false;
}

function newerStore(a, b) {
  if (!a) return b;
  if (!b) return a;
  return String(b.updatedAt || "") > String(a.updatedAt || "") ? b : a;
}

function normalizeStore(raw) {
  if (!raw || typeof raw !== "object") return null;
  const profiles = (Array.isArray(raw.profiles) ? raw.profiles : [])
    .map(normalizeProfile)
    .filter(Boolean)
    .slice(0, MAX_PROFILES);
  const selectedId = profiles.some((p) => p.id === raw.selectedId) ? String(raw.selectedId) : "";
  return {
    version: VERSION,
    selectedId,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
    profiles,
  };
}

function normalizeProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim() || newProfileId();
  const key = String(raw.key || "");
  const model = normalizeModelName(raw.model);
  const router = String(raw.router || "").trim();
  if (!isAllowedByokRouter(router)) return null;
  const runner = !!raw.runner;
  const name = String(raw.name || guessByokProfileName({ router, model })).trim().slice(0, 80);
  if (!key && !model && !router) return null;
  return {
    id,
    name: name || "LLM setup",
    key,
    model,
    router,
    runner,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  };
}

function newProfileId() {
  try { if (crypto?.randomUUID) return crypto.randomUUID(); } catch {}
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}
