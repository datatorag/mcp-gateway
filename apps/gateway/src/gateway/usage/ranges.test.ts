import { describe, expect, it } from "vitest";
import { parseUsageRange } from "./ranges";

const parse = (query: string) => parseUsageRange(new Request(`http://localhost/api/usage/by-tool${query}`));

describe("parseUsageRange", () => {
  it.each([
    ["24h", 1, "hour"],
    ["7d", 7, "day"],
    ["30d", 30, "day"],
    ["90d", 90, "day"],
  ])("reads %s", (range, days, bucket) => {
    expect(parse(`?range=${range}`)).toMatchObject({ range, days, bucket });
  });

  it.each(["", "?range=", "?range=1y", "?range=constructor", "?range=toString", "?range=__proto__"])(
    "answers the default for %j, and never repeats what was sent",
    (query) => {
      const r = parse(query);
      expect(r).toMatchObject({ range: "7d", days: 7, bucket: "day" });
      expect(Number.isNaN(r.start.getTime())).toBe(false);
    }
  );
});
