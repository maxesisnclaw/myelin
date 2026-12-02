/**
 * Nothing to do. Stay put when it is safe; inside a building, rest when tired and keep the room
 * instead of wandering into the street.
 */

function nearestThreat(view) {
  const threats = (view && view.signals && view.signals.threats) || {};
  return typeof threats.nearest === "number" ? threats.nearest : Infinity;
}

function isIndoors(view) {
  const identity = (view && view.signals && view.signals.identity) || {};
  return identity.outside === false;
}

function fatigueOf(view) {
  const vitals = (view && view.signals && view.signals.vitals) || {};
  const fatigue = Number(vitals.fatigue);
  return Number.isFinite(fatigue) ? fatigue : 0;
}

function isHurt(view) {
  const wounds = (view && view.signals && view.signals.wounds) || [];
  return wounds.some((wound) => wound.bleeding === true);
}

export function step(view, raw, mem) {
  const nearest = nearestThreat(view);

  if (nearest < 6) {
    return { action: null, reason: "stay_still_under_threat" };
  }

  if (!isIndoors(view)) {
    return { action: null, reason: "hold_position" };
  }

  if (isHurt(view)) {
    return { action: null, reason: "rest_and_watch_the_wound" };
  }

  if (fatigueOf(view) >= 0.55) {
    return { action: null, reason: "rest_indoors" };
  }

  return { action: null, reason: "tidy_indoors" };
}
