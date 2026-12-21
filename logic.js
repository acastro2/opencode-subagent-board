// Pure logic for the subagent sidebar board. No rendering, no imports.

const VENDOR_PREFIXES = new Set(["claude", "gemini"]);
const GENERIC_SUFFIXES = new Set(["flash", "fast", "lite", "mini", "omni", "plus", "pro", "max", "ultra"]);
const VERSION_OR_SIZE = /^(?:\d+|\d+[km]|v\d+)$/i;
const LANE_BY_MODEL = { haiku: "trivial", helium: "cheap", hydrogen: "cheap", neon: "strong" };
const LANE_BY_PROVIDER = { "opencode-go": "fallback" };
const PERSONAL_PROVIDERS = new Set(["opencode-go"]);

/** Short chip name derived from the model id: gemini-helium -> helium, claude-sonnet-5-5 -> sonnet. */
export function shortName(id) {
  const base = String(id || "").split("/").pop();
  if (!base) return "?";
  const words = base
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .filter((t) => !VERSION_OR_SIZE.test(t))
    .map((t) => t.replace(/\d+$/, ""))
    .filter((t) => t.length > 1 && t !== "personal");
  if (!words.length) return base.split(/[^a-z0-9]+/i)[0].toLowerCase() || "?";
  if (VENDOR_PREFIXES.has(words[0]) && words.length > 1 && !GENERIC_SUFFIXES.has(words[1])) {
    return words[1];
  }
  return words[0];
}

const EFFORT_WORDS = {
  low: "low",
  medium: "med",
  high: "high",
  max: "max",
  xhigh: "xhigh",
  "extra high": "xhigh",
  "extra-high": "xhigh",
  minimal: "min",
  "no thinking": "off",
};
const EFFORT_RE = /\b(xhigh|extra[- ]high|high|low|medium|max|minimal|no thinking)\b/g;
const DONE_STATES = ["succeeded", "failed", "interrupted"];

export function modelLabel(model) {
  const id = typeof model?.id === "string" ? model.id : "";
  const name = model ? shortName(id) : "?";

  let effort = "";
  const variant = typeof model?.variant === "string" ? model.variant.toLowerCase() : "";
  let match;
  EFFORT_RE.lastIndex = 0;
  while ((match = EFFORT_RE.exec(variant)) !== null) {
    effort = EFFORT_WORDS[match[1]];
  }

  const provider = model?.providerID;
  let lane = "other";
  if (provider === "cursor" && LANE_BY_MODEL[name]) lane = LANE_BY_MODEL[name];
  else if (LANE_BY_PROVIDER[provider]) lane = LANE_BY_PROVIDER[provider];

  const personal = /personal/i.test(id) || (provider ? PERSONAL_PROVIDERS.has(provider) : false);

  return { name, effort, lane, personal };
}

export function stateOf(session, status) {
  if (status === "running") return "running";
  const outcome = session?.outcome;
  if (DONE_STATES.includes(outcome)) return outcome;
  return "idle";
}

export function elapsedOf(session, state, now) {
  const created = session?.time?.created;
  if (typeof created !== "number" || !Number.isFinite(created)) return 0;
  const end =
    state === "running"
      ? now
      : (session?.time?.idle ?? session?.time?.updated ?? now);
  return Math.max(0, end - created);
}

export function formatElapsed(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = String(total % 60).padStart(2, "0");
    return `${m}m${s}`;
  }
  const h = Math.floor(total / 3600);
  const mm = String(Math.floor((total % 3600) / 60)).padStart(2, "0");
  return `${h}h${mm}`;
}

