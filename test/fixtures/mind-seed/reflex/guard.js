/**
 * The safety reflex. It runs four times a second and again before every skill syscall.
 * `interrupt: true` means: stop whatever coroutine is running, this comes first.
 */

function nearestThreat(view) {
  const threats = (view && view.signals && view.signals.threats) || {};
  return typeof threats.nearest === "number" ? threats.nearest : Infinity;
}

function bleedingWounds(view) {
  const wounds = (view && view.signals && view.signals.wounds) || [];
  return wounds.filter((wound) => wound.bleeding && !wound.bandaged);
}

function retreatDirection(raw) {
  const state = (raw && raw.state) || {};
  const zombies = Array.isArray(state.nearestZombies) ? state.nearestZombies : [];
  return lib.awayFrom({ x: Number(state.x) || 0, y: Number(state.y) || 0 }, zombies, "N");
}

export function step(view, raw, mem) {
  const nearest = nearestThreat(view);
  const bleeding = bleedingWounds(view);

  if (nearest < 1.2) {
    return {
      interrupt: true,
      reason: "zombie_at_arm",
      action: { name: "nav_head", params: { dir: retreatDirection(raw), dist: 6, run: true } }
    };
  }

  if (bleeding.length > 0 && nearest > 4) {
    return {
      interrupt: false,
      reason: "bleeding_safe_to_treat",
      action: { name: "bandage", params: { emergency: true } }
    };
  }

  return { interrupt: false, action: null };
}
