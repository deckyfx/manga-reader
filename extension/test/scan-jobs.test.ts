/** Which of a server-read scan's jobs start by themselves, and the options that decide it. */
import { describe, expect, test } from "bun:test";
import { jobsAfterScan, pageUrlForScan, scanIdFor, translateBody } from "../src/scan-jobs";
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

describe("the scan id a later translation names", () => {
  const scan = { scanId: 7, server: "http://a.example:3579" };

  test("goes to the server that read the scan", () => {
    expect(scanIdFor(scan, "http://a.example:3579")).toBe(7);
  });

  test("to the same server written with a trailing slash, as the options may keep it", () => {
    expect(scanIdFor(scan, "http://a.example:3579/")).toBe(7);
    expect(scanIdFor({ scanId: 7, server: "http://a.example:3579/" }, "http://a.example:3579")).toBe(7);
  });

  test("not to another chosen since, which has its own entry of that number", () => {
    expect(scanIdFor(scan, "http://b.example:3579")).toBeNull();
  });

  test("nor anywhere when the scan has none, or nobody knows which server read it", () => {
    expect(scanIdFor({ scanId: null, server: "http://a.example:3579" }, "http://a.example:3579")).toBeNull();
    expect(scanIdFor({ scanId: 7, server: null }, "http://a.example:3579")).toBeNull();
  });
});

describe("the page a scan was taken on", () => {
  test("is a web page's address, without its fragment", () => {
    expect(pageUrlForScan("https://manga.example/read?ch=12#page-4")).toBe("https://manga.example/read?ch=12");
    expect(pageUrlForScan("http://manga.example/a")).toBe("http://manga.example/a");
  });

  test("is nothing for the browser's own pages, a local file, or no address at all", () => {
    for (const url of ["chrome://newtab/", "chrome-extension://abc/options.html", "file:///home/me/a.html", "not a url", "", undefined]) {
      expect(pageUrlForScan(url)).toBeNull();
    }
  });

  test("is left out when it is longer than the server keeps, rather than sent for the scan to be refused", () => {
    const long = `https://manga.example/read?${"q".repeat(8_300)}`;
    expect(pageUrlForScan(long)).toBeNull();
  });
});

describe("a scan's translation asked for", () => {
  test("names the scan when there is one, and asks for a fresh one only for Translate again", () => {
    expect(translateBody("ねこ", 7)).toEqual({ text: "ねこ", scan_id: 7 });
    expect(translateBody("ねこ", null)).toEqual({ text: "ねこ" });
    expect(translateBody("ねこ", 7, true)).toEqual({ text: "ねこ", scan_id: 7, fresh: true });
  });
});
