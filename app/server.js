#!/usr/bin/env node
/*
 * Creality Print AI Bridge
 * ------------------------------------------------------------------
 * Локальный HTTPS-сервер, который подменяет страницу ИИ-чата
 * cxagent.crealitycloud.com (через --host-resolver-rules в WebView2),
 * отдаёт её API и перенаправляет запросы к моделям в выбранного
 * пользователем провайдера (OpenAI-совместимый API, Ollama, OpenRouter...).
 */

import https from "node:https";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  PARAM_DICT,
  getParamMeta,
  rawToDisplay,
  displayToRaw,
  paramGroupLabel,
  LABEL_OVERRIDES,
} from "./param-dict.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE_DIR = path.join(__dirname, "site");
const DATA_DIR = path.join(__dirname, "data");
const LOG_DIR = path.join(__dirname, "logs");
const CONFIG_PATH = path.join(__dirname, "config.json");
const CONV_PATH = path.join(DATA_DIR, "conversations.json");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const DEFAULT_CONFIG = {
  httpsPort: 443,
  settingsPort: 8787,
  mqttPort: 1883,
  bindHost: "127.0.0.1",
  temperature: 0.25,
  maxHistoryMessages: 16,
  providers: [
    {
      id: "ollama",
      name: "Ollama (локально)",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "",
      enabled: true,
      models: [],
    },
    {
      id: "openrouter",
      name: "OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "",
      enabled: false,
      models: [],
    },
  ],
};

function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    const cfg = { ...DEFAULT_CONFIG, ...parsed };
    if (!Array.isArray(cfg.providers)) cfg.providers = DEFAULT_CONFIG.providers;
    return cfg;
  } catch (e) {
    return structuredClone(DEFAULT_CONFIG);
  }
}

function saveConfig(cfg) {
  const clean = {
    httpsPort: Number(cfg.httpsPort) || 443,
    settingsPort: Number(cfg.settingsPort) || 8787,
    mqttPort: Number(cfg.mqttPort) || 1883,
    bindHost: cfg.bindHost || "127.0.0.1",
    temperature: Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : 0.25,
    maxHistoryMessages: Number(cfg.maxHistoryMessages) || 16,
    providers: (Array.isArray(cfg.providers) ? cfg.providers : []).map((p) => ({
      id: String(p.id || "").trim() || "provider-" + crypto.randomBytes(3).toString("hex"),
      name: String(p.name || p.id || "Provider").trim(),
      baseUrl: String(p.baseUrl || "").trim(),
      apiKey: String(p.apiKey || "").trim(),
      apiKeyEnv: String(p.apiKeyEnv || "").trim(),
      multimodal: p.multimodal === true,
      enabled: p.enabled !== false,
      models: Array.isArray(p.models) ? p.models.map(String).filter(Boolean) : [],
    })),
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(clean, null, 2), "utf8");
  return clean;
}

let CONFIG = loadConfig();
if (!fs.existsSync(CONFIG_PATH)) CONFIG = saveConfig(CONFIG);

