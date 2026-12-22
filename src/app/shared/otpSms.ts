// ---------------------------------------------------------------------------
// One-time codes by SMS: what the message says, and when one may be sent.
//
// These messages are paid for by the platform, not by a shop's SMS wallet, and
// the routes that send them are open to anyone who has not signed in. That is
// the shape of a well-known fraud: a script asks for codes to thousands of
// numbers and somebody else's balance pays for every one. So the brake matters
// as much as the message, and both live here where they can be tested.
//
// Nothing in this file reaches the database or the gateway - the caller counts
// what has been sent and asks this file what that means.
// ---------------------------------------------------------------------------

/** How long a code sent by SMS stays valid. Longer than email's two minutes: a text can take a while to arrive. */
export const OTP_SMS_TTL_MINUTES = 5;

/** The wait between two codes for the same account, whichever way they travel. */
export const OTP_RESEND_COOLDOWN_SECONDS = 60;

/** Codes one number may be sent in an hour, and in a day. A person signing in needs one or two. */
export const OTP_SMS_PER_PHONE_HOUR = 5;
export const OTP_SMS_PER_PHONE_DAY = 10;

/**
 * Codes the whole platform sends by SMS in a day, unless OTP_SMS_DAILY_CAP
 * says otherwise. It bounds the worst case: whatever a script manages to do,
 * the bill for one day stops here, and codes go by email for the rest of it.
 */
export const OTP_SMS_DEFAULT_DAILY_CAP = 1000;

/**
 * The text message.
 *
 * In Bangla, and not by preference alone. The gateway (MRAM) runs every
 * message past a content filter, and on the first day it refused both English
 * wordings that were tried - "Furnify code: 482913. Valid for 5 minutes..."
 * and "Your Furnify OTP is 482913..." - with 1004 "SPAM detected", while
 * accepting a plain greeting, "Furnify: 482913", and this. What the two
 * refused ones share is the English words "code" and "OTP"; the filter is
 * evidently guarding against fake bank-code texts. So do not put either word
 * back, and test any new wording from Super Admin > SMS before saving it.
 *
 * A Bangla message is a "unicode" SMS: 70 characters to a part instead of 160,
 * billed per part. This one is 68 with a six-digit code and "Furnify", so it
 * stays a single part - count before lengthening it.
 */
export const DEFAULT_OTP_SMS_TEMPLATE = "আপনার {{app}} লগইন কোড {{code}}। মেয়াদ {{minutes}} মিনিট। কোডটি কাউকে দেবেন না।";

/**
 * Why a template cannot be used, or null when it can.
 *
 * Only one thing is fatal: a message with no {{code}} in it sends nobody a
 * code. Length is not checked here - a long message is merely billed as more
 * than one part - but see smsParts for what a wording will cost.
 */
export function otpTemplateProblem(template: string): string | null {
    const text = String(template ?? "").trim();
    if (!text) return null;
    if (!/{{\s*code\s*}}/.test(text)) return "The message must contain {{code}} - that is where the 6-digit code goes.";
    if (text.length > 400) return "The message is too long.";
    return null;
}

/**
 * The text message for a code, from the super admin's wording or the built-in
 * one.
 *
 * A saved wording that is blank, or has somehow lost its {{code}}, falls back
 * to the built-in text rather than sending a message with no code in it.
 */
export function otpSmsText(
    productName: string,
    code: string,
    minutes: number = OTP_SMS_TTL_MINUTES,
    template?: string | null,
): string {
    const custom = String(template ?? "").trim();
    const wording = custom && otpTemplateProblem(custom) === null ? custom : DEFAULT_OTP_SMS_TEMPLATE;
    const values: Record<string, string> = { app: productName, code, minutes: String(minutes) };
    return wording.replace(/{{\s*([a-z]+)\s*}}/g, (whole, key: string) => values[key] ?? whole);
}