export function formatCost(usd) {
  if (typeof usd !== "number" || !Number.isFinite(usd)) return "$0.00";
  if (usd >= 100) return `$${Math.round(usd)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatTokens(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "0";
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) {
    if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
    const k = Math.round(n / 1000);
    if (k < 1000) return `${k}k`;
  }
  return `${(n / 1e6).toFixed(1)}M`;
}

export function rowsOf(sessions, rootID, statusOf, now) {
  const list = Array.isArray(sessions) ? sessions : [];
  const byId = new Map();
  for (const s of list) {
    if (s && s.id !== undefined && s.id !== rootID) byId.set(s.id, s);
  }

  const depthOf = (s) => {
    let depth = 1;
    let cur = s;
    const seen = new Set([s.id]);
    for (;;) {
      const p = cur.parentID;
      if (p === rootID) return depth;
      const parent = byId.get(p);
      if (!parent || seen.has(p)) return 1;
      seen.add(p);
      depth++;
      cur = parent;
    }
  };

  const rows = [];
  for (const s of byId.values()) {
    const status = typeof statusOf === "function" ? statusOf(s.id) : undefined;
    const state = stateOf(s, status);
    rows.push({
      id: s.id,
      depth: depthOf(s),
      agent: s.agent ?? "agent",
      title: typeof s.title === "string" ? s.title.trim() : "",
      model: modelLabel(s.model),
      state,
      elapsedMs: elapsedOf(s, state, now),
      cost: typeof s.cost === "number" && Number.isFinite(s.cost) ? s.cost : 0,
      tokensOut: typeof s.tokens?.output === "number" ? s.tokens.output : 0,
      _created: typeof s.time?.created === "number" ? s.time.created : 0,
    });
  }

  rows.sort((a, b) => {
    const ra = a.state === "running" ? 0 : 1;
    const rb = b.state === "running" ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return b._created - a._created;
  });
  return rows.map(({ _created, ...row }) => row);
}

export function summaryOf(rows) {
  const list = Array.isArray(rows) ? rows : [];
  let running = 0;
  let done = 0;
  let failed = 0;
  let cost = 0;
  for (const r of list) {
    if (r.state === "running") running++;
    else if (r.state === "succeeded") done++;
    else if (r.state === "failed" || r.state === "interrupted") failed++;
    cost += r.cost;
  }
  return { running, done, failed, total: list.length, cost };
}

export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function spinnerFrame(tick) {
  const t = Math.floor(Number(tick)) || 0;
  return SPINNER[((t % 10) + 10) % 10];
}

export function scanner(width, tick) {
  const w = Math.floor(Number(width));
  if (!Number.isFinite(w) || w <= 0) return [];
  if (w === 1) return [1];
  const period = 2 * (w - 1);
  const t0 = Math.floor(Number(tick)) || 0;
  const t = ((t0 % period) + period) % period;
  const head = t <= w - 1 ? t : period - t;
  const movingRight = t < w - 1;
  const out = [];
  for (let i = 0; i < w; i++) {
    if (i === head) {
      out.push(1);
      continue;
    }
    const d = movingRight ? head - i : i - head;
    out.push(d > 0 ? Math.max(0.08, Math.pow(0.55, d)) : 0.08);
  }
  return out;
}

const AGENT_HUES = {
  general: "#f472b6",
  explore: "#38bdf8",
  archeologist: "#fb923c",
  smart: "#a3e635",
  "ask-claude": "#e879f9",
  "cc-restore": "#94a3b8",
  blog_writer: "#facc15",
};
const HASH_HUES = ["#22d3ee", "#c084fc", "#f87171", "#34d399", "#fbbf24", "#818cf8"];

export function agentHue(agent) {
  const name = String(agent ?? "");
  if (Object.prototype.hasOwnProperty.call(AGENT_HUES, name)) return AGENT_HUES[name];
  let h = 5381;
  for (let i = 0; i < name.length; i++) h = ((h * 33) ^ name.charCodeAt(i)) >>> 0;
  return HASH_HUES[h % HASH_HUES.length];
}

const LANE_HUES = {
  trivial: "#94a3b8",
  cheap: "#2dd4bf",
  strong: "#a78bfa",
  fallback: "#fbbf24",
  other: "#60a5fa",
};

export function laneHue(lane) {
  return Object.prototype.hasOwnProperty.call(LANE_HUES, lane) ? LANE_HUES[lane] : LANE_HUES.other;
}

export function truncateEnd(text, width) {
  const s = typeof text === "string" ? text : String(text ?? "");
  const w = Math.floor(Number(width));
  if (!Number.isFinite(w) || w <= 0) return "";
  if (s.length <= w) return s;
  return `${s.slice(0, w - 1)}…`;
}

export function elapsedLevel(ms, state) {
  if (state !== "running") return "ok";
  const t = Number(ms) || 0;
  if (t >= 3_600_000) return "alert";
  if (t >= 1_800_000) return "warn";
  return "ok";
}

function hexToRgb(hex) {
  const s = typeof hex === "string" ? hex.replace(/^#/, "") : "";
  const full = s.length === 3 ? s.split("").map((c) => c + c).join("") : s;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return [0, 0, 0];
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
}

export function mix(hexA, hexB, t) {
  const k = Math.min(1, Math.max(0, Number(t) || 0));
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  return a.map((v, i) => (v + (b[i] - v) * k) / 255);
}