// ---------------------------------------------------------------- logging
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args
    .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
    .join(" ")}`;
  console.log(line);
  try {
    fs.appendFileSync(path.join(LOG_DIR, "bridge.log"), line + "\n");
  } catch (e) {}
}

function logJson(name, obj) {
  try {
    const f = path.join(LOG_DIR, `${name}.log`);
    fs.appendFileSync(
      f,
      `\n===== ${new Date().toISOString()} =====\n` + JSON.stringify(obj, null, 2) + "\n"
    );
  } catch (e) {}
}

// ---------------------------------------------------------------- helpers
function readBody(req, limit = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch (e) {
    return {};
  }
}

function sendJson(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  });
  res.end(data);
}

function sendText(res, status, text, type = "text/plain; charset=utf-8") {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(text);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".map": "application/json",
};

function serveStatic(res, urlPath) {
  let rel = decodeURIComponent(urlPath.split("?")[0]);
  if (rel === "/" || rel === "/index.html") rel = "/index.html";
  else if (rel === "/settings" || rel === "/settings/") rel = "/settings.html";
  else if (rel === "/aichatpage.js" || rel === "/aichatpage.RelUqcIZ.js") rel = "/aichatpage.RelUqcIZ.js";
  const filePath = path.normalize(path.join(SITE_DIR, rel));
  if (!filePath.startsWith(SITE_DIR)) {
    sendText(res, 403, "Forbidden");
    return true;
  }
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    });
    fs.createReadStream(filePath).pipe(res);
    return true;
  } catch (e) {
    return false;
  }
}

function sseHeaders(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
  });
}

// ---------------------------------------------------------------- providers
function modelKey(providerId, model) {
  return `${providerId}::${model}`;
}

function normalizeBaseUrl(u) {
  let s = String(u || "").trim().replace(/\/+$/, "");
  if (!s) return s;
  if (!/\/v1$/i.test(s) && !/\/v1\//i.test(s)) {
    try {
      const url = new URL(s);
      if (url.pathname === "" || url.pathname === "/") s += "/v1";
    } catch (e) {}
  }
  return s;
}

function allConfiguredModels() {
  const out = [];
  for (const p of CONFIG.providers || []) {
    if (p.enabled === false) continue;
    for (const m of p.models || []) {
      out.push({ provider: p, model: m, key: modelKey(p.id, m), display: `${p.name} · ${m}` });
    }
  }
  return out;
}

function resolveModel(key) {
  const all = allConfiguredModels();
  if (!all.length) return null;
  const k = String(key || "").trim();
  if (k) {
    const direct = all.find((x) => x.key === k);
    if (direct) return direct;
    const byModel = all.find((x) => x.model === k);
    if (byModel) return byModel;
  }
  return all[0];
}

function resolveProviderApiKey(p) {
  if (!p) return "";
  if (p.apiKey) return String(p.apiKey).trim();
  if (p.apiKeyEnv && process.env[p.apiKeyEnv]) return String(process.env[p.apiKeyEnv]).trim();
  if (p.id === "deepseek" && process.env.DEEPSEEK_API_KEY) return String(process.env.DEEPSEEK_API_KEY).trim();
  return "";
}

const uploads = new Map();

const MIME_BY_EXT = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mkv": "video/x-matroska", ".avi": "video/x-msvideo",
};
function guessKindFromMime(mime, name) {
  const m = String(mime || "").toLowerCase();
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  const ext = path.extname(String(name || "")).toLowerCase();
  const mm = MIME_BY_EXT[ext] || "";
  if (mm.startsWith("image/")) return "image";
  if (mm.startsWith("video/")) return "video";
  return "";
}
function guessMime(mime, name) {
  const m = String(mime || "").toLowerCase();
  if (m.startsWith("image/") || m.startsWith("video/")) return m;
  const ext = path.extname(String(name || "")).toLowerCase();
  return MIME_BY_EXT[ext] || (guessKindFromMime(mime, name) === "video" ? "video/mp4" : "image/png");
}
function guessExt(mime, name) {
  const ext0 = path.extname(String(name || "")).toLowerCase();
  if (ext0 && MIME_BY_EXT[ext0]) return ext0;
  for (const [ext, m] of Object.entries(MIME_BY_EXT)) if (m === mime) return ext;
  return mime.startsWith("video/") ? ".mp4" : ".png";
}

function pickMultimodalModel() {
  const all = allConfiguredModels();
  return all.find((m) => m.provider && m.provider.multimodal === true) || null;
}

function loadAttachmentsForLlm(list) {
  const parts = [];
  const notes = [];
  const arr = Array.isArray(list) ? list : [];
  for (const item of arr.slice(0, 6)) {
    const id = String((item && item.id) || "");
    const meta = uploads.get(id);
    if (!meta) {
      log("[media] upload not found:", id);
      continue;
    }
    try {
      const b64 = fs.readFileSync(meta.path).toString("base64");
      const url = `data:${meta.mime};base64,${b64}`;
      if (meta.kind === "video") parts.push({ type: "video_url", video_url: { url } });
      else parts.push({ type: "image_url", image_url: { url } });
      notes.push(`${meta.kind === "video" ? "видео" : "изображение"} ${meta.name}`);
    } catch (e) {
      log("[media] failed to read upload:", id, String(e.message || e));
    }
  }
  return { parts, notes };
}

function providerHeaders(provider, extra = {}) {
  const headers = { "Content-Type": "application/json", ...extra };
  const key = resolveProviderApiKey(provider);
  if (key) headers.Authorization = `Bearer ${key}`;
  try {
    const host = new URL(provider.baseUrl).hostname;
    if (host.includes("openrouter.ai")) {
      headers["HTTP-Referer"] = "https://crealityprint.local";
      headers["X-Title"] = "Creality Print AI Bridge";
    }
  } catch (e) {}
  return headers;
}

function extractDeltaText(delta) {
  if (!delta) return "";
  if (typeof delta.content === "string") return delta.content;
  if (Array.isArray(delta.content)) {
    return delta.content
      .map((c) => (typeof c === "string" ? c : c && typeof c.text === "string" ? c.text : ""))
      .join("");
  }
  return "";
}

async function callChatCompletion(sel, messages, { onDelta, signal, maxTokens, temperature, thinking } = {}) {
  const provider = sel.provider;
  const base = normalizeBaseUrl(provider.baseUrl);
  if (!base) throw new Error(`У провайдера «${provider.name}» не задан Base URL`);
  const url = `${base}/chat/completions`;
  const body = {
    model: sel.model,
    messages,
    stream: typeof onDelta === "function",
    temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : CONFIG.temperature,
  };
  if (maxTokens) body.max_tokens = maxTokens;
  // Для reasoning-моделей DeepSeek отключаем «размышления» в служебных (не чатовых) вызовах,
  // иначе max_tokens расходуется на reasoning_content и финальный ответ оказывается пустым.
  try {
    const host = new URL(base).hostname;
    if (host.includes("api.deepseek.com") && thinking === false) {
      body.thinking = { type: "disabled" };
    }
  } catch (e) {}

  const signals = [];
  if (signal) signals.push(signal);
  signals.push(AbortSignal.timeout(180000));
  const combined = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

  const res = await fetch(url, {
    method: "POST",
    headers: providerHeaders(provider, { Accept: body.stream ? "text/event-stream" : "application/json" }),
    body: JSON.stringify(body),
    signal: combined,
  });

  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.text()).slice(0, 600);
    } catch (e) {}
    throw new Error(`Провайдер ${provider.name} ответил HTTP ${res.status}: ${detail}`);
  }

  const ctype = String(res.headers.get("content-type") || "").toLowerCase();
  if (!body.stream || !ctype.includes("text/event-stream")) {
    const data = await res.json();
    const text =
      data?.choices?.[0]?.message?.content ??
      data?.choices?.[0]?.text ??
      data?.message?.content ??
      "";
    const out = typeof text === "string" ? text : JSON.stringify(text);
    if (out && typeof onDelta === "function") onDelta(out);
    return out;
  }

  // SSE stream
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let full = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line || line.startsWith(":")) continue;
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let obj;
      try {
        obj = JSON.parse(payload);
      } catch (e) {
        continue;
      }
      const choice = obj?.choices?.[0];
      const delta = choice?.delta || choice?.message || {};
      let piece = extractDeltaText(delta);
      if (!piece && typeof choice?.text === "string") piece = choice.text;
      if (piece) {
        full += piece;
        if (typeof onDelta === "function") onDelta(piece);
      }
    }
  }
  return full;
}

async function listProviderModels({ baseUrl, apiKey }) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new Error("Не задан Base URL");
  const res = await fetch(`${base}/models`, {
    headers: {
      Accept: "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const arr = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  return arr
    .map((m) => (typeof m === "string" ? m : m.id || m.name || m.model || ""))
    .filter(Boolean)
    .sort();
}

// ---------------------------------------------------------------- history
let conversations = {};
try {
  conversations = JSON.parse(fs.readFileSync(CONV_PATH, "utf8")) || {};
} catch (e) {
  conversations = {};
}
let convSaveTimer = null;
function saveConversationsSoon() {
  if (convSaveTimer) return;
  convSaveTimer = setTimeout(() => {
    convSaveTimer = null;
    try {
      fs.writeFileSync(CONV_PATH, JSON.stringify(conversations, null, 2), "utf8");
    } catch (e) {}
  }, 500);
}

function pushHistory(convId, role, content) {
  if (!convId || !content) return;
  const arr = conversations[convId] || (conversations[convId] = []);
  arr.push({ role, content });
  const max = (CONFIG.maxHistoryMessages || 16) * 2;
  if (arr.length > max) arr.splice(0, arr.length - max);
  saveConversationsSoon();
}

// ---------------------------------------------------------------- prompts
function localeLang(locale) {
  const l = String(locale || "ru-RU").toLowerCase();
  if (l.startsWith("ru")) return "русском";
  if (l.startsWith("zh")) return "китайском (简体中文)";
  if (l.startsWith("en")) return "английском";
  if (l.startsWith("de")) return "немецком";
  if (l.startsWith("fr")) return "французском";
  if (l.startsWith("es")) return "испанском";
  return "языке пользователя (" + locale + ")";
}

function safeJson(obj, maxLen = 14000) {
  let s;
  try {
    s = JSON.stringify(obj);
  } catch (e) {
    s = String(obj);
  }
  if (s && s.length > maxLen) s = s.slice(0, maxLen) + "…(обрезано)";
  return s;
}

function summarizeSlicerContext(context) {
  const st = context?.slicer_state || {};
  const objects = Array.isArray(st.objects) ? st.objects : Array.isArray(context?.objects) ? context.objects : [];
  const summary = {
    printer_model: st.printer_model || context?.printer_model || "",
    printer_preset: st.current_printer_preset || st.current_printer_preset || "",
    nozzle_diameter: st.nozzle_diameter || "",
    filament_type: st.current_filament_type || "",
    filament_preset: st.current_filament_preset || "",
    print_preset: st.current_print_preset || "",
    has_model: !!context?.has_model,
    model_count: context?.model_count ?? objects.length,
    current_plate_index: st.current_plate_index ?? null,
    plate_count: st.plate_count ?? null,
    plate_size: st.plate_size || null,
    current_plate: st.current_plate
      ? {
          can_print: st.current_plate.can_print,
          print_status: st.current_plate.print_status,
          status_message: st.current_plate.status_message,
        }
      : null,
    objects: objects.map((o) => ({
      id: o.object_uid ?? o.id ?? o.model_object_id ?? o.object_id ?? "",
      name: o.name || o.model_name || "",
      dimensions: o.dimensions || null,
      position: o.position || null,
      rotation: o.rotation_deg ?? o.rotation ?? null,
      plate_index: o.plate_index ?? null,
      volume_mm3: o.volume_mm3 ?? o.volume ?? null,
      triangle_count: o.triangle_count ?? o.face_count ?? null,
      is_watertight: o.is_watertight,
      mesh_errors: o.mesh_errors || null,
    })),
    settings: st.settings && typeof st.settings === "object" ? st.settings : undefined,
    warnings: Array.isArray(st.warnings)
      ? st.warnings.slice(0, 10).map((w) => String((w && (w.message || w.text)) || w))
      : [],
  };
  return summary;
}

function buildSystemPrompt(context, locale) {
  const summary = summarizeSlicerContext(context);
  return [
    "Ты — ИИ-ассистент, встроенный в слайсер Creality Print 8.0 (на базе OrcaSlicer).",
    `Отвечай на ${localeLang(locale)}. Будь кратким и практичным. Помогай с настройками 3D-печати, параметрами слайсера, анализом модели и подготовкой к печати.`,
    "Если пользователь спрашивает про параметры печати — опирайся на реальные имена параметров OrcaSlicer/Creality Print (например: layer_height, initial_layer_print_height, brim_type, brim_width, enable_support, support_style, support_type, support_threshold_angle, wall_loops, sparse_infill_density, sparse_infill_pattern, seam_position, outer_wall_speed).",
    "Никогда не выдумывай, что параметры уже применены — приложение применяет их только по кнопке пользователя.",
    "",
    "Текущее состояние слайсера (JSON):",
    safeJson(summary, 6000),
  ].join("\n");
}

function buildChatMessages(body, locale, attachments) {
  const context = body.context || {};
  const convId = String(context.conversation_id || context.conversationId || "");
  const msgs = [{ role: "system", content: buildSystemPrompt(context, locale) }];
  const hist = (conversations[convId] || []).slice(-(CONFIG.maxHistoryMessages || 16));
  for (const h of hist) {
    if (h.role === "user" || h.role === "assistant") msgs.push({ role: h.role, content: String(h.content || "") });
  }
  let userText = String(body.message || "").trim();
  if (!userText && body.business_action) {
    const ba = body.business_action;
    userText = `Запрос: ${ba?.data?.request || ba?.action || ""}\nДанные: ${safeJson(ba.data || {}, 4000)}`;
  }
  if (!userText) userText = "Привет! Кратко расскажи, что ты умеешь.";
  const mediaParts = attachments && Array.isArray(attachments.parts) ? attachments.parts : [];
  if (mediaParts.length) {
    msgs.push({ role: "user", content: [{ type: "text", text: userText }].concat(mediaParts) });
  } else {
    msgs.push({ role: "user", content: userText });
  }
  return { msgs, convId, userText };
}

// ---------------------------------------------------------------- recommendation
const PARAM_HINTS_KEYS = Object.keys(PARAM_DICT);

function pickGlobalConfig(state, context) {
  const candidates = [
    state?.settings,
    state?.global_config,
    state?.print_config,
    state?.config,
    state?.current_settings,
    context?.settings,
    context?.global_config,
  ];
  for (const c of candidates) {
    if (c && typeof c === "object" && !Array.isArray(c) && Object.keys(c).length > 0) return c;
  }
  return {};
}

function findTargetObject(state, context, data) {
  const objects = [
    ...(Array.isArray(state?.objects) ? state.objects : []),
    ...(Array.isArray(context?.objects) ? context.objects : []),
  ];
  const uid = String(data?.object_uid || data?.objectUid || "").trim();
  const name = String(data?.object_name || data?.objectName || "").trim();
  const idOf = (o) => String(o?.object_uid ?? o?.id ?? o?.model_object_id ?? o?.object_id ?? o?.instance_id ?? "").trim();
  let obj = uid ? objects.find((o) => idOf(o) === uid) : null;
  if (!obj && name) obj = objects.find((o) => String(o?.name || o?.model_name || "").trim() === name);
  if (!obj && objects.length === 1) obj = objects[0];
  return obj || null;
}

function extractObjectOverrides(obj) {
  if (!obj || typeof obj !== "object") return {};
  const candidates = [obj.overrides, obj.object_overrides, obj.config, obj.settings];
  for (const c of candidates) {
    if (c && typeof c === "object" && !Array.isArray(c) && Object.keys(c).length > 0) return c;
  }
  return {};
}

function parseLlmJson(text) {
  const s = String(text || "").trim();
  if (!s) throw new Error("Пустой ответ модели");
  // вырезать ```json ... ```
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fence ? fence[1].trim() : s;
  try {
    return JSON.parse(candidate);
  } catch (e) {}
  // найти первую { и последнюю }
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const sub = candidate.slice(start, end + 1);
    try {
      return JSON.parse(sub);
    } catch (e) {}
  }
  throw new Error("Не удалось разобрать JSON-ответ модели: " + candidate.slice(0, 200));
}

function buildParamHints(currentParams) {
  const hints = [];
  for (const key of PARAM_HINTS_KEYS) {
    if (currentParams && Object.keys(currentParams).length > 0 && !(key in currentParams)) continue;
    const meta = PARAM_DICT[key];
    if (!meta) continue;
    const cur = currentParams ? currentParams[key] : undefined;
    let line = `- ${key}: ${meta.label || key}`;
    if (meta.type === "bool") line += ` [bool: "1"=вкл, "0"=выкл]`;
    else if (meta.values) line += ` [варианты: ${Object.keys(meta.values).join(", ")}]`;
    if (cur !== undefined) line += ` (сейчас: ${JSON.stringify(cur)})`;
    hints.push(line);
  }
  return hints.join("\n");
}

function buildRecommendationCard(parsed, opts) {
  const { data, state, context, targetObject, locale, globalConfig, objectOverrides, effective, validation } = opts;
  const hasNativeSnapshot = opts.hasNativeSnapshot === true;
  const ru = String(locale || "ru-RU").toLowerCase().startsWith("ru");
  const hasEffective = Object.keys(effective || {}).length > 0;

  const rawChanges = Array.isArray(parsed?.changes)
    ? parsed.changes
    : Array.isArray(parsed?.recommendations)
      ? parsed.recommendations
      : [];
  const warnings = Array.isArray(parsed?.warnings)
    ? parsed.warnings
        .map((w) => String(typeof w === "string" ? w : w?.message || w?.reason || JSON.stringify(w)))
        .filter(Boolean)
    : [];

  const validKeys = validation && Array.isArray(validation.valid_keys) ? new Set(validation.valid_keys) : null;
  const blockedMap = new Map();
  if (validation) {
    for (const item of [...(validation.blocked_keys || []), ...(validation.invalid_keys || [])]) {
      if (item && item.key) blockedMap.set(String(item.key), String(item.reason || item.message || ""));
    }
  }

  const changes = [];
  const rows = [];
  for (const ch of rawChanges) {
    if (!ch || typeof ch !== "object") continue;
    let key = String(ch.key || ch.param_key || ch.parameter || ch.name || "").trim();
    if (!key) continue;
    if (blockedMap.has(key)) {
      warnings.push(`${key}: ${blockedMap.get(key) || (ru ? "параметр сейчас недоступен" : "not available")}`);
      continue;
    }
    if (validKeys && !validKeys.has(key)) continue;

    let toRaw = ch.to ?? ch.new_value ?? ch.value ?? "";
    toRaw = displayToRaw(key, toRaw);
    if (toRaw === undefined || toRaw === null || String(toRaw).trim() === "") continue;
    if (typeof toRaw === "boolean") toRaw = toRaw ? "1" : "0";

    let fromRaw = hasEffective && key in effective ? effective[key] : ch.from ?? ch.old_value ?? "";
    if (fromRaw === undefined || fromRaw === null) fromRaw = "";

    const fromStr = String(fromRaw);
    const toStr = String(toRaw);
    if (fromStr === toStr) continue;

    const meta = getParamMeta(key);
    const grp = paramGroupLabel(key);
    const groupKey = String(ch.group || ch.category || grp.key || "others").toLowerCase();
    const knownGroups = {
      quality: "Качество",
      strength: "Прочность",
      speed: "Скорость",
      support: "Поддержки",
      multimaterial: "Мультиматериал",
      others: "Прочее",
    };
    const groupLabel = ch.group_label || ch.groupLabel || (meta ? grp.label : knownGroups[groupKey] || "Прочее");
    const label = String(ch.label || ch.label_localized || (meta && meta.label) || key);
    const reason = String(ch.reason || ch.why || ch.impact || "").trim();

    changes.push({
      key,
      label,
      from: fromRaw,
      to: toRaw,
      reason,
      group: groupKey,
    });
    rows.push({
      key,
      label,
      before: rawToDisplay(key, fromRaw, ru ? "Включено" : "Enabled", ru ? "Отключено" : "Disabled"),
      after: rawToDisplay(key, toRaw, ru ? "Включено" : "Enabled", ru ? "Отключено" : "Disabled"),
      group_key: groupKey,
      group_label: groupLabel,
      selected: "true",
      value: "",
      reason,
    });
  }

  const summary = String(parsed?.summary || parsed?.reply || parsed?.text || "").trim();
  const reasons = Array.isArray(parsed?.reasons) ? parsed.reasons.map(String).filter(Boolean) : summary ? [summary] : [];
  const scope = String(data?.scope || "object");
  const objectUid = scope === "global" ? "" : String(data?.object_uid || data?.objectUid || opts.uid || "");
  const objectName = scope === "global" ? "" : String(data?.object_name || data?.objectName || targetObject?.name || "");
  const status = changes.length ? "recommended" : "no_changes";

  const card = {
    type: "recommendation",
    card_type: "recommendation",
    presentation: "parameters-v1",
    scope,
    object_uid: objectUid,
    object_name: objectName,
    title: ru ? "Рекомендуемые параметры" : "Recommended parameters",
    text: summary,
    summary,
    status,
    rows_heading: ru ? "Рекомендуемые изменения" : "Recommended changes",
    before_heading: ru ? "Текущее значение" : "Current value",
    after_heading: ru ? "Рекомендуется" : "Recommended",
    reasons_heading: ru ? "Причины" : "Reasons",
    no_changes_text: ru ? "Изменения не требуются" : "No changes needed",
    reasons,
    warnings,
    exclusions: [],
    rows,
    changes,
    next_actions: hasNativeSnapshot
      ? [
          { id: "apply_config", label: ru ? "Применить" : "Apply", command: "apply_config", kind: "apply_config" },
          {
            id: "apply_and_slice",
            label: ru ? "Применить и нарезать" : "Apply and slice",
            command: "apply_config",
            kind: "apply_config_then_slice",
          },
        ]
      : [],
    object_analysis: {
      status,
      object_name: objectName,
      summary,
      parameter_snapshot: {
        global_config: globalConfig || {},
        object_overrides: objectOverrides || {},
      },
    },
  };
  card.history_display = {
    presentation: "parameters-v1",
    title: card.title,
    text: card.text,
    rows_heading: card.rows_heading,
    before_heading: card.before_heading,
    after_heading: card.after_heading,
    reasons_heading: card.reasons_heading,
    no_changes_text: card.no_changes_text,
    reasons: card.reasons,
    warnings: card.warnings,
    exclusions: [],
    rows: card.rows,
    scope,
    object_name: objectName,
  };
  return card;
}

async function handleRecommendation({ body, sel, locale, signal, convId }) {
  const context = body.context || {};
  const state = context.slicer_state || context.project_context || {};
  const data = body.business_action?.data || {};
  const scope = String(data.scope || "object");
  const isGlobalScope = scope === "global";
  const targetObject = findTargetObject(state, context, data);
  const uid = isGlobalScope
    ? ""
    : String(
        data.object_uid ||
          data.objectUid ||
          (targetObject && (targetObject.object_uid ?? targetObject.id ?? targetObject.model_object_id ?? targetObject.object_id)) ||
          ""
      );
  const plateIndex = Number.isInteger(Number(state.current_plate_index))
    ? Number(state.current_plate_index)
    : Number.isInteger(Number(context.current_plate_index))
      ? Number(context.current_plate_index)
      : 0;
  const instanceIndex = data.instance_index ?? data.instanceIndex ?? undefined;
  const sess = sessions.get(String(body.session_id || ""));
  const preferClientId = String((sess && sess.clientId) || body.client_id || "");

  // 1) Пытаемся получить точный конфиг из нативного приложения через MQTT-мост.
  let edited = null;
  if (uid || isGlobalScope) {
    const args = isGlobalScope
      ? { scope: "global", keys: Object.keys(PARAM_DICT), plate_index: plateIndex }
      : { scope: "object", object_uid: uid, plate_index: plateIndex };
    if (!isGlobalScope && instanceIndex !== undefined) args.instance_index = instanceIndex;
    try {
      const res = await nativeBridgeCall("get_edited_config", args, { timeoutMs: 8000 });
      const r0 = res && res.result && typeof res.result === "object" ? res.result : res;
      if (r0 && (r0.config || r0.global_config || r0.object_overrides)) {
        edited = r0;
        log(
          `[recommend] page-RPC get_edited_config ok: config_keys=${Object.keys(r0.config || {}).length}, global_keys=${Object.keys(r0.global_config || {}).length}, overrides=${Object.keys(r0.object_overrides || {}).length}`
        );
      } else {
        log("[recommend] page-RPC get_edited_config unexpected result:", JSON.stringify(res).slice(0, 400));
      }
    } catch (e) {
      log("[recommend] page-RPC get_edited_config failed:", String(e.message || e));
    }
    if (!edited) {
      try {
        const res = await nativeToolCallRetry("get_edited_config", args, { preferClientId, timeoutMs: 5000 });
        const r = res && res.result && typeof res.result === "object" ? res.result : res;
        if (r && (r.config || r.global_config || r.object_overrides)) {
          edited = r;
          log(
            `[recommend] native MQTT get_edited_config ok: config_keys=${Object.keys(r.config || {}).length}, global_keys=${Object.keys(r.global_config || {}).length}, overrides=${Object.keys(r.object_overrides || {}).length}`
          );
        }
      } catch (e) {
        log("[recommend] native MQTT get_edited_config failed:", String(e.message || e));
      }
    }
  }

  const fallbackGlobal = pickGlobalConfig(state, context);
  const fallbackOverrides = extractObjectOverrides(targetObject);
  const globalConfig =
    edited && edited.global_config && Object.keys(edited.global_config).length
      ? edited.global_config
      : isGlobalScope && edited && edited.config && Object.keys(edited.config).length
        ? edited.config
        : fallbackGlobal;
  const objectOverrides = isGlobalScope
    ? {}
    : edited && edited.object_overrides && typeof edited.object_overrides === "object"
      ? edited.object_overrides
      : fallbackOverrides;
  const effective =
    edited && edited.config && Object.keys(edited.config).length
      ? isGlobalScope
        ? { ...(edited.config || {}) }
        : edited.config
      : isGlobalScope
        ? { ...globalConfig }
        : { ...globalConfig, ...objectOverrides };

  const objectInfo = targetObject
    ? {
        id: uid,
        name: targetObject.name || targetObject.model_name || data.object_name || "",
        dimensions: targetObject.dimensions || targetObject.model_dimensions_mm || null,
        position: targetObject.position || null,
        rotation: targetObject.rotation_deg ?? targetObject.rotation ?? null,
        volume_mm3: targetObject.volume_mm3 ?? targetObject.volume ?? null,
        triangle_count: targetObject.triangle_count ?? targetObject.face_count ?? null,
        is_watertight: targetObject.is_watertight,
        mesh_errors: targetObject.mesh_errors || null,
        overrides: objectOverrides,
      }
    : { name: data.object_name || "", id: uid };

  const sceneIssues = [];
  if (Array.isArray(state.warnings)) {
    for (const w of state.warnings.slice(0, 6)) {
      const msg = String((w && (w.message || w.text)) || w || "").trim();
      if (msg) sceneIssues.push(msg);
    }
  }
  if (Array.isArray(state.precheck_issues)) {
    for (const w of state.precheck_issues.slice(0, 6)) {
      const msg = String((w && (w.title || w.description)) || "").trim();
      if (msg && !sceneIssues.includes(msg)) sceneIssues.push(msg);
    }
  }

  const ru = String(locale || "ru-RU").toLowerCase().startsWith("ru");
  const dictHints = buildParamHints(effective);
  const systemPrompt = [
    "Ты — эксперт по 3D-печати и слайсеру Creality Print 8.0 (на базе OrcaSlicer).",
    isGlobalScope
      ? "Задача: проанализировать проект целиком (пластину, все модели, текущие глобальные параметры печати) и предложить ТОЛЬКО необходимые изменения глобальных параметров процесса."
      : "Задача: проанализировать выбранную модель (её геометрию/размеры/особенности) вместе с текущими параметрами печати и предложить ТОЛЬКО необходимые изменения параметров.",
    "Правила:",
    "1. Предлагай только реальные ключи параметров OrcaSlicer/Creality Print (snake_case). Ключи бери из current_parameters.",
    "2. Значение from должно точно совпадать с текущим сырым значением параметра (не локализованная подпись!).",
    '3. Значение to — сырое значение, которое принимает слайсер (для bool: "1"/"0"; для enum: один из допустимых вариантов; для чисел: число без единиц).',
    "4. Не предлагай изменения ради изменений. Если всё оптимально — верни пустой массив changes.",
    "5. Ответ — СТРОГО один JSON-объект без Markdown-обёрток и комментариев.",
    "Формат ответа:",
    '{"summary":"краткое объяснение на языке пользователя","changes":[{"key":"support_style","label":"Стиль","from":"default","to":"organic","group":"support","reason":"почему"}],"warnings":[]}',
    "group: quality | strength | speed | support | multimaterial | others.",
    "",
    `Язык ответа: ${localeLang(locale)}.`,
    "",
    "Целевой объект:",
    safeJson(objectInfo, 4000),
    "",
    "Предупреждения сцены (учитывай при анализе):",
    safeJson(sceneIssues, 2000),
    "",
    "Текущие параметры (эффективные: глобальные + переопределения объекта):",
    safeJson(effective, 16000),
    "",
    "Подсказка по известным параметрам (ключ: подпись [тип/варианты]):",
    dictHints || "(нет данных)",
    "",
    "Запрос пользователя:",
    String(data.request || "Проанализируй модель и предложи необходимые изменения параметров печати."),
  ].join("\n");

  const userAsk = String(data.request || "Проанализируй модель и предложи необходимые изменения параметров печати.");
  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userAsk },
  ];

  const raw = await callChatCompletion(sel, messages, {
    signal,
    temperature: 0.15,
    maxTokens: 8192,
    thinking: false,
  });
  log("[recommend] raw LLM answer:", raw.slice(0, 1500));

  let parsed;
  try {
    parsed = parseLlmJson(raw);
  } catch (e) {
    return { reply: raw, card: null };
  }

  // 2) Валидация предложенного патча через нативный get_config_options (если доступен).
  let validation = null;
  const rawChanges = Array.isArray(parsed?.changes) ? parsed.changes : [];
  if ((uid || isGlobalScope) && rawChanges.length) {
    const proposed_patch = {};
    for (const ch of rawChanges) {
      if (!ch || typeof ch !== "object") continue;
      const key = String(ch.key || ch.param_key || ch.parameter || ch.name || "").trim();
      if (!key) continue;
      let toRaw = ch.to ?? ch.new_value ?? ch.value ?? "";
      toRaw = displayToRaw(key, toRaw);
      if (typeof toRaw === "boolean") toRaw = toRaw ? "1" : "0";
      if (toRaw !== undefined && toRaw !== null && String(toRaw).trim() !== "") proposed_patch[key] = String(toRaw);
    }
    if (Object.keys(proposed_patch).length) {
      const args = isGlobalScope
        ? { proposed_patch, scope: "global", plate_index: plateIndex }
        : { proposed_patch, scope: "object", object_uid: uid, plate_index: plateIndex };
      if (!isGlobalScope && instanceIndex !== undefined) args.instance_index = instanceIndex;
      const parseValidation = (res) => {
        const r = res && res.result && typeof res.result === "object" ? res.result : res;
        const app = (r && r.applicability) || (res && res.applicability) || null;
        return app && app.version === 1 ? app : null;
      };
      try {
        const res = await nativeBridgeCall("get_config_options", args, { timeoutMs: 8000 });
        const app = parseValidation(res);
        if (app) {
          validation = app;
          log(
            `[recommend] page-RPC get_config_options: valid=${(app.valid_keys || []).length}, blocked=${(app.blocked_keys || []).length}, invalid=${(app.invalid_keys || []).length}`
          );
        } else {
          log("[recommend] page-RPC get_config_options unexpected result:", JSON.stringify(res).slice(0, 500));
        }
      } catch (e) {
        log("[recommend] page-RPC get_config_options failed:", String(e.message || e));
      }
      if (!validation) {
        try {
          const res = await nativeToolCallRetry("get_config_options", args, { preferClientId, timeoutMs: 5000 });
          const app = parseValidation(res);
          if (app) {
            validation = app;
            log(
              `[recommend] native MQTT get_config_options: valid=${(app.valid_keys || []).length}, blocked=${(app.blocked_keys || []).length}, invalid=${(app.invalid_keys || []).length}`
            );
          } else {
            log("[recommend] native MQTT get_config_options unexpected result:", JSON.stringify(res).slice(0, 500));
          }
        } catch (e) {
          log("[recommend] native MQTT get_config_options failed:", String(e.message || e));
        }
      }
    }
  }

  const card = buildRecommendationCard(parsed, {
    data,
    state,
    context,
    targetObject,
    locale,
    globalConfig,
    objectOverrides,
    effective,
    validation,
    uid,
    hasNativeSnapshot: !!edited,
  });
  const reply = card.summary || (ru ? "Анализ завершён." : "Analysis complete.");
  return { reply, card };
}

// ---------------------------------------------------------------- MQTT broker + native tool client
const mqttClients = new Map(); // clientId -> { socket, topics:Set, lastSeen }
let mqttLastNativeClientId = null;
const mqttPendingTools = new Map(); // request_id -> { resolve, reject, timer, tool }

function mqttEncodeRemaining(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

let mqttNextPacketId = 1;
function mqttBuildPublish(topic, payloadBuf, qos = 1) {
  const t = Buffer.from(String(topic), "utf8");
  const parts = [Buffer.from([(t.length >> 8) & 0xff, t.length & 0xff]), t];
  let header = 0x30;
  if (qos === 1) {
    header = 0x32;
    const pid = mqttNextPacketId++ & 0xffff || 1;
    parts.push(Buffer.from([(pid >> 8) & 0xff, pid & 0xff]));
  }
  parts.push(payloadBuf);
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([header]), mqttEncodeRemaining(body.length), body]);
}

function mqttParseConnectClientId(packet) {
  try {
    let p = 0;
    const protoLen = packet.readUInt16BE(p);
    p += 2 + protoLen;
    p += 1; // level
    p += 1; // flags
    p += 2; // keepalive
    if (p + 2 > packet.length) return "";
    const idLen = packet.readUInt16BE(p);
    p += 2;
    return packet.subarray(p, p + idLen).toString("utf8");
  } catch (e) {
    return "";
  }
}

function mqttParseSubscribeTopics(packet) {
  const topics = [];
  try {
    let p = 2; // packet id
    while (p + 2 <= packet.length) {
      const l = packet.readUInt16BE(p);
      p += 2;
      if (p + l + 1 > packet.length) break;
      topics.push(packet.subarray(p, p + l).toString("utf8"));
      p += l + 1;
    }
  } catch (e) {}
  return topics;
}

function mqttParsePublish(packet, flags) {
  const qos = (flags >> 1) & 0x03;
  try {
    const tlen = packet.readUInt16BE(0);
    const topic = packet.subarray(2, 2 + tlen).toString("utf8");
    let p = 2 + tlen;
    let pid = 0;
    if (qos > 0) {
      pid = packet.readUInt16BE(p);
      p += 2;
    }
    const payload = packet.subarray(p);
    return { topic, qos, pid, payload };
  } catch (e) {
    return null;
  }
}

function mqttHandleNativePublish(info) {
  const { topic, payload } = info;
  if (!topic) return;
  if (!topic.endsWith("/tool/result")) {
    if (topic.endsWith("/tool/ack")) {
      try {
        const obj = JSON.parse(payload.toString("utf8"));
        log(`[mqtt] native ack request_id=${obj.request_id}`);
      } catch (e) {}
    }
    return;
  }
  let obj = null;
  try {
    obj = JSON.parse(payload.toString("utf8"));
  } catch (e) {
    log("[mqtt] bad tool/result JSON");
    return;
  }
  logJson("tool-results", obj);
  const id = String(obj && obj.request_id ? obj.request_id : "");
  const pending = mqttPendingTools.get(id);
  if (!pending) return;
  clearTimeout(pending.timer);
  mqttPendingTools.delete(id);
  pending.resolve(obj);
}

function startMqttBroker(port, host) {
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    let clientId = "";
    socket._topics = new Set();
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) break;
        const type = buf[0] >> 4;
        const flags = buf[0] & 0x0f;
        let mult = 1;
        let rem = 0;
        let pos = 1;
        let ok = false;
        while (pos < buf.length && pos <= 4) {
          const b = buf[pos++];
          rem += (b & 0x7f) * mult;
          if ((b & 0x80) === 0) {
            ok = true;
            break;
          }
          mult *= 128;
        }
        if (!ok || buf.length < pos + rem) break;
        const packet = buf.subarray(pos, pos + rem);
        buf = buf.subarray(pos + rem);
        try {
          if (type === 1) {
            clientId = mqttParseConnectClientId(packet) || "client-" + crypto.randomBytes(4).toString("hex");
            socket._clientId = clientId;
            mqttClients.set(clientId, { socket, topics: socket._topics, lastSeen: Date.now() });
            socket.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
            log(`[mqtt] CONNECT client_id=${clientId}`);
          } else if (type === 3) {
            const info = mqttParsePublish(packet, flags);
            if (info) {
              if (info.qos === 1) {
                socket.write(Buffer.from([0x40, 0x02, (info.pid >> 8) & 0xff, info.pid & 0xff]));
              } else if (info.qos === 2) {
                socket.write(Buffer.from([0x50, 0x02, (info.pid >> 8) & 0xff, info.pid & 0xff]));
              }
              mqttHandleNativePublish(info);
            }
          } else if (type === 6) {
            if (packet.length >= 2) {
              const pid = packet.readUInt16BE(0);
              socket.write(Buffer.from([0x70, 0x02, (pid >> 8) & 0xff, pid & 0xff]));
            }
          } else if (type === 8) {
            if (packet.length >= 2) {
              const pid = packet.readUInt16BE(0);
              const topics = mqttParseSubscribeTopics(packet);
              for (const t of topics) socket._topics.add(t);
              if (topics.some((t) => t.endsWith("/tool/request"))) {
                mqttLastNativeClientId = clientId;
              }
              const out = Buffer.alloc(4 + topics.length);
              out[0] = 0x90;
              out[1] = 2 + topics.length;
              out.writeUInt16BE(pid, 2);
              for (let i = 0; i < topics.length; i++) out[4 + i] = 0x00;
              socket.write(out);
              log(`[mqtt] SUBSCRIBE client_id=${clientId} topics=${topics.join(",")}`);
            }
          } else if (type === 10) {
            if (packet.length >= 2) {
              const pid = packet.readUInt16BE(0);
              socket.write(Buffer.from([0xb0, 0x02, (pid >> 8) & 0xff, pid & 0xff]));
            }
          } else if (type === 12) {
            socket.write(Buffer.from([0xd0, 0x00]));
          } else if (type === 14) {
            socket.end();
          }
        } catch (e) {
          log("[mqtt] packet parse error:", String(e.message || e));
        }
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (socket._clientId) {
        const c = mqttClients.get(socket._clientId);
        if (c && c.socket === socket) mqttClients.delete(socket._clientId);
        if (mqttLastNativeClientId === socket._clientId) {
          mqttLastNativeClientId = null;
          for (const [id, c2] of mqttClients) {
            if ([...c2.topics].some((t) => t.endsWith("/tool/request"))) mqttLastNativeClientId = id;
          }
        }
      }
    });
  });
  server.on("error", (e) => log("[mqtt] server error:", String(e.message || e)));
  server.listen(port, host, () => log(`[mqtt] broker on ${host}:${port}`));
  return server;
}

function findNativeToolClient(preferClientId) {
  const candidates = [];
  for (const [id, c] of mqttClients) {
    const reqTopic = [...c.topics].find((t) => t.endsWith("/tool/request"));
    if (reqTopic) candidates.push({ id, socket: c.socket, requestTopic: reqTopic, lastSeen: c.lastSeen });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.lastSeen - a.lastSeen);
  if (preferClientId) {
    const exact = candidates.find((c) => c.id === preferClientId);
    if (exact) return exact;
  }
  return candidates[0];
}

function nativeToolCall(tool, args = {}, { preferClientId = "", timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const client = findNativeToolClient(preferClientId);
    if (!client) {
      reject(new Error("Нативное приложение не подключено к локальному MQTT-брокеру"));
      return;
    }
    const requestId = "r_" + crypto.randomBytes(8).toString("hex");
    const payload = JSON.stringify({ request_id: requestId, tool, args: args || {} });
    const timer = setTimeout(() => {
      mqttPendingTools.delete(requestId);
      reject(new Error(`Инструмент ${tool} не ответил за ${timeoutMs} мс`));
    }, timeoutMs);
    mqttPendingTools.set(requestId, { tool, timer, resolve, reject });
    try {
      client.socket.write(mqttBuildPublish(client.requestTopic, Buffer.from(payload, "utf8")));
      log(`[mqtt] -> native tool=${tool} request_id=${requestId} args=${JSON.stringify(args).slice(0, 300)}`);
    } catch (e) {
      clearTimeout(timer);
      mqttPendingTools.delete(requestId);
      reject(e);
    }
  });
}

async function nativeToolCallRetry(tool, args, opts = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await nativeToolCall(tool, args, opts);
      if (res && res.ok === false) {
        const err = res.error || {};
        const details = err.details || {};
        const msg = details.message || err.message || err.code || `tool ${tool} failed`;
        const e = new Error(String(msg));
        e.data = res;
        throw e;
      }
      return res && res.result !== undefined ? res.result : res;
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------- page RPC bridge (native commands via AI page)
const rpcClients = new Set();
const rpcPending = new Map();

function rpcBroadcast(command, data) {
  const payload = JSON.stringify({ command, data });
  let sent = 0;
  for (const res of rpcClients) {
    try {
      res.write(`event: command\ndata: ${payload}\n\n`);
      sent++;
    } catch (e) {}
  }
  return sent;
}

function nativeBridgeCall(command, data = {}, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!rpcClients.size) {
      reject(new Error("Страница ИИ-панели не подключена к локальному мосту (RPC)"));
      return;
    }
    const id = "lbrpc-" + crypto.randomBytes(6).toString("hex");
    const timer = setTimeout(() => {
      rpcPending.delete(id);
      reject(new Error(`Нативная команда ${command} не ответила за ${timeoutMs} мс`));
    }, timeoutMs);
    rpcPending.set(id, { resolve, reject, timer, command });
    const sent = rpcBroadcast(command, { id, args: data || {} });
    if (!sent) {
      clearTimeout(timer);
      rpcPending.delete(id);
      reject(new Error("Нет активной страницы ИИ-панели"));
      return;
    }
    log(`[rpc] -> native command=${command} id=${id} args=${JSON.stringify(data || {}).slice(0, 200)}`);
  });
}

function handleRpcEvents(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "Access-Control-Allow-Origin": "*",
  });
  res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
  rpcClients.add(res);
  log(`[rpc] page connected (clients=${rpcClients.size})`);
  const hb = setInterval(() => {
    try {
      res.write(`: ping\n\n`);
    } catch (e) {}
  }, 15000);
  req.on("close", () => {
    clearInterval(hb);
    rpcClients.delete(res);
    log(`[rpc] page disconnected (clients=${rpcClients.size})`);
  });
}

async function handleRpcResult(req, res) {
  const body = await readJson(req);
  const id = String(body.id || "");
  const pending = rpcPending.get(id);
  if (pending) {
    clearTimeout(pending.timer);
    rpcPending.delete(id);
    if (body.ok === false) pending.reject(new Error(String(body.error || "native command failed")));
    else pending.resolve(body.data || {});
  }
  sendJson(res, 200, { ok: true });
}

// ---------------------------------------------------------------- API router
const sessions = new Map();

function buildMqtt(clientId) {
  const cid = String(clientId || "c3dslicer-local").trim() || "c3dslicer-local";
  const expires = Math.floor(Date.now() / 1000) + 3600;
  return {
    host: CONFIG.bindHost || "127.0.0.1",
    port: Number(CONFIG.mqttPort) || 1883,
    username: "local",
    password: "local",
    client_id: cid,
    tenant_id: "default",
    topic_prefix: "sagent",
    request_topic: `sagent/default/${cid}/tool/request`,
    ack_topic: `sagent/default/${cid}/tool/ack`,
    progress_topic: `sagent/default/${cid}/tool/progress`,
    result_topic: `sagent/default/${cid}/tool/result`,
    auth_type: "signed",
    expires_at: expires,
    workflow_http_auth_token: "local-bridge-token",
  };
}

function pointsConfigResponse() {
  const models = allConfiguredModels().map((m) => ({
    model: m.key,
    name: m.display,
    billingName: m.display,
    quotaTypes: [2],
    execution: { recommendation: true, harness: true },
  }));
  return {
    enabled: true,
    simulation: false,
    scene: "SingleObjectParameterRecommendation",
    rechargeUrl: "",
    models,
  };
}

async function handleApi(req, res, url, isHttps) {
  const p = url.pathname;
  const method = req.method || "GET";

  if (method === "OPTIONS") {
    sendJson(res, 200, { ok: true });
    return true;
  }

  // ---- settings API (both HTTPS 443 and HTTP settings port)
  if (p === "/api/settings/config" && method === "GET") {
    sendJson(res, 200, CONFIG);
    return true;
  }
  if (p === "/api/settings/config" && method === "POST") {
    const body = await readJson(req);
    CONFIG = saveConfig({ ...CONFIG, ...body });
    log("[settings] config saved; providers:", CONFIG.providers.map((x) => `${x.id}(${x.models.length})`).join(", "));
    sendJson(res, 200, CONFIG);
    return true;
  }
  if (p === "/api/settings/models" && method === "POST") {
    const body = await readJson(req);
    try {
      const known = CONFIG.providers.find((x) => x.id === body.providerId) || null;
      const apiKey = String(body.apiKey || "").trim() || resolveProviderApiKey(known || { id: body.providerId, apiKeyEnv: body.apiKeyEnv });
      const models = await listProviderModels({ baseUrl: body.baseUrl || (known && known.baseUrl), apiKey });
      sendJson(res, 200, { ok: true, models });
    } catch (e) {
      sendJson(res, 200, { ok: false, error: String(e.message || e) });
    }
    return true;
  }
  if (p === "/api/settings/test" && method === "POST") {
    const body = await readJson(req);
    try {
      let provider = CONFIG.providers.find((x) => x.id === body.providerId);
      if (body.baseUrl) {
        provider = {
          ...(provider || {}),
          id: body.providerId || "test",
          name: body.name || "test",
          baseUrl: body.baseUrl,
          apiKey: body.apiKey || (provider && provider.apiKey) || "",
          apiKeyEnv: (provider && provider.apiKeyEnv) || body.apiKeyEnv || "",
          models: body.model ? [body.model] : (provider && provider.models) || [],
          enabled: true,
        };
      }
      if (!provider) throw new Error("Провайдер не найден");
      const model = body.model || (provider.models && provider.models[0]);
      if (!model) throw new Error("Не выбрана модель");
      const text = await callChatCompletion(
        { provider, model, key: modelKey(provider.id, model), display: model },
        [
          { role: "system", content: "Отвечай очень кратко." },
          { role: "user", content: "Ответь одним словом: работает?" },
        ],
        { maxTokens: 512, temperature: 0, thinking: false }
      );
      sendJson(res, 200, { ok: true, reply: text });
    } catch (e) {
      sendJson(res, 200, { ok: false, error: String(e.message || e) });
    }
    return true;
  }
  if (p === "/api/local/log") {
    try {
      const data = method === "POST" ? await readJson(req) : Object.fromEntries(url.searchParams.entries());
      log("[client]", JSON.stringify(data).slice(0, 600));
    } catch (e) {}
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (p === "/api/local/info" && method === "GET") {
    sendJson(res, 200, {
      ok: true,
      providers: CONFIG.providers.map((x) => ({ id: x.id, name: x.name, enabled: x.enabled, models: x.models })),
      models: allConfiguredModels().map((m) => ({ key: m.key, display: m.display })),
    });
    return true;
  }

  // ---- AI page API (same-origin under https://cxagent.crealitycloud.com)
  if (p === "/api/local/rpc-events" && method === "GET") {
    handleRpcEvents(req, res);
    return true;
  }
  if (p === "/api/local/rpc-result" && method === "POST") {
    await handleRpcResult(req, res);
    return true;
  }
  if (p === "/api/local/rpc-call" && method === "POST") {
    const b = await readJson(req);
    try {
      const data = await nativeBridgeCall(String(b.command || ""), b.data || {}, { timeoutMs: Number(b.timeoutMs) || 8000 });
      sendJson(res, 200, { ok: true, data });
    } catch (e) {
      sendJson(res, 200, { ok: false, error: String(e.message || e) });
    }
    return true;
  }
  if (p === "/api/local/upload" && method === "POST") {
    try {
      const buf = await readBody(req, 300 * 1024 * 1024);
      const body = JSON.parse(buf.toString("utf8") || "{}");
      const dataBase64 = String(body.dataBase64 || "");
      if (!dataBase64) {
        sendJson(res, 400, { ok: false, error: "Пустые данные файла" });
        return true;
      }
      const kind = guessKindFromMime(body.mime, body.name);
      if (!kind) {
        sendJson(res, 400, { ok: false, error: "Поддерживаются только изображения и видео" });
        return true;
      }
      const mime = guessMime(body.mime, body.name);
      const ext = guessExt(mime, body.name);
      const id = crypto.randomBytes(8).toString("hex");
      const filePath = path.join(UPLOAD_DIR, id + ext);
      const data = Buffer.from(dataBase64, "base64");
      fs.writeFileSync(filePath, data);
      const name = String(body.name || id + ext).slice(0, 200);
      uploads.set(id, { id, path: filePath, name, mime, kind, size: data.length });
      log(`[media] uploaded ${kind} ${name} (${data.length} bytes) id=${id}`);
      sendJson(res, 200, { ok: true, id, kind, name, mime, size: data.length });
    } catch (e) {
      log("[media] upload error:", String(e && e.message || e));
      sendJson(res, 400, { ok: false, error: String(e && e.message || e) });
    }
    return true;
  }
  if (p === "/api/local/tool" && method === "POST") {
    const b = await readJson(req);
    try {
      const res = await nativeToolCallRetry(String(b.tool || ""), b.args || {}, { timeoutMs: Number(b.timeoutMs) || 8000 });
      sendJson(res, 200, { ok: true, result: res });
    } catch (e) {
      sendJson(res, 200, { ok: false, error: String(e.message || e), data: e.data || null });
    }
    return true;
  }
  if (p === "/api/ops/version" && method === "GET") {
    sendJson(res, 200, {
      build_id: "local-bridge-1",
      build_number: "local",
      component: "aichatpage-frontend",
      build_timestamp: new Date().toISOString(),
    });
    return true;
  }
  if (p === "/api/ai-usage-notice/config" && method === "GET") {
    sendJson(res, 200, {
      enabled: false,
      config: { enabled: false, notice_key: "ai_usage_notice", version: "2026-06-16-v2", sections: [] },
    });
    return true;
  }
  if (p === "/api/ai-usage-notice/status" && method === "GET") {
    sendJson(res, 200, { accepted: true, has_accepted: true });
    return true;
  }
  if (p === "/api/ai-usage-notice/accept" && method === "POST") {
    sendJson(res, 200, { ok: true, accepted: true });
    return true;
  }
  if (p === "/api/points/config" && method === "GET") {
    sendJson(res, 200, pointsConfigResponse());
    return true;
  }
  if (p === "/api/points/balance" && method === "POST") {
    await readJson(req);
    sendJson(res, 200, {
      user_id: "local-user",
      unit: 2,
      userPoints: 0,
      quotaType: 2,
      freeTrialRemaining: 999999,
      freeTrialUnit: 1,
      freeTrialAmount: 999999,
      balanceAfter: { unit: 2, userPoints: 0 },
    });
    return true;
  }
  if (p === "/api/session/init" && method === "POST") {
    const body = await readJson(req);
    const clientId = String(body.client_id || "c3dslicer-local");
    const sessionId = "sess_local_" + crypto.randomBytes(6).toString("hex");
    const mqtt = buildMqtt(clientId);
    sessions.set(sessionId, { clientId, userId: String(body.user_id || "local-user"), mqtt });
    sendJson(res, 200, {
      session_id: sessionId,
      user_id: String(body.user_id || "local-user"),
      created: true,
      ai_interaction_mode: "tool",
      tool_mode_version: 1,
      conversation_history_version: 1,
      mqtt,
    });
    return true;
  }
  if (p === "/api/session/mqtt/refresh" && method === "POST") {
    const body = await readJson(req);
    const s = sessions.get(String(body.session_id || ""));
    const clientId = String(body.client_id || (s && s.clientId) || "c3dslicer-local");
    sendJson(res, 200, { session_id: body.session_id || "", mqtt: buildMqtt(clientId) });
    return true;
  }
  if (p === "/api/chat/stream" && method === "POST") {
    const body = await readJson(req);
    await handleChatStream(req, res, body);
    return true;
  }
  // ---- stubs used by other workflows
  if (p.startsWith("/api/workflow/project/")) {
    const sub = p.slice("/api/workflow/project/".length);
    if (sub === "state" && method === "GET") {
      sendJson(res, 200, {});
      return true;
    }
    if (sub === "start" && method === "POST") {
      await readJson(req);
      sendJson(res, 200, { workflow_id: "wf_local_" + Date.now(), stage: "idle" });
      return true;
    }
    if (sub === "event" && method === "POST") {
      await readJson(req);
      sendJson(res, 200, { stage: "idle" });
      return true;
    }
    if (sub === "action" && method === "POST") {
      const b = await readJson(req);
      sendJson(res, 200, { success: true, ok: true, command: b.command || "", task_id: b.task_id || "" });
      return true;
    }
    if (sub === "device-status" && method === "POST") {
      await readJson(req);
      sendJson(res, 200, {});
      return true;
    }
    if (sub.startsWith("hotbed")) {
      await readBody(req).catch(() => {});
      sendJson(res, 200, { success: true, image_url: "" });
      return true;
    }
    await readBody(req).catch(() => {});
    sendJson(res, 200, { success: true });
    return true;
  }
  if (p.startsWith("/api/tasks/") && p.endsWith("/confirm")) {
    await readJson(req);
    sendJson(res, 200, { success: true, ok: true, confirmed: true });
    return true;
  }
  if (p === "/api/recommendation-images/upload" || p === "/api/workflow/project/hotbed-captures/upload") {
    await readBody(req).catch(() => {});
    sendJson(res, 200, { image_url: "", imageUrl: "", success: true });
    return true;
  }
  if (p === "/api/feedback" || p === "/api/v1/agent/feedback") {
    await readJson(req).catch(() => {});
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (p === "/api/billing/me" && method === "GET") {
    sendJson(res, 200, { user_id: "local-user", remaining_tokens: 0, balance: 0 });
    return true;
  }
  if (p === "/health") {
    sendJson(res, 200, { ok: true, app: "creality-ai-bridge", models: allConfiguredModels().length });
    return true;
  }

  return false;
}


function buildPointsSettledEvent(runId, modelName) {
  const now = Math.floor(Date.now() / 1000);
  const quote = {
    costPoints: 0,
    actualCostPoints: 0,
    unit: 2,
    chargeTiming: 1,
    settlementMode: 1,
    quotaType: 2,
    status: 1,
    freeTrialUnit: 1,
    freeTrialAmount: 1,
    actualFreeTrialAmount: 1,
    freeTrialRemaining: 999999,
    quotaCoveragePoints: 0,
  };
  return {
    runId: String(runId || ""),
    operationId: "op_" + String(runId || Date.now()),
    stage: "settled",
    businessStatus: "succeeded",
    settlementReason: "",
    modelName: modelName || "",
    simulation: false,
    usageSource: "provider",
    usageComplete: true,
    scene: "SingleObjectParameterRecommendation",
    createdAt: now,
    updatedAt: now,
    message: "",
    quote,
    transaction: {
      status: 1,
      unit: 2,
      quotaType: 2,
      freeTrialUnit: 1,
      freeTrialAmount: 1,
      actualFreeTrialAmount: 1,
      costPoints: 0,
      actualCostPoints: 0,
    },
    steps: [{ stage: "understanding", at: now, durationMs: 1 }],
  };
}

// ---------------------------------------------------------------- native tool agent (автоуправление)
const AGENT_SAFE_TOOLS = new Set([
  "apply_config",
  "clone_model",
  "move_object",
  "rotate_object",
  "scale_object",
  "select_objects",
  "delete_model",
  "set_object_color",
  "auto_map_filaments",
  "get_slicer_state",
  "get_scene_warnings",
  "get_edited_config",
  "get_config_options",
  "set_object_position",
  "set_object_rotation",
  "clone_object",
  "apply_print_config",
]);

function normAngleDelta(target, current) {
  const t = Number(target);
  const c = Number(current);
  if (!Number.isFinite(t) || !Number.isFinite(c)) return 0;
  let d = ((t - c + 540) % 360) - 180;
  return Math.round(d * 1000) / 1000;
}

function agentFindObject(state, args) {
  const objs = Array.isArray(state && state.objects) ? state.objects.slice() : [];
  objs.sort((a, b) => Number(a.object_index ?? 0) - Number(b.object_index ?? 0));
  if (args.object_index !== undefined && args.object_index !== null && args.object_index !== "") {
    const idx = Number(args.object_index);
    return objs.find((o) => Number(o.object_index) === idx) || null;
  }
  if (args.object_uid !== undefined && args.object_uid !== null && args.object_uid !== "") {
    return objs.find((o) => String(o.object_uid) === String(args.object_uid)) || null;
  }
  if (args.object_name) {
    const same = objs.filter((o) => String(o.name || "") === String(args.object_name));
    if (same.length === 1) return same[0];
  }
  return null;
}

async function agentGetState(timeoutMs = 6000) {
  try {
    const st = await nativeBridgeCall("get_slicer_state", {}, { timeoutMs });
    return st && st.state ? st.state : st;
  } catch (e) {
    return null;
  }
}

async function agentGetGlobalConfig(keys, timeoutMs = 6000) {
  try {
    const res = await nativeBridgeCall("get_edited_config", { scope: "global", keys, plate_index: 0 }, { timeoutMs });
    return (res && res.config) || {};
  } catch (e) {
    return null;
  }
}

async function agentValidatePatch(patch, scope = "global", timeoutMs = 6000) {
  try {
    const res = await nativeBridgeCall("get_config_options", { proposed_patch: patch, scope, plate_index: 0 }, { timeoutMs });
    const r = res && res.result && typeof res.result === "object" ? res.result : res;
    const app = (r && r.applicability) || (res && res.applicability) || null;
    return app && app.version === 1 ? app : null;
  } catch (e) {
    return null;
  }
}

async function executeAgentAction(action) {
  const tool = String((action && action.tool) || "").trim();
  const args = action && action.args && typeof action.args === "object" ? { ...action.args } : {};
  if (!tool) return { ok: false, tool, error: "не указан инструмент" };
  if (!AGENT_SAFE_TOOLS.has(tool)) return { ok: false, tool, error: `инструмент ${tool} не разрешён для автозапуска` };
  try {
    if (tool === "set_object_position") {
      const state = await agentGetState();
      if (!state) return { ok: false, tool, error: "нет состояния слайсера" };
      const obj = agentFindObject(state, args);
      if (!obj) return { ok: false, tool, error: "объект не найден (нужен object_index при одинаковых именах)" };
      const pos = obj.position || [0, 0, 0];
      const dx = Number(args.x) - Number(pos[0]);
      const dy = Number(args.y) - Number(pos[1]);
      const dz = args.z !== undefined ? Number(args.z) - Number(pos[2]) : 0;
      if (![dx, dy, dz].every(Number.isFinite)) return { ok: false, tool, error: "некорректные координаты" };
      const res = await nativeBridgeCall(
        "move_object",
        { object_index: Number(obj.object_index), dx, dy, dz },
        { timeoutMs: 10000 }
      );
      return {
        ok: !(res && res.success === false),
        tool,
        summary: `${obj.name || "объект"} #${obj.object_index} → (${args.x}, ${args.y}${args.z !== undefined ? ", " + args.z : ""})`,
        data: res,
      };
    }
    if (tool === "set_object_rotation") {
      const state = await agentGetState();
      if (!state) return { ok: false, tool, error: "нет состояния слайсера" };
      const obj = agentFindObject(state, args);
      if (!obj) return { ok: false, tool, error: "объект не найден (нужен object_index)" };
      const cur = obj.rotation_deg || [0, 0, 0];
      const tx = args.rx !== undefined ? args.rx : args.rx_deg;
      const ty = args.ry !== undefined ? args.ry : args.ry_deg;
      const tz = args.rz !== undefined ? args.rz : args.rz_deg;
      const drx = tx !== undefined ? normAngleDelta(tx, cur[0]) : 0;
      const dry = ty !== undefined ? normAngleDelta(ty, cur[1]) : 0;
      const drz = tz !== undefined ? normAngleDelta(tz, cur[2]) : 0;
      const res = await nativeBridgeCall(
        "rotate_object",
        { object_index: Number(obj.object_index), rx_deg: drx, ry_deg: dry, rz_deg: drz },
        { timeoutMs: 10000 }
      );
      return {
        ok: !(res && res.success === false),
        tool,
        summary: `${obj.name || "объект"} #${obj.object_index}: поворот → (${tx ?? cur[0]}, ${ty ?? cur[1]}, ${tz ?? cur[2]})`,
        data: res,
      };
    }
    if (tool === "clone_object" || tool === "clone_model") {
      const state = await agentGetState();
      if (!state) return { ok: false, tool, error: "нет состояния слайсера" };
      const obj = agentFindObject(state, args);
      if (!obj) return { ok: false, tool, error: "объект не найден (нужен object_index)" };
      const positions = Array.isArray(args.positions)
        ? args.positions
        : args.x !== undefined && args.y !== undefined
          ? [[args.x, args.y]]
          : [];
      const count = positions.length ? positions.length : Math.max(1, Math.min(8, Number(args.count || 1)));
      const known = new Set((state.objects || []).map((o) => Number(o.object_index)));
      const results = [];
      const placed = [];
      for (let i = 0; i < count; i++) {
        const res = await nativeBridgeCall("clone_model", { object_index: Number(obj.object_index) }, { timeoutMs: 10000 });
        results.push(res);
        if (res && res.success === false) break;
        if (positions[i]) {
          const fresh = await agentGetState();
          const candidates = (fresh && fresh.objects ? fresh.objects : []).filter((o) => !known.has(Number(o.object_index)));
          candidates.sort((a, b) => Number(b.object_index) - Number(a.object_index));
          const nw = candidates[0];
          if (nw) {
            known.add(Number(nw.object_index));
            const pos = nw.position || [0, 0, 0];
            const dx = Number(positions[i][0]) - Number(pos[0]);
            const dy = Number(positions[i][1]) - Number(pos[1]);
            if (Number.isFinite(dx) && Number.isFinite(dy)) {
              await nativeBridgeCall("move_object", { object_index: Number(nw.object_index), dx, dy, dz: 0 }, { timeoutMs: 10000 });
              placed.push(`#${nw.object_index} → (${positions[i][0]}, ${positions[i][1]})`);
            }
          }
        }
      }
      const okAll = results.length > 0 && results.every((r) => !(r && r.success === false));
      return {
        ok: okAll,
        tool,
        summary: `продублировано ${results.length} раз: ${obj.name || "объект"} #${obj.object_index}${placed.length ? "; размещено: " + placed.join(", ") : ""}`,
        data: results[results.length - 1],
      };
    }
    if (tool === "apply_print_config" || tool === "apply_config") {
      let params = {};
      if (args.params && typeof args.params === "object") {
        params = { ...args.params };
      } else {
        for (const [k, v] of Object.entries(args)) {
          if (["scope", "params", "object_uid", "plate_index", "request_id", "expected_values", "expected_overrides"].includes(k)) continue;
          params[k] = v;
        }
      }
      const keys = Object.keys(params);
      if (!keys.length) return { ok: false, tool, error: "нет параметров для применения" };
      const scope = args.scope === "object" ? "object" : "global";
      const patch = {};
      for (const k of keys) patch[k] = String(params[k]);
      const app = await agentValidatePatch(patch, scope);
      let validKeys = keys;
      let skipped = [];
      if (app) {
        validKeys = (app.valid_keys || []).filter((k) => k in patch);
        skipped = [...(app.blocked_keys || []), ...(app.invalid_keys || [])].map((x) => `${x.key}: ${x.reason || "недоступен"}`);
        if (!validKeys.length) {
          return { ok: false, tool, error: "все параметры отклонены слайсером: " + skipped.join("; "), data: app };
        }
      }
      const payload = { scope };
      if (args.object_uid) payload.object_uid = args.object_uid;
      for (const k of validKeys) payload[k] = patch[k];
      const res = await nativeBridgeCall("apply_config", payload, { timeoutMs: 12000 });
      const ok = !(res && res.success === false);
      const changed = Array.isArray(res && res.changes) ? res.changes : [];
      return {
        ok,
        tool,
        summary: ok
          ? `применено параметров: ${changed.length}${skipped.length ? "; пропущено — " + skipped.join("; ") : ""}`
          : `ошибка применения: ${(res && res.message) || ""}`,
        data: res,
      };
    }
    const res = await nativeBridgeCall(tool, args, { timeoutMs: 10000 });
    const ok = !(res && (res.success === false || res.ok === false));
    return { ok, tool, summary: `${tool}${ok ? " — выполнено" : " — ошибка"}`, data: res };
  } catch (e) {
    return { ok: false, tool, error: String((e && e.message) || e) };
  }
}

