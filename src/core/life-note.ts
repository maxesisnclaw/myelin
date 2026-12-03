/**
 * This generation's living note: one free-form Markdown document the slow layer keeps for as long as one
 * life lasts. It is deliberately not a stack or a schema 鈥?the model rewrites the whole page whenever its
 * big objective, its coordinates, its route conditions or its safe spots change.
 *
 * The file lives next to the runtime data (`dataDir/life-note.md`), so a restart resumes the same page.
 * A note built with `file: null` is memory only, which is what tests and one-off runs use.
 *
 * Nothing here knows what a game is: it stores text and a monotonic revision number, and nothing else.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface LifeNoteState {
  /** Monotonic within one process; starts at 1 when a page was loaded from disk. */
  revision: number;
  content: string;
}

/** The narrow port the tool surface needs; `LifeNote` is one implementation. */
export interface LifeNotePort {
  readonly revision: number;
  read(): LifeNoteState;
  write(content: string): LifeNoteState;
  /** A new life starts blank. */
  clear(): LifeNoteState;
}

export interface LifeNoteOptions {
  /** Where the Markdown page lives; `null` keeps it in memory. */
  file?: string | null;
}

export class LifeNote implements LifeNotePort {
  private readonly file: string | null;
  private content = "";
  private rev = 0;

  constructor(options: LifeNoteOptions = {}) {
    this.file = options.file ?? null;
    if (this.file === null || !existsSync(this.file)) return;
    try {
      this.content = readFileSync(this.file, "utf8");
      this.rev = this.content.trim() === "" ? 0 : 1;
    } catch {
      // an unreadable page is an empty page, never a failure to boot
      this.content = "";
      this.rev = 0;
    }
  }

  get filePath(): string | null {
    return this.file;
  }

  get revision(): number {
    return this.rev;
  }

  get text(): string {
    return this.content;
  }

  read(): LifeNoteState {
    return { revision: this.rev, content: this.content };
  }

  /** Replace the whole page. The revision always moves forward, so a stale handover draft can be told apart. */
  write(content: string): LifeNoteState {
    this.content = typeof content === "string" ? content : String(content);
    this.rev += 1;
    this.persist();
    return this.read();
  }

  /** A new life starts with a blank page; the revision still moves forward. */
  clear(): LifeNoteState {
    this.content = "";
    this.rev += 1;
    this.persist();
    return this.read();
  }

  private persist(): void {
    const file = this.file;
    if (file === null) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, this.content, "utf8");
    } catch {
      // a full disk must not take the loop down; the page stays in memory
    }
  }
}

