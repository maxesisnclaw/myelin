/**
 * Pure helpers shared by every module in this repository.
 * Angles follow the game's plane: +x east, +y south, so atan2(dy, dx) = 0 points east.
 */

const COMPASS = ["E", "SE", "S", "SW", "W", "NW", "N", "NE"];

export function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

export function distanceBetween(origin, target) {
  return Math.hypot(target.x - origin.x, target.y - origin.y);
}

export function compassOf(dx, dy) {
  const step = Math.PI / 4;
  const index = ((Math.round(Math.atan2(dy, dx) / step) % 8) + 8) % 8;
  return COMPASS[index];
}

export function bearingBetween(origin, target) {
  return compassOf(target.x - origin.x, target.y - origin.y);
}

export function nearestOf(points, origin) {
  let best = null;
  let bestDistance = Infinity;
  for (const point of points) {
    const distance = distanceBetween(origin, point);
    if (distance < bestDistance) {
      best = point;
      bestDistance = distance;
    }
  }
  return best === null ? null : { point: best, distance: bestDistance };
}

/** Compass direction that walks away from the mass of the given points; `fallback` when they cancel out. */
export function awayFrom(origin, points, fallback) {
  let sumX = 0;
  let sumY = 0;
  for (const point of points) {
    const deltaX = origin.x - point.x;
    const deltaY = origin.y - point.y;
    const length = Math.hypot(deltaX, deltaY);
    if (length === 0) continue;
    sumX += deltaX / length;
    sumY += deltaY / length;
  }
  if (Math.hypot(sumX, sumY) < 0.05) return fallback || "N";
  return compassOf(sumX, sumY);
}

export function isWithin(point, origin, limit) {
  return distanceBetween(origin, point) <= limit;
}

export function weightRatio(current, maximum) {
  if (!Number.isFinite(maximum) || maximum <= 0) return 0;
  return clamp(current / maximum, 0, 1);
}

/** Round a possibly missing numeric field; a non-number becomes 0 instead of NaN. */
export function roundNumber(value, digits) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  const factor = 10 ** (digits === undefined ? 1 : digits);
  return Math.round(number * factor) / factor;
}

export function asList(value) {
  return Array.isArray(value) ? value : [];
}
