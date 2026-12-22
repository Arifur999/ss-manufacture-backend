// ---------------------------------------------------------------------------
// The sign-in rules, as decisions over a plain object.
//
// An account can be opened three ways: a code sent to its phone, its password,
// or its password and then a code. Which of those is offered, and what a typed
// code is allowed to prove, is decided here - not in the service, which only
// carries the decision out. Getting one of these wrong does not break a page;
// it hands somebody an account that is not theirs. So they are few, they are
// written down, and each has a test with its reason beside it.
//
// The three facts everything turns on:
//
//   phone_verified   a code sent by SMS to login_phone has been typed back.
//                    Only then does a text message alone open the account.
//   email_verified   the same, for the email address.
//   verified         either of the two. An account that is neither has never
//                    been used by anyone and proves nothing about anybody.
// ---------------------------------------------------------------------------

export type FlowUser = {
    login_phone: string | null;
    phone_verified: boolean;
    email_verified: boolean;
    two_factor_enabled: boolean;
};

export const isAccountVerified = (user: Pick<FlowUser, "phone_verified" | "email_verified">): boolean =>
    user.phone_verified || user.email_verified;

/**
 * Why a code is being asked for after a correct password.
 *
 * verify_account  the account has never been confirmed - this finishes
 *                 registration.
 * confirm_phone   the account is real but its number was never proved by SMS.
 *                 Asked once; after it, the number alone signs in.
 * two_factor      the user switched two-step sign-in on.
 */
export type CodeReason = "verify_account" | "confirm_phone" | "two_factor";

export type LoginStart =
    | { next: "otp" }
    | { next: "password"; reason: "password" | "verify_account" | "confirm_phone" };

/**
 * What "type your number, press continue" leads to.
 *
 * A code by SMS only for a number that has been proved. The two refusals are
 * the two ways a text message could otherwise open the wrong account:
 *
 * - An account that was never confirmed was created by whoever typed the
 *   number into the registration form - not necessarily by whoever holds the
 *   phone. Letting the phone's holder confirm it with a code would sign them
 *   in to an account whose password and email somebody else chose, and that
 *   somebody could walk in afterwards and read everything they had entered.
 *   So it is confirmed with its password, which only its creator knows.
 *
 * - An existing account's number was copied over from a contact field nobody
 *   ever checked. A mistyped one is a stranger's phone. Its holder confirms it
 *   once, with the password, before it becomes a key.
 */
export function loginStartStep(kind: "phone" | "email", user: FlowUser): LoginStart {
    if (kind === "email") return { next: "password", reason: "password" };
    if (user.phone_verified) return { next: "otp" };
    return { next: "password", reason: isAccountVerified(user) ? "confirm_phone" : "verify_account" };
}

export type PasswordStep =
    | { kind: "session" }
    | { kind: "code"; reason: CodeReason };

/**
 * What a correct password leads to.
 *
 * `codesSwitchedOff` is the server-side switch from shared/loginOtp.ts - the
 * break-glass for a dead mail and SMS provider, and the app stores' review
 * accounts. It never lets an unconfirmed account in: confirming is what makes
 * it an account at all.
 */
export function passwordNextStep(user: FlowUser, codesSwitchedOff: boolean): PasswordStep {
    if (!isAccountVerified(user)) return { kind: "code", reason: "verify_account" };
    if (codesSwitchedOff) return { kind: "session" };
    if (user.login_phone && !user.phone_verified) return { kind: "code", reason: "confirm_phone" };
    if (user.two_factor_enabled) return { kind: "code", reason: "two_factor" };
    return { kind: "session" };
}

/**
 * Whether the old email-and-password route must still ask for an emailed code.
 *
 * That route is the one the phone app's installed builds use, and all they
 * know how to do afterwards is type a code from an email. So it asks only for
 * what that screen can satisfy: confirming a never-confirmed account, and
 * two-step sign-in. It never asks for the one-time SMS confirmation - the next
 * sign-in on the website does that.
 */
export function legacyLoginNeedsEmailCode(user: FlowUser, codesSwitchedOff: boolean): boolean {
    if (!isAccountVerified(user)) return true;
    if (codesSwitchedOff) return false;
    return user.two_factor_enabled;
}

export type CodeChannel = "sms" | "email";

/**
 * The ways a code may reach this account.
 *
 * SMS whenever there is a sign-in number. Email only when the address has been
 * proved - or when nothing has, at registration, where confirming the address
 * instead of the phone is a perfectly good way to finish signing up. An
 * unproved address on an otherwise real account is never sent a code: a
 * mistyped one is a stranger's inbox.
 */
export function codeChannels(user: FlowUser): { sms: boolean; email: boolean } {
    return {
        sms: Boolean(user.login_phone),
        email: user.email_verified || !isAccountVerified(user),
    };
}

/** The channel to try first: the one asked for if it is allowed, else SMS, else email. */
export function pickChannel(channels: { sms: boolean; email: boolean }, asked?: CodeChannel | null): CodeChannel | null {
    if (asked === "email" && channels.email) return "email";
    if (asked === "sms" && channels.sms) return "sms";
    if (channels.sms) return "sms";
    if (channels.email) return "email";
    return null;
}

/**
 * What a typed-back code proves, as the columns to set.
 *
 * It proves the channel it travelled by and nothing else. A code that fell
 * back to email because the SMS gateway was down says nothing about who holds
 * the phone, so the number stays unproved and is asked about again.
 */
export function verifiedBy(user: FlowUser, channel: CodeChannel): { phone_verified?: true; email_verified?: true } {
    if (channel === "sms") return user.login_phone && !user.phone_verified ? { phone_verified: true } : {};
    return user.email_verified ? {} : { email_verified: true };
}

/**
 * The sign-in number after somebody edits the contact phone.
 *
 * The two are separate columns, but until a number has been proved they should
 * agree - an owner correcting a typo in a staff member's phone expects that to
 * be the number the staff member signs in with. Once it has been proved it is
 * the user's own, changed only through Settings with a code to the new number,
 * so an edit to the contact field leaves it alone (`undefined`).
 *
 * `typed` is already normalised: "" when what was typed is not a phone number.
 */
export function loginPhoneAfterEdit(input: { verified: boolean; typed: string }): string | null | undefined {
    if (input.verified) return undefined;
    return input.typed || null;
}

/**
 * Whether the code asked for after a correct password is a condition of
 * getting in, or only something worth asking for.
 *
 * Proving an old account's number is the second kind. The account is real, its
 * password was just typed correctly, and two-step sign-in is off - by the
 * owner's own rule that is enough to be let in. The SMS confirmation is there
 * to unlock signing in by code later; it is not what makes the sign-in safe.
 *
 * It was first built as a condition, and the first day showed why that was
 * wrong: the gateway refused every text, so every existing customer who typed
 * a correct password was sent hunting for a code in their email, and some were
 * turned away altogether. So when that text cannot be sent, or the person
 * says it has not arrived, they are simply signed in and asked again another
 * day.
 *
 * Confirming a brand-new account and two-step sign-in stay conditions: without
 * the code, the first has proved nothing and the second is the whole point.
 */
export function codeIsOptional(reason: CodeReason): boolean {
    return reason === "confirm_phone";
}
