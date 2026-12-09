/**
 * Where the server's own language model is, and whether it is there: llama.cpp and the model it runs.
 *
 * Only looks. `--doctor` asks here too, and it describes the machine without changing it, so nothing in this file may reach
 * the logger or the database: the one makes its folder, and the other its file, as soon as it is imported.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { env } from "@/env";
import { LLAMA_CPP, LLM_MODEL, type LlamaArchive } from "@/shared/model-pins";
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

export const llmModelPath = (): string => join(env.LLM_MODELS_DIR, LLM_MODEL.file);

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
      return statSync(llmModelPath(), { throwIfNoEntry: false })?.size === LLM_MODEL.bytes;
  }
}

/** The bytes still to be downloaded. */
export const missingBytes = (): number => (programHere() ? 0 : (archive()?.bytes ?? 0)) + (modelHere() ? 0 : LLM_MODEL.bytes);
