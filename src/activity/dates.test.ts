import { describe, expect, it } from "vitest";
import { agoText, dateText, dayFromValue, dayLabel, dayValue, rangeText } from "./dates";

const at = (month: number, day: number, hour = 0, minute = 0, year = 2026) => new Date(year, month - 1, day, hour, minute).getTime();
const now = at(12, 16, 12);
/** The clock puts a narrow space before "PM". */
const plain = (text: string) => text.replace(/\s/g, " ");

describe("days", () => {
  it("names today and yesterday, across midnight and the year", () => {
    expect(dayLabel(at(12, 16, 0), now)).toBe("Today");
    expect(dayLabel(at(12, 15, 23, 59), now)).toBe("Yesterday");
    expect(dayLabel(at(12, 31, 9, 0, 2025), at(1, 1, 8))).toBe("Yesterday");
    expect(dayLabel(at(12, 14), now)).toBe("Mon 14 Dec");
    expect(dateText(at(12, 31, 0, 0, 2025), now)).toBe("Wed 31 Dec 2025");
  });

  it("reads a date field only once it is whole", () => {
    expect(dayFromValue(dayValue(at(12, 14, 15)))).toBe(at(12, 14));
    expect([dayFromValue(""), dayFromValue("0002-12-14")]).toEqual([null, null]);
  });
});

describe("time ranges", () => {
  it("says an exact stretch in as few words as it can", () => {
    expect(plain(rangeText(at(12, 14, 15), at(12, 14, 16), now))).toBe("Mon 14 Dec, 3:00 PM to 4:00 PM");
    expect(plain(rangeText(at(12, 14, 23), at(12, 15, 1), now))).toBe("Mon 14 Dec, 11:00 PM to Tue 15 Dec, 1:00 AM");
    expect(plain(rangeText(at(12, 14, 23), at(12, 15), now))).toBe("Mon 14 Dec, 11:00 PM to 12:00 AM");
    expect(rangeText(at(12, 14), at(12, 15), now)).toBe("Mon 14 Dec");
    expect(rangeText(at(12, 7), at(12, 14), now)).toBe("Mon 7 Dec to Sun 13 Dec");
    expect(plain(rangeText(at(12, 14, 15), null, now))).toBe("Since Mon 14 Dec, 3:00 PM");
  });

  it("says how long ago", () => {
    expect([agoText(20_000), agoText(240_000), agoText(3 * 3_600_000), agoText(72 * 3_600_000)]).toEqual(["just now", "4m ago", "3h ago", "3d ago"]);
  });
});
