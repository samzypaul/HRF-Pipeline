import { describe, expect, it } from "vitest";
import { coverageClasses } from "../src/lib/map/render";

describe("coverage map classes", () => {
  it("splits the non-zero counts into up to five ranges that cover every count", () => {
    const counts = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 0];
    const classes = coverageClasses(counts);
    expect(classes.length).toBeLessThanOrEqual(5);
    expect(classes[0].from).toBe(1);
    expect(classes[classes.length - 1].to).toBe(10);
    for (let i = 1; i < classes.length; i++) expect(classes[i].from).toBe(classes[i - 1].to + 1);
    for (const n of counts.filter((x) => x > 0)) expect(classes.some((c) => n >= c.from && n <= c.to)).toBe(true);
  });
  it("uses lighter colours for fewer facilities", () => {
    const [first, ...rest] = coverageClasses([1, 5, 10, 20, 40, 80]);
    expect(first.color).toBe("#cce3fd");
    expect(rest[rest.length - 1].color).toBe("#0f4a96");
  });
  it("has no classes when no area has a facility, and one class when all counts are equal", () => {
    expect(coverageClasses([0, 0])).toEqual([]);
    expect(coverageClasses([3, 3, 3])).toEqual([{ from: 1, to: 3, color: "#338ced" }]);
  });
});
