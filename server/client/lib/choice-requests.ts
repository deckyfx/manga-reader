/**
 * The app's one confirmation dialog, as state without React: at most one question is open, and every question gets
 * exactly one answer. `ConfirmProvider` draws whatever is open here; the logic lives apart so it can be tested.
 */

/** What a question was answered with: its main action, its second one, or neither (cancelled, replaced, dismissed). */
export type Choice = "confirm" | "alternative" | false;

/** A question, as far as answering it goes: whether it offers a second action at all. */
export interface ChoiceQuestion {
  alternative?: unknown;
}

interface Open<T> {
  question: T;
  resolve: (choice: Choice) => void;
}

export class ChoiceRequests<T extends ChoiceQuestion> {
  private open: Open<T> | null = null;
  private readonly listeners = new Set<() => void>();

  /** The question on show, or null. */
  get current(): T | null {
    return this.open?.question ?? null;
  }

  /** Puts a question up. One still unanswered is replaced, and counts as cancelled. */
  ask(question: T): Promise<Choice> {
    return new Promise<Choice>((resolve) => {
      const previous = this.open;
      this.open = { question, resolve };
      previous?.resolve(false);
      this.emit();
    });
  }

  /**
   * Answers the question on show and takes it down. A second action the question didn't offer counts as cancelled,
   * so a caller that never asked for one can't be handed it.
   */
  answer(choice: Choice): void {
    const open = this.open;
    if (!open) return;
    this.open = null;
    open.resolve(choice === "alternative" && open.question.alternative === undefined ? false : choice);
    this.emit();
  }

  /** For `useSyncExternalStore`. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

/** A plain confirmation's answer: yes only for the main action. */
export const isConfirmed = (choice: Choice): boolean => choice === "confirm";
