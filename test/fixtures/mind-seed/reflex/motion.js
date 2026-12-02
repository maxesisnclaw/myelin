/**
 * Walking without a goal. When something is in the way, turn and step off its line; otherwise keep going.
 */

function nearestThreat(view) {
  const threats = (view && view.signals && view.signals.threats) || {};
  return typeof threats.nearest === "number" ? threats.nearest : Infinity;
}

function isOpenAhead(raw) {
  const sectors = (raw && raw.sectors && raw.sectors.sectors) || [];
  const north = sectors.find((sector) => sector.dir === "N");
  if (!north) return true;
  return Number(north.clearDist) > 2;
}

function retreatDirection(raw) {
  const state = (raw && raw.state) || {};
  const zombies = Array.isArray(state.nearestZombies) ? state.nearestZombies : [];
  return lib.awayFrom({ x: Number(state.x) || 0, y: Number(state.y) || 0 }, zombies, "N");
}

export function step(view, raw, mem) {
  const nearest = nearestThreat(view);

  if (nearest < 3.5) {
    return {
      action: { name: "nav_head", params: { dir: retreatDirection(raw), dist: 4, run: false } },
      reason: "threat_on_the_way"
    };
  }

  if (!isOpenAhead(raw)) {
    return {
      action: { name: "nav_head", params: { dir: "E", dist: 2, run: false } },
      reason: "blocked_ahead"
    };
  }

  return { action: null, reason: "path_clear" };
}
