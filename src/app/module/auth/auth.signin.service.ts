import bcrypt from "bcryptjs";
import status from "http-status";
import { env } from "../../../config/env.js";
import { Role } from "../../../generated/prisma/enums.js";
import AppError from "../../errorHelpers/AppError.js";
import { IRequestUser } from "../../interfaces/requestUser.interface.js";
import { prisma } from "../../lib/prisma.js";
import { normalizeBdPhone, BD_PHONE_MESSAGE } from "../../shared/bdPhone.js";
import {
    codeChannels,
    codeIsOptional,
    isAccountVerified,
    loginStartStep,
    passwordNextStep,
    verifiedBy,
    type CodeChannel,
} from "../../shared/loginFlow.js";
import { maskEmail, maskPhone, parseLoginIdentifier } from "../../shared/loginIdentifier.js";
import { skipsLoginOtp } from "../../shared/loginOtp.js";
import { OTP_RESEND_COOLDOWN_SECONDS } from "../../shared/otpSms.js";
import { invalidateUser } from "../../utils/authCache.js";
import { CodeCooldownError, sendLoginCode } from "../../utils/loginCode.js";
import {
    OTP_PURPOSE_LOGIN,
    OTP_PURPOSE_PASSWORD_STEP,
    lastOtp,
    otpPurposeChangePhone,
    verifyOtp,
} from "../../utils/otp.js";
import { findUserByIdentifier, issueSession, notRegisteredError, sendTrialStartedEmail, toProfile } from "./auth.service.js";

// ---------------------------------------------------------------------------
// Signing in with a phone number.
//
// Three ways in, and this file is all three:
//
//   a code     the number, then the code texted to it. Only for a number that
//              has been proved by SMS.
//   a password the number or the email address, and the password.
//   both       the password, then a code - when two-step sign-in is on, or
//              the first time, to confirm the account or prove its number.
//
// Every decision about which of those applies, and about what a code proves,
// is made in shared/loginFlow.ts and tested there. What is here carries those
// decisions out. The old email routes in auth.service.ts are untouched and
// stay for the phone app's installed builds.
// ---------------------------------------------------------------------------

type DbUser = NonNullable<Awaited<ReturnType<typeof findUserByIdentifier>>>;

const DEACTIVATED = "Your account has been deactivated. Please contact your owner or administrator.";
// One message for "no such account" and "wrong password": telling them apart
// would say which numbers have accounts to anybody willing to guess passwords.
const BAD_CREDENTIALS = "Wrong phone number, email or password";

/** "A code is on its way" - or already was, inside the cooldown. */
type CodeSent = {
    next: "otp";
    channel: CodeChannel;
    /** Where it went, masked. */
    target: string;
    /** Seconds until another may be asked for. */
    waitSeconds: number;
};

/**
 * Send a code, or report the one already outstanding.
 *
 * Asking again inside the cooldown is not an error on the way IN to the code
 * screen: somebody who pressed "continue", went back and pressed it again
 * should land on the code screen, with the code they were already sent still
 * good. So the cooldown is answered with where that code went.
 */
const sendOrReportCode = async (
    user: DbUser,
    purpose: string,
    options: { phone: string | null; allowEmail: boolean; preferEmail?: boolean; ip: string },
): Promise<CodeSent> => {
    try {
        const sent = await sendLoginCode({ user, purpose, ...options });
        return { next: "otp", channel: sent.channel, target: sent.target, waitSeconds: OTP_RESEND_COOLDOWN_SECONDS };
    } catch (error) {
        if (!(error instanceof CodeCooldownError)) throw error;
        const outstanding = await lastOtp(user.email, purpose);
        const channel = outstanding?.channel ?? "sms";
        return {
            next: "otp",
            channel,
            target: channel === "sms" ? maskPhone(options.phone ?? user.login_phone) : maskEmail(user.email),
            waitSeconds: error.waitSeconds,
        };
    }
};

/**
 * A code was typed back: record what it proved, and start the session.
 *
 * The first time an owner's account is confirmed is the moment their trial
 * becomes theirs to use, so that is when the trial-started email goes.
 */
const finishWithCode = async (user: DbUser, channel: CodeChannel) => {
    const wasVerified = isAccountVerified(user);
    const proved = verifiedBy(user, channel);

    let current = user;
    if (Object.keys(proved).length > 0) {
        current = await prisma.user.update({ where: { id: user.id }, data: proved });
        // checkAuth reads these flags from its cache.
        invalidateUser(user.id);
    }

    if (!wasVerified && current.role === Role.owner) {
        void sendTrialStartedEmail(current);
    }

    return issueSession(current);
};

