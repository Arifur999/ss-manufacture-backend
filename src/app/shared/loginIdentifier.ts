import { normalizeBdPhone } from "./bdPhone.js";

// ---------------------------------------------------------------------------
// What somebody typed into "phone number or email" on the sign-in page.
//
// One box takes either, because the people using it have both: every account
// has an email address, most have a sign-in number, and which one a person
// remembers is theirs to decide. This says which it was, in the form the
// database stores it, or null when it is neither.
// ---------------------------------------------------------------------------

export type LoginIdentifier =
    | { kind: "phone"; phone: string }
    | { kind: "email"; email: string };

// Deliberately loose: the address is only used to look an account up, and an
// address that is not in the table simply finds nothing. Zod's stricter check
// guards the routes that create or change one.
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseLoginIdentifier(raw: unknown): LoginIdentifier | null {
    if (typeof raw !== "string") return null;
    const value = raw.trim();
    if (!value) return null;

    // Checked first: "@" cannot appear in a phone number, so an address is
    // never mistaken for one, whatever digits it contains.
    if (value.includes("@")) {
        return EMAIL_SHAPE.test(value) ? { kind: "email", email: value.toLowerCase() } : null;
    }

    const phone = normalizeBdPhone(value);
    return phone ? { kind: "phone", phone } : null;
}

/**
 * A phone number with its middle hidden: 017*****678.
 *
 * Shown back to somebody who has typed a password but not yet a code, so it
 * must say enough for the owner to recognise their own number and not enough
 * for anyone else to learn it.
 */
export function maskPhone(phone: string | null | undefined): string {
    const digits = String(phone || "");
    if (digits.length < 7) return digits ? "*".repeat(digits.length) : "";
    return `${digits.slice(0, 3)}${"*".repeat(digits.length - 6)}${digits.slice(-3)}`;
}

/** An email address with most of its name hidden: ka***@gmail.com. */
export function maskEmail(email: string | null | undefined): string {
    const value = String(email || "");
    const at = value.lastIndexOf("@");
    if (at <= 0) return value ? "***" : "";
    const name = value.slice(0, at);
    const shown = name.length <= 2 ? name.slice(0, 1) : name.slice(0, 2);
    return `${shown}***${value.slice(at)}`;
}
