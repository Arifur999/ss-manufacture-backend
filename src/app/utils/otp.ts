import bcrypt from "bcryptjs";
import { randomInt } from "node:crypto";
import status from "http-status";
import AppError from "../errorHelpers/AppError.js";
import { prisma } from "../lib/prisma.js";
import { sendOtpEmail } from "./email.js";

// ---------------------------------------------------------------------------
// OTP lifecycle helpers (issue -> resend -> verify).
//
// Security rules baked in here:
//  - the raw 6-digit code is never stored, only its bcrypt hash
//  - a code expires 2 minutes after being (re)issued
//  - max 5 wrong attempts per code, then the user must request a new one
//  - resend is rate-limited to once every 60 seconds
//  - one active OTP row per (email, purpose); issuing again replaces it
//
// The row is always keyed by the account's email address, even when the code
// itself travels by SMS: it is the one identifier every account has. How the
// code actually reached the user is recorded in `channel`, because what a
// typed-back code proves depends on it (see shared/loginFlow.ts).
// ---------------------------------------------------------------------------

const OTP_TTL_MINUTES = 2;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_SECONDS = 60;

export const OTP_PURPOSE_VERIFY_EMAIL = "verify_email";
export const OTP_PURPOSE_RESET_PASSWORD = "reset_password";
// A code that signs in by itself. Only ever issued for a number that has been
// proved by SMS.
export const OTP_PURPOSE_LOGIN = "login";
// A code asked for after a correct password, and only accepted together with
// that password: confirming a new account, proving an old account's number, or
// two-step sign-in. Kept apart from "login" so that it can never be typed into
// the route that needs no password.
export const OTP_PURPOSE_PASSWORD_STEP = "password_step";
// A code sent to a NEW sign-in number. The number is part of the purpose, so a
// code sent to one number cannot be used to claim another.
export const otpPurposeChangePhone = (phone: string) => `change_phone:${phone}`;

export type OtpChannel = "email" | "sms";

// Random 6 digit code (100000..999999).
//
// crypto.randomInt, not Math.random: V8's PRNG is not cryptographic and its
// internal state can be recovered from a run of observed outputs. Codes are
// observable - anyone can register an account and read the ones mailed to them
// - so a predictable generator would let an attacker compute the reset code
// issued for somebody else's account. Same shape and length as before.
const generateOtpCode = () => String(randomInt(100000, 1000000));

// Mint a code and store its hash, replacing any earlier one for the same
// purpose. Sends nothing: the caller decides how it travels and hands back the
// raw code only to whatever delivers it.
export const createOtp = async (
    email: string,
    purpose: string,
    options: { ttlMinutes?: number; channel?: OtpChannel } = {},
): Promise<string> => {
    const code = generateOtpCode();
    const codeHash = await bcrypt.hash(code, 8);

    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + (options.ttlMinutes ?? OTP_TTL_MINUTES));

    await prisma.$transaction([
        prisma.otp.deleteMany({ where: { email, purpose } }),
        prisma.otp.create({
            data: {
                email,
                code_hash: codeHash,
                purpose,
                channel: options.channel ?? "email",
                expires_at: expiresAt,
                last_sent_at: new Date(),
            },
        }),
    ]);

    return code;
};

// Record that a stored code ended up travelling another way than planned -
// the SMS gateway refused it and it went by email instead.
export const setOtpChannel = async (email: string, purpose: string, channel: OtpChannel) => {
    await prisma.otp.updateMany({ where: { email, purpose }, data: { channel } });
};

// Throw a code away without it having been used: nothing could deliver it.
export const discardOtp = async (email: string, purpose: string) => {
    await prisma.otp.deleteMany({ where: { email, purpose } });
};

// The code currently outstanding for this purpose: how long ago it was sent
// and which way it went. Null if there is none. The cooldown is read from
// this, and so is "a code is already on its way to you".
export const lastOtp = async (email: string, purpose: string): Promise<{ secondsAgo: number; channel: OtpChannel } | null> => {
    const existing = await prisma.otp.findFirst({
        where: { email, purpose },
        orderBy: { created_at: "desc" },
        select: { last_sent_at: true, channel: true },
    });
    if (!existing) return null;
    return {
        secondsAgo: (Date.now() - existing.last_sent_at.getTime()) / 1000,
        channel: existing.channel === "sms" ? "sms" : "email",
    };
};

