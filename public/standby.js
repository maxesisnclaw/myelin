/**
 * The standby page: which life just ended, why, how many seconds until the next one, and the newest thing the
 * AI wrote into itself. It never shows a hash — only the sentence the AI wrote for the audience.
 */

const FALLBACK_REPO = "github.com/maxesisnclaw/myelin-pz-mind";
const DEFAULT_TITLE = "Myelin 正在重新组装自己";

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** Everything the card shows, as one pure function of the snapshot and the clock. */
export function standbyView(snapshot, now = Date.now()) {
  const generation = snapshot && snapshot.generation ? snapshot.generation : null;
  const number = generation && typeof generation.generation === "number" ? generation.generation : 1;
  const dead = Boolean(generation && generation.dead === true);
  let remaining = null;
  if (dead) {
    if (generation && typeof generation.countdownEndsAt === "number") {
      remaining = Math.max(0, Math.ceil((generation.countdownEndsAt - now) / 1000));
    } else if (generation && typeof generation.remainingSec === "number") {
      remaining = Math.max(0, generation.remainingSec);
    }
  }
  const last = generation && generation.lastDeath ? generation.lastDeath : null;
  const commits = snapshot && Array.isArray(snapshot.commits) ? snapshot.commits : [];
  const newest = commits[0];
  return {
    gen: `第 ${number} 代 · Myelin`,
    title: dead ? `第 ${number} 代结束` : DEFAULT_TITLE,
    countdown: remaining,
    death:
      last && typeof last.cause === "string"
        ? `上代死因：${text(last.cause)} · 撑到第 ${Number(last.gameDays) || 0} 天 · 击杀 ${Number(last.zombieKills) || 0}`
        : "",
    commit: newest && text(newest.message) !== "" ? `刚改完：${text(newest.message)}` : "",
    repo: (newest && text(newest.repoDisplay)) || FALLBACK_REPO,
  };
}

export function mount(doc, options = {}) {
  const nodes = {
    gen: doc.getElementById("st-gen"),
    title: doc.getElementById("st-title"),
    count: doc.getElementById("st-count"),
    countNum: doc.getElementById("st-count-num"),
    death: doc.getElementById("st-death"),
    commit: doc.getElementById("st-commit"),
    repo: doc.getElementById("st-repo"),
  };
  const state = { snapshot: options.snapshot ?? null };

  const draw = () => {
    const view = standbyView(state.snapshot, Date.now());
    if (nodes.gen) nodes.gen.textContent = view.gen;
    if (nodes.title) nodes.title.textContent = view.title;
    if (nodes.count && nodes.countNum) {
      nodes.count.hidden = view.countdown === null;
      nodes.countNum.textContent = view.countdown === null ? "" : String(view.countdown);
    }
    if (nodes.death) {
      nodes.death.hidden = view.death === "";
      nodes.death.textContent = view.death;
    }
    if (nodes.commit) {
      nodes.commit.hidden = view.commit === "";
      nodes.commit.textContent = view.commit;
    }
    if (nodes.repo) nodes.repo.textContent = view.repo;
  };

  const timer = setInterval(draw, 500);
  const apply = (snapshot) => {
    if (!snapshot) return;
    state.snapshot = snapshot;
    draw();
  };

  fetch("/status" + (options.token ? `?token=${encodeURIComponent(options.token)}` : ""))
    .then((response) => response.json())
    .then((status) => apply(status && status.state))
    .catch(() => undefined);

  let source = null;
  if (typeof EventSource !== "undefined") {
    const query = options.token ? `?token=${encodeURIComponent(options.token)}` : "";
    source = new EventSource(`/events${query}`);
    source.addEventListener("snapshot", (event) => apply(JSON.parse(event.data)));
    source.addEventListener("standby", (event) => {
      const payload = JSON.parse(event.data);
      if (payload && payload.standby) {
        apply({ ...(state.snapshot || {}), generation: payload.standby });
      }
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

if (typeof document !== "undefined") {
  const params = new URLSearchParams(globalThis.location ? globalThis.location.search : "");
  mount(document, { token: params.get("token") || "" });
}