function buildAgentSystemPrompt(state, config, locale, mediaNotes) {
  const objs = (Array.isArray(state && state.objects) ? state.objects : [])
    .slice()
    .sort((a, b) => Number(a.object_index ?? 0) - Number(b.object_index ?? 0));
  const objList = objs.map((o) => ({
    object_index: o.object_index,
    object_uid: o.object_uid,
    name: o.name,
    position: o.position,
    rotation_deg: o.rotation_deg,
    dimensions: o.dimensions,
  }));
  const stateSummary = {
    plate_size: state && state.plate_size,
    current_plate_index: state && state.current_plate_index,
    printer_model: state && state.printer_model,
    filament_type: state && state.current_filament_type,
    objects: objList,
    warnings: (state && Array.isArray(state.warnings) ? state.warnings : [])
      .slice(0, 6)
      .map((w) => String((w && (w.message || w.text)) || w)),
  };
  return [
    "Ты — ИИ-ассистент, встроенный в слайсер Creality Print 8.0, и ты УМЕЕШЬ управлять проектом через инструменты.",
    "ВАЖНО: ты сам выполняешь действия через инструменты — НИКОГДА не пиши «я не могу применить», «нажми кнопку сам» и не давай пользователю ручные инструкции, если действие можно выполнить инструментом.",
    "Отвечай СТРОГО одним JSON-объектом без Markdown:",
    '{"reply":"краткий текст для пользователя на языке запроса","actions":[{"tool":"имя","args":{...}}]}',
    "Если действий не требуется — верни actions: [].",
    "",
    "Инструменты (args — JSON-объект):",
    '- set_object_position {"object_index": N, "x": мм, "y": мм, "z": мм?} — поставить объект центром в абсолютные координаты стола (X,Y).',
    '- set_object_rotation {"object_index": N, "rx": град, "ry": град, "rz": град} — абсолютные углы поворота (0,0,0 — сбросить).',
    '- clone_object {"object_index": N, "count": K, "positions": [[x,y],...]} — продублировать объект K раз; можно сразу задать абсолютные позиции для каждой копии (или одну пару "x","y").',
    '- delete_model {"object_index": N} — удалить объект.',
    '- apply_print_config {"params": {"ключ": "значение", ...}} — установить глобальные параметры печати (реальные ключи OrcaSlicer; значения строками: "1"/"0" для bool, проценты как "20%").',
    '- move_object {"object_index": N, "dx":..., "dy":..., "dz":...} — сдвиг относительно текущего положения.',
    '- rotate_object {"object_index": N, "rx_deg":..., "ry_deg":..., "rz_deg":...} — относительный поворот.',
    "- scale_object, select_objects, get_scene_warnings, get_edited_config, get_config_options — прочие нативные инструменты.",
    "Не запускай печать и нарезку без явной просьбы. Не выдумывай несуществующие ключи параметров.",
    ...(Array.isArray(mediaNotes) && mediaNotes.length
      ? [
          "",
          "Пользователь приложил медиафайлы: " + mediaNotes.join(", ") + ".",
          "Проанализируй изображение/видео: определи дефект печати или ситуацию (например: слоновья нога, нити/stringing, коробление, плохая адгезия, нависания, плохие мосты, перелив/недолив, швы, сдвиги слоёв и т.п.).",
          "Найди причину, подбери параметры печати из текущего конфига и СРАЗУ примени их через apply_print_config (можно несколько параметров одним действием). Если параметр уже оптимален — не меняй его. В reply кратко объясни дефект, что изменено и почему.",
        ]
      : []),
    "",
    "Типовые дефекты и параметры (используй только реальные ключи из текущего конфига):",
    "- Слоновья нога (нижние слои расширены): elefant_foot_compensation (увеличь, напр. 0.25–0.4), elefant_foot_compensation_layers (2), initial_layer_line_width (0.42–0.45), nozzle_temperature_initial_layer / hot_plate_temp_initial_layer (снизь на 5–10°C).",
    "- Нитяные сопли (stringing): retraction_length (+0.2–0.5 мм), retraction_speed, z_hop, nozzle_temperature (-5–10°C).",
    "- Плохая адгезия первого слоя: hot_plate_temp_initial_layer (+5–10°C), initial_layer_speed (снизь), initial_layer_line_width (увеличь), brim_type outer_only и brim_width.",
    "- Коробление/отрыв углов: hot_plate_temp_initial_layer (+5–10°C), brim_type outer_only/brim_width, fan_min_speed/fan_max_speed (снизь для первых слоёв), chamber_temperature.",
    "- Провисание нависаний: support_* (включи/усиль), overhang_2_4_speed/overhang_3_4_speed/overhang_4_4_speed (снизь), enable_overhang_speed=1, overhang_fan_speed, detect_overhang_wall=1.",
    "- Плохие мосты: bridge_speed (снизь), bridge_flow (увеличь), thick_bridges=1, internal_bridge_speed.",
    "- Перелив/пузыри: filament_flow_ratio / print_flow_ratio (снизь), nozzle_temperature (-5–10°C), fan_max_speed.",
    "- Недолив/щели: filament_flow_ratio / print_flow_ratio (+3–5%), infill_wall_overlap, nozzle_temperature (+5°C).",
    "- Швы/«шрам»: seam_position (back/aligned), seam_slope_type.",
    "",
    `Язык ответа: ${localeLang(locale)}.`,
    "Текущее состояние проекта (JSON):",
    safeJson(stateSummary, 8000),
    "Текущие параметры печати (JSON):",
    safeJson(config || {}, 6000),
    "Подсказка по параметрам (ключ: подпись [тип/варианты]):",
    buildParamHints(config || {}) || "(нет данных)",
  ].join("\n");
}