/**
 * How many SMS parts a message is billed as, and whether it goes as unicode.
 *
 * Plain ASCII fits 160 characters in one part (153 each when split); a single
 * non-ASCII character - any Bangla - makes it unicode, 70 to a part (67 when
 * split). Shown beside the wording so the price of a change is visible before
 * it is saved.
 */
export function smsParts(message: string): { unicode: boolean; parts: number; length: number } {
    let unicode = false;
    for (let i = 0; i < message.length; i += 1) {
        if (message.charCodeAt(i) > 127) { unicode = true; break; }
    }
    const length = message.length;
    const single = unicode ? 70 : 160;
    const split = unicode ? 67 : 153;
    return { unicode, length, parts: length <= single ? 1 : Math.ceil(length / split) };
}

export type SmsSendCounts = {
    /** Seconds since the last code for this account, or null if there has been none. */
    secondsSinceLastCode: number | null;
    sentToPhoneLastHour: number;
    sentToPhoneLastDay: number;
    sentByPlatformToday: number;
    platformDailyCap: number;
};

export type SmsSendVerdict =
    | { allowed: true }
    | {
        allowed: false;
        /**
         * cooldown / phone_hourly / phone_daily are the caller's to wait out,
         * and are refused outright. platform_daily is nobody's fault: the
         * caller may still be sent the code another way.
         */
        reason: "cooldown" | "phone_hourly" | "phone_daily" | "platform_daily";
        waitSeconds: number;
    };

export function smsSendVerdict(counts: SmsSendCounts): SmsSendVerdict {
    if (counts.secondsSinceLastCode !== null && counts.secondsSinceLastCode < OTP_RESEND_COOLDOWN_SECONDS) {
        return {
            allowed: false,
            reason: "cooldown",
            waitSeconds: Math.max(1, Math.ceil(OTP_RESEND_COOLDOWN_SECONDS - counts.secondsSinceLastCode)),
        };
    }
    if (counts.sentToPhoneLastHour >= OTP_SMS_PER_PHONE_HOUR) {
        return { allowed: false, reason: "phone_hourly", waitSeconds: 60 * 60 };
    }
    if (counts.sentToPhoneLastDay >= OTP_SMS_PER_PHONE_DAY) {
        return { allowed: false, reason: "phone_daily", waitSeconds: 24 * 60 * 60 };
    }
    if (counts.platformDailyCap >= 0 && counts.sentByPlatformToday >= counts.platformDailyCap) {
        return { allowed: false, reason: "platform_daily", waitSeconds: 0 };
    }
    return { allowed: true };
}

/** OTP_SMS_DAILY_CAP from the environment: a whole number of zero or more, else the default. */
export function parseDailyCap(raw: string | undefined): number {
    const value = Number(String(raw ?? "").trim());
    if (String(raw ?? "").trim() === "" || !Number.isInteger(value) || value < 0) return OTP_SMS_DEFAULT_DAILY_CAP;
    return value;
}

/** After this many refusals in a row, SMS is not attempted for a while. */
export const GATEWAY_REST_AFTER_FAILURES = 3;
/** How long it is left alone before one message is allowed to try it again. */
export const GATEWAY_REST_SECONDS = 5 * 60;

/**
 * Whether the gateway should be left alone for now.
 *
 * When it refuses everything - an empty balance, a content filter, an outage -
 * every sign-up still paid a round trip to be told so before its code went by
 * email. After a few refusals in a row the attempt is skipped: the code goes
 * straight to the inbox. Once the newest refusal is a few minutes old, one
 * message is allowed through to see whether the gateway has recovered, so
 * nothing needs switching back on by hand.
 *
 * `recent` is the latest attempts, newest first.
 */
export function gatewayResting(recent: Array<{ success: boolean; secondsAgo: number }>): boolean {
    const latest = recent.slice(0, GATEWAY_REST_AFTER_FAILURES);
    if (latest.length < GATEWAY_REST_AFTER_FAILURES) return false;
    if (latest.some((attempt) => attempt.success)) return false;
    return latest[0]!.secondsAgo < GATEWAY_REST_SECONDS;
}
