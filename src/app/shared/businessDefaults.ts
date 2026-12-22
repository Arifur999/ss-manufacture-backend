/**
 * The Business Info a new workspace starts with.
 *
 * Registration asks for the business name, a phone number, an email address
 * and the shop's address. Business Info - the page whose contents print on
 * every invoice and receipt - asks for the same four, and used to start empty:
 * an owner who had just typed them was asked to type them again, and until
 * they did, their first invoice went out headed "My Furniture".
 *
 * So registration writes them here once. They are only a starting point; the
 * owner edits Business Info whenever they like and this is never consulted
 * again.
 *
 * Pure, so it can be tested without a database: the service that calls it
 * reaches Prisma, which reaches the env, which CI does not have.
 */
export type RegistrationBusinessInput = {
    businessName: string;
    phone: string;
    email: string;
    address?: string | null;
};

export function businessSettingsFromRegistration(input: RegistrationBusinessInput) {
    // One name in both columns, as the Business Info form itself saves it:
    // the form has a single name box and writes it to name_bn and name_en.
    const name = String(input.businessName ?? "").trim();
    return {
        name_bn: name,
        name_en: name,
        phone: String(input.phone ?? "").trim(),
        email: String(input.email ?? "").trim(),
        address: String(input.address ?? "").trim(),
    };
}
