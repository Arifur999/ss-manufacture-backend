import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    OTP_RESEND_COOLDOWN_SECONDS,
    OTP_SMS_DEFAULT_DAILY_CAP,
    OTP_SMS_PER_PHONE_DAY,
    OTP_SMS_PER_PHONE_HOUR,
    DEFAULT_OTP_SMS_TEMPLATE,
    GATEWAY_REST_SECONDS,
    gatewayResting,
    otpSmsText,
    otpTemplateProblem,
    parseDailyCap,
    smsParts,
    smsSendVerdict,
    type SmsSendCounts,
} from "./otpSms.js";

const quiet: SmsSendCounts = {
    secondsSinceLastCode: null,
    sentToPhoneLastHour: 0,
    sentToPhoneLastDay: 0,
    sentByPlatformToday: 0,
    platformDailyCap: 1000,
};

describe("otpSmsText", () => {
    const text = otpSmsText("Furnify", "482913");

    it("carries the code and how long it lasts", () => {
        assert.ok(text.includes("482913"));
        assert.ok(text.includes("5 মিনিট"));
    });

    /**
     * It is Bangla, so it goes as unicode: 70 characters to a part, billed
     * per part. One part is the budget.
     */
    it("fits one SMS part", () => {
        assert.deepEqual(smsParts(text), { unicode: true, length: text.length, parts: 1 });
    });

    it("tells the owner not to pass it on", () => {
        assert.ok(text.includes("কাউকে দেবেন না"));
    });

    /**
     * MRAM's content filter refused both wordings that had these English
     * words in them with 1004 "SPAM detected", and every code went by email
     * for a day. Whoever rewrites the message must not bring them back.
     */
    it("has neither of the words the gateway's spam filter refuses", () => {
        assert.ok(!/\bcode\b/i.test(text), "the word 'code' is back in the OTP text");
        assert.ok(!/\botp\b/i.test(text), "the word 'OTP' is back in the OTP text");
    });
});

describe("smsSendVerdict", () => {
    it("lets the first code through", () => {
        assert.deepEqual(smsSendVerdict(quiet), { allowed: true });
    });

    it("makes a second request wait out the cooldown, and says how long", () => {
        const verdict = smsSendVerdict({ ...quiet, secondsSinceLastCode: 20 });
        assert.deepEqual(verdict, { allowed: false, reason: "cooldown", waitSeconds: OTP_RESEND_COOLDOWN_SECONDS - 20 });
    });

    it("lets a request through once the cooldown has passed", () => {
        assert.deepEqual(smsSendVerdict({ ...quiet, secondsSinceLastCode: OTP_RESEND_COOLDOWN_SECONDS }), { allowed: true });
    });

    it("stops one number being sent code after code", () => {
        const hourly = smsSendVerdict({ ...quiet, sentToPhoneLastHour: OTP_SMS_PER_PHONE_HOUR });
        assert.equal(hourly.allowed, false);
        assert.equal(!hourly.allowed && hourly.reason, "phone_hourly");

        const daily = smsSendVerdict({ ...quiet, sentToPhoneLastHour: 1, sentToPhoneLastDay: OTP_SMS_PER_PHONE_DAY });
        assert.equal(!daily.allowed && daily.reason, "phone_daily");
    });

    /**
     * The bound on the bill. Whatever a script does across however many
     * numbers and addresses, the platform sends this many texts in a day.
     */
    it("stops sending for the day once the platform's cap is reached", () => {
        const verdict = smsSendVerdict({ ...quiet, sentByPlatformToday: 1000 });
        assert.equal(!verdict.allowed && verdict.reason, "platform_daily");
    });

    it("sends nothing at all when the cap is zero", () => {
        const verdict = smsSendVerdict({ ...quiet, platformDailyCap: 0 });
        assert.equal(!verdict.allowed && verdict.reason, "platform_daily");
    });

    it("answers with the caller's own wait before the platform's", () => {
        const verdict = smsSendVerdict({ ...quiet, secondsSinceLastCode: 5, sentByPlatformToday: 5000 });
        assert.equal(!verdict.allowed && verdict.reason, "cooldown");
    });
});

