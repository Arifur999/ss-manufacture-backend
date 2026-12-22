import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    addDays,
    dhakaToday,
    fillMonths,
    isDay,
    lastMonths,
    monthAfter,
    parseDayRange,
    runningLow,
    type MaterialStock,
} from "./manufactureDashboard.js";

describe("dhakaToday", () => {
    it("is already tomorrow in Dhaka from 18:00 UTC", () => {
        assert.equal(dhakaToday(new Date("2026-12-22T17:59:59Z")), "2026-12-22");
        assert.equal(dhakaToday(new Date("2026-12-22T18:00:00Z")), "2026-12-23");
    });
    it("crosses the year on Dhaka's midnight, not UTC's", () => {
        assert.equal(dhakaToday(new Date("2026-12-31T19:30:00Z")), "2027-01-01");
    });
});

describe("isDay / addDays", () => {
    it("accepts only real calendar days", () => {
        assert.equal(isDay("2026-12-22"), true);
        assert.equal(isDay("2028-02-29"), true);
        assert.equal(isDay("2026-02-30"), false);
        assert.equal(isDay("2026-13-01"), false);
        assert.equal(isDay("2026-00-10"), false);
        assert.equal(isDay("2026-1-5"), false);
        assert.equal(isDay("22-12-2026"), false);
        assert.equal(isDay(20261222), false);
    });
    it("steps across month and year ends", () => {
        assert.equal(addDays("2026-12-31", 1), "2027-01-01");
        assert.equal(addDays("2026-03-01", -1), "2026-02-28");
        assert.equal(addDays("2026-12-22", -29), "2026-11-23");
    });
});

describe("parseDayRange", () => {
    it("leaves a missing end open", () => {
        assert.deepEqual(parseDayRange(undefined, undefined), { from: null, to: null });
        assert.deepEqual(parseDayRange("", "2026-12-22"), { from: null, to: "2026-12-22" });
        assert.deepEqual(parseDayRange("2026-12-01", "2026-12-22"), { from: "2026-12-01", to: "2026-12-22" });
    });
    it("refuses a malformed day rather than silently showing all time", () => {
        assert.ok("error" in parseDayRange("2026-13-01", undefined));
        assert.ok("error" in parseDayRange(undefined, "yesterday"));
        assert.ok("error" in parseDayRange(["2026-12-01"], undefined));
    });
    it("refuses a range that ends before it starts", () => {
        assert.ok("error" in parseDayRange("2026-12-22", "2026-12-01"));
    });
});

describe("lastMonths / monthAfter", () => {
    it("ends with the given day's month and crosses the year", () => {
        assert.deepEqual(lastMonths("2026-02-10", 4), ["2025-11", "2025-12", "2026-01", "2026-02"]);
        assert.deepEqual(lastMonths("2026-12-31", 1), ["2026-12"]);
    });
    it("gives the open end of a month", () => {
        assert.equal(monthAfter("2026-12"), "2027-01-01");
        assert.equal(monthAfter("2026-02"), "2026-03-01");
    });
});

describe("fillMonths", () => {
    it("keeps a quiet month as zeros, in order", () => {
        const filled = fillMonths(["2026-10", "2026-11", "2026-12"], [
            { month: "2026-12", builds: 2, units: 4, material_cost: 100, extra_cost: 10 },
            { month: "2026-10", builds: 1, units: 1, material_cost: 50, extra_cost: 0 },
        ]);
        assert.deepEqual(filled.map((row) => [row.month, row.builds]), [["2026-10", 1], ["2026-11", 0], ["2026-12", 2]]);
    });
    it("drops a month outside the window", () => {
        const filled = fillMonths(["2026-12"], [{ month: "2026-06", builds: 9, units: 9, material_cost: 9, extra_cost: 9 }]);
        assert.deepEqual(filled, [{ month: "2026-12", builds: 0, units: 0, material_cost: 0, extra_cost: 0 }]);
    });
});

describe("runningLow", () => {
    const material = (name: string, available: number, used: number): MaterialStock => ({
        product_id: name, product_code: name, product_name: name, unit: "pcs", available_qty: available, used_qty: used,
    });

    it("measures low by use, not by a fixed number", () => {
        // 20 left, 300 used in 30 days = 10 a day: 2 days left.
        // 20 left, 5 used in 30 days: 120 days left - not low.
        const low = runningLow([material("busy", 20, 300), material("slow", 20, 5)]);
        assert.deepEqual(low.map((row) => [row.product_name, row.days_left]), [["busy", 2]]);
    });

    it("never calls stock that nothing has used lately low", () => {
        assert.deepEqual(runningLow([material("idle", 1, 0)]), []);
    });

    it("always lists a material that has run out, used or not, first", () => {
        const low = runningLow([material("soon", 5, 30), material("out", 0, 0), material("negative", -2, 10)]);
        assert.deepEqual(low.map((row) => [row.product_name, row.days_left]), [["negative", 0], ["out", 0], ["soon", 5]]);
    });

    it("stops at the cover limit: exactly 14 days is enough", () => {
        // 14 left, 30 used in 30 days = 1 a day: exactly 14 days.
        assert.deepEqual(runningLow([material("edge", 14, 30)]), []);
        assert.equal(runningLow([material("under", 13, 30)])[0]?.days_left, 13);
    });

    it("respects a different window and cover", () => {
        const low = runningLow([material("wood", 10, 7)], { windowDays: 7, coverDays: 30 });
        assert.equal(low[0]?.days_left, 10);
    });
});