function parseAgentAnswer(text) {
  const s = String(text || "").trim();
  if (!s) return { reply: "", actions: [] };
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const cand = fence ? fence[1].trim() : s;
  const tryParse = (str) => {
    try {
      return JSON.parse(str);
    } catch (e) {
      return null;
    }
  };
  let obj = tryParse(cand);
  if (!obj) {
    const a = cand.indexOf("{");
    const b = cand.lastIndexOf("}");
    if (a >= 0 && b > a) obj = tryParse(cand.slice(a, b + 1));
  }
  if (obj && typeof obj === "object" && !Array.isArray(obj) && (Array.isArray(obj.actions) || typeof obj.reply === "string")) {
    return { reply: String(obj.reply || ""), actions: Array.isArray(obj.actions) ? obj.actions : [] };
  }
  return { reply: s, actions: [] };
}

async function runAgentChat({ body, sel, locale, signal, convId, userText, attachments }) {
  const state = await agentGetState(6000);
  const config = state ? await agentGetGlobalConfig(Object.keys(PARAM_DICT)) : null;
  const mediaNotes = attachments && Array.isArray(attachments.notes) ? attachments.notes : [];
  const mediaParts = attachments && Array.isArray(attachments.parts) ? attachments.parts : [];
  const messages = [{ role: "system", content: buildAgentSystemPrompt(state || {}, config || {}, locale, mediaNotes) }];
  const hist = (conversations[convId] || []).slice(-(CONFIG.maxHistoryMessages || 16));
  for (const h of hist) {
    if (h.role === "user" || h.role === "assistant") messages.push({ role: h.role, content: String(h.content || "") });
  }
  const userContent = mediaParts.length
    ? [{ type: "text", text: userText || "Проанализируй приложенный файл и примени нужные настройки." }].concat(mediaParts)
    : userText;
  messages.push({ role: "user", content: userContent });
  const raw = await callChatCompletion(sel, messages, {
    signal,
    temperature: 0.15,
    maxTokens: 8192,
    thinking: false,
  });
  const parsed = parseAgentAnswer(raw);
  const actions = parsed.actions.slice(0, 12);
  const results = [];
  for (let i = 0; i < actions.length; i++) {
    const act = actions[i];
    const toolName = String((act && act.tool) || "");
    const r = await executeAgentAction(act);
    results.push(r);
    log(`[agent] ${toolName}: ${r.ok ? "OK" : "FAIL"} ${r.summary || r.error || ""}`);
  }
  const okResults = results.filter((r) => r.ok);
  const failResults = results.filter((r) => !r.ok);
  let reply = parsed.reply ? String(parsed.reply).trim() : "";
  if (results.length) {
    const lines = [];
    if (okResults.length) lines.push("Выполнено:");
    for (const r of okResults) lines.push("• " + (r.summary || r.tool));
    if (failResults.length) {
      lines.push("Не выполнено:");
      for (const r of failResults) lines.push("• " + (r.tool || "действие") + ": " + (r.error || r.summary || "ошибка"));
    }
    const report = lines.join("\n");
    reply = reply && !/не могу|нажми|вручную/i.test(reply) ? reply + "\n\n" + report : report;
  }
  if (!reply) reply = "Готово.";
  let finalState = null;
  if (results.some((r) => r.ok)) finalState = await agentGetState(5000);
  if (finalState) {
    const objs = (finalState.objects || [])
      .slice()
      .sort((a, b) => Number(a.object_index ?? 0) - Number(b.object_index ?? 0));
    if (objs.length) {
      reply +=
        "\n\nСейчас на пластине: " +
        objs
          .map((o) => `#${o.object_index} ${o.name} (${(o.position || []).slice(0, 2).map((v) => Math.round(Number(v) * 10) / 10).join(", ")})`)
          .join("; ");
    }
  }
  return { reply, results, raw, parsed, state };
}

