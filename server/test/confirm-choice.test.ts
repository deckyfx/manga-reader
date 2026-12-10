/**
 * The app's confirmation dialog as state (client/lib/choice-requests.ts): a plain question answers yes or no, as it
 * always has, and one offering a second action ("Delete and purge…") can be answered with that instead.
 */
import { describe, expect, test } from "bun:test";
import { ChoiceRequests, isConfirmed, type Choice } from "../client/lib/choice-requests";

interface Question {
  title: string;
  alternative?: { label: string };
}

const purgeOffer = { title: "Delete “A”?", alternative: { label: "Delete and purge…" } };

describe("one question at a time", () => {
  test("a question is on show until it is answered, and its answer is what was chosen", async () => {
    const requests = new ChoiceRequests<Question>();
    const asked = requests.ask(purgeOffer);
    expect(requests.current).toBe(purgeOffer);
    requests.answer("alternative");
    expect(requests.current).toBeNull();
    expect(await asked).toBe("alternative");
  });

  test("each of the three answers comes back as itself", async () => {
    const requests = new ChoiceRequests<Question>();
    const answers: Choice[] = [];
    for (const choice of ["confirm", "alternative", false] as const) {
      const asked = requests.ask(purgeOffer);
      requests.answer(choice);
      answers.push(await asked);
    }
    expect(answers).toEqual(["confirm", "alternative", false]);
  });

  test("a question that offers no second action can't be answered with one: it counts as cancelled", async () => {
    const requests = new ChoiceRequests<Question>();
    const asked = requests.ask({ title: "Delete “A”?" });
    requests.answer("alternative");
    expect(await asked).toBe(false);
  });

  test("a new question replaces one still unanswered, which counts as cancelled", async () => {
    const requests = new ChoiceRequests<Question>();
    const first = requests.ask(purgeOffer);
    const second = requests.ask({ title: "Something else?" });
    expect(await first).toBe(false);
    expect(requests.current?.title).toBe("Something else?");
    requests.answer("confirm");
    expect(await second).toBe("confirm");
  });

  test("an answer with nothing on show is ignored", () => {
    const requests = new ChoiceRequests<Question>();
    expect(() => requests.answer("confirm")).not.toThrow();
    expect(requests.current).toBeNull();
  });

  test("whoever draws the dialog hears of every change", async () => {
    const requests = new ChoiceRequests<Question>();
    let changes = 0;
    const stop = requests.subscribe(() => changes++);
    const asked = requests.ask(purgeOffer);
    requests.answer(false);
    await asked;
    stop();
    void requests.ask(purgeOffer);
    expect(changes).toBe(2);
  });
});

describe("a plain confirmation, as callers of useConfirm see it", () => {
  test("yes only for the main action: the second action and cancelling are both no", () => {
    expect(isConfirmed("confirm")).toBe(true);
    expect(isConfirmed("alternative")).toBe(false);
    expect(isConfirmed(false)).toBe(false);
  });
});
