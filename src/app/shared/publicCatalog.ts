/**
 * The shop's public product link: what a customer who opens it is shown.
 *
 * The link needs no sign-in, so this is the whole of what leaves the server
 * through it: the shop's name and contact line, and for each product for sale
 * its name, code, category, size, picture, selling price and whether it is in
 * stock. Never the cost price, DP, discounts, stock counts, suppliers or
 * anything else - those fields are dropped here, not merely left unshown.
 *
 * Pure, so the tests run in CI without a database or .env.
 */

/** 18 random bytes, written base64url: 24 characters, 144 bits - not guessable. */
export const CATALOG_TOKEN_BYTES = 18;
const TOKEN = /^[A-Za-z0-9_-]{24}$/;

/** Whether a value could be a link token at all, checked before any query. */
export const isCatalogToken = (value: unknown): value is string =>
    typeof value === "string" && TOKEN.test(value);

export type PublicCatalogItem = {
    id: string;
    product_code: string;
    name: string;
    category: string;
    size: string;
    image_url: string;
    /** The selling price (MRP): the price on the printed tag and the one a sale starts from. */
    price: number;
    in_stock: boolean;
    created_at: string;
};

type ProductRow = {
    id: string;
    product_code?: string | null;
    name?: string | null;
    category?: string | null;
    size?: string | null;
    image_url?: string | null;
    selling_price?: unknown;
    item_type?: string | null;
    is_active?: boolean | null;
    deleted_at?: Date | string | null;
    created_at?: Date | string | null;
};

/**
 * The products a customer may see, in the shape they see them.
 *
 * Finished products only (raw materials are not for sale), active and not in
 * the recycle bin. The query already asks for exactly these; the check is
 * repeated here because this is the boundary a mistake must not cross.
 */
export function publicCatalogItems(products: ProductRow[], stock: Map<string, number>): PublicCatalogItem[] {
    return products
        .filter((product) => product.item_type !== "raw_material" && product.is_active !== false && !product.deleted_at)
        .map((product) => ({
            id: product.id,
            product_code: String(product.product_code ?? ""),
            name: String(product.name ?? ""),
            category: String(product.category ?? "").trim(),
            size: String(product.size ?? "").trim(),
            image_url: String(product.image_url ?? "").trim(),
            price: Math.max(0, Number(product.selling_price) || 0),
            in_stock: (stock.get(product.id) ?? 0) > 0,
            created_at: product.created_at instanceof Date ? product.created_at.toISOString() : String(product.created_at ?? ""),
        }));
}

export type PublicShop = { name_en: string; name_bn: string; phone: string; address: string; logo_url: string };

/** The shop's name and how to reach it - the same details its printed tags carry. */
export function publicShop(settings: Partial<Record<keyof PublicShop, string | null>>): PublicShop {
    return {
        name_en: String(settings.name_en ?? ""),
        name_bn: String(settings.name_bn ?? ""),
        phone: String(settings.phone ?? ""),
        address: String(settings.address ?? ""),
        logo_url: String(settings.logo_url ?? ""),
    };
}
