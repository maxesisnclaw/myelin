/**
 * The overlay page: one snapshot in, one frame out.
 *
 * Everything that decides what is on screen is a pure function of the snapshot and the clock, so the page
 * can be checked without a browser and a preview can be drawn from a fixed snapshot. `mount()` is the only
 * part that touches the DOM or the event feed.
 */

/** A line stays bright this long, then fades out over the next `TOAST_FADE_MS` (five seconds in all). */
export const TOAST_HOLD_MS = 3000;
export const TOAST_FADE_MS = 2000;
/** The first five lines in reading order, the newest brightest. */
export const TOAST_OPACITY = [1, 0.88, 0.74, 0.58, 0.42];
export const TOAST_MAX_SHOWN = 5;
/** A commit stays on the picture this long after it lands. */
export const COMMIT_SHOWN_MS = 20000;
/** A viewer reply stays this long after it was written. */
export const DANMAKU_SHOWN_MS = 30000;

const FALLBACK_REPO = "github.com/maxesisnclaw/myelin-pz-mind";
const MODEL_NAME = "Myelin";

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** The viewer reply card's content, or null when there is nothing to show. */
export function danmakuCard(snapshot, now = Date.now()) {
  const card = snapshot && snapshot.danmaku;
  if (!card) return null;
  const reply = text(card.reply);
  if (reply === "") return null;
  if (typeof card.at === "number" && now - card.at > DANMAKU_SHOWN_MS) return null;
  return { user: text(card.user) || "观众", question: text(card.question), reply };
}

/**
 * The commit card's content, or null when it must not be up: no commit yet, the newest one older than
 * 20 seconds, or a viewer reply is showing — the two share one slot and never stack.
 */
export function commitCard(snapshot, now = Date.now()) {
  if (danmakuCard(snapshot, now) !== null) return null;
  const commits = snapshot && Array.isArray(snapshot.commits) ? snapshot.commits : [];
  const newest = commits[0];
  if (!newest) return null;
  const message = text(newest.message);
  if (message === "") return null;
  if (typeof newest.at !== "number" || now - newest.at > COMMIT_SHOWN_MS) return null;
  return { message, repo: text(newest.repoDisplay) || FALLBACK_REPO };
}

/** The bottom-left lines of this instant, newest first, at most five, each with its opacity for this frame. */
export function toastRows(snapshot, now = Date.now()) {
  const list = snapshot && Array.isArray(snapshot.toasts) ? snapshot.toasts : [];
  const rows = [];
  for (const toast of list) {
    if (!toast || typeof toast.text !== "string" || typeof toast.at !== "number") continue;
    const line = toast.text.trim();
    if (line === "") continue;
    const age = now - toast.at;
    if (age < -1000 || age >= TOAST_HOLD_MS + TOAST_FADE_MS) continue;
    const keep = TOAST_OPACITY[rows.length] ?? TOAST_OPACITY[TOAST_OPACITY.length - 1];
    const fade = age <= TOAST_HOLD_MS ? 1 : Math.max(0, 1 - (age - TOAST_HOLD_MS) / TOAST_FADE_MS);
    const kind = toast.kind === "gain" ? "gain" : toast.kind === "warn" ? "warn" : "act";
    rows.push({ id: toast.id, text: line, kind, fresh: rows.length === 0, opacity: Math.round(keep * fade * 100) / 100 });
    if (rows.length >= TOAST_MAX_SHOWN) break;
  }
  return rows;
}

/** The soft layer reports vitals in the adapter's own keys; the audience reads them in Chinese. */
export const VITAL_LABELS = {
  health: "生命",
  bodyHealth: "身体",
  endurance: "体力",
  fatigue: "疲劳",
  hunger: "饥饿",
  thirst: "口渴",
  pain: "疼痛",
  stress: "压力",
  inventoryWeight: "负重",
  maxWeight: "负重上限",
  zombieKills: "击杀",
};

/** The four 0–1 vitals, under either the adapter's keys or the audience's labels. */
export const PERCENT_VITALS = new Set(["endurance", "fatigue", "hunger", "thirst", "体力", "疲劳", "饥饿", "口渴"]);

/** `0.29` becomes `29%`; any other value stays exactly what the soft layer reported. */
export function vitalValue(key, value) {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  if (PERCENT_VITALS.has(key) && Number.isFinite(number) && number >= 0 && number <= 1) {
    return `${Math.round(number * 100)}%`;
  }
  return String(value);
}

/** Common room names the game reports in English, in the audience's words. */
export const ROOM_LABELS = {
  laundry: "洗衣房",
  kitchen: "厨房",
  livingroom: "客厅",
  bedroom: "卧室",
  bathroom: "浴室",
  hall: "走廊",
  garage: "车库",
  storage: "储藏室",
  office: "办公室",
  closet: "衣帽间",
  diningroom: "餐厅",
  outside: "室外",
};

/** `laundry` → `洗衣房`; anything already in Chinese (or unknown) is left alone. */
export function roomLabel(name) {
  const raw = text(name);
  if (raw === "") return "";
  const key = raw.toLowerCase().replace(/[\s_-]+/g, "");
  return ROOM_LABELS[key] ?? raw;
}

