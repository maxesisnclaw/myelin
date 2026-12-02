/**
 * Local fighting. Two or fewer zombies at arm's length and a serviceable weapon: clear the pocket.
 * Anything else: open the distance instead of trading blows.
 */

function threatCount(view) {
  const threats = (view && view.signals && view.signals.threats) || {};
  return typeof threats.nearest === "number" ? threats.nearest : Infinity;
}

function standingNearby(view) {
  const threats = (view && view.signals && view.signals.threats) || {};
  return Number(threats.standingNearby) || 0;
}

function healthOf(view) {
  const vitals = (view && view.signals && view.signals.vitals) || {};
  return Number(vitals.health) || 0;
}

function weaponReady(view) {
  const weapon = view && view.signals && view.signals.weapon;
  if (!weapon) return false;
  const condition = Number(weapon.condition);
  return Number.isFinite(condition) ? condition > 0 : true;
}

function retreatDirection(raw) {
  const state = (raw && raw.state) || {};
  const zombies = Array.isArray(state.nearestZombies) ? state.nearestZombies : [];
  return lib.awayFrom({ x: Number(state.x) || 0, y: Number(state.y) || 0 }, zombies, "N");
}

export function step(view, raw, mem) {
  const nearest = threatCount(view);
  const standing = standingNearby(view);

  if (nearest > 9) return { action: null, reason: "no_contact" };

  if (weaponReady(view) && healthOf(view) > 60 && nearest <= 2.5 && standing <= 2) {
    return {
      action: { name: "combat_stance", params: { stance: "clear_pocket" } },
      reason: "clear_pocket"
    };
  }

  if (nearest < 5) {
    return {
      action: { name: "nav_head", params: { dir: retreatDirection(raw), dist: 10, run: true } },
      reason: "open_distance"
    };
  }

  return { action: null, reason: "hold" };
}
