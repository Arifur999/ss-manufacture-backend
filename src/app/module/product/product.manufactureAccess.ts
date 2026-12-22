import { NextFunction, Request, Response } from "express";
import status from "http-status";
import AppError from "../../errorHelpers/AppError.js";
import { prisma } from "../../lib/prisma.js";
import { decideManufactureProductAccess, type ProductAction } from "../../shared/manufactureProductAccess.js";

/**
 * Keeps the Manufacture permissions to the products Manufacture works with.
 *
 * The product routes also let in a team member who holds only a Manufacture
 * permission, so the Raw Materials page and New Build's "+ product" work for
 * them. Without this they could edit, re-price or delete every finished
 * product in the shop. The rule itself is in shared/manufactureProductAccess.ts
 * (tested there); this only fetches the product it is about.
 */
export const limitManufactureProductAccess = (action: ProductAction) =>
    async (req: Request, _res: Response, next: NextFunction) => {
        try {
            const user = req.user;
            if (!user) return next(new AppError(status.UNAUTHORIZED, "Unauthorized access! No user on the request."));

            let targetItemType: string | null = null;
            if (action !== "create") {
                const target = await prisma.product.findFirst({
                    where: { id: String(req.params.id), owner_id: user.ownerId },
                    select: { item_type: true },
                });
                // A missing product is the service's 404 to give, not ours.
                if (!target) return next();
                targetItemType = target.item_type;
            }

            const refusal = decideManufactureProductAccess({
                role: user.role,
                permissions: user.permissions ?? [],
                action,
                targetItemType,
                body: req.body ?? {},
            });
            return refusal ? next(new AppError(status.FORBIDDEN, refusal)) : next();
        } catch (error) {
            return next(error);
        }
    };
