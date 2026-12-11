/**
 * What the language model ran on, and what --doctor says of the settings: read from what llama.cpp prints and from
 * the files beside the server, so a container without its GPU, or a setting left in a file that is no longer read, is
 * said plainly rather than guessed at.
 */
import { describe, expect, test } from "bun:test";
import { leftovers, redacted } from "@/commands/doctor";
import { holdSetting } from "@/runtime-config";
import { deviceFrom } from "@/services/llama-server";
import { devicesFrom } from "@/services/llm-files";

/** As llama.cpp b13001 lists them on the machine this was written on, and in a container without /dev/dri. */
const LISTED = "Available devices:\n  Vulkan0: AMD Radeon Graphics (RADV PHOENIX) (18012 MiB, 17660 MiB free)\n";
const NONE = "Available devices:\n";

describe("the devices llama.cpp can use", () => {
  test("are read from --list-devices, and none is the processor alone", () => {
    expect(devicesFrom(LISTED)).toEqual([{ id: "Vulkan0", name: "AMD Radeon Graphics (RADV PHOENIX)" }]);
    expect(devicesFrom(NONE)).toEqual([]);
    // Its other chatter is no device
    expect(devicesFrom("ggml_vulkan: Found 1 Vulkan devices:\nload_backend: loaded Vulkan backend from x.so\n")).toEqual([]);
  });

  test("a start ran on the device it named, or the first listed, unless it offloaded nothing", () => {
    const at = new Date("2026-12-11T00:00:00Z");
    const listed = devicesFrom(LISTED);
    // This build says nothing of the device at its usual verbosity: the one listed is where --gpu-layers puts them
    expect(deviceFrom("srv load_model: loading model 'x.gguf'\n", listed, at)).toEqual({ gpu: "AMD Radeon Graphics (RADV PHOENIX)", offloaded: null, checkedAt: at.toISOString() });
    expect(deviceFrom("load_tensors: offloaded 41/41 layers to GPU\n", listed, at)).toMatchObject({ gpu: "AMD Radeon Graphics (RADV PHOENIX)", offloaded: "41/41" });
    expect(deviceFrom("llama_model_load_from_file_impl: using device Vulkan1 (Intel Arc A770) - 15000 MiB free\n", listed, at).gpu).toBe("Intel Arc A770");
    // A name with parentheses of its own is kept whole
    expect(deviceFrom("using device Vulkan0 (AMD Radeon Graphics (RADV PHOENIX)) - 17660 MiB free\nload_tensors: ok\n", [], at).gpu).toBe("AMD Radeon Graphics (RADV PHOENIX)");
    expect(deviceFrom("using device Vulkan0 (AMD Radeon Graphics (RADV PHOENIX))\n", [], at).gpu).toBe("AMD Radeon Graphics (RADV PHOENIX)");
    // Followed by the device's PCI address, which is no part of its name
    expect(deviceFrom("using device Vulkan0 (AMD Radeon Graphics (RADV PHOENIX)) (0000:c5:00.0) - 17660 MiB free\n", [], at).gpu).toBe("AMD Radeon Graphics (RADV PHOENIX)");
    expect(deviceFrom("using device CUDA0 (NVIDIA GeForce RTX 4070) (0000:01:00.0) - 11000 MiB free\n", [], at).gpu).toBe("NVIDIA GeForce RTX 4070");
    // Listed, but nothing went there: the processor did the work
    expect(deviceFrom("load_tensors: offloaded 0/41 layers to GPU\n", listed, at)).toMatchObject({ gpu: null, offloaded: "0/41" });
    expect(deviceFrom("srv load_model: loading model 'x.gguf'\n", [], at).gpu).toBeNull();
  });
});

describe("the doctor's settings", () => {
  test("an address is printed without a user, password or query values, which can carry a key", () => {
    expect(redacted("http://me:secret@llm.lan:11434/v1?key=abc&x=1")).toBe("http://%E2%80%A6@llm.lan:11434/v1?key=%E2%80%A6&x=%E2%80%A6");
    expect(redacted("http://me:secret@llm.lan/v1")).not.toContain("secret");
    expect(redacted("http://127.0.0.1:14366")).toBe("http://127.0.0.1:14366");
    expect(redacted("hayai")).toBe("hayai");
    // A form the URL parser takes, and Settings with it, without the "//"
    const loose = redacted("https:backend.example/v1?token=private-marker");
    expect(loose).not.toContain("private-marker");
    expect(loose).toContain("backend.example/v1?token=");
    // Not an address of a server to call: left as it is
    expect(redacted("mailto:me@example.test?subject=x")).toBe("mailto:me@example.test?subject=x");
  });
});

describe("the doctor's leftovers", () => {
  test("a runtime setting still in a file or the environment is said to be read no more", () => {
    const said = leftovers(
      [
        { path: "/app/data/settings.env", text: "PORT=3579\nOCR_ENGINE=hayai\nPREFERRED_TRANSLATION_ENGINE=llm\nBUBBLE_MODEL_ENABLED=true\n" },
        { path: "/srv/.env", text: "DEEPL_API_KEY=abc:fx\nDATA_DIR=./data\n" },
      ],
      { OCR_ENGINE: "hayai", PREFERRED_TRANSLATION_ENGINE: "llm", BUBBLE_MODEL_ENABLED: "true", DEEPL_API_KEY: "abc:fx", SUGOI_URL: "http://x", PORT: "3579" },
    );
    expect(said).toEqual([
      { area: "leftover", state: "warn", detail: "OCR_ENGINE, PREFERRED_TRANSLATION_ENGINE, BUBBLE_MODEL_ENABLED in /app/data/settings.env: no longer read; set them in Settings" },
      { area: "leftover", state: "warn", detail: "DEEPL_API_KEY in /srv/.env: no longer read; set it in Settings" },
      // Only the environment's own: what a file put there is said once, with its file
      { area: "leftover", state: "warn", detail: "SUGOI_URL in the environment: no longer read; set it in Settings" },
    ]);
    // A key's value is never repeated
    expect(JSON.stringify(said)).not.toContain("abc:fx");
    expect(leftovers([{ path: "/srv/.env", text: "PORT=1\nHOST=0.0.0.0\n" }], {})).toEqual([]);
  });

  test("an expert's OCR repo for another reader than Settings chooses is pointed out", () => {
    holdSetting("OCR_ENGINE", "hayai");
    try {
      expect(leftovers([], { OCR_MODEL_REPO: "genshiai-daichi/baberu-ocr" })).toEqual([
        { area: "ocr repo", state: "warn", detail: "OCR_MODEL_REPO is Baberu's, but Settings chooses Hayai" },
      ]);
      expect(leftovers([], { OCR_MODEL_REPO: "artsaraiva/hayai-ocr-v2.7-onnx" })).toEqual([]);
    } finally {
      holdSetting("OCR_ENGINE", undefined);
    }
  });
});