// ---------------------------------------------------------------- chat stream
async function handleChatStream(req, res, body) {
  sseHeaders(res);
  const requestId = "chat-" + Date.now();
  const locale = body.locale || body.context?.locale || "ru-RU";
  const sessionId = body.session_id || "";
  const context = body.context || {};
  const convId = String(context.conversation_id || context.conversationId || "");
  const action = String(body.business_action?.action || "");
  let aborted = false;
  const ac = new AbortController();
  req.on("close", () => {
    aborted = true;
    try {
      ac.abort();
    } catch (e) {}
  });

  const sendEvent = (name, obj) => {
    if (aborted) return;
    try {
      res.write(`event: ${name}\ndata: ${JSON.stringify(obj)}\n\n`);
    } catch (e) {}
  };

  // диагностический лог (без бинарных данных)
  logJson("last-chat-request", {
    time: new Date().toISOString(),
    action,
    model: body.points?.model || body.model || "",
    message: body.message,
    business_action: body.business_action || null,
    context: context,
  });

  sendEvent("start", { request_id: requestId, session_id: sessionId });

  try {
    let sel = resolveModel(body.points?.model || body.model || "");
    if (!sel) {
      throw new Error(
        "Не настроена ни одна модель. Откройте кнопку «⚙ Провайдеры» в панели ИИ и добавьте провайдера/модель."
      );
    }
    const attachments = loadAttachmentsForLlm(body.local_attachments);
    let mediaNote = "";
    if (attachments.parts.length) {
      log(`[media] chat with ${attachments.parts.length} attachment(s): ${attachments.notes.join(", ")}`);
      if (!(sel.provider && sel.provider.multimodal === true)) {
        const mm = pickMultimodalModel();
        if (!mm) {
          throw new Error(
            "Приложены фото/видео, но не настроена мультимодальная модель. В «⚙ Провайдеры» отметьте «Медиа» у модели с поддержкой изображений (например, Kibborg)."
          );
        }
        log(`[media] selected model ${sel.key} is not multimodal; switching to ${mm.key}`);
        sel = mm;
        mediaNote = `Для анализа медиа использую мультимодальную модель ${mm.display}.\n\n`;
      }
    }
    log(`[chat] action=${action || "chat"} model=${sel.key} provider=${sel.provider.name}`);

    const runId = body.points?.run_id || "";
    if (action === "recommend_print_parameters") {
      const result = await handleRecommendation({ body, sel, locale, signal: ac.signal, convId });
      const messageId = "assistant-" + Date.now();
      if (runId) sendEvent("points_update", buildPointsSettledEvent(runId, sel.display));
      sendEvent("completed", {
        response: {
          reply: result.reply,
          message_id: messageId,
          session_id: sessionId,
          status: "completed",
          recommendation_card: result.card || undefined,
        },
      });
      const userText = String(
        body.business_action?.data?.request || `Анализ модели: ${body.business_action?.data?.object_name || ""}`
      );
      pushHistory(convId, "user", userText);
      pushHistory(convId, "assistant", result.reply || "Анализ завершён.");
    } else {
      const userTextRaw =
        String(body.message || "").trim() ||
        String(body.business_action?.data?.request || "").trim() ||
        (attachments.parts.length ? "Проанализируй приложенный файл и примени нужные настройки." : "");
      const historyUserText = attachments.notes.length ? `${userTextRaw} [приложено: ${attachments.notes.join(", ")}]` : userTextRaw;
      let handledByAgent = false;
      if (rpcClients.size > 0 && userTextRaw) {
        try {
          const agent = await runAgentChat({ body, sel, locale, signal: ac.signal, convId, userText: userTextRaw, attachments });
          const replyText = mediaNote ? mediaNote + agent.reply : agent.reply;
          const messageId = "assistant-" + Date.now();
          if (runId) sendEvent("points_update", buildPointsSettledEvent(runId, sel.display));
          sendEvent("delta", { delta: replyText, request_id: requestId });
          sendEvent("completed", {
            response: {
              reply: replyText,
              message_id: messageId,
              session_id: sessionId,
              status: "completed",
            },
          });
          pushHistory(convId, "user", historyUserText);
          pushHistory(convId, "assistant", replyText);
          handledByAgent = true;
        } catch (e) {
          log("[agent] fallback to plain chat:", String(e && e.message || e));
        }
      }
      if (!handledByAgent) {
        const { msgs, userText } = buildChatMessages(body, locale, attachments);
        let full = "";
        const text = await callChatCompletion(sel, msgs, {
          signal: ac.signal,
          onDelta: (delta) => {
            full += delta;
            sendEvent("delta", { delta, request_id: requestId });
          },
        });
        if (!full) full = text || "";
        if (!full) full = "Модель вернула пустой ответ.";
        const replyText = mediaNote ? mediaNote + full : full;
        const messageId = "assistant-" + Date.now();
        if (runId) sendEvent("points_update", buildPointsSettledEvent(runId, sel.display));
        sendEvent("completed", {
          response: {
            reply: replyText,
            message_id: messageId,
            session_id: sessionId,
            status: "completed",
          },
        });
        pushHistory(convId, "user", historyUserText);
        pushHistory(convId, "assistant", replyText);
      }
    }
  } catch (err) {
    const msg = String(err?.message || err || "Ошибка локального моста");
    log("[chat] error:", msg);
    sendEvent("error", { message: msg, code: "LOCAL_BRIDGE_ERROR", retryable: true });
  } finally {
    try {
      res.end();
    } catch (e) {}
  }
}

