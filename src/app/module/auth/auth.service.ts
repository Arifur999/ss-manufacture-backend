import bcrypt from "bcryptjs";
import status from "http-status";
import { env } from "../../../config/env.js";
import { Role, SubscriptionStatus } from "../../../generated/prisma/enums.js";
import AppError from "../../errorHelpers/AppError.js";
import { IRequestUser } from "../../interfaces/requestUser.interface.js";
import { prisma } from "../../lib/prisma.js";
import { businessSettingsFromRegistration } from "../../shared/businessDefaults.js";
import { isAccountVerified, legacyLoginNeedsEmailCode } from "../../shared/loginFlow.js";
import { parseLoginIdentifier, type LoginIdentifier } from "../../shared/loginIdentifier.js";
import { skipsLoginOtp } from "../../shared/loginOtp.js";
import { TRIAL_DAYS, freeTrialFields, hasLiveAccess } from "../subscription/planSelection.js";
import { logAdminActivity } from "../../utils/activityLog.js";
import { invalidateUser } from "../../utils/authCache.js";
import { sendTemplatedEmail } from "../../utils/email.js";
import { sendLoginCode } from "../../utils/loginCode.js";
import { OTP_PURPOSE_PASSWORD_STEP, OTP_PURPOSE_RESET_PASSWORD, otpUtils } from "../../utils/otp.js";
import { SIGNUP_SMS_CREDITS } from "../../utils/smsGrants.js";
import { checkOwnerSubscriptionExpiry } from "../../utils/subscription.js";
import { newSessionExp, sessionTimeLeftMs, tokenUtils } from "../../utils/token.js";
import { buildTrialStartedHtml, trialStartedSubject } from "../../utils/trialStarted.js";
import { ILoginPayload, IRegisterOwnerPayload } from "./auth.interface.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const toProfile = (user: any) => ({
    id: user.id,
    owner_id: user.owner_id,
    full_name: user.full_name,
    email: user.email,
    role: user.role,
    phone: user.phone,
    avatar_url: user.avatar_url,
    branch_id: user.branch_id,
    is_active: user.is_active,
    // How this account signs in - shown and changed under Settings > Security.
    login_phone: user.login_phone ?? null,
    phone_verified: Boolean(user.phone_verified),
    two_factor_enabled: Boolean(user.two_factor_enabled),
    // The app hides menu entries this user cannot use. Presentation only - every
    // one of those routes is guarded on the server too.
    permissions: user.permissions ?? [],
    last_active: user.last_active,
    created_at: user.created_at,
});

const buildTokenPayload = (user: {
    id: string;
    owner_id: string | null;
    role: Role;
    email: string;
    full_name: string;
    token_version?: number;
}): IRequestUser => ({
    userId: user.id,
    ownerId: user.role === Role.super_admin ? user.id : (user.owner_id ?? user.id),
    // Deliberately not in the token. Permissions are read from the database by
    // checkAuth on every request, so changing them takes effect at once instead
    // of when the token expires - the same reasoning as token_version.
    permissions: [],
    role: user.role,
    email: user.email,
    name: user.full_name,
    // Stamped in so checkAuth can retire this token when the password changes.
    tokenVersion: user.token_version ?? 0,
});

