/**
 * Lightweight 4 Hz activity ledger for the current generation ("no hiding in safehouse for 7 days").
 * Tracks movement, exploration, combat/sleep/idle ratios, and L1 vs raw tool usage with zero LLM cost.
 */

export interface ActivitySummary {
  distanceWalked: number;
  maxHomeDist: number;
  buildingsVisited: number;
  peakInventoryWeight: number;
  weaponsEquippedCount: number;
  totalTicks: number;
  sleepTicks: number;
  outdoorTicks: number;
  idleTicks: number;
  sleepRatio: number;
  outdoorRatio: number;
  idleRatio: number;
  l1SkillCalls: number;
  rawSyscallCalls: number;
  inspectRawCalls: number;
}

export interface DayMilestone {
  generation: number;
  day: number;
  zombieKills: number;
  activity: ActivitySummary;
}

export interface ActivityTrackerOptions {
  onDayMilestone?: (milestone: DayMilestone) => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export class ActivityTracker {
  private readonly options: ActivityTrackerOptions;

  private spawnPos: { x: number; y: number } | null = null;
  private prevPos: { x: number; y: number } | null = null;
  private distanceWalked = 0;
  private maxHomeDist = 0;
  private readonly visitedBuildings = new Set<number>();
  private peakInventoryWeight = 0;
  private readonly equippedWeapons = new Set<string>();

  private totalTicks = 0;
  private sleepTicks = 0;
  private outdoorTicks = 0;
  private idleTicks = 0;

  private l1SkillCalls = 0;
  private rawSyscallCalls = 0;
  private inspectRawCalls = 0;

  private lastDay: number | null = null;

  constructor(options: ActivityTrackerOptions = {}) {
    this.options = options;
  }

  recordTick(rawData: Record<string, unknown>, generation = 1): void {
    const state = asRecord(rawData.state);
    if (state === null) return;

    this.totalTicks += 1;

    const x = finiteNumber(state.x);
    const y = finiteNumber(state.y);
    let stepDist = 0;
    if (x !== null && y !== null) {
      if (this.spawnPos === null) {
        this.spawnPos = { x, y };
      }
      if (this.prevPos !== null) {
        stepDist = Math.hypot(x - this.prevPos.x, y - this.prevPos.y);
        if (stepDist <= 20) {
          this.distanceWalked += stepDist;
        }
      }
      this.prevPos = { x, y };
      const homeDist = Math.hypot(x - this.spawnPos.x, y - this.spawnPos.y);
      if (homeDist > this.maxHomeDist) {
        this.maxHomeDist = homeDist;
      }
    }

    const buildingId = finiteNumber(state.buildingDefId) ?? finiteNumber(state.buildingId);
    if (buildingId !== null && buildingId !== 0) {
      this.visitedBuildings.add(buildingId);
    }

    const weight = finiteNumber(state.inventoryWeight);
    if (weight !== null && weight > this.peakInventoryWeight) {
      this.peakInventoryWeight = weight;
    }

    const weapon = asRecord(state.equippedWeapon);
    const weaponName = typeof weapon?.name === "string" ? weapon.name.trim() : "";
    if (weaponName !== "" && weaponName !== "Bare Hands" && weaponName !== "None") {
      this.equippedWeapons.add(weaponName);
    }

    const isAsleep = state.isAsleep === true;
    if (isAsleep) this.sleepTicks += 1;

    const isOutside = state.isOutside === true;
    if (isOutside) this.outdoorTicks += 1;

    const control = asRecord(rawData.control);
    const intent = asRecord(control?.intent);
    const inCombat = intent?.kind === "combat" || state.inCombat === true;
    const hasTimedActions = Array.isArray(state.currentActions) && state.currentActions.length > 0;
    const navigating = intent?.kind === "navigate";
    if (!isAsleep && !inCombat && !hasTimedActions && !navigating && stepDist < 0.2) {
      this.idleTicks += 1;
    }

    const rawDay = finiteNumber(state.gameDay);
    const daysSurvived = finiteNumber(state.daysSurvived);
    const day = rawDay !== null ? rawDay : daysSurvived !== null ? daysSurvived + 1 : null;
    if (day !== null && day >= 1) {
      const intDay = Math.floor(day);
      if (this.lastDay === null) {
        this.lastDay = intDay;
      } else if (intDay > this.lastDay) {
        this.lastDay = intDay;
        const zombieKills = finiteNumber(state.zombieKills) ?? 0;
        this.options.onDayMilestone?.({
          generation,
          day: intDay,
          zombieKills,
          activity: this.summary(),
        });
      }
    }
  }

  recordToolCall(name: string): void {
    if (name === "run_skill") this.l1SkillCalls += 1;
    else if (name === "call_syscall") this.rawSyscallCalls += 1;
    else if (name === "inspect_raw") this.inspectRawCalls += 1;
  }

  summary(): ActivitySummary {
    const total = this.totalTicks;
    return {
      distanceWalked: round2(this.distanceWalked),
      maxHomeDist: round2(this.maxHomeDist),
      buildingsVisited: this.visitedBuildings.size,
      peakInventoryWeight: round2(this.peakInventoryWeight),
      weaponsEquippedCount: this.equippedWeapons.size,
      totalTicks: total,
      sleepTicks: this.sleepTicks,
      outdoorTicks: this.outdoorTicks,
      idleTicks: this.idleTicks,
      sleepRatio: total > 0 ? round3(this.sleepTicks / total) : 0,
      outdoorRatio: total > 0 ? round3(this.outdoorTicks / total) : 0,
      idleRatio: total > 0 ? round3(this.idleTicks / total) : 0,
      l1SkillCalls: this.l1SkillCalls,
      rawSyscallCalls: this.rawSyscallCalls,
      inspectRawCalls: this.inspectRawCalls,
    };
  }

  reset(): void {
    this.spawnPos = null;
    this.prevPos = null;
    this.distanceWalked = 0;
    this.maxHomeDist = 0;
    this.visitedBuildings.clear();
    this.peakInventoryWeight = 0;
    this.equippedWeapons.clear();
    this.totalTicks = 0;
    this.sleepTicks = 0;
    this.outdoorTicks = 0;
    this.idleTicks = 0;
    this.l1SkillCalls = 0;
    this.rawSyscallCalls = 0;
    this.inspectRawCalls = 0;
    this.lastDay = null;
  }
}
