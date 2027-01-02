/**
 * The Studio's workspaces grouped by series (client/lib/workspace-groups.ts): the order of the sections and of the
 * workspaces in them, which sections are open, and what is read back of the folds remembered.
 */
import { describe, expect, test } from "bun:test";
import { NO_SERIES_KEY, groupWorkspaces, parseFolded, sectionOpen } from "../client/lib/workspace-groups";
import { ago } from "../client/lib/format";

interface W {
  id: number;
  series_id: number | null;
  series_title: string | null;
  updated_at: string | Date;
  running: number;
}

const ws = (id: number, series: [number, string] | null, updated: string | Date, running = 0): W => ({
  id,
  series_id: series?.[0] ?? null,
  series_title: series?.[1] ?? null,
  updated_at: updated,
  running,
});

const A: [number, string] = [1, "Alpha"];
const B: [number, string] = [2, "Beta"];

describe("grouping", () => {
  test("a section per series, the one worked on last first, its workspaces newest first", () => {
    const groups = groupWorkspaces([
      ws(1, A, "2027-01-01 10:00:00"),
      ws(2, B, "2027-01-02 09:00:00"),
      ws(3, A, "2027-01-01 12:00:00"),
    ]);
    expect(groups.map((group) => group.key)).toEqual(["series-2", "series-1"]);
    expect(groups[1]!.workspaces.map((w) => w.id)).toEqual([3, 1]);
    expect(groups[1]!.title).toBe("Alpha");
    expect(groups[1]!.latest).toBe(Date.parse("2027-01-01T12:00:00Z"));
  });

  test("workspaces with no series come last, however recent", () => {
    const groups = groupWorkspaces([ws(1, null, "2027-01-03 00:00:00"), ws(2, A, "2026-12-01 00:00:00")]);
    expect(groups.map((group) => group.key)).toEqual(["series-1", NO_SERIES_KEY]);
    expect(groups[1]!.title).toBeNull();
  });

  test("a section counts the pages running in all its workspaces", () => {
    const [group] = groupWorkspaces([ws(1, A, "2027-01-01 10:00:00", 2), ws(2, A, "2027-01-01 11:00:00", 3)]);
    expect(group!.running).toBe(5);
  });

  test("a time may come as a Date or an ISO string, and SQLite's is UTC", () => {
    // bun test runs in UTC, where reading SQLite's time as local would go unnoticed: somewhere east of it, it wouldn't
    const zone = process.env.TZ;
    process.env.TZ = "Asia/Jakarta";
    try {
      const groups = groupWorkspaces([
        ws(1, A, new Date("2027-01-01T10:00:00Z")),
        ws(2, B, "2027-01-01T11:00:00Z"),
        ws(3, [3, "Gamma"], "2027-01-01 10:30:00"),
      ]);
      expect(groups.map((group) => group.key)).toEqual(["series-2", "series-3", "series-1"]);
    } finally {
      process.env.TZ = zone ?? "Etc/UTC";
    }
  });

  test("series worked on at the same time are in title order", () => {
    const groups = groupWorkspaces([ws(1, B, "2027-01-01 10:00:00"), ws(2, A, "2027-01-01 10:00:00")]);
    expect(groups.map((group) => group.title)).toEqual(["Alpha", "Beta"]);
  });
});

describe("open sections", () => {
  test("a folded section is shut, unless a page in it is running", () => {
    const folded = new Set(["series-1"]);
    expect(sectionOpen({ key: "series-1", running: 0 }, folded)).toBe(false);
    expect(sectionOpen({ key: "series-1", running: 1 }, folded)).toBe(true);
    expect(sectionOpen({ key: "series-2", running: 0 }, folded)).toBe(true);
  });

  test("what was folded is read back, and anything unreadable is nothing folded", () => {
    expect([...parseFolded('["series-1","none"]')]).toEqual(["series-1", "none"]);
    expect([...parseFolded('["series-1", 4, null]')]).toEqual(["series-1"]);
    expect(parseFolded("{oops").size).toBe(0);
    expect(parseFolded('{"series-1":true}').size).toBe(0);
    expect(parseFolded(null).size).toBe(0);
  });
});

describe("when it was worked on", () => {
  const now = Date.parse("2027-01-10T12:00:00Z");
  test("as a time ago up to a week, then as a date", () => {
    expect(ago("2027-01-10 11:59:50", "never", now)).toBe("just now");
    expect(ago("2027-01-10 11:55:00", "never", now)).toBe("5 minutes ago");
    expect(ago("2027-01-10 09:00:00", "never", now)).toBe("3 hours ago");
    expect(ago("2027-01-09 10:00:00", "never", now)).toBe("yesterday");
    expect(ago("2027-01-06 12:00:00", "never", now)).toBe("4 days ago");
    expect(ago("2026-12-01 12:00:00", "never", now)).toBe(new Date("2026-12-01T12:00:00Z").toLocaleDateString());
    expect(ago(null, "never", now)).toBe("never");
  });
});
