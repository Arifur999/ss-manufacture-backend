import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { businessSettingsFromRegistration } from "./businessDefaults.js";

describe("businessSettingsFromRegistration", () => {
    const registration = {
        businessName: "  Hatim Furniture  ",
        phone: "01719731884",
        email: "owner@example.com",
        address: " 12 Station Road, Sylhet ",
    };

    it("carries over everything the owner already typed", () => {
        assert.deepEqual(businessSettingsFromRegistration(registration), {
            name_bn: "Hatim Furniture",
            name_en: "Hatim Furniture",
            phone: "01719731884",
            email: "owner@example.com",
            address: "12 Station Road, Sylhet",
        });
    });

    /**
     * The Business Info form has one name box and saves it to both columns.
     * Filling only one here would leave the schema's placeholder ("My
     * Furniture") in the other, and the invoice header reads name_en first.
     */
    it("puts the one business name in both name columns", () => {
        const settings = businessSettingsFromRegistration(registration);
        assert.equal(settings.name_bn, settings.name_en);
    });

    it("leaves a missing address empty rather than undefined", () => {
        for (const address of [undefined, null, "", "   "]) {
            assert.equal(businessSettingsFromRegistration({ ...registration, address }).address, "");
        }
    });
});
