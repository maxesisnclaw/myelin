/** Raw state in, one readable frame out: the only shape reflexes, skills and L2 have to agree on. */
function readWounds(state) {
  return lib.asList(state.injuries).map((injury) => ({
    part: injury.part,
    bleeding: injury.bleeding === true,
    bleedingTime: lib.roundNumber(injury.bleedingTime, 2),
    cut: injury.cut === true,
    deepWound: injury.deepWounded === true,
    deepWoundTime: lib.roundNumber(injury.deepWoundTime, 2),
    haveGlass: injury.haveGlass === true,
    bandaged: injury.bandaged === true,
    bandageLife: lib.roundNumber(injury.bandageLife, 2),
    bandageDirty: injury.bandageDirty === true,
    infected: injury.infected === true || injury.woundInfected === true,
    fractured: injury.fractured === true,
    health: lib.roundNumber(injury.health)
  }));
}

function readThreats(state, control) {
  const zombies = lib.asList(state.nearestZombies);
  const pocket = control.pocket || {};
  const nearest = zombies.reduce((best, zombie) => Math.min(best, Number(zombie.distance) || Infinity), Infinity);
  return {
    nearest: Number.isFinite(nearest) ? lib.roundNumber(nearest, 2) : null,
    within3: zombies.filter((zombie) => Number(zombie.distance) <= 3).length,
    within6: zombies.filter((zombie) => Number(zombie.distance) <= 6).length,
    targeting: zombies.filter((zombie) => zombie.targetsPlayer === true).length,
    prone: zombies.filter((zombie) => zombie.knockedDown === true).length,
    standingNearby: zombies.filter((zombie) => zombie.knockedDown !== true && Number(zombie.distance) <= 3).length,
    pocketStanding: Number(pocket.standing) || 0,
    pocketLive: Number(pocket.live) || 0,
    nearestStanding: pocket.nearestStanding === undefined ? null : lib.roundNumber(pocket.nearestStanding, 2)
  };
}

export function project(raw) {
  const root = raw || {};
  const state = root.state || {};
  const inventory = root.inventory || {};
  const control = root.control || {};
  const openings = lib.asList((root.doors || {}).doors);
  const boxes = lib.asList((root.containers || {}).containers);
  const wounds = readWounds(state);
  const unbandaged = wounds.filter((wound) => wound.bleeding && !wound.bandaged);
  const threats = readThreats(state, control);
  const helicopter = state.helicopter || {};
  const nearestBox = boxes.reduce((best, box) => Math.min(best, Number(box.distance) || Infinity), Infinity);

  const signals = {
    identity: {
      name: state.name || "unknown",
      dead: state.playerDead === true,
      asleep: state.isAsleep === true,
      outside: state.isOutside === true,
      roomName: state.roomName || null,
      buildingId: state.buildingId === undefined ? null : state.buildingId
    },
    vitals: {
      health: lib.roundNumber(state.bodyHealth),
      endurance: lib.roundNumber(state.endurance, 2),
      fatigue: lib.roundNumber(state.fatigue, 2),
      hunger: lib.roundNumber(state.hunger, 2),
      thirst: lib.roundNumber(state.thirst, 2),
      pain: lib.roundNumber(state.pain, 2),
      inventoryWeight: lib.roundNumber(state.inventoryWeight, 2),
      maxWeight: lib.roundNumber(state.maxWeight, 2)
    },
    wounds: wounds,
    bleedingCount: unbandaged.length,
    shoes: { condition: state.shoesCondition === undefined ? null : lib.roundNumber(state.shoesCondition) },
    weapon: state.equippedWeapon || null,
    threats: threats,
    openings: {
      doorsOpen: openings.filter((entry) => entry.type !== "window" && entry.open === true).length,
      doorsClosed: openings.filter((entry) => entry.type !== "window" && entry.open !== true).length,
      windows: openings.filter((entry) => entry.type === "window").length,
      barricaded: openings.filter((entry) => entry.barricaded === true).length
    },
    containers: {
      count: boxes.length,
      items: boxes.reduce((total, box) => total + (Number(box.itemCount) || 0), 0),
      nearest: Number.isFinite(nearestBox) ? lib.roundNumber(nearestBox, 2) : null
    },
    helicopter: { active: helicopter.active === true },
    control: {
      armed: control.armed === true,
      intent: control.intent ? `${control.intent.kind}:${control.intent.stance}` : null,
      lastRelease: control.lastRelease ? control.lastRelease.reason : null
    }
  };

  const weapon = signals.weapon;
  const weaponText = weapon ? `${weapon.name} ${weapon.condition}/${weapon.conditionMax}` : "空手";
  const place = signals.identity.outside ? "室外" : `室内 ${signals.identity.roomName || ""}`.trim();
  const closest = threats.nearest === null ? "附近无威胁" : `最近僵尸 ${threats.nearest}m`;
  const blood = unbandaged.length === 0 ? "" : ` 流血 ${unbandaged.length} 处(${unbandaged.map((wound) => wound.part).join("、")})`;
  const summaryText = `${signals.identity.name} 生命 ${signals.vitals.health}%${blood} ${weaponText} ${closest} ${place}`;
  return { summaryText: summaryText.trim(), signals: signals };
}