// ---------------------------------------------------------------- servers
async function requestHandler(req, res, isHttps) {
  const url = new URL(req.url || "/", `http${isHttps ? "s" : ""}://${req.headers.host || "localhost"}`);
  const p = url.pathname;
  const method = req.method || "GET";

  try {
    if (p === "/health") {
      sendJson(res, 200, { ok: true, app: "creality-ai-bridge", models: allConfiguredModels().length });
      return;
    }
    if (p.startsWith("/api/")) {
      const handled = await handleApi(req, res, url, isHttps);
      if (handled) return;
      sendJson(res, 404, { detail: "Not Found", path: p });
      return;
    }
    if (method === "GET" || method === "HEAD") {
      if (serveStatic(res, p)) return;
      // SPA fallback для путей без расширения
      if (!path.extname(p)) {
        if (serveStatic(res, "/index.html")) return;
      }
      sendText(res, 404, "Not Found");
      return;
    }
    sendText(res, 405, "Method Not Allowed");
  } catch (e) {
    log("[http] handler error:", String(e?.stack || e));
    try {
      if (!res.headersSent) sendJson(res, 500, { detail: String(e?.message || e) });
      else res.end();
    } catch (e2) {}
  }
}

function startHttps() {
  const key = fs.readFileSync(path.join(__dirname, "certs", "server.key"));
  const cert = fs.readFileSync(path.join(__dirname, "certs", "server.crt"));
  const server = https.createServer({ key, cert }, (req, res) => requestHandler(req, res, true));
  server.on("error", (e) => log("[https] server error:", String(e.message || e)));
  server.listen(Number(CONFIG.httpsPort) || 443, CONFIG.bindHost || "127.0.0.1", () => {
    log(`[https] AI page server on https://${CONFIG.bindHost || "127.0.0.1"}:${CONFIG.httpsPort || 443}`);
  });
  return server;
}

function startHttpSettings() {
  const server = http.createServer((req, res) => requestHandler(req, res, false));
  server.on("error", (e) => log("[http] settings server error:", String(e.message || e)));
  server.listen(Number(CONFIG.settingsPort) || 8787, CONFIG.bindHost || "127.0.0.1", () => {
    log(`[http] settings UI on http://${CONFIG.bindHost || "127.0.0.1"}:${CONFIG.settingsPort || 8787}/settings`);
  });
  return server;
}

startHttps();
startHttpSettings();
startMqttBroker(Number(CONFIG.mqttPort) || 1883, CONFIG.bindHost || "127.0.0.1");

log("Creality Print AI Bridge started");
