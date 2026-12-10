/**
 * Where the server's own language model is, and whether it is there: llama.cpp and the model it runs.
 *
 * Only looks. `--doctor` asks here too, and it describes the machine without changing it, so nothing in this file may reach
 * the logger or the database: the one makes its folder, and the other its file, as soon as it is imported.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { env } from "@/env";
import { runtime } from "@/runtime-config";
import { LLAMA_CPP, llmModelPin, type LlamaArchive, type LlmModelPin } from "@/shared/model-pins";
import { llmModelSource, modelState, readRecord } from "@/services/model-record";

/** The build of llama.cpp for this machine, or undefined when its release has none. */
export const archive = (): LlamaArchive | undefined => LLAMA_CPP.archives[`${process.platform}-${process.arch}`];

/** The program, as it is called in the archive. */
export const LLAMA_SERVER = process.platform === "win32" ? "llama-server.exe" : "llama-server";

/**
 * Where this build is unpacked, named for the machine it is built for as well: a data folder can be shared between a
 * Mac and the Linux container beside it, and either finding the other's program would take it for its own.
 */
export const llamaHome = (): string => join(env.LLAMA_DIR, `${LLAMA_CPP.build}-${process.platform}-${process.arch}`);

/** Where this build's llama-server is, or would be. */
export const llamaServerPath = (): string => join(llamaHome(), LLAMA_SERVER);

/** The catalogue entry chosen in Settings for the server's own model. */
export const chosenLlmModel = (): LlmModelPin => llmModelPin(runtime.LLM_LOCAL_MODEL);

export const llmModelPath = (): string => join(env.LLM_MODELS_DIR, chosenLlmModel().file);

/** The folder only gets its name once the whole archive is unpacked in it, so finding the program means finding all of it. */
export const programHere = (): boolean => existsSync(llamaServerPath());

/**
 * Whether the model is there to be used: checked, or somebody's own under its name, or — before anything has looked at it
 * — a file of the right size, which is what a copy carried over from another machine is.
 */
export function modelHere(): boolean {
  const source = llmModelSource();
  switch (modelState(source, readRecord(source.dir)[source.origin])) {
    case "current":
    case "foreign":
      return true;
    case "missing":
      return false;
    default:
      return statSync(llmModelPath(), { throwIfNoEntry: false })?.size === chosenLlmModel().bytes;
  }
}

/** Whether a catalogue entry's file is here, by its size: what Settings says beside each one it offers. */
export const llmModelFileHere = (model: LlmModelPin): boolean =>
  statSync(join(env.LLM_MODELS_DIR, model.file), { throwIfNoEntry: false })?.size === model.bytes;

/** The bytes still to be downloaded. */
export const missingBytes = (): number => (programHere() ? 0 : (archive()?.bytes ?? 0)) + (modelHere() ? 0 : chosenLlmModel().bytes);

/** A device llama.cpp can put the model's layers on, as `--list-devices` names it. */
export interface LlamaListedDevice {
  /** Its backend's name for it: `Vulkan0`, `CUDA0`, `Metal`. */
  id: string;
  /** What it is: `AMD Radeon Graphics (RADV PHOENIX)`. */
  name: string;
}

/**
 * The devices in what `llama-server --list-devices` printed: one line each, `  Vulkan0: AMD Radeon … (18012 MiB, 17660
 * MiB free)`. None is a machine (or a container without /dev/dri) where it runs on the processor alone.
 */
export function devicesFrom(output: string): LlamaListedDevice[] {
  return output.split("\n")
    .map((line) => /^\s+(\S+): (.+?) \(\d+ MiB, \d+ MiB free\)\s*$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ id: match[1] ?? "", name: match[2] ?? "" }));
}
