/**
 * `--setup` in a terminal, its questions answered by a script: what it writes to the file, and what it keeps in
 * Settings, through the same save as Settings. Run again on a server set up before, an answer can take back what an
 * earlier setup gave.
 */
import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdSetting, runtime } from "@/runtime-config";
import { saveRuntimeSettings } from "@/stores/settings-store";

/** The answer to each question, by what it asks. */
const SCRIPT: Record<string, unknown> = {
  "Which OCR reader?": "baberu",
  "Which translator?": "llm",
  "Where does the language model run?": "here",
  "Which model?": "index-translate-9b",
  "Sound effects to clean off a page": "mild",
  "Save these?": true,
};
const asked: string[] = [];
const answer = async ({ message, initialValue, initialValues }: { message: string; initialValue?: unknown; initialValues?: unknown }) => {
  asked.push(message);
  if (message in SCRIPT) return SCRIPT[message];
  return initialValues ?? initialValue ?? "";
};
mock.module("@clack/prompts", () => ({
  intro: () => {},
  outro: () => {},
  note: () => {},
  cancel: () => {},
  isCancel: () => false,
  log: { step: () => {}, info: () => {}, warn: () => {} },
  text: answer,
  password: answer,
  select: answer,
  confirm: answer,
  multiselect: answer,
}));

const dir = mkdtempSync(join(tmpdir(), "setup-terminal-"));
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await saveRuntimeSettings({ LLM_URL: "", LLM_MODEL: "", LLM_API_KEY: "", OCR_ENGINE: "", PREFERRED_TRANSLATION_ENGINE: "", LLM_LOCAL_MODEL: "", SFX_LEVEL: "" });
  for (const name of ["OCR_MODEL_ENABLED", "TRANSLATE_MODEL_ENABLED", "TEXT_SEG_MODEL_ENABLED", "INPAINT_MODEL_ENABLED", "BUBBLE_MODEL_ENABLED", "DICT_MODEL_ENABLED"] as const) {
    await saveRuntimeSettings({ [name]: "" });
  }
});

describe("--setup run again", () => {
  test("choosing the language model on this machine takes back the server address an earlier setup gave", async () => {
    // As an earlier setup, or Settings, left it: a server of its own, with a model and a key
    await saveRuntimeSettings({ LLM_URL: "http://llm.lan:11434/v1", LLM_MODEL: "qwen3", LLM_API_KEY: "an-old-key-0123" });
    const { runSetup } = await import("@/commands/setup");
    const { keepSetupChoices } = await import("@/setup/keep-choices");
    const { settings, choices } = await runSetup(dir, false, { PORT: "3579", HOST: "127.0.0.1" });
    expect(asked).toContain("Where does the language model run?");
    // Where it listens is the file's, and only that
    expect(settings).toEqual({});
    expect(readFileSync(join(dir, ".env"), "utf8")).not.toContain("LLM_");
    await keepSetupChoices(choices);
    expect(runtime.PREFERRED_TRANSLATION_ENGINE).toBe("llm");
    expect(runtime.OCR_ENGINE).toBe("baberu");
    // The server's own now: nothing elsewhere wins over it
    expect(runtime.LLM_URL).toBe("");
    expect(runtime.LLM_MODEL).toBe("");
    expect(runtime.LLM_API_KEY).toBe("");
    expect(runtime.SFX_LEVEL).toBe("mild");
    holdSetting("PREFERRED_TRANSLATION_ENGINE", undefined);
  });
});