const registerOwner = async (payload: IRegisterOwnerPayload, ip = "") => {
    const email = payload.email.trim().toLowerCase();
    // The website asks for the code by SMS. The phone app's installed builds
    // send no otpChannel and get the emailed code they know how to ask for.
    const bySms = payload.otpChannel === "sms";

    const existingUser = await prisma.user.findUnique({ where: { email } });

    // An address held by an account nobody ever confirmed is not taken: that
    // registration was abandoned at the code, and its author - very often the
    // same person, back for a second try - never got in. On the SMS form the
    // new registration replaces it rather than being told the email "already
    // exists" with no way to recover an account whose code has long expired.
    // Nothing is lost: an unconfirmed account has never had a session, so it
    // holds no business data.
    const replaceStale = bySms && existingUser !== null && existingUser.role === Role.owner && !isAccountVerified(existingUser);

    if (existingUser && !replaceStale) {
        throw new AppError(status.CONFLICT, "An account with this email already exists");
    }

    // One account per sign-in number. A confirmed account holding it means
    // this person already has an account - they should sign in. An unconfirmed
    // one holding it proves nothing (anyone can type anyone's number into a
    // form), so it is not allowed to keep the number from its real owner.
    const phoneHolder = payload.phone
        ? await prisma.user.findUnique({ where: { login_phone: payload.phone } })
        : null;
    const holderIsOther = phoneHolder !== null && phoneHolder.id !== existingUser?.id;

    if (bySms && holderIsOther && isAccountVerified(phoneHolder)) {
        throw new AppError(status.CONFLICT, "An account already uses this phone number. Please sign in instead.");
    }

    // The old email form never refused a shared phone and must not start now;
    // there the number simply is not claimed while somebody else holds it.
    const claimPhone = Boolean(payload.phone) && (bySms || !holderIsOther);

    const hashedPassword = await bcrypt.hash(payload.password, 10);
    const registeredAt = new Date();

    // Registration starts the free trial. Signing up IS choosing it: the
    // owner has given their business name and verified an email address, and
    // asking them to press one more card before the software does anything
    // was a step that only ever lost people.
    //
    // It was the other way round, and the cost was not theoretical. An owner
    // who registered and did not notice the plan page had plan_status
    // "expired" from their first second, so every screen called the account
    // expired and hasActiveOwnerAccess refused every request - a workspace
    // nobody could use and nobody had done anything wrong in.
    //
    // planSelectionFields is the same function the free-trial card calls, so
    // registering and pressing that card cannot write different things. The
    // existing snapshot is {} because there is nothing to carry over yet.
    const result = await prisma.$transaction(async (tx) => {
        if (replaceStale && existingUser) {
            // The subscription, SMS wallet and the rest follow the user row by
            // foreign key; Business Info has no such link and is removed here.
            await tx.businessSettings.deleteMany({ where: { owner_id: existingUser.id } });
            await tx.user.delete({ where: { id: existingUser.id } });
        }
        if (bySms && holderIsOther && phoneHolder) {
            await tx.user.update({ where: { id: phoneHolder.id }, data: { login_phone: null } });
        }

        const user = await tx.user.create({
            data: {
                email,
                password: hashedPassword,
                full_name: payload.fullName,
                phone: payload.phone,
                login_phone: claimPhone ? payload.phone : null,
                role: Role.owner,
            },
        });

        const updatedUser = await tx.user.update({
            where: { id: user.id },
            data: { owner_id: user.id },
        });

        const subscription = await tx.ownerSubscription.create({
            data: {
                owner_id: user.id,
                business_name: payload.businessName,
                owner_email: email,
                address: payload.address ?? "",
                status: SubscriptionStatus.trial,
                ...freeTrialFields(registeredAt),
            },
        });

        // Business Info starts with what the owner has just typed, so they
        // are not asked for their name, phone and address a second time and
        // their first invoice does not go out headed "My Furniture". Theirs
        // to edit from the profile menu afterwards.
        await tx.businessSettings.create({
            data: {
                owner_id: user.id,
                ...businessSettingsFromRegistration({
                    businessName: payload.businessName,
                    phone: payload.phone,
                    email,
                    address: payload.address,
                }),
            },
        });

        // Welcome credits: the owner can try SMS out before buying a package.
        await tx.smsWallet.create({
            data: { owner_id: user.id, balance: SIGNUP_SMS_CREDITS },
        });

        return { user: updatedUser, subscription };
    });

    await logAdminActivity({
        ownerId: result.user.id,
        actorEmail: email,
        action: "owner_registered",
        detail: `${payload.businessName} registered with a ${TRIAL_DAYS}-day free trial`,
    });

    // Registration does NOT log the user in. A 6-digit code goes out and the
    // frontend shows the "enter code" screen; a session only starts once the
    // code has been typed back.
    if (bySms) {
        // By SMS, from the platform's own balance, falling back to the inbox
        // if the text cannot be sent. The code is a "password step" code: it
        // is only accepted together with the password just chosen (see
        // AuthSignInService.loginWithPassword), so nobody but the person who
        // filled in this form can confirm the account.
        const sent = await sendLoginCode({
            user: result.user,
            purpose: OTP_PURPOSE_PASSWORD_STEP,
            phone: result.user.login_phone,
            allowEmail: true,
            ip,
        });

        return {
            needsPhoneConfirmation: true as const,
            phone: payload.phone,
            email,
            channel: sent.channel,
            target: sent.target,
        };
    }

    await otpUtils.issueOtp(email, payload.fullName);

    return {
        needsEmailConfirmation: true as const,
        email,
    };
};

