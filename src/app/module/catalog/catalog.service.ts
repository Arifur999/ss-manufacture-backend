import { randomBytes } from "node:crypto";
import status from "http-status";
import AppError from "../../errorHelpers/AppError.js";
import { IRequestUser } from "../../interfaces/requestUser.interface.js";
import { prisma } from "../../lib/prisma.js";
import { CATALOG_TOKEN_BYTES, isCatalogToken, publicCatalogItems, publicShop } from "../../shared/publicCatalog.js";
import { hasActiveOwnerAccess } from "../../utils/subscription.js";

// The shop's public product link (/shop/<token>): customers see the products
// and selling prices, nothing else, with no sign-in. Staff manage the link;
// the public endpoint only ever answers "this shop's products".

const newToken = () => randomBytes(CATALOG_TOKEN_BYTES).toString("base64url");

/** One answer for every reason a link does not work, so a guess learns nothing. */
const notActive = () =>
    new AppError(status.NOT_FOUND, "This product link is not active. Please ask the shop for a new link.");

const getShareLink = async (user: IRequestUser) => {
    const settings = await prisma.businessSettings.findUnique({
        where: { owner_id: user.ownerId },
        select: { catalog_token: true },
    });
    return { token: settings?.catalog_token ?? null };
};

/** Turn the link on, or replace it: the old link stops working at once. */
const createShareLink = async (user: IRequestUser) => {
    const token = newToken();
    await prisma.businessSettings.upsert({
        where: { owner_id: user.ownerId },
        update: { catalog_token: token },
        create: { owner_id: user.ownerId, catalog_token: token },
    });
    return { token };
};

const stopShareLink = async (user: IRequestUser) => {
    await prisma.businessSettings.updateMany({
        where: { owner_id: user.ownerId },
        data: { catalog_token: null },
    });
    return { token: null };
};

/**
 * What a customer sees. Refused - the same way as an unknown link - when the
 * link was turned off or replaced, or the shop's subscription has ended.
 */
const getPublicCatalog = async (token: unknown) => {
    if (!isCatalogToken(token)) throw notActive();

    const settings = await prisma.businessSettings.findUnique({
        where: { catalog_token: token },
        select: { owner_id: true, name_en: true, name_bn: true, phone: true, address: true, logo_url: true },
    });
    if (!settings || !(await hasActiveOwnerAccess(settings.owner_id))) throw notActive();

    const ownerId = settings.owner_id;
    const [products, stock] = await Promise.all([
        prisma.product.findMany({
            where: { owner_id: ownerId, item_type: "product", is_active: true, deleted_at: null },
            select: {
                id: true, product_code: true, name: true, category: true, size: true, image_url: true,
                selling_price: true, item_type: true, is_active: true, deleted_at: true, created_at: true,
            },
            orderBy: { created_at: "desc" },
        }),
        prisma.inventory.findMany({
            where: { owner_id: ownerId },
            select: { product_id: true, available_qty: true },
        }),
    ]);

    return {
        shop: publicShop(settings),
        items: publicCatalogItems(products, new Map(stock.map((row) => [row.product_id, row.available_qty]))),
    };
};

export const CatalogService = { getShareLink, createShareLink, stopShareLink, getPublicCatalog };
