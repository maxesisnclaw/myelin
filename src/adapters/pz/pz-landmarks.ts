/**
 * The town around the character, read from the map's own zone list.
 *
 * `objects.lua` is the game's per-map list of named zones (`{ name = "FireDept", type = "ZombiesType", x = …,
 * y = … }`). A place worth a trip is a handful of overlapping rectangles; this module keeps those, merges one
 * place's rectangles into one point, and hands back what is near the character with the compass word and the
 * straight-line distance in tiles. Text in, landmarks out — nothing here reads the game or the disk unless
 * `loadObjectsLua()` is called.
 */

export interface RawZone {
  name: string;
  type: string;
  x: number;
  y: number;
  z: number;
  width: number;
  height: number;
}

/** One kind of place worth walking to: what it is called, and what a survivor goes there for. */
export interface LandmarkKind {
  id: string;
  label: string;
  value: string;
  match: RegExp;
}

export const LANDMARK_KINDS: readonly LandmarkKind[] = [
  { id: "fire", label: "消防局", value: "消防斧、防护服、撬棍", match: /fire/i },
  { id: "police", label: "警察局", value: "枪械弹药、警棍、防弹衣", match: /police/i },
  { id: "clinic", label: "诊所", value: "缝合针、绷带、止痛药与抗生素", match: /doctor|clinic|pharmacy|hospital/i },
  { id: "school", label: "学校", value: "大书包、图书杂志、食堂食物", match: /school/i },
  { id: "supermarket", label: "超市", value: "大量食物、罐头与水", match: /variousfoodmarket|grocery|supermarket|gigamart/i },
  { id: "hardware", label: "五金店", value: "撬棍、斧头、大锤、发电机工具", match: /hardware|toolstore|tools/i },
  { id: "gunstore", label: "枪店", value: "武器弹药与战术包", match: /gunstore|hunting/i },
  { id: "books", label: "书店/邮局", value: "技能书与发电机杂志", match: /bookstore|library|postal/i },
  { id: "gas", label: "加油站", value: "汽油桶与零食", match: /gasstorage|gasstation|fossil/i },
  { id: "junkyard", label: "废车场/汽修", value: "工具、千斤顶、电池与车钥匙", match: /junkyard|mechanic|autoshop/i },
  { id: "church", label: "教堂", value: "清静歇脚点", match: /church/i },
];

/** A place on the map, once its zones are merged. `x`/`y` are the centre in tiles. */
export interface Landmark {
  /** Stable id: the kind plus a running number within that kind (`fire-1`). */
  id: string;
  kind: string;
  name: string;
  value: string;
  x: number;
  y: number;
  /** How many named zones were merged into this point. */
  zones: number;
}

/** Two zones of one place are at most this far apart (the width of a town block). */
export const LANDMARK_CLUSTER_TILES = 65;

