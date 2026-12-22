// What a team member let into the product routes only by a Manufacture
// permission may do there.
//
// The product create/edit/delete routes accept the Manufacture permissions as
// well as the Product List ones, because the Raw Materials page and New
// Build's "+ product" go through them. That must not turn "may build khats"
// into "may re-price or delete any product in the shop", so:
//
//   - Raw materials: a Manufacture permission is enough to add, edit and
//     delete them (page:manufacture.materials; delete also takes
//     act:manufacture.delete).
//   - Finished products: only New Build's "+" - adding one with no opening
//     stock, since its stock and cost come from builds. Editing, deleting or
//     stocking a finished product still needs the Product List permissions.
//   - Nobody without Product List may change what kind of item a product is.
//
// Owners, super admins and members with no stored permissions ("everything my
// role allows") are not limited here. Pure, so it is tested without a database.

export type ProductAction = "create" | "update" | "delete" | "usage";

type AccessInput = {
    role: string;
    permissions: string[];
    action: ProductAction;
    /** The product being changed; null on create. */
    targetItemType: string | null;
    body: { item_type?: unknown; opening_qty?: unknown };
};

const RAW = "raw_material";

const FINISHED_NEEDS_PRODUCT_LIST =
    "Your Manufacture permission covers raw materials only. Ask the owner to enable Product List to change finished products.";

/** Null when the action is allowed, otherwise the reason it is refused. */
export const decideManufactureProductAccess = (input: AccessInput): string | null => {
    const { role, permissions, action, targetItemType, body } = input;
    if (role === "owner" || role === "super_admin") return null;
    if (permissions.length === 0) return null;

    const has = (permission: string) => permissions.includes(permission);

    if (action === "create") {
        if (has("page:products.list")) return null;
        if (body.item_type === RAW) {
            return has("page:manufacture.materials")
                ? null
                : "Ask the owner to enable Raw Materials to add raw materials.";
        }
        if (!has("page:manufacture.new")) return FINISHED_NEEDS_PRODUCT_LIST;
        const openingQty = Number(body.opening_qty ?? 0) || 0;
        return openingQty === 0
            ? null
            : "A finished product added from New Build starts with no stock - its stock comes from builds.";
    }

    if (action === "update") {
        if (has("page:products.list")) return null;
        if (targetItemType !== RAW) return FINISHED_NEEDS_PRODUCT_LIST;
        if (body.item_type !== undefined && body.item_type !== RAW) {
            return "Ask the owner to enable Product List to turn a raw material into a finished product.";
        }
        return null;
    }

    // delete and usage (the "is it used anywhere?" check before a delete)
    if (has("act:products.delete")) return null;
    return targetItemType === RAW ? null : FINISHED_NEEDS_PRODUCT_LIST;
};
