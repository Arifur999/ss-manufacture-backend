import { Router } from "express";
import { Role } from "../../../generated/prisma/enums.js";
import { checkAuth } from "../../middleware/checkAuth.js";
import { checkSubscription } from "../../middleware/checkSubscription.js";
import { requirePermission } from "../../middleware/requirePermission.js";
import { validateRequest } from "../../middleware/validateRequest.js";
import { READS } from "../../shared/permissions.js";
import { ManufactureController } from "./manufacture.controller.js";
import { createManufactureZodSchema, previewManufactureZodSchema } from "./manufacture.validation.js";

const router = Router();

// Building moves stock and sets prices, so it is owner/manager work, like
// Damage. Reading the history is open to the accountant too.
router.get("/", checkAuth(Role.owner, Role.manager, Role.accountant), checkSubscription, requirePermission(...READS.manufacture), ManufactureController.getAllManufactures);
// Static segments before "/:id" so they are not swallowed by it.
// The dashboard: totals over the builds, raw-material stock and what is
// running low. Readable by whoever may read the build history.
router.get("/summary", checkAuth(Role.owner, Role.manager, Role.accountant), checkSubscription, requirePermission("page:manufacture.dashboard"), ManufactureController.getManufactureSummary);
router.post("/preview", checkAuth(Role.owner, Role.manager), checkSubscription, requirePermission("page:manufacture.new"), validateRequest(previewManufactureZodSchema), ManufactureController.previewManufacture);
router.get("/last-recipe/:productId", checkAuth(Role.owner, Role.manager), checkSubscription, requirePermission("page:manufacture.new"), ManufactureController.getLastRecipe);
router.post("/", checkAuth(Role.owner, Role.manager), checkSubscription, requirePermission("page:manufacture.new"), validateRequest(createManufactureZodSchema), ManufactureController.createManufacture);
router.get("/:id", checkAuth(Role.owner, Role.manager, Role.accountant), checkSubscription, requirePermission(...READS.manufacture), ManufactureController.getManufactureById);
router.delete("/:id", checkAuth(Role.owner, Role.manager), checkSubscription, requirePermission("act:manufacture.delete"), ManufactureController.deleteManufacture);

export const ManufactureRoutes = router;
