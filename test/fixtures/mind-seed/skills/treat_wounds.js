/**
 * Coroutine skill template: read the wounds from the projection, bandage every untreated one,
 * and tell the audience what happened.
 */

export const SKILL_META = {
  name: "treat_wounds",
  description: "Bandage every bleeding, cut or deep wound that has no dressing.",
  params: {
    emergency: "pass true to treat even light scratches (default true)"
  }
};

function untreatedWounds(wounds) {
  return wounds.filter((wound) => {
    if (wound.bleeding) return true;
    if (wound.deepWound) return true;
    return wound.cut === true && wound.bandaged !== true;
  });
}

export function* run(params, ctx) {
  const view = ctx.view() || {};
  const wounds = (view.signals && view.signals.wounds) || [];
  const needy = untreatedWounds(wounds);

  if (needy.length === 0) return ctx.done("没有需要处理的伤");

  const parts = needy.map((wound) => String(wound.part)).join("、");
  yield ctx.emit("处理伤口 " + parts, "warn");

  const result = yield ctx.call("bandage", { emergency: true });
  if (!result || result.ok !== true) {
    const reason = result && result.error ? String(result.error) : "没有可用绷带";
    return ctx.done("包扎失败: " + reason);
  }

  yield ctx.emit("包扎完成", "gain");
  return ctx.done("已处理 " + needy.length + " 处伤口");
}
