import { Router } from "express";
import { Role } from "../../../generated/prisma/enums.js";
import { checkAuth } from "../../middleware/checkAuth.js";
import { checkSubscription } from "../../middleware/checkSubscription.js";
import { publicCatalogLimiter } from "../../middleware/rateLimit.js";
import { requirePermission } from "../../middleware/requirePermission.js";
import { CatalogController } from "./catalog.controller.js";

const router = Router();

// The link itself. Anyone who may open Inventory can see and copy it to send
// to a customer; turning it on, replacing it or turning it off is owner or
// manager work.
router.get("/share", checkAuth(), checkSubscription, requirePermission("page:inventory.stock"), CatalogController.getShareLink);
router.post("/share", checkAuth(Role.owner, Role.manager), checkSubscription, requirePermission("page:inventory.stock"), CatalogController.createShareLink);
router.delete("/share", checkAuth(Role.owner, Role.manager), checkSubscription, requirePermission("page:inventory.stock"), CatalogController.stopShareLink);

// What the customer opens: no sign-in, only this shop's products at their
// selling price (shared/publicCatalog.ts decides the fields).
router.get("/public/:token", publicCatalogLimiter, CatalogController.getPublicCatalog);

export const CatalogRoutes = router;