// Step 1 of signing in: a phone number (or an email address) was typed and
// "continue" pressed. Answers with what comes next - the code screen, with a
// code already sent, or the password box.
const loginStart = async (rawIdentifier: string, ip = "") => {
    const identifier = parseLoginIdentifier(rawIdentifier);
    if (!identifier) {
        throw new AppError(status.BAD_REQUEST, "Please enter a valid phone number or email address");
    }

    const user = await findUserByIdentifier(identifier);
    if (!user) throw notRegisteredError(identifier);
    if (!user.is_active) throw new AppError(status.FORBIDDEN, DEACTIVATED);

    const step = loginStartStep(identifier.kind, user);
    if (step.next === "password") {
        return { next: "password" as const, reason: step.reason };
    }

    return sendOrReportCode(user, OTP_PURPOSE_LOGIN, {
        phone: user.login_phone,
        allowEmail: codeChannels(user).email,
        ip,
    });
};

// Step 2, the code way: the number and the code texted to it.
const loginWithOtp = async (rawPhone: string, code: string) => {
    const phone = normalizeBdPhone(rawPhone);
    const user = phone ? await prisma.user.findUnique({ where: { login_phone: phone } }) : null;

    // The same answer verifyOtp gives when there is no code on record. An
    // account whose number is unproved never has a "login" code issued for it
    // (loginStart sends it to the password box), so this is not a new fact
    // about the number - and it must not become one.
    if (!user || !user.phone_verified) {
        throw new AppError(status.BAD_REQUEST, "No verification code found. Please request a new one.");
    }
    if (!user.is_active) throw new AppError(status.FORBIDDEN, DEACTIVATED);

    const { channel } = await verifyOtp(user.email, code, OTP_PURPOSE_LOGIN);
    return finishWithCode(user, channel);
};

// Step 2, the password way - and step 3 when a code is needed as well.
//
// Called without `otp`: checks the password, and either signs in or sends a
// code and says so. Called again WITH `otp`: checks the password and the code
// together. The code is never accepted without the password beside it, which
// is what stops it being used by anyone who merely holds the phone it went to
// - see loginStartStep for why that matters.
const loginWithPassword = async (
    payload: { identifier: string; password: string; otp?: string; channel?: CodeChannel },
    ip = "",
) => {
    const identifier = parseLoginIdentifier(payload.identifier);
    const user = identifier ? await findUserByIdentifier(identifier) : null;

    if (!user) throw new AppError(status.UNAUTHORIZED, BAD_CREDENTIALS);

    const isPasswordValid = await bcrypt.compare(payload.password, user.password);
    if (!isPasswordValid) throw new AppError(status.UNAUTHORIZED, BAD_CREDENTIALS);

    if (!user.is_active) throw new AppError(status.FORBIDDEN, DEACTIVATED);

    // The server-side switches: LOGIN_OTP_ENABLED=false for a provider outage,
    // REVIEW_LOGIN_EMAILS for the app stores' reviewers.
    const codesSwitchedOff = skipsLoginOtp({
        otpEnabled: env.LOGIN_OTP_ENABLED,
        reviewEmails: env.REVIEW_LOGIN_EMAILS,
        email: user.email,
        emailVerified: isAccountVerified(user),
    });

    const step = passwordNextStep(user, codesSwitchedOff);
    if (step.kind === "session") return issueSession(user);

    if (payload.otp) {
        const { channel } = await verifyOtp(user.email, payload.otp, OTP_PURPOSE_PASSWORD_STEP);
        return finishWithCode(user, channel);
    }

    // Proving an old account's number is asked for when it can be, and is
    // never what keeps somebody out - see codeIsOptional. If the text cannot
    // be sent (the gateway is refusing, the balance is gone, the number has
    // had its share), or the person says it has not arrived, the correct
    // password they have just typed signs them in.
    if (codeIsOptional(step.reason)) {
        if (payload.channel === "email") return issueSession(user);
        try {
            const sent = await sendOrReportCode(user, OTP_PURPOSE_PASSWORD_STEP, {
                phone: user.login_phone,
                allowEmail: false,
                ip,
            });
            return { ...sent, reason: step.reason, canUseEmail: false, canSkip: true };
        } catch (error) {
            const refused = error instanceof AppError && (error.statusCode === status.TOO_MANY_REQUESTS || error.statusCode === status.SERVICE_UNAVAILABLE);
            if (!refused) throw error;
            return issueSession(user);
        }
    }

    const channels = codeChannels(user);
    const sent = await sendOrReportCode(user, OTP_PURPOSE_PASSWORD_STEP, {
        phone: channels.sms ? user.login_phone : null,
        allowEmail: channels.email,
        preferEmail: payload.channel === "email",
        ip,
    });

    return {
        ...sent,
        reason: step.reason,
        // Whether "send it to my email instead" is worth offering.
        canUseEmail: channels.email && sent.channel === "sms",
        canSkip: false,
    };
};

