/**
 * Coroutine skill template: walk to nearby containers and take what matches, reporting each pick-up.
 * Parameters are declared in SKILL_META so the runtime can register this skill as a tool.
 */

export const SKILL_META = {
  name: "loot_matching",
  description: "Search nearby containers and take items whose name or type contains a fragment.",
  params: {
    match: "case-insensitive name or type fragment; empty takes everything",
    maxWeightRatio: "stop at this fraction of carrying capacity (default 0.8)",
    maxDist: "container search radius in tiles (default 6)"
  }
};

function matches(item, fragment) {
  if (fragment.length === 0) return true;
  const name = String(item.name || "").toLowerCase();
  const type = String(item.fullType || "").toLowerCase();
  return name.indexOf(fragment) >= 0 || type.indexOf(fragment) >= 0;
}

export function* run(params, ctx) {
  const options = params || {};
  const fragment = String(options.match || "").toLowerCase();
  const ratio = Number(options.maxWeightRatio) || 0.8;
  const maxDistance = Number(options.maxDist) || 6;

  const view = ctx.view() || {};
  const vitals = (view.signals && view.signals.vitals) || {};
  const maxWeight = Number(vitals.maxWeight) || 11;
  const budget = maxWeight * ratio;
  let carried = Number(vitals.inventoryWeight) || 0;
  let taken = 0;

  const raw = ctx.raw() || {};
  const boxes = ((raw.containers || {}).containers) || [];

  for (const box of boxes) {
    if (carried >= budget) break;
    if (Number(box.distance) > maxDistance) continue;

    const wanted = (box.items || []).filter((item) => matches(item, fragment));
    if (wanted.length === 0) continue;

    const approach = yield ctx.call("nav_approach", {
      x: box.x,
      y: box.y,
      z: box.z,
      standoff: 1
    });
    if (!approach || approach.ok !== true) {
      yield ctx.emit("够不到 " + String(box.containerKey), "miss");
      continue;
    }

    for (const item of wanted) {
      if (carried >= budget) break;
      const result = yield ctx.call("transfer_item", {
        itemId: item.id,
        from: box.containerKey,
        to: "inventory"
      });
      if (result && result.ok === true) {
        const weight = Number(item.weight) || 0;
        carried += weight;
        taken += 1;
        yield ctx.emit("+1 " + String(item.name), "gain");
      }
    }
  }

  if (taken === 0) return ctx.done("没有找到匹配的物品");
  return ctx.done("拿走 " + taken + " 件，负重 " + carried.toFixed(1) + "/" + maxWeight);
}
