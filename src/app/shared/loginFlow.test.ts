import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    codeChannels,
    codeIsOptional,
    isAccountVerified,
    legacyLoginNeedsEmailCode,
    loginPhoneAfterEdit,
    loginStartStep,
    passwordNextStep,
    pickChannel,
    verifiedBy,
    type FlowUser,
} from "./loginFlow.js";

// Registered on the new form and confirmed by SMS.
const phoneUser: FlowUser = { login_phone: "01712345678", phone_verified: true, email_verified: false, two_factor_enabled: false };
// Registered before phones: email confirmed, number copied over and never proved.
const oldUser: FlowUser = { login_phone: "01712345678", phone_verified: false, email_verified: true, two_factor_enabled: false };
// Registered and never confirmed anything.
const unconfirmed: FlowUser = { login_phone: "01712345678", phone_verified: false, email_verified: false, two_factor_enabled: false };
// An account with no sign-in number at all.
const emailOnly: FlowUser = { login_phone: null, phone_verified: false, email_verified: true, two_factor_enabled: false };

describe("isAccountVerified", () => {
    it("is true once either the phone or the email is proved", () => {
        assert.equal(isAccountVerified(phoneUser), true);
        assert.equal(isAccountVerified(oldUser), true);
        assert.equal(isAccountVerified(unconfirmed), false);
    });
});

describe("loginStartStep", () => {
    it("sends a code to a number that has been proved", () => {
        assert.deepEqual(loginStartStep("phone", phoneUser), { next: "otp" });
    });

    /**
     * The takeover this prevents: somebody registers with a number that is not
     * theirs and never confirms. If the phone's real holder could confirm that
     * account with a code, they would be signed in to an account whose
     * password the first person chose - and that person could sign in behind
     * them and read their business.
     */
    it("never lets a code alone confirm an account nobody has confirmed", () => {
        assert.deepEqual(loginStartStep("phone", unconfirmed), { next: "password", reason: "verify_account" });
    });

    /**
     * Existing accounts got their number from a contact field. A mistyped one
     * is a stranger's phone, and that stranger must not be texted a key.
     */
    it("asks an existing account for its password before trusting its number", () => {
        assert.deepEqual(loginStartStep("phone", oldUser), { next: "password", reason: "confirm_phone" });
    });

    it("asks for the password when an email address was typed", () => {
        assert.deepEqual(loginStartStep("email", phoneUser), { next: "password", reason: "password" });
    });
});

describe("passwordNextStep", () => {
    it("signs straight in when nothing more is needed", () => {
        assert.deepEqual(passwordNextStep(phoneUser, false), { kind: "session" });
        assert.deepEqual(passwordNextStep(emailOnly, false), { kind: "session" });
    });

    it("asks for a code when two-step sign-in is on", () => {
        assert.deepEqual(passwordNextStep({ ...phoneUser, two_factor_enabled: true }, false), { kind: "code", reason: "two_factor" });
        assert.deepEqual(passwordNextStep({ ...emailOnly, two_factor_enabled: true }, false), { kind: "code", reason: "two_factor" });
    });

    it("asks an existing account to prove its number once", () => {
        assert.deepEqual(passwordNextStep(oldUser, false), { kind: "code", reason: "confirm_phone" });
    });

    it("finishes registration for an account nobody has confirmed", () => {
        assert.deepEqual(passwordNextStep(unconfirmed, false), { kind: "code", reason: "verify_account" });
    });

    it("lets the server-side switch skip the code for a real account", () => {
        assert.deepEqual(passwordNextStep({ ...phoneUser, two_factor_enabled: true }, true), { kind: "session" });
        assert.deepEqual(passwordNextStep(oldUser, true), { kind: "session" });
    });

    it("never lets that switch open an unconfirmed account", () => {
        assert.deepEqual(passwordNextStep(unconfirmed, true), { kind: "code", reason: "verify_account" });
    });
});

