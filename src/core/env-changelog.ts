/**
 * Tracks which environment / adapter changelog entries a soft-layer installation has already been told about.
 *
 * Stored in runtime data (never committed to the mind repository), so acknowledging an upstream environment
 * change never pollutes the AI's own commit stream or HUD commit card.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EnvironmentChange } from "./adapter";

interface StoredChangelog {
  version: 1;
  seen: string[];
}

export class EnvironmentChangelogStore {
  private readonly file: string | null;
  private readonly seen = new Set<string>();

  constructor(file: string | null = null) {
    this.file = file;
    if (file !== null && existsSync(file)) this.load(file);
  }

  unread(entries: readonly EnvironmentChange[] | undefined): EnvironmentChange[] {
    if (!entries || entries.length === 0) return [];
    return entries.filter((entry) => !this.seen.has(entry.id));
  }

  markSeen(ids: readonly string[]): void {
    let changed = false;
    for (const id of ids) {
      if (!this.seen.has(id)) {
        this.seen.add(id);
        changed = true;
      }
    }
    if (changed && this.file !== null) this.save(this.file);
  }

  hasSeen(id: string): boolean {
    return this.seen.has(id);
  }

  private load(file: string): void {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StoredChangelog>;
      if (Array.isArray(parsed.seen)) {
        for (const id of parsed.seen) {
          if (typeof id === "string" && id.length > 0) this.seen.add(id);
        }
      }
    } catch {
      // a broken state file must not block startup; unseen entries will simply be delivered once
    }
  }

  private save(file: string): void {
    mkdirSync(dirname(file), { recursive: true });
    const payload: StoredChangelog = { version: 1, seen: [...this.seen] };
    writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }
}

export function formatEnvironmentChanges(changes: readonly EnvironmentChange[]): string {
  if (changes.length === 0) return "";
  const lines = [
    "[环境变更公告] 以下底层环境 / 适配层规则刚刚发生更新（仅通知一次）：",
    ...changes.map((entry) => `- (${entry.at}) ${entry.summary}`),
    "提示：你现有软仓里针对旧环境行为写的绕路代码、阈值或注释可能已过时（有些仍可留作异常兜底，有些已多余）；请结合当前现场实测自行决定保留、改写，或用 delete_module 退役冗余模块。",
  ];
  return lines.join("\n");
}