describe("parseDailyCap", () => {
    it("reads a whole number", () => {
        assert.equal(parseDailyCap("250"), 250);
        assert.equal(parseDailyCap("0"), 0);
    });

    it("falls back to the default for anything else", () => {
        for (const raw of [undefined, "", "  ", "abc", "-5", "12.5"]) {
            assert.equal(parseDailyCap(raw), OTP_SMS_DEFAULT_DAILY_CAP, String(raw));
        }
    });
});

describe("a wording set by the super admin", () => {
    it("fills in the code, the minutes and the product name", () => {
        const text = otpSmsText("Furnify", "482913", 5, "{{app}}: apnar login code {{ code }}, meyad {{minutes}} minute.");
        assert.equal(text, "Furnify: apnar login code 482913, meyad 5 minute.");
    });

    it("can be Bangla", () => {
        const text = otpSmsText("Furnify", "482913", 5, "{{app}} লগইন কোড: {{code}}");
        assert.equal(text, "Furnify লগইন কোড: 482913");
        assert.deepEqual(smsParts(text), { unicode: true, length: text.length, parts: 1 });
    });

    /**
     * A message with no code in it is worse than no message: the owner is
     * charged for a text that lets nobody in.
     */
    it("falls back to the built-in wording when the saved one has no {{code}}", () => {
        assert.equal(otpSmsText("Furnify", "482913", 5, "Welcome to Furnify"), otpSmsText("Furnify", "482913"));
        assert.equal(otpSmsText("Furnify", "482913", 5, "   "), otpSmsText("Furnify", "482913"));
        assert.equal(otpSmsText("Furnify", "482913", 5, null), otpSmsText("Furnify", "482913"));
    });

    it("leaves an unknown placeholder as it was typed", () => {
        assert.equal(otpSmsText("Furnify", "482913", 5, "{{code}} {{name}}"), "482913 {{name}}");
    });
});

describe("otpTemplateProblem", () => {
    it("accepts a wording with the code in it, and an empty one", () => {
        assert.equal(otpTemplateProblem(DEFAULT_OTP_SMS_TEMPLATE), null);
        assert.equal(otpTemplateProblem(""), null);
    });

    it("refuses a wording that would send no code", () => {
        assert.match(otpTemplateProblem("Welcome to Furnify") ?? "", /{{code}}/);
    });
});

describe("smsParts", () => {
    it("counts one part up to 160 plain characters, then splits at 153", () => {
        assert.equal(smsParts("a".repeat(160)).parts, 1);
        assert.equal(smsParts("a".repeat(161)).parts, 2);
    });

    it("counts one part up to 70 characters once any is not ASCII", () => {
        assert.equal(smsParts("ক".repeat(70)).parts, 1);
        assert.equal(smsParts("ক".repeat(71)).parts, 2);
        assert.equal(smsParts("abc ক").unicode, true);
    });
});

describe("gatewayResting", () => {
    const refused = (secondsAgo: number) => ({ success: false, secondsAgo });
    const sent = (secondsAgo: number) => ({ success: true, secondsAgo });

    it("keeps trying while there is no run of refusals", () => {
        assert.equal(gatewayResting([]), false);
        assert.equal(gatewayResting([refused(5), refused(20)]), false);
        assert.equal(gatewayResting([refused(5), sent(20), refused(40)]), false);
    });

    it("leaves the gateway alone after three refusals in a row", () => {
        assert.equal(gatewayResting([refused(5), refused(20), refused(40)]), true);
    });

    /**
     * Nobody has to switch SMS back on. Once the newest refusal is old enough
     * the next code is allowed to try, and a success ends the rest.
     */
    it("lets one message try again once the newest refusal is a few minutes old", () => {
        assert.equal(gatewayResting([refused(GATEWAY_REST_SECONDS), refused(GATEWAY_REST_SECONDS + 30), refused(GATEWAY_REST_SECONDS + 60)]), false);
    });

    it("stops resting as soon as a message goes through", () => {
        assert.equal(gatewayResting([sent(2), refused(20), refused(40), refused(60)]), false);
    });
});
