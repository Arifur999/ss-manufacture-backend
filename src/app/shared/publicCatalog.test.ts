import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { CATALOG_TOKEN_BYTES, isCatalogToken, publicCatalogItems, publicShop } from "./publicCatalog.js";

describe("isCatalogToken", () => {
    it("accepts what the service makes", () => {
        for (let round = 0; round < 50; round += 1) {
            assert.equal(isCatalogToken(randomBytes(CATALOG_TOKEN_BYTES).toString("base64url")), true);
        }
    });
    it("refuses anything else before it reaches a query", () => {
        assert.equal(isCatalogToken(""), false);
        assert.equal(isCatalogToken("short"), false);
        assert.equal(isCatalogToken("a".repeat(25)), false);
        assert.equal(isCatalogToken("aaaaaaaaaaaaaaaaaaaaaaa%"), false);
        assert.equal(isCatalogToken("' OR 1=1 --aaaaaaaaaaaaa"), false);
        assert.equal(isCatalogToken(undefined), false);
        assert.equal(isCatalogToken(["aaaaaaaaaaaaaaaaaaaaaaaa"]), false);
    });
});

describe("publicCatalogItems", () => {
    const products = [
        { id: "a", product_code: "KHAT-001", name: "Segun Khat", category: " Bed ", size: "6x7 ft", selling_price: "15250.00", cost_price: "12200.00", dp_discount: "5", supplier_id: "s1", item_type: "product", is_active: true, deleted_at: null, created_at: new Date("2026-12-20T10:00:00Z") },
        { id: "b", product_code: "CH-01", name: "Chair", category: null, selling_price: null, item_type: "product", is_active: true, created_at: "2026-12-21T10:00:00.000Z" },
        { id: "w", product_code: "WOOD", name: "Shegun Wood", selling_price: 0, item_type: "raw_material", is_active: true },
        { id: "x", product_code: "OLD", name: "Old Bed", selling_price: 9000, item_type: "product", is_active: false },
        { id: "y", product_code: "BIN", name: "Binned Bed", selling_price: 9000, item_type: "product", is_active: true, deleted_at: new Date() },
    ];
    const items = publicCatalogItems(products, new Map([["a", 2], ["b", 0], ["w", 30]]));

    it("shows only active finished products", () => {
        assert.deepEqual(items.map((item) => item.id), ["a", "b"]);
    });

    it("gives the selling price and in-stock, and drops cost, DP, supplier and counts", () => {
        assert.deepEqual(items[0], {
            id: "a",
            product_code: "KHAT-001",
            name: "Segun Khat",
            category: "Bed",
            size: "6x7 ft",
            image_url: "",
            price: 15250,
            in_stock: true,
            created_at: "2026-12-20T10:00:00.000Z",
        });
        const sent = JSON.stringify(items);
        for (const secret of ["12200", "cost_price", "dp_discount", "supplier", "s1"]) {
            assert.equal(sent.includes(secret), false, `${secret} leaked into the public catalog`);
        }
    });

    it("reads a missing price as 0 and missing stock as out of stock", () => {
        assert.equal(items[1].price, 0);
        assert.equal(items[1].in_stock, false);
        assert.equal(publicCatalogItems([products[0]], new Map())[0].in_stock, false);
    });
});

describe("publicShop", () => {
    it("keeps only the name and the contact line", () => {
        const shop = publicShop({ name_en: "Hatim Furniture", name_bn: "হাতেম", phone: "017", address: "Dhaka", logo_url: "", owner_id: "o1", trade_license: "TL" } as never);
        assert.deepEqual(Object.keys(shop).sort(), ["address", "logo_url", "name_bn", "name_en", "phone"]);
    });
});