// Settings > Security: two-step sign-in on or off. The password is asked for
// either way - turning it off is exactly what somebody sitting at an unlocked
// computer would want to do.
const setTwoFactor = async (requestUser: IRequestUser, enabled: boolean, password: string) => {
    const user = await prisma.user.findUnique({ where: { id: requestUser.userId } });
    if (!user) throw new AppError(status.NOT_FOUND, "User not found");

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) throw new AppError(status.BAD_REQUEST, "Wrong password");

    const updated = await prisma.user.update({
        where: { id: user.id },
        data: { two_factor_enabled: enabled },
    });
    invalidateUser(user.id);

    return { profile: toProfile(updated) };
};

/** Whether `phone` is free for `userId` to take, and who must give it up for that. */
const phoneHolderFor = async (phone: string, userId: string) => {
    const holder = await prisma.user.findUnique({ where: { login_phone: phone } });
    if (!holder || holder.id === userId) return { taken: false as const, release: null };
    // A confirmed account keeps its number. An unconfirmed one proves nothing
    // and gives way - see registerOwner.
    if (isAccountVerified(holder)) return { taken: true as const, release: null };
    return { taken: false as const, release: holder.id };
};

const PHONE_TAKEN = "Another account already signs in with this phone number.";

// Settings > Security: set or change the sign-in number, step 1. A code goes
// to the NEW number - by SMS only, since proving that number is the point.
const requestLoginPhoneChange = async (requestUser: IRequestUser, rawPhone: string, password: string, ip = "") => {
    const user = await prisma.user.findUnique({ where: { id: requestUser.userId } });
    if (!user) throw new AppError(status.NOT_FOUND, "User not found");

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) throw new AppError(status.BAD_REQUEST, "Wrong password");

    const phone = normalizeBdPhone(rawPhone);
    if (!phone) throw new AppError(status.BAD_REQUEST, BD_PHONE_MESSAGE);

    if (phone === user.login_phone && user.phone_verified) {
        throw new AppError(status.BAD_REQUEST, "This is already your sign-in number.");
    }

    if ((await phoneHolderFor(phone, user.id)).taken) {
        throw new AppError(status.CONFLICT, PHONE_TAKEN);
    }

    const sent = await sendOrReportCode(user, otpPurposeChangePhone(phone), { phone, allowEmail: false, ip });
    return { ...sent, phone };
};

// Step 2: the code from the new number. On success the number is this
// account's, and proved.
const confirmLoginPhoneChange = async (requestUser: IRequestUser, rawPhone: string, code: string) => {
    const user = await prisma.user.findUnique({ where: { id: requestUser.userId } });
    if (!user) throw new AppError(status.NOT_FOUND, "User not found");

    const phone = normalizeBdPhone(rawPhone);
    if (!phone) throw new AppError(status.BAD_REQUEST, BD_PHONE_MESSAGE);

    await verifyOtp(user.email, code, otpPurposeChangePhone(phone));

    // Asked again, now: somebody else may have confirmed an account with this
    // number while the code was in transit.
    const holder = await phoneHolderFor(phone, user.id);
    if (holder.taken) throw new AppError(status.CONFLICT, PHONE_TAKEN);

    const updated = await prisma.$transaction(async (tx) => {
        if (holder.release) {
            await tx.user.update({ where: { id: holder.release }, data: { login_phone: null } });
        }
        return tx.user.update({
            where: { id: user.id },
            // The contact phone follows: it is the same person's number, and
            // two different ones on one profile would only raise the question
            // of which is right.
            data: { login_phone: phone, phone_verified: true, phone },
        });
    });
    invalidateUser(user.id);

    return { profile: toProfile(updated) };
};

export const AuthSignInService = {
    loginStart,
    loginWithOtp,
    loginWithPassword,
    setTwoFactor,
    requestLoginPhoneChange,
    confirmLoginPhoneChange,
};