export const secondsSinceLastOtp = async (email: string, purpose: string): Promise<number | null> =>
    (await lastOtp(email, purpose))?.secondsAgo ?? null;

// Issue (or re-issue) an OTP for the given email and send it out.
// Deletes any previous codes for the same purpose so only one is ever valid.
export const issueOtp = async (email: string, name: string, purpose = OTP_PURPOSE_VERIFY_EMAIL) => {
    const code = generateOtpCode();
    const codeHash = await bcrypt.hash(code, 8);

    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + OTP_TTL_MINUTES);

    // Replace-any-existing: prevents stale codes from piling up and keeps
    // "only the latest code works" semantics users expect.
    await prisma.$transaction([
        prisma.otp.deleteMany({ where: { email, purpose } }),
        prisma.otp.create({
            data: {
                email,
                code_hash: codeHash,
                purpose,
                expires_at: expiresAt,
                last_sent_at: new Date(),
            },
        }),
    ]);

    // Fire-and-forget: a slow/blocked mail provider must never hang the
    // registration/login/resend request that triggered this. sendOtpEmail()
    // catches every error internally and always resolves (never rejects),
    // so there's no unhandled-rejection risk in not awaiting it here.
    void sendOtpEmail(email, name, code);
};

// Re-send a code, enforcing the 60s cooldown. If the previous code already
// expired we issue a brand new one instead of resending the dead hash.
export const resendOtp = async (email: string, name: string, purpose = OTP_PURPOSE_VERIFY_EMAIL) => {
    const existing = await prisma.otp.findFirst({
        where: { email, purpose },
        orderBy: { created_at: "desc" },
    });

    if (existing) {
        const secondsSinceLastSend = (Date.now() - existing.last_sent_at.getTime()) / 1000;
        if (secondsSinceLastSend < RESEND_COOLDOWN_SECONDS) {
            const wait = Math.ceil(RESEND_COOLDOWN_SECONDS - secondsSinceLastSend);
            throw new AppError(
                status.TOO_MANY_REQUESTS,
                `Please wait ${wait} seconds before requesting a new code`
            );
        }
    }

    // A resend always mints a fresh code - simpler and strictly safer than
    // re-mailing the old one (we don't have the raw code anyway, only a hash).
    await issueOtp(email, name, purpose);
};

// Verify a submitted code. Throws a descriptive AppError on every failure
// path; on success the OTP row is deleted (single use) and the way the code
// had travelled is returned.
export const verifyOtp = async (
    email: string,
    code: string,
    purpose = OTP_PURPOSE_VERIFY_EMAIL,
): Promise<{ channel: OtpChannel }> => {
    const otpRow = await prisma.otp.findFirst({
        where: { email, purpose },
        orderBy: { created_at: "desc" },
    });

    if (!otpRow) {
        throw new AppError(status.BAD_REQUEST, "No verification code found. Please request a new one.");
    }

    if (otpRow.expires_at.getTime() < Date.now()) {
        await prisma.otp.delete({ where: { id: otpRow.id } });
        throw new AppError(status.BAD_REQUEST, "This code has expired. Please request a new one.");
    }

    if (otpRow.attempts >= MAX_ATTEMPTS) {
        await prisma.otp.delete({ where: { id: otpRow.id } });
        throw new AppError(status.TOO_MANY_REQUESTS, "Too many wrong attempts. Please request a new code.");
    }

    const isMatch = await bcrypt.compare(code, otpRow.code_hash);

    if (!isMatch) {
        // Burn one attempt on every wrong guess.
        await prisma.otp.update({
            where: { id: otpRow.id },
            data: { attempts: { increment: 1 } },
        });
        const remaining = MAX_ATTEMPTS - otpRow.attempts - 1;
        throw new AppError(
            status.BAD_REQUEST,
            remaining > 0
                ? `Wrong code. ${remaining} attempt${remaining === 1 ? "" : "s"} left.`
                : "Wrong code. Please request a new one."
        );
    }

    // Success: the code is single-use, remove it immediately.
    await prisma.otp.delete({ where: { id: otpRow.id } });

    return { channel: otpRow.channel === "sms" ? "sms" : "email" };
};

export const otpUtils = { issueOtp, resendOtp, verifyOtp, createOtp, setOtpChannel, discardOtp, lastOtp, secondsSinceLastOtp };