// Builds the logged-in payload (profile + subscription + tokens) for a user.
// Shared by the OTP step and, when the OTP gate is switched off, by login.
//
// Never blocks on subscription status: pending / expired / blocked owners all
// sign in, and the frontend's ProtectedRoute shows the matching lock screen
// (expired owners are sent to checkout so they can pay again).
export const issueSession = async (user: {
    id: string; email: string; full_name: string; role: Role;
    owner_id: string | null; phone: string; is_active: boolean;
    email_verified: boolean; branch_id: string | null;
    last_active: Date | null; created_at: Date; updated_at: Date; password: string;
}) => {
    let subscription = null;
    if (user.role !== Role.super_admin) {
        subscription = await checkOwnerSubscriptionExpiry(user.owner_id ?? user.id);
    }

    if (user.role === Role.owner) {
        await prisma.user.update({
            where: { id: user.id },
            data: { last_active: new Date() },
        });
    }

    const tokenPayload = buildTokenPayload(user);
    // Signing in is the only thing that starts a session clock. From here the
    // deadline is fixed: refreshing carries it forward, it never moves.
    const sessionExp = newSessionExp();

    return {
        user: { id: user.id, email: user.email },
        profile: toProfile(user),
        subscription,
        accessToken: tokenUtils.getAccessToken(tokenPayload, sessionExp),
        refreshToken: tokenUtils.getRefreshToken(tokenPayload, sessionExp),
        sessionMaxAgeMs: sessionTimeLeftMs(sessionExp),
    };
};

// Tells a new owner their free trial is running and when it ends.
//
// Sent when the email address is first confirmed rather than at registration:
// that is the moment the account becomes usable, and an address nobody has
// proved they own should not be sent anything but the code. Only for a trial
// that is actually live - an old sign-up verifying late, with its trial long
// gone, must not be told one has started.
//
// Never throws and is never awaited by the caller: a mail provider having a
// bad minute must not stop somebody signing in.
export const sendTrialStartedEmail = async (user: { id: string; email: string; full_name: string }) => {
    try {
        const [subscription, settings] = await Promise.all([
            prisma.ownerSubscription.findUnique({ where: { owner_id: user.id } }),
            prisma.platformSetting.findFirst().catch(() => null),
        ]);
        if (!subscription || subscription.plan_type !== "free_trial") return;
        if (!hasLiveAccess(subscription, new Date())) return;

        await sendTemplatedEmail(
            user.email,
            trialStartedSubject(TRIAL_DAYS),
            buildTrialStartedHtml({
                ownerName: user.full_name || "",
                businessName: subscription.business_name || "",
                trialDays: TRIAL_DAYS,
                expiry: subscription.expiry_date,
                supportNumber: settings?.support_number,
            }),
        );
    } catch (error) {
        console.log("[mail] trial-started email failed:", error);
    }
};

// Step 2 of registration (and of unverified logins): the user submits the
// 6-digit code from their inbox. On success we flag the account verified and
// issue the auth cookies - this IS the login.
const verifyEmailOtp = async (email: string, code: string) => {
    const normalizedEmail = email.trim().toLowerCase();

    const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });

    if (!user) {
        throw new AppError(status.NOT_FOUND, "No account found with this email");
    }

    // Throws a descriptive AppError on wrong/expired/over-attempted codes.
    await otpUtils.verifyOtp(normalizedEmail, code);

    // Mark the account verified (idempotent if it somehow already was).
    const verifiedUser = await prisma.user.update({
        where: { id: user.id },
        data: { email_verified: true },
    });
    // checkAuth reads email_verified from its cache.
    invalidateUser(user.id);

    // First confirmation only. Every later login passes through here too, and
    // a returning owner has no trial starting. "First" means of the account:
    // one already confirmed by phone has had this email.
    if (!isAccountVerified(user) && user.role === Role.owner) {
        void sendTrialStartedEmail(verifiedUser);
    }

    // Code accepted -> this is the moment a session actually starts.
    return issueSession(verifiedUser);
};

// Re-send the verification code (60s cooldown enforced inside otpUtils).
const resendVerificationOtp = async (email: string) => {
    const normalizedEmail = email.trim().toLowerCase();

    const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });

    if (!user) {
        throw new AppError(status.NOT_FOUND, "No account found with this email");
    }

    // No "already verified" rejection: verified accounts still need a code on
    // every login, so resend has to work for them too.
    await otpUtils.resendOtp(normalizedEmail, user.full_name);

    return { sent: true, email: normalizedEmail };
};

