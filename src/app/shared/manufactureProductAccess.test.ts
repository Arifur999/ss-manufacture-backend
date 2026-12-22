import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decideManufactureProductAccess } from "./manufactureProductAccess.js";

const manager = (permissions: string[]) => ({ role: "manager", permissions });

describe("decideManufactureProductAccess", () => {
    it("never limits owners, super admins or members with no stored permissions", () => {
        for (const who of [
            { role: "owner", permissions: ["page:manufacture.materials"] },
            { role: "super_admin", permissions: [] },
            manager([]),
        ]) {
            assert.equal(
                decideManufactureProductAccess({ ...who, action: "update", targetItemType: "product", body: { item_type: "raw_material" } }),
                null
            );
        }
    });

    it("lets Product List holders do anything, as before Manufacture existed", () => {
        const user = manager(["page:products.list", "act:products.delete"]);
        assert.equal(decideManufactureProductAccess({ ...user, action: "update", targetItemType: "product", body: {} }), null);
        assert.equal(decideManufactureProductAccess({ ...user, action: "create", targetItemType: null, body: { opening_qty: 5 } }), null);
        assert.equal(decideManufactureProductAccess({ ...user, action: "delete", targetItemType: "product", body: {} }), null);
    });

    it("lets Raw Materials holders add, edit and delete raw materials", () => {
        const user = manager(["page:manufacture.materials", "act:manufacture.delete"]);
        assert.equal(decideManufactureProductAccess({ ...user, action: "create", targetItemType: null, body: { item_type: "raw_material", opening_qty: 50 } }), null);
        assert.equal(decideManufactureProductAccess({ ...user, action: "update", targetItemType: "raw_material", body: { unit: "kg" } as never }), null);
        assert.equal(decideManufactureProductAccess({ ...user, action: "delete", targetItemType: "raw_material", body: {} }), null);
        assert.equal(decideManufactureProductAccess({ ...user, action: "usage", targetItemType: "raw_material", body: {} }), null);
    });

    it("does not let a Manufacture permission edit, delete or re-type a finished product", () => {
        const user = manager(["page:manufacture.materials", "page:manufacture.new", "act:manufacture.delete"]);
        assert.notEqual(decideManufactureProductAccess({ ...user, action: "update", targetItemType: "product", body: {} }), null);
        assert.notEqual(decideManufactureProductAccess({ ...user, action: "delete", targetItemType: "product", body: {} }), null);
        assert.notEqual(decideManufactureProductAccess({ ...user, action: "usage", targetItemType: "product", body: {} }), null);
        assert.notEqual(
            decideManufactureProductAccess({ ...user, action: "update", targetItemType: "raw_material", body: { item_type: "product" } }),
            null
        );
    });

    it("lets New Build add a finished product only with no opening stock", () => {
        const user = manager(["page:manufacture.new"]);
        assert.equal(decideManufactureProductAccess({ ...user, action: "create", targetItemType: null, body: { item_type: "product" } }), null);
        assert.equal(decideManufactureProductAccess({ ...user, action: "create", targetItemType: null, body: { opening_qty: 0 } }), null);
        assert.notEqual(decideManufactureProductAccess({ ...user, action: "create", targetItemType: null, body: { opening_qty: 10 } }), null);
        // ...and not a raw material, which is the Raw Materials page's job.
        assert.notEqual(decideManufactureProductAccess({ ...user, action: "create", targetItemType: null, body: { item_type: "raw_material" } }), null);
    });
});