const ZONE = /\{\s*name\s*=\s*"([^"]*)"\s*,\s*type\s*=\s*"([^"]*)"\s*,\s*x\s*=\s*(-?\d+)\s*,\s*y\s*=\s*(-?\d+)\s*,\s*z\s*=\s*(-?\d+)\s*,\s*width\s*=\s*(\d+)\s*,\s*height\s*=\s*(\d+)/g;

/** Every named zone of the map, in file order. A file with none of the blocks (or no text) is an empty list. */
export function parseObjectsLua(text: string): RawZone[] {
  const zones: RawZone[] = [];
  if (typeof text !== "string" || text.length === 0) return zones;
  ZONE.lastIndex = 0;
  for (let match = ZONE.exec(text); match !== null; match = ZONE.exec(text)) {
    zones.push({
      name: match[1] ?? "",
      type: match[2] ?? "",
      x: Number(match[3]),
      y: Number(match[4]),
      z: Number(match[5]),
      width: Number(match[6]),
      height: Number(match[7]),
    });
  }
  return zones;
}

/** The kind a zone's name stands for, or null when it is not a place worth a trip. */
export function landmarkKindOf(name: string): LandmarkKind | null {
  if (!name) return null;
  for (const kind of LANDMARK_KINDS) {
    if (kind.match.test(name)) return kind;
  }
  return null;
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

const centerOf = (zone: RawZone): { x: number; y: number } => ({
  x: zone.x + zone.width / 2,
  y: zone.y + zone.height / 2,
});

/**
 * The named zones merged into one point per place: same kind, centres within `clusterTiles` of the cluster's
 * running centre. The file order decides which rectangle starts a cluster, so one map file always yields the
 * same list.
 */
export function extractLandmarks(zones: readonly RawZone[], opts: { clusterTiles?: number } = {}): Landmark[] {
  const reach = opts.clusterTiles ?? LANDMARK_CLUSTER_TILES;
  const clusters: Array<{ kind: LandmarkKind; x: number; y: number; n: number }> = [];
  for (const zone of zones) {
    const kind = landmarkKindOf(zone.name);
    if (kind === null) continue;
    const center = centerOf(zone);
    let best: (typeof clusters)[number] | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const cluster of clusters) {
      if (cluster.kind.id !== kind.id) continue;
      const distance = Math.hypot(cluster.x - center.x, cluster.y - center.y);
      if (distance <= reach && distance < bestDistance) {
        best = cluster;
        bestDistance = distance;
      }
    }
    if (best !== null) {
      best.x = (best.x * best.n + center.x) / (best.n + 1);
      best.y = (best.y * best.n + center.y) / (best.n + 1);
      best.n += 1;
    } else {
      clusters.push({ kind, x: center.x, y: center.y, n: 1 });
    }
  }
  const counters = new Map<string, number>();
  return clusters.map((cluster) => {
    const index = (counters.get(cluster.kind.id) ?? 0) + 1;
    counters.set(cluster.kind.id, index);
    return {
      id: `${cluster.kind.id}-${index}`,
      kind: cluster.kind.id,
      name: cluster.kind.label,
      value: cluster.kind.value,
      x: round1(cluster.x),
      y: round1(cluster.y),
      zones: cluster.n,
    };
  });
}

/** The eight compass words, east first, clockwise (the game's y grows south). */
export const COMPASS_WORDS = ["东", "东南", "南", "西南", "西", "西北", "北", "东北"] as const;
export type CompassWord = (typeof COMPASS_WORDS)[number];

/** The compass word from `from` to `to`. A point exactly north is 北 even when it is also a little west. */
export function compassFrom(from: { x: number; y: number }, to: { x: number; y: number }): CompassWord {
  const degrees = (Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI;
  const index = ((Math.round(degrees / 45) % 8) + 8) % 8;
  return COMPASS_WORDS[index] ?? "北";
}

export interface NearbyLandmark {
  landmark: Landmark;
  /** Straight-line distance in tiles, one decimal. */
  distance: number;
  /** `西南` — where the place is from the character. */
  direction: CompassWord;
}

/**
 * The landmarks near the character, one guaranteed spot per kind and then the rest by distance.
 *
 * `limit` is small on purpose (the model reads this every turn), so a plain nearest-N cut would let three
 * `Vegitation`-side clinics within 80 tiles push the only fire station 500 tiles away out of the list. Every kind
 * therefore first takes its own nearest point; the remaining places are filled nearest-first, and the result is
 * returned nearest-first.
 */
export function nearbyLandmarks(
  landmarks: readonly Landmark[],
  x: number,
  y: number,
  opts: { maxDist?: number; limit?: number } = {},
): NearbyLandmark[] {
  const limit = Math.max(1, opts.limit ?? 12);
  const maxDist = opts.maxDist ?? 600;
  const within = landmarks
    .map((landmark) => ({ landmark, distance: Math.hypot(landmark.x - x, landmark.y - y) }))
    .filter((entry) => entry.distance <= maxDist)
    .sort((left, right) => left.distance - right.distance);

  const chosen: typeof within = [];
  const seenKinds = new Set<string>();
  for (const entry of within) {
    if (chosen.length >= limit) break;
    if (seenKinds.has(entry.landmark.kind)) continue;
    seenKinds.add(entry.landmark.kind);
    chosen.push(entry);
  }
  const kept = new Set(chosen.map((entry) => entry.landmark.id));
  for (const entry of within) {
    if (chosen.length >= limit) break;
    if (kept.has(entry.landmark.id)) continue;
    kept.add(entry.landmark.id);
    chosen.push(entry);
  }

  return chosen
    .sort((left, right) => left.distance - right.distance)
    .slice(0, limit)
    .map((entry) => ({
      landmark: entry.landmark,
      distance: round1(entry.distance),
      direction: compassFrom({ x, y }, entry.landmark),
    }));
}

/** `西南 174 格` — the distance phrase the HUD and the model both read. */
export function directionText(near: Pick<NearbyLandmark, "direction" | "distance">): string {
  return `${near.direction} ${Math.round(near.distance)} 格`;
}

/**
 * The landmarks near the character, hung on the raw snapshot for `perception/view.js` to project however it
 * wants. Returns a new object; the input is not mutated. Missing coordinates yield an empty list.
 */
export function attachLandmarks(
  data: Record<string, unknown>,
  landmarks: readonly Landmark[],
  opts: { maxDist?: number; limit?: number } = {},
): Record<string, unknown> {
  const state = typeof data.state === "object" && data.state !== null ? (data.state as Record<string, unknown>) : {};
  const x = Number(state.x);
  const y = Number(state.y);
  const near = Number.isFinite(x) && Number.isFinite(y) ? nearbyLandmarks(landmarks, x, y, opts) : [];
  const plain = near.map((entry) => ({
    id: entry.landmark.id,
    kind: entry.landmark.kind,
    name: entry.landmark.name,
    value: entry.landmark.value,
    x: entry.landmark.x,
    y: entry.landmark.y,
    zones: entry.landmark.zones,
    direction: entry.direction,
    distance: entry.distance,
  }));
  return { ...data, landmarks: plain };
}
