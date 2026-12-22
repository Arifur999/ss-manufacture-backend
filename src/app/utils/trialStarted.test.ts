import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SUPPORT_NUMBER_FALLBACK } from "../config/brand.js";
import { buildTrialStartedHtml, trialStartedSubject, type TrialStartedInput } from "./trialStarted.js";

const base: TrialStartedInput = {
    ownerName: "Karim Uddin",
    businessName: "Hatim Furniture",
    trialDays: 14,
    expiry: new Date("2026-12-13T06:00:00Z"),
    supportNumber: "01719731884",
};

describe("trialStartedSubject", () => {
    it("says how long the trial is, in Bangla numerals", () => {
        assert.ok(trialStartedSubject(14).includes("১৪ দিনের ফ্রি ট্রায়াল শুরু হয়েছে"));
    });
});

describe("buildTrialStartedHtml", () => {
    it("leads with the length of the trial and the day it ends", () => {
        // The two things a new owner needs; everything else is manners.
        const html = buildTrialStartedHtml(base);
        assert.ok(html.includes("১৪ দিন ফ্রি"));
        assert.ok(html.includes("১৩ ডিসেম্বর ২০২৬"));
        assert.ok(html.includes("14-day free trial"));
        assert.ok(html.includes("13 Dec 2026"));
    });

    /**
     * The reason this email exists: new owners believed they had to pay, or
     * wait for somebody, before the software would open.
     */
    it("says there is nothing to pay and nothing to wait for", () => {
        const html = buildTrialStartedHtml(base);
        assert.ok(html.includes("কোনো পেমেন্ট নয়"));
        assert.ok(html.includes("কোনো অনুমোদনের অপেক্ষা নয়"));
    });

    it("greets the owner and names their business", () => {
        const html = buildTrialStartedHtml(base);
        assert.ok(html.includes("প্রিয় Karim Uddin"));
        assert.ok(html.includes("Hatim Furniture"));
    });

    it("still reads properly with no name, no business and no date", () => {
        const html = buildTrialStartedHtml({ ...base, ownerName: "", businessName: "", expiry: null });
        assert.ok(html.includes("আসসালামু আলাইকুম"));
        assert.ok(!html.includes("পর্যন্ত"));
        assert.ok(!html.includes("runs until"));
        assert.ok(!html.includes("undefined"));
        assert.ok(!html.includes("Invalid Date"));
    });

    it("carries the support number, as a number and as a dialable link", () => {
        const html = buildTrialStartedHtml(base);
        assert.ok(html.includes("01719731884"));
        assert.ok(html.includes("tel:+8801719731884"));
    });

    it("falls back to the house number when settings carry none", () => {
        for (const missing of [undefined, null, "", "   "]) {
            const html = buildTrialStartedHtml({ ...base, supportNumber: missing });
            assert.ok(html.includes(SUPPORT_NUMBER_FALLBACK), `failed for ${JSON.stringify(missing)}`);
        }
    });

    /** A name is typed by a person and lands inside markup. */
    it("escapes whatever the owner typed", () => {
        const html = buildTrialStartedHtml({
            ...base,
            ownerName: "<script>alert(1)</script>",
            businessName: "Karim's \"Best\" <b>Furniture</b>",
        });
        assert.ok(!html.includes("<script>"));
        assert.ok(!html.includes("<b>Furniture</b>"));
    });
});