/** The vitals line: the soft layer's own key/value pairs, in its own order, labelled for the audience. */
export function vitalRows(snapshot) {
  const vitals = snapshot && typeof snapshot.vitals === "object" && snapshot.vitals !== null ? snapshot.vitals : {};
  const rows = [];
  for (const key of Object.keys(vitals)) {
    const value = vitals[key];
    if (value === null || value === undefined || value === "") continue;
    // a nested signal is not a vital: it never belongs on one line, and never as `[object Object]`
    if (typeof value === "object") continue;
    rows.push({ key: VITAL_LABELS[key] ?? key, value: vitalValue(key, value) });
  }
  return rows;
}

/** The character card: whose life this is, which day and hour, and where it stands. */
export function characterCard(snapshot) {
  const who = snapshot && snapshot.character;
  if (!who) return null;
  const generation = snapshot.generation && typeof snapshot.generation.generation === "number" ? snapshot.generation.generation : who.generation;
  return {
    name: text(who.name) || MODEL_NAME,
    line: `第 ${Number(generation) || 1} 代 · ${MODEL_NAME}`,
    day: Number(who.day) || 0,
    clock: text(who.clock),
    location: roomLabel(who.location),
  };
}

/** `第 3 天 19:17` — the game's own survival day and clock. */
export function gameClock(who) {
  if (!who) return "";
  const day = who.day > 0 ? `第 ${who.day} 天` : "";
  return [day, who.clock].filter((part) => part !== "").join(" ");
}

/** The 24 h spend line of the AI panel: real local money and the three token kinds. */
export function costView(snapshot) {
  const cost = snapshot && snapshot.cost;
  const symbol = cost && typeof cost.symbol === "string" && cost.symbol !== "" ? cost.symbol : "¥";
  const local = cost && typeof cost.local === "number" ? cost.local : 0;
  return {
    money: `${symbol}${local.toFixed(2)}`,
    input: millionText(cost && cost.inputM),
    output: millionText(cost && cost.outputM),
    cacheRead: millionText(cost && cost.cacheReadM),
  };
}

/** Millions already, printed as `0.31M` (or `1.20B` when a day really cost that much). */
export function millionText(millions) {
  const value = Number(millions) || 0;
  return value >= 1000 ? `${(value / 1000).toFixed(2)}B` : `${value.toFixed(2)}M`;
}

/** What the panel says it is doing right now. */
export function activityText(snapshot) {
  if (!snapshot) return "待机";
  const skill = snapshot.activeSkill;
  if (skill && text(skill.name) !== "") return `正在执行 ${skill.name} · 第 ${Number(skill.steps) || 0} 步`;
  if (snapshot.thinking === true) return "正在想下一步";
  return "待命";
}

/** The capsule's short state word. */
export function statusWord(snapshot) {
  if (!snapshot) return "待机";
  if (snapshot.generation && snapshot.generation.dead === true) return "第 " + (Number(snapshot.generation.generation) || 1) + " 代结束";
  if (snapshot.activeSkill) return "执行中";
  if (snapshot.thinking === true) return "在想事情";
  return "待机";
}

export function millions(value) {
  const number = Number(value) || 0;
  if (number >= 1e9) return `${(number / 1e9).toFixed(2)}B`;
  if (number >= 1e6) return `${(number / 1e6).toFixed(2)}M`;
  if (number >= 1e3) return `${(number / 1e3).toFixed(1)}K`;
  return number.toFixed(number >= 10 ? 0 : 2);
}

function element(doc, tag, className, content) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function setText(doc, id, value) {
  const node = doc.getElementById(id);
  if (node) node.textContent = value;
}

