/** Loading the reader's sessions: all of them, or none left holding memory. */
import { expect, test } from "bun:test";
import { allOrRelease } from "../src/all-or-release";

function session(name: string, released: string[]) {
  return { name, release: async () => { released.push(name); } };
}

test("every one made is kept", async () => {
  const released: string[] = [];
  const made = await allOrRelease([Promise.resolve(session("vision", released)), Promise.resolve(session("step", released))]);
  expect(made.map((s) => s.name)).toEqual(["vision", "step"]);
  expect(released).toEqual([]);
});

test("one failing releases the others, then throws its failure", async () => {
  const released: string[] = [];
  const late = new Promise<ReturnType<typeof session>>((resolve) => setTimeout(() => resolve(session("step", released)), 5));
  const attempt = allOrRelease([Promise.resolve(session("vision", released)), Promise.reject(new Error("prefill is missing")), late]);
  await expect(attempt).rejects.toThrow("prefill is missing");
  // Including the one that finished after the failure
  expect(released.sort()).toEqual(["step", "vision"]);
});
