/** Which of a scan's jobs start by themselves, and the options that decide it. */
import { describe, expect, test } from "bun:test";
import { jobsAfterScan } from "../src/scan-jobs";
import { DEFAULT_SETTINGS } from "../src/types";

describe("after a scan", () => {
  test("nothing starts by itself unless the options say so", () => {
    expect([DEFAULT_SETTINGS.autoTranslate, DEFAULT_SETTINGS.autoExplain]).toEqual([false, false]);
    expect(jobsAfterScan(DEFAULT_SETTINGS, { text: "ねこ", byServer: true })).toEqual({ translate: false, explain: false });
  });

  test("each option starts its own job, and only its own", () => {
    expect(jobsAfterScan({ autoTranslate: true, autoExplain: false }, { text: "ねこ", byServer: true })).toEqual({ translate: true, explain: false });
    expect(jobsAfterScan({ autoTranslate: false, autoExplain: true }, { text: "ねこ", byServer: true })).toEqual({ translate: false, explain: true });
    expect(jobsAfterScan({ autoTranslate: true, autoExplain: true }, { text: "ねこ", byServer: true })).toEqual({ translate: true, explain: true });
  });

  test("a scan read in this browser is translated by itself when asked, but never explained: Explain is the server's", () => {
    expect(jobsAfterScan({ autoTranslate: true, autoExplain: true }, { text: "ねこ", byServer: false })).toEqual({ translate: true, explain: false });
  });

  test("a scan that read nothing starts nothing", () => {
    expect(jobsAfterScan({ autoTranslate: true, autoExplain: true }, { text: " \n", byServer: true })).toEqual({ translate: false, explain: false });
  });
});
