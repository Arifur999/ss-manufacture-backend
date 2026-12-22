import { roundTaka } from "./money.js";

// ---------------------------------------------------------------------------
// What a build costs, and what to sell it for.
//
// A build turns raw materials (wood, nails, polish...) plus some paid work
// (labour, transport) into N units of a finished product. Its cost is all of
// that, spread over the units; its price is that cost plus the owner's markup.
//
// Pure arithmetic so it can be tested in CI with no .env, and so the website
// can show the same figures before saving: ss-manufacture/src/lib/manufactureCost.ts is
// a line-for-line copy. If you change one, change the other - the server's
// figure is the one that is stored, and a screen that promised a different
// number would be lying.
//
// Whole taka throughout, like everything else this server stores (money.ts).
// ---------------------------------------------------------------------------

/** One raw material in a build. */
export interface MaterialCostLine {
    qty: unknown;
    /** Cost of one unit. Used when totalCost is not given. */
    unitCost?: unknown;
    /**
     * What the whole line cost, when it is already known exactly - the server
     * passes the FIFO draw's own total, which can differ from qty x a rounded
     * average by a taka or two.
     */
    totalCost?: unknown;
    category?: string | null;
}

/** Labour, transport, or anything else paid to make the product. */
export interface ChargeLine {
    amount: unknown;
}

export interface ManufactureTotals {
    outputQty: number;
    materialCost: number;
    extraCost: number;
    totalCost: number;
    /** totalCost / outputQty - what one finished unit cost. */
    unitCost: number;
    profitPct: number;
    /** unitCost plus the markup, per unit. */
    sellingPrice: number;
    profitPerUnit: number;
}

/** A count: whole, and never below zero. */
export const wholeQty = (value: unknown): number => {
    const numeric = Math.trunc(Number(value) || 0);
    return numeric > 0 ? numeric : 0;
};

/** A percentage to two decimals; anything unreadable is 0. */
export const cleanPct = (value: unknown): number => {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.round(numeric * 100) / 100 || 0;
};

/** What one raw-material line costs. */
export const materialLineCost = (line: MaterialCostLine): number => {
    if (line.totalCost !== undefined && line.totalCost !== null && line.totalCost !== "") {
        return roundTaka(line.totalCost);
    }
    return roundTaka(wholeQty(line.qty) * roundTaka(line.unitCost));
};

/**
 * The selling price for a unit cost and a markup.
 *
 * Multiplies by (100 + pct) and divides once, rather than adding cost x pct/100
 * to cost, so 12,200 at 25% is exactly 15,250 and not 15,249.999...
 */
export const priceFromProfitPct = (unitCost: unknown, profitPct: unknown): number =>
    roundTaka((roundTaka(unitCost) * (100 + cleanPct(profitPct))) / 100);

/**
 * The markup a typed selling price works out to, to two decimals.
 *
 * So the screen can take either figure: type 25% and see the price, or type
 * the price and see the %. Zero when there is no cost to mark up.
 */
export const profitPctFromPrice = (unitCost: unknown, price: unknown): number => {
    const cost = roundTaka(unitCost);
    if (cost <= 0) return 0;
    return cleanPct(((roundTaka(price) - cost) / cost) * 100);
};

/** Everything a build's summary shows. */
export const manufactureTotals = (input: {
    materials: MaterialCostLine[];
    charges?: ChargeLine[];
    outputQty: unknown;
    profitPct: unknown;
}): ManufactureTotals => {
    const outputQty = wholeQty(input.outputQty);
    const materialCost = input.materials.reduce((sum, line) => sum + materialLineCost(line), 0);
    const extraCost = (input.charges ?? []).reduce((sum, charge) => sum + Math.max(0, roundTaka(charge.amount)), 0);
    const totalCost = materialCost + extraCost;
    const unitCost = outputQty > 0 ? roundTaka(totalCost / outputQty) : 0;
    const profitPct = cleanPct(input.profitPct);
    const sellingPrice = outputQty > 0 ? priceFromProfitPct(unitCost, profitPct) : 0;

    return {
        outputQty,
        materialCost,
        extraCost,
        totalCost,
        unitCost,
        profitPct,
        sellingPrice,
        profitPerUnit: sellingPrice - unitCost,
    };
};

export interface CategorySubtotal {
    /** As typed on the material; "" when it has none. */
    category: string;
    lines: number;
    total: number;
}

/**
 * Material cost per category, in the order each category first appears -
 * "Wood 20,000, Hardware 400, Polish 1,000" - so the builder can see where
 * the money in a product goes.
 */
export const categorySubtotals = (materials: MaterialCostLine[]): CategorySubtotal[] => {
    const order: string[] = [];
    const byCategory = new Map<string, CategorySubtotal>();
    for (const line of materials) {
        const category = (line.category ?? "").trim();
        let entry = byCategory.get(category.toLowerCase());
        if (!entry) {
            entry = { category, lines: 0, total: 0 };
            byCategory.set(category.toLowerCase(), entry);
            order.push(category.toLowerCase());
        }
        entry.lines += 1;
        entry.total += materialLineCost(line);
    }
    return order.map((key) => byCategory.get(key) as CategorySubtotal);
};