describe("legacyLoginNeedsEmailCode", () => {
    it("signs a confirmed account straight in when two-step is off", () => {
        assert.equal(legacyLoginNeedsEmailCode(oldUser, false), false);
        assert.equal(legacyLoginNeedsEmailCode(phoneUser, false), false);
    });

    it("asks for the emailed code when two-step is on", () => {
        assert.equal(legacyLoginNeedsEmailCode({ ...oldUser, two_factor_enabled: true }, false), true);
    });

    it("always confirms an account nobody has confirmed", () => {
        assert.equal(legacyLoginNeedsEmailCode(unconfirmed, false), true);
        assert.equal(legacyLoginNeedsEmailCode(unconfirmed, true), true);
    });

    it("honours the server-side switch", () => {
        assert.equal(legacyLoginNeedsEmailCode({ ...oldUser, two_factor_enabled: true }, true), false);
    });
});

describe("codeChannels", () => {
    it("offers SMS whenever there is a sign-in number", () => {
        assert.equal(codeChannels(phoneUser).sms, true);
        assert.equal(codeChannels(emailOnly).sms, false);
    });

    it("offers email to a proved address", () => {
        assert.equal(codeChannels(oldUser).email, true);
    });

    /**
     * New accounts type an email address nobody checks. A mistyped one is a
     * stranger's inbox, and a code sent there would let that stranger in.
     */
    it("never emails a code to an unproved address on a real account", () => {
        assert.equal(codeChannels(phoneUser).email, false);
    });

    it("offers email at registration, where confirming it is as good as the phone", () => {
        assert.equal(codeChannels(unconfirmed).email, true);
    });
});

describe("pickChannel", () => {
    it("prefers SMS", () => {
        assert.equal(pickChannel({ sms: true, email: true }), "sms");
    });

    it("uses email when asked and allowed", () => {
        assert.equal(pickChannel({ sms: true, email: true }, "email"), "email");
    });

    it("ignores a request for a channel that is not allowed", () => {
        assert.equal(pickChannel({ sms: true, email: false }, "email"), "sms");
        assert.equal(pickChannel({ sms: false, email: true }, "sms"), "email");
    });

    it("has nothing to offer an account with neither", () => {
        assert.equal(pickChannel({ sms: false, email: false }), null);
    });
});

describe("verifiedBy", () => {
    it("proves the phone when the code came by SMS", () => {
        assert.deepEqual(verifiedBy(oldUser, "sms"), { phone_verified: true });
        assert.deepEqual(verifiedBy(unconfirmed, "sms"), { phone_verified: true });
    });

    /**
     * When the gateway is down the code goes by email instead. Typing it back
     * proves the inbox. It says nothing about who holds the phone.
     */
    it("does not prove the phone when the code came by email", () => {
        assert.deepEqual(verifiedBy(unconfirmed, "email"), { email_verified: true });
        assert.deepEqual(verifiedBy(oldUser, "email"), {});
    });

    it("changes nothing that is already proved", () => {
        assert.deepEqual(verifiedBy(phoneUser, "sms"), {});
    });

    it("cannot prove a phone the account does not have", () => {
        assert.deepEqual(verifiedBy(emailOnly, "sms"), {});
    });
});

describe("loginPhoneAfterEdit", () => {
    it("follows the contact phone while the number is unproved", () => {
        assert.equal(loginPhoneAfterEdit({ verified: false, typed: "01712345678" }), "01712345678");
    });

    it("clears it when the contact phone stops being a phone number", () => {
        assert.equal(loginPhoneAfterEdit({ verified: false, typed: "" }), null);
    });

    it("leaves a proved number alone", () => {
        assert.equal(loginPhoneAfterEdit({ verified: true, typed: "01999999999" }), undefined);
    });
});

describe("codeIsOptional", () => {
    /**
     * A correct password on a real account with two-step off is a sign-in. The
     * one-time SMS confirmation must never be what keeps a customer out - on
     * its first day the gateway refused every text and it did exactly that.
     */
    it("never makes proving an old account's number a condition of getting in", () => {
        assert.equal(codeIsOptional("confirm_phone"), true);
    });

    it("keeps the code a condition for a new account and for two-step sign-in", () => {
        assert.equal(codeIsOptional("verify_account"), false);
        assert.equal(codeIsOptional("two_factor"), false);
    });
});
