/** One undoable change on the page (a region, the mask, a block's text or style); both directions call the server. */
export interface Command {
  label: string;
  undo(): Promise<void>;
  redo(): Promise<void>;
  /**
   * Changes that are one step to the person: a command pushed right after one with the same key joins it, so one undo
   * goes back to before the first. Typing saves as it goes, and one stretch of typing is one step.
   */
  merge?: string;
  /** How long after the previous change with its key this one still joins it, in ms. Unset: however long. */
  mergeWithin?: number;
}

/**
 * Undo / redo stack of server-backed commands. Recreating a deleted region gives it a new block id, so commands
 * record ids through `resolve`, which follows the aliases added whenever a region comes back under a new id.
 */
export class CommandHistory {
  private past: Command[] = [];
  private future: Command[] = [];
  private readonly aliases = new Map<number, number>();
  /** The latest push and when it was made: only that one can be joined, and only while nothing was undone since. */
  private lastPush: { command: Command; at: number } | null = null;

  constructor(
    private readonly onChange: () => void,
    private readonly limit = 100,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  /** Label of the change the next undo reverts, for tooltips. */
  get undoLabel(): string | undefined {
    return this.past.at(-1)?.label;
  }

  get redoLabel(): string | undefined {
    return this.future.at(-1)?.label;
  }

  /** The block's current id, following recreations. */
  resolve(id: number): number {
    const seen = new Set<number>();
    let current = id;
    while (this.aliases.has(current) && !seen.has(current)) {
      seen.add(current);
      current = this.aliases.get(current) ?? current;
    }
    return current;
  }

  /** Records that the block known as `from` now has id `to`. */
  alias(from: number, to: number): void {
    if (from !== to) this.aliases.set(from, to);
  }

  /**
   * Adds a change that has already been applied; clears the redo stack. One that continues the latest change (same
   * `merge` key, within its `mergeWithin`) replaces it with a step that undoes both and redoes to the newest.
   */
  push(command: Command): void {
    const at = this.now();
    const last = this.past.at(-1);
    const joins = command.merge !== undefined && last !== undefined && this.lastPush?.command === last && last.merge === command.merge
      && at - this.lastPush.at <= (command.mergeWithin ?? Infinity);
    const step: Command = joins && last ? { ...command, undo: last.undo } : command;
    if (joins) this.past[this.past.length - 1] = step;
    else this.past.push(step);
    if (this.past.length > this.limit) this.past.shift();
    this.lastPush = { command: step, at };
    this.future = [];
    this.onChange();
  }

  /** Reverts the latest change. On failure the history is cleared, since it no longer matches the server. */
  async undo(): Promise<void> {
    const command = this.past.pop();
    if (!command) return;
    this.lastPush = null;
    try {
      await command.undo();
      this.future.push(command);
    } catch (err) {
      this.clear();
      throw err;
    } finally {
      this.onChange();
    }
  }

  /** Re-applies the latest undone change. On failure the history is cleared. */
  async redo(): Promise<void> {
    const command = this.future.pop();
    if (!command) return;
    this.lastPush = null;
    try {
      await command.redo();
      this.past.push(command);
    } catch (err) {
      this.clear();
      throw err;
    } finally {
      this.onChange();
    }
  }

  clear(): void {
    this.lastPush = null;
    this.past = [];
    this.future = [];
    this.aliases.clear();
    this.onChange();
  }
}