// Step 1 of "forgot password": email a 6-digit reset code. Always responds
// success (never reveals whether the email is registered), but only sends a
// code when the account actually exists.
//
// "identifier" is a phone number or an email address. The code goes to
// something this account has PROVED it owns, never merely to what it typed:
// a reset code is a key to the whole account, and a mistyped number or
// address belongs to a stranger. So an unproved sign-in number is never texted
// one, and an unproved email address is never mailed one.
export const findUserByIdentifier = (identifier: LoginIdentifier) =>
    identifier.kind === "phone"
        ? prisma.user.findUnique({ where: { login_phone: identifier.phone } })
        : prisma.user.findUnique({ where: { email: identifier.email } });

export const notRegisteredError = (identifier: LoginIdentifier) =>
    identifier.kind === "phone"
        ? new AppError(status.NOT_FOUND, "No account uses this phone number. Please check the number, or register.")
        // The owner asked for a clear signal when the email is not registered,
        // rather than the privacy-friendly "if an account exists..." answer.
        : new AppError(status.NOT_FOUND, "This email is not registered. Please use the email you signed up with.");

const forgotPassword = async (rawIdentifier: string, ip = "") => {
    const identifier = parseLoginIdentifier(rawIdentifier);
    if (!identifier) {
        throw new AppError(status.BAD_REQUEST, "Please enter a valid phone number or email address");
    }

    const user = await findUserByIdentifier(identifier);
    if (!user) throw notRegisteredError(identifier);

    // Nobody ever confirmed this account, so there is nobody to hand it back
    // to. Registering again replaces it.
    if (!isAccountVerified(user)) {
        throw new AppError(status.BAD_REQUEST, "This account was never confirmed. Please register again.");
    }

    const smsPhone = user.login_phone && user.phone_verified ? user.login_phone : null;

    // sendLoginCode applies the 60s wait itself. That wait matters here: this
    // is the path an attacker would use to mint a fresh code after burning the
    // five attempts on the last one.
    const sent = await sendLoginCode({
        user,
        purpose: OTP_PURPOSE_RESET_PASSWORD,
        phone: smsPhone,
        allowEmail: user.email_verified,
        // Whoever typed their email expects the code in their inbox.
        preferEmail: identifier.kind === "email",
        ip,
    });

    return {
        channel: sent.channel,
        target: sent.target,
        message: sent.channel === "sms"
            ? "A reset code has been sent to your phone number."
            : "A reset code has been sent to your email.",
    };
};

// Step 2: verify the reset code and set the new password.
const resetPassword = async (rawIdentifier: string, code: string, newPassword: string) => {
    const identifier = parseLoginIdentifier(rawIdentifier);
    const user = identifier ? await findUserByIdentifier(identifier) : null;
    if (!user) {
        throw new AppError(status.NOT_FOUND, "No account found for this phone number or email");
    }
    const normalizedEmail = user.email;

    // Throws on wrong/expired/over-attempted codes.
    await otpUtils.verifyOtp(normalizedEmail, code, OTP_PURPOSE_RESET_PASSWORD);

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
        where: { id: user.id },
        data: {
            password: hashedPassword,
            // The usual reason for resetting a password is that someone else
            // may have it. Bumping the version retires every token already
            // issued, so whoever else was signed in is signed out now rather
            // than when their token happens to expire.
            token_version: { increment: 1 },
        },
    });
    invalidateUser(user.id);

    return { message: "Password reset successfully. Please sign in with your new password." };
};

