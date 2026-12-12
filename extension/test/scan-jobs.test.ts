/** Which of a server-read scan's jobs start by themselves, and the options that decide it. */
import { describe, expect, test } from "bun:test";
import { jobsAfterScan } from "../src/scan-jobs";
import { DEFAULT_SETTINGS } from "../src/types";

describe("after a scan the server read", () => {
  test("nothing starts by itself unless the options say so", () => {
    expect([DEFAULT_SETTINGS.autoTranslate, DEFAULT_SETTINGS.autoExplain]).toEqual([false, false]);
    expect(jobsAfterScan(DEFAULT_SETTINGS, "ねこ")).toEqual({ translate: false, explain: false });
  });

  test("each option starts its own job, and only its own", () => {
    expect(jobsAfterScan({ autoTranslate: true, autoExplain: false }, "ねこ")).toEqual({ translate: true, explain: false });
    expect(jobsAfterScan({ autoTranslate: false, autoExplain: true }, "ねこ")).toEqual({ translate: false, explain: true });
    expect(jobsAfterScan({ autoTranslate: true, autoExplain: true }, "ねこ")).toEqual({ translate: true, explain: true });
  });

  test("a scan that read nothing starts nothing", () => {
    expect(jobsAfterScan({ autoTranslate: true, autoExplain: true }, " \n")).toEqual({ translate: false, explain: false });
  });
});
