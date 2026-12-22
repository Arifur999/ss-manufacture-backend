import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    categorySubtotals,
    manufactureTotals,
    materialLineCost,
    priceFromProfitPct,
    profitPctFromPrice,
    wholeQty,
} from "./manufactureCost.js";

// The same cases are in ss-manufacture/src/lib/manufactureCost.test.ts. The website
// previews these figures and the server stores them; they must agree.

const khat = {
    materials: [
        { qty: 20, unitCost: 1_000, category: "Wood" },
        { qty: 200, unitCost: 2, category: "Hardware" },
        { qty: 2, unitCost: 500, category: "Polish" },
    ],
    charges: [{ amount: 3_000 }],
    outputQty: 2,
    profitPct: 25,
};

describe("manufactureTotals", () => {
    it("prices two khats from wood, nails, polish and labour", () => {
        assert.deepEqual(manufactureTotals(khat), {
            outputQty: 2,
            materialCost: 21_400,
            extraCost: 3_000,
            totalCost: 24_400,
            unitCost: 12_200,
            profitPct: 25,
            sellingPrice: 15_250,
            profitPerUnit: 3_050,
        });
    });

    it("works with no extra charges", () => {
        const totals = manufactureTotals({ ...khat, charges: undefined });
        assert.equal(totals.extraCost, 0);
        assert.equal(totals.totalCost, 21_400);
        assert.equal(totals.unitCost, 10_700);
    });

    it("prices nothing when no units are being made", () => {
        const totals = manufactureTotals({ ...khat, outputQty: 0 });
        assert.equal(totals.totalCost, 24_400);
        assert.equal(totals.unitCost, 0);
        assert.equal(totals.sellingPrice, 0);
    });

    it("rounds the unit cost to the whole taka", () => {
        // 1,000 over three units is 333.33.
        const totals = manufactureTotals({ materials: [{ qty: 1, unitCost: 1_000 }], outputQty: 3, profitPct: 0 });
        assert.equal(totals.unitCost, 333);
        assert.equal(totals.sellingPrice, 333);
    });

    it("prefers a line's known total over qty x unit cost", () => {
        // FIFO: 2 at 100 + 1 at 101 = 301, while the rounded average 100 x 3 is 300.
        const totals = manufactureTotals({ materials: [{ qty: 3, unitCost: 100, totalCost: 301 }], outputQty: 1, profitPct: 0 });
        assert.equal(totals.materialCost, 301);
    });

    it("ignores a negative charge rather than lowering the cost", () => {
        const totals = manufactureTotals({ ...khat, charges: [{ amount: -500 }, { amount: 3_000 }] });
        assert.equal(totals.extraCost, 3_000);
    });

    it("treats a fractional or junk quantity as a whole count", () => {
        assert.equal(wholeQty(2.9), 2);
        assert.equal(wholeQty("abc"), 0);
        assert.equal(wholeQty(-4), 0);
        assert.equal(materialLineCost({ qty: "2.5", unitCost: 100 }), 200);
    });
});

describe("profit % and selling price", () => {
    it("adds the markup to the cost", () => {
        assert.equal(priceFromProfitPct(12_200, 25), 15_250);
        assert.equal(priceFromProfitPct(1_000, 0), 1_000);
        assert.equal(priceFromProfitPct(999, 12.5), 1_124);
    });

    it("works the markup back out of a typed price", () => {
        assert.equal(profitPctFromPrice(12_200, 15_250), 25);
        assert.equal(profitPctFromPrice(1_000, 1_333), 33.3);
        assert.equal(profitPctFromPrice(0, 500), 0);
    });

    it("round-trips: the % from a price gives the price back", () => {
        for (const [cost, price] of [[12_200, 15_250], [999, 1_250], [3_333, 4_000]]) {
            assert.equal(priceFromProfitPct(cost, profitPctFromPrice(cost, price)), price);
        }
    });
});

describe("categorySubtotals", () => {
    it("adds up each category in the order it first appears", () => {
        const lines = [
            { qty: 20, unitCost: 1_000, category: "Wood" },
            { qty: 200, unitCost: 2, category: "Hardware" },
            { qty: 5, unitCost: 300, category: "wood " },
            { qty: 1, unitCost: 50, category: null },
        ];
        assert.deepEqual(categorySubtotals(lines), [
            { category: "Wood", lines: 2, total: 21_500 },
            { category: "Hardware", lines: 1, total: 400 },
            { category: "", lines: 1, total: 50 },
        ]);
    });
});