function clockText(now) {
  const date = new Date(now);
  const two = (value) => String(value).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

/** Draw one frame from one snapshot. Text only; nothing here is ever parsed as HTML. */
export function render(doc, snapshot, now = Date.now()) {
  if (!snapshot) return;

  const who = characterCard(snapshot);
  setText(doc, "ov-name", who ? who.name : text(snapshot.world) || MODEL_NAME);
  setText(doc, "ov-gen", who ? who.line : `第 1 代 · ${MODEL_NAME}`);
  setText(doc, "ov-status", statusWord(snapshot));
  const capsule = doc.getElementById("ov-status");
  if (capsule) capsule.dataset.busy = snapshot.thinking === true || snapshot.activeSkill ? "true" : "false";
  setText(doc, "ov-clock", who ? gameClock(who) : clockText(now));
  setText(doc, "ov-loc", who ? who.location : "");

  const macro = doc.getElementById("ov-macro");
  const goal = snapshot.macroGoal;
  const hasGoal = goal && text(goal.title) !== "";
  if (macro) macro.hidden = !hasGoal;
  if (hasGoal) {
    setText(doc, "ov-macro-title", text(goal.title));
    setText(doc, "ov-macro-note", text(goal.note));
  }

  const vitals = doc.getElementById("ov-vitals");
  if (vitals) {
    vitals.textContent = "";
    for (const row of vitalRows(snapshot)) {
      const cell = element(doc, "span", "vital");
      cell.append(element(doc, "span", "", row.key), element(doc, "b", "", row.value));
      vitals.append(cell);
    }
  }

  setText(doc, "ov-goal", activityText(snapshot));
  setText(doc, "ov-summary", text(snapshot.summaryText));

  const cost = costView(snapshot);
  setText(doc, "ov-cost-local", cost.money);
  setText(doc, "ov-tok-in", cost.input);
  setText(doc, "ov-tok-out", cost.output);
  setText(doc, "ov-tok-cr", cost.cacheRead);

  const toasts = doc.getElementById("ov-toasts");
  if (toasts) {
    toasts.textContent = "";
    for (const row of toastRows(snapshot, now)) {
      const line = element(doc, "div", `toast ${row.kind}${row.fresh ? " fresh" : ""}`, row.text);
      line.style.opacity = String(row.opacity);
      toasts.append(line);
    }
  }

  const reply = danmakuCard(snapshot, now);
  const dmBox = doc.getElementById("dm-card");
  if (dmBox) {
    dmBox.hidden = reply === null;
    if (reply !== null) {
      setText(doc, "dm-user", reply.user);
      setText(doc, "dm-text", reply.question);
      setText(doc, "dm-reply", reply.reply);
    }
  }

  const commit = commitCard(snapshot, now);
  const cmBox = doc.getElementById("cm-card");
  if (cmBox) {
    cmBox.hidden = commit === null;
    if (commit !== null) {
      setText(doc, "cm-msg", commit.message);
      setText(doc, "cm-repo", commit.repo);
    }
  }
}

/** A snapshot with nothing but a fresh commit: what `?preview=commit` shows before the live feed connects. */
export function previewSnapshot(message, repoDisplay, now = Date.now()) {
  return {
    world: "Myelin",
    thinking: false,
    activeSkill: null,
    tick: 0,
    summaryText: "生命 86% 室内 厨房 最近威胁 6.4 格",
    vitals: { 生命: "86%", 体力: "0.72", 负重: "8.4/11" },
    character: { name: "Lena", generation: 1, day: 3, clock: "19:17", location: "厨房" },
    generation: { generation: 1, dead: false, countdownEndsAt: null, remainingSec: null, lastDeath: null },
    cost: { symbol: "¥", local: 0.42, inputM: 0.31, outputM: 0.05, cacheReadM: 1.26 },
    macroGoal: { title: "把厨房的医疗品搬回安全屋", note: "还差一趟", at: now },
    toasts: [],
    commits: [{ message, repoDisplay, at: now }],
    danmaku: null,
  };
}

/** Live page: one event feed, one frame per snapshot, a redraw every second so fades and clocks advance. */
export function mount(doc, options = {}) {
  const state = { snapshot: null };
  const draw = () => {
    if (state.snapshot) render(doc, state.snapshot, Date.now());
  };

  if (options.previewSnapshot) {
    state.snapshot = options.previewSnapshot;
  }

  const timer = setInterval(draw, 1000);
  let source = null;
  if (options.live !== false && typeof EventSource !== "undefined") {
    const query = options.token ? `?token=${encodeURIComponent(options.token)}` : "";
    source = new EventSource(`/events${query}`);
    source.addEventListener("snapshot", (event) => {
      state.snapshot = JSON.parse(event.data);
      draw();
    });
    source.addEventListener("commitEvent", (event) => {
      if (!state.snapshot) return;
      const commit = JSON.parse(event.data);
      state.snapshot.commits = [commit, ...(state.snapshot.commits || [])].slice(0, 20);
      draw();
    });
    source.addEventListener("actionToast", (event) => {
      if (!state.snapshot) return;
      const toast = JSON.parse(event.data);
      state.snapshot.toasts = [toast, ...(state.snapshot.toasts || [])].slice(0, 20);
      draw();
    });
    source.addEventListener("danmaku", (event) => {
      if (!state.snapshot) return;
      state.snapshot.danmaku = JSON.parse(event.data);
      draw();
    });
  }
  draw();

  return {
    destroy() {
      clearInterval(timer);
      if (source) source.close();
    },
  };
}

const SAMPLE_COMMIT = "新增「进屋自动扫医疗品」技能，路过诊所优先拿缝合针和绷带";

function boot() {
  const params = new URLSearchParams(globalThis.location.search);
  const preview = params.get("preview");
  const token = params.get("token") || "";
  if (preview !== "commit") {
    mount(document, { token });
    return;
  }
  fetch("/status" + (token ? `?token=${encodeURIComponent(token)}` : ""))
    .then((response) => response.json())
    .then((status) => {
      const repo = status && typeof status.repoDisplay === "string" ? status.repoDisplay : FALLBACK_REPO;
      mount(document, { live: false, token, previewSnapshot: previewSnapshot(SAMPLE_COMMIT, repo) });
    })
    .catch(() => {
      mount(document, { live: false, token, previewSnapshot: previewSnapshot(SAMPLE_COMMIT, FALLBACK_REPO) });
    });
}

if (typeof document !== "undefined" && typeof globalThis.location !== "undefined") boot();