const loginUser = async (payload: ILoginPayload) => {
    const email = payload.email.trim().toLowerCase();

    const user = await prisma.user.findUnique({ where: { email } });

    if (!user) {
        throw new AppError(status.UNAUTHORIZED, "Invalid email or password");
    }

    const isPasswordValid = await bcrypt.compare(payload.password, user.password);

    if (!isPasswordValid) {
        throw new AppError(status.UNAUTHORIZED, "Invalid email or password");
    }

    if (!user.is_active) {
        throw new AppError(status.FORBIDDEN, "Your account has been deactivated. Please contact your owner or administrator.");
    }

    // Break-glass: if the mail provider ever goes down, every account would be
    // locked out with no way back in. Setting LOGIN_OTP_ENABLED=false on the
    // server restores password-only login without needing a code change. And
    // the accounts listed in REVIEW_LOGIN_EMAILS - the app stores' reviewers,
    // who cannot read the code - sign in with their password alone.
    // Unverified accounts still have to confirm their email.
    //
    // Past that, the emailed code is asked for only when the user has turned
    // two-step sign-in on, or when the account has never been confirmed at
    // all - see legacyLoginNeedsEmailCode.
    const codesSwitchedOff = skipsLoginOtp({
        otpEnabled: env.LOGIN_OTP_ENABLED,
        reviewEmails: env.REVIEW_LOGIN_EMAILS,
        email: user.email,
        emailVerified: isAccountVerified(user),
    });
    if (!legacyLoginNeedsEmailCode(user, codesSwitchedOff)) {
        return issueSession(user);
    }

    // The code step: a fresh 6-digit code is mailed, and tokens are only
    // issued once it is submitted to verifyEmailOtp - which is also what marks
    // a never-confirmed account as confirmed.
    try {
        await otpUtils.issueOtp(user.email, user.full_name);
    } catch (error) {
        // Mail issues must not block the response - the frontend still needs to
        // show the OTP screen with a resend button.
        console.error("[otp] Could not auto-send login OTP:", error);
    }

    return {
        needsEmailConfirmation: true as const,
        email: user.email,
    };
};


const getMe = async (requestUser: IRequestUser) => {
    const user = await prisma.user.findUnique({
        where: { id: requestUser.userId },
    });

    if (!user) {
        throw new AppError(status.NOT_FOUND, "User not found");
    }

    let subscription = null;

    if (user.role !== Role.super_admin) {
        const ownerId = user.owner_id ?? user.id;
        subscription = await checkOwnerSubscriptionExpiry(ownerId);
    }

    return {
        user: { id: user.id, email: user.email },
        profile: toProfile(user),
        subscription,
    };
};

// The refresh token carries one claim the access token does not: when this
// session must end. Everything else about the user is re-read from the row.
export type IRefreshTokenPayload = IRequestUser & { sessionExp?: number };

const getNewTokens = async (refreshTokenPayload: IRefreshTokenPayload) => {
    const user = await prisma.user.findUnique({
        where: { id: refreshTokenPayload.userId },
    });

    if (!user || !user.is_active) {
        throw new AppError(status.UNAUTHORIZED, "Unauthorized access!");
    }

    // Same check checkAuth makes: a refresh token issued before a password
    // change must not be able to mint a fresh pair, or the reset would only
    // last until the next refresh.
    if ((refreshTokenPayload.tokenVersion ?? 0) !== user.token_version) {
        throw new AppError(status.UNAUTHORIZED, "Your password was changed. Please sign in again.");
    }

    // Tokens minted before sessionExp existed carry none. Rather than sign
    // those people out the moment this ships, they are given a window starting
    // now - the old token could not have been more than a day old anyway.
    const sessionExp = refreshTokenPayload.sessionExp ?? newSessionExp();
    const timeLeftMs = sessionTimeLeftMs(sessionExp);

    // jwt.verify already rejects a refresh token past its own exp, and that exp
    // is capped to sessionExp - so this only catches a token whose claim says
    // the session is over while its signature has not expired yet.
    if (timeLeftMs <= 0) {
        throw new AppError(status.UNAUTHORIZED, "Your session has ended. Please sign in again.");
    }

    const tokenPayload = buildTokenPayload(user);

    return {
        accessToken: tokenUtils.getAccessToken(tokenPayload, sessionExp),
        // Same deadline, not a new one: rotation renews the token, never the
        // session.
        refreshToken: tokenUtils.getRefreshToken(tokenPayload, sessionExp),
        sessionMaxAgeMs: timeLeftMs,
    };
};

const touchOwnerActivity = async (requestUser: IRequestUser) => {
    if (requestUser.role !== Role.owner) return { touched: false };

    await prisma.user.update({
        where: { id: requestUser.userId },
        data: { last_active: new Date() },
    });

    return { touched: true };
};

export const AuthService = {
    registerOwner,
    loginUser,
    verifyEmailOtp,
    resendVerificationOtp,
    forgotPassword,
    resetPassword,
    getMe,
    getNewTokens,
    touchOwnerActivity,
};
