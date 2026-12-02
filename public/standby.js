/**
 * The standby page: the same repository line as the overlay, plus the newest commit once the feed says
 * something. It never shows a hash — only the sentence the AI wrote for the audience.
 */

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function newestMessage(snapshot) {
  const commits = snapshot && Array.isArray(snapshot.commits) ? snapshot.commits : [];
  const newest = commits[0];
  if (!newest) return "";
  return text(newest.message);
}

export function repoOf(snapshot, fallback = "github.com/maxesisnclaw/myelin-pz-mind") {
  const commits = snapshot && Array.isArray(snapshot.commits) ? snapshot.commits : [];
  const newest = commits[0];
  return (newest && text(newest.repoDisplay)) || fallback;
}

export function mount(doc, options = {}) {
  const repoNode = doc.getElementById("st-repo");
  const lastNode = doc.getElementById("st-last");
  if (options.repoDisplay && repoNode) repoNode.textContent = options.repoDisplay;

  const draw = (snapshot) => {
    const message = newestMessage(snapshot);
    if (!lastNode) return;
    lastNode.hidden = message === "";
    lastNode.textContent = message === "" ? "" : `刚改完：${message}`;
    if (repoNode) repoNode.textContent = repoOf(snapshot, options.repoDisplay);
  };

  fetch("/status")
    .then((response) => response.json())
    .then((status) => draw(status && status.state))
    .catch(() => undefined);

  let source = null;
  if (typeof EventSource !== "undefined") {
    source = new EventSource("/events");
    source.addEventListener("snapshot", (event) => draw(JSON.parse(event.data)));
  }
  return {
    destroy() {
      if (source) source.close();
    },
  };
}

if (typeof document !== "undefined") mount(document);
