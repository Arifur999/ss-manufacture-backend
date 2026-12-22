import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { maskEmail, maskPhone, parseLoginIdentifier } from "./loginIdentifier.js";

describe("parseLoginIdentifier", () => {
    it("reads a phone number however it was typed", () => {
        for (const typed of ["01712345678", " 01712-345678 ", "+8801712345678", "8801712345678", "1712345678"]) {
            assert.deepEqual(parseLoginIdentifier(typed), { kind: "phone", phone: "01712345678" }, typed);
        }
    });

    it("reads an email address, lower-cased as accounts are stored", () => {
        assert.deepEqual(parseLoginIdentifier("  Karim@Example.COM "), { kind: "email", email: "karim@example.com" });
    });

    /**
     * An address made of digits is still an address. Without the "@" check
     * first, 01712345678@gmail.com would be stripped down to its digits and
     * looked up as a phone number - somebody else's account.
     */
    it("never reads an email address as a phone number", () => {
        assert.deepEqual(parseLoginIdentifier("01712345678@gmail.com"), { kind: "email", email: "01712345678@gmail.com" });
    });

    it("refuses what is neither", () => {
        for (const typed of ["", "   ", "karim", "0171234567", "02712345678", "call 01712345678", "a@b", "@example.com", "a b@example.com", null, undefined, 1712345678]) {
            assert.equal(parseLoginIdentifier(typed), null, String(typed));
        }
    });
});

describe("maskPhone", () => {
    it("shows the operator prefix and the last three digits", () => {
        assert.equal(maskPhone("01712345678"), "017*****678");
    });

    it("gives nothing away for a short or missing value", () => {
        assert.equal(maskPhone("12345"), "*****");
        assert.equal(maskPhone(""), "");
        assert.equal(maskPhone(null), "");
    });
});

describe("maskEmail", () => {
    it("keeps the domain and two letters of the name", () => {
        assert.equal(maskEmail("karim.uddin@gmail.com"), "ka***@gmail.com");
    });

    it("keeps one letter of a very short name", () => {
        assert.equal(maskEmail("ab@x.com"), "a***@x.com");
        assert.equal(maskEmail("a@x.com"), "a***@x.com");
    });

    it("does not echo something that is not an address", () => {
        assert.equal(maskEmail("not-an-email"), "***");
        assert.equal(maskEmail(""), "");
    });
});
