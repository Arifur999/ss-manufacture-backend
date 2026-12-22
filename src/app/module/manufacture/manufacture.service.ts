import status from "http-status";
import { Prisma } from "../../../generated/prisma/client.js";
import AppError from "../../errorHelpers/AppError.js";
import { IRequestUser } from "../../interfaces/requestUser.interface.js";
import { prisma } from "../../lib/prisma.js";
import { planBatchDraw } from "../../shared/batchDraw.js";
import { escapeLikeTerm, dateRangeWhere, pageSlice, type ListOptions } from "../../shared/listQuery.js";
import { manufactureTotals, profitPctFromPrice } from "../../shared/manufactureCost.js";
import { actualDp, roundTaka } from "../../shared/money.js";
import { adjustInventoryLevel, drawStockFifo, returnStockBatch } from "../inventory/fifo.helpers.js";
import { ICreateManufacturePayload, IPreviewManufacturePayload } from "./manufacture.validation.js";

type Tx = Prisma.TransactionClient;

const entryInclude = {
    materials: { include: { cost_layers: true }, orderBy: { created_at: "asc" } },
    charges: { orderBy: { created_at: "asc" } },
} as const;

const FIFO_ORDER = [{ received_date: "asc" as const }, { created_at: "asc" as const }];

/**
 * The next build number: MFG-0001, MFG-0002...
 *
 * Counted rather than timestamped (Damage uses DMG-<ms>) because a builder
 * reads these off a slip on the workshop floor. The collision loop is the same
 * as Damage's, for two saves landing at once.
 */
const resolveDocNo = async (tx: Tx, ownerId: string, requested?: string) => {
    const typed = (requested || "").trim();
    const count = await tx.manufactureEntry.count({ where: { owner_id: ownerId } });
    for (let attempt = 0; attempt < 20; attempt++) {
        // A typed number gets -1, -2 on a clash; a generated one moves on to
        // the next number, since an undone build leaves a gap in the count.
        const candidate = typed
            ? (attempt === 0 ? typed : `${typed}-${attempt}`)
            : `MFG-${String(count + 1 + attempt).padStart(4, "0")}`;
        const clash = await tx.manufactureEntry.findFirst({
            where: { owner_id: ownerId, doc_no: candidate },
            select: { id: true },
        });
        if (!clash) return candidate;
    }
    throw new AppError(status.CONFLICT, "Could not allocate a build number");
};

type MaterialProduct = {
    id: string;
    name: string;
    product_code: string;
    category: string | null;
    unit: string | null;
    item_type: string;
    cost_price: Prisma.Decimal;
    dp_discount: Prisma.Decimal;
};

/**
 * The raw materials a build names, checked: every one in this workspace, not
 * deleted, and actually a raw material. A finished product used as a part
 * would quietly turn the catalog into a tree, which nothing else here expects.
 */
const loadMaterials = async (db: Tx | typeof prisma, ids: string[], ownerId: string) => {
    const products: MaterialProduct[] = await db.product.findMany({
        where: { id: { in: ids }, owner_id: ownerId, deleted_at: null },
        select: {
            id: true, name: true, product_code: true, category: true, unit: true,
            item_type: true, cost_price: true, dp_discount: true,
        },
    });
    if (products.length !== ids.length) {
        throw new AppError(status.NOT_FOUND, "A raw material was not found - it may have been deleted");
    }
    const notRaw = products.filter((product) => product.item_type !== "raw_material");
    if (notRaw.length) {
        throw new AppError(
            status.BAD_REQUEST,
            `${notRaw.map((product) => product.name).join(", ")} is not a raw material`
        );
    }
    return new Map(products.map((product) => [product.id, product]));
};

/** Stock on hand per product, from the inventory ledger. */
const stockOf = async (db: Tx | typeof prisma, ids: string[], ownerId: string) => {
    const rows = await db.inventory.findMany({
        where: { owner_id: ownerId, product_id: { in: ids } },
        select: { product_id: true, available_qty: true },
    });
    return new Map(rows.map((row) => [row.product_id, row.available_qty]));
};

/**
 * What a material line costs when the batches cannot cover all of it.
 *
 * The drawn part is what it really cost. The rest - only possible when the
 * ledger and the batch table disagree - is valued at the same average, or at
 * the product's list DP when there was nothing to draw at all.
 */
const lineCost = (plan: ReturnType<typeof planBatchDraw>, fallbackUnitCost: number) => {
    const shortfallRate = plan.drawn > 0 ? plan.unitCost : fallbackUnitCost;
    const totalCost = plan.drawnCost + plan.shortfall * shortfallRate;
    const qty = plan.drawn + plan.shortfall;
    return {
        unitCost: qty > 0 ? roundTaka(totalCost / qty) : shortfallRate,
        totalCost: roundTaka(totalCost),
        shortfallRate,
    };
};

/**
 * What these materials would cost right now, without touching anything.
 *
 * The same FIFO walk the save will do, run against the batches as they stand,
 * so the screen shows the figure that will actually be stored rather than the
 * products' list prices.
 */
const previewManufacture = async (payload: IPreviewManufacturePayload, user: IRequestUser) => {
    const ids = payload.materials.map((material) => material.product_id);
    const products = await loadMaterials(prisma, ids, user.ownerId);
    const stock = await stockOf(prisma, ids, user.ownerId);
    const batches = await prisma.inventoryBatch.findMany({
        where: { owner_id: user.ownerId, product_id: { in: ids }, remaining_qty: { gt: 0 } },
        orderBy: FIFO_ORDER,
        select: { id: true, product_id: true, remaining_qty: true, dp_price: true },
    });

    return payload.materials.map((material) => {
        const product = products.get(material.product_id) as MaterialProduct;
        const plan = planBatchDraw(
            batches.filter((batch) => batch.product_id === material.product_id),
            material.qty
        );
        const cost = lineCost(plan, actualDp(product.cost_price, product.dp_discount));
        const available = stock.get(material.product_id) ?? 0;
        return {
            product_id: product.id,
            product_code: product.product_code,
            product_name: product.name,
            category: product.category ?? "",
            unit: product.unit ?? "",
            qty: material.qty,
            available_qty: available,
            shortfall: Math.max(0, material.qty - available),
            unit_cost: cost.unitCost,
            total_cost: cost.totalCost,
        };
    });
};

/**
 * Build a product: use up the raw materials, add the finished goods.
 *
 * One transaction, so a build either happens completely or not at all:
 *
 *   1. Every material must be in stock. Unlike a sale - which may go below
 *      zero and settle its cost later - a build cannot use wood the shop does
 *      not have, so a short material refuses the whole build.
 *   2. Each material comes off its oldest batches first; which batches, and
 *      how many, is recorded so a delete can put it back exactly.
 *   3. The cost is what those batches actually cost plus the charges, spread
 *      over the units made. The owner's markup gives the selling price.
 *   4. The finished goods go in as one batch at that cost. FIFO charges every
 *      later sale of them against it, so the profit on a sold khat is right
 *      without the sales code knowing manufacture exists.
 */
const createManufacture = async (payload: ICreateManufacturePayload, user: IRequestUser) => {
    const finished = await prisma.product.findFirst({
        where: { id: payload.product_id, owner_id: user.ownerId, deleted_at: null },
        select: { id: true, name: true, product_code: true, item_type: true },
    });
    if (!finished) throw new AppError(status.NOT_FOUND, "Product not found");
    if (finished.item_type === "raw_material") {
        throw new AppError(status.BAD_REQUEST, "Choose a finished product to make, not a raw material");
    }

    const ids = payload.materials.map((material) => material.product_id);
    const products = await loadMaterials(prisma, ids, user.ownerId);
    const date = new Date(payload.date);
    if (Number.isNaN(date.getTime())) throw new AppError(status.BAD_REQUEST, "Invalid date");

    return prisma.$transaction(async (tx) => {
        // Checked inside the transaction, against the same rows it is about to
        // change, so two builds saved together cannot both spend the last plank.
        const stock = await stockOf(tx, ids, user.ownerId);
        const short = payload.materials
            .map((material) => ({
                name: products.get(material.product_id)?.name ?? "",
                unit: products.get(material.product_id)?.unit ?? "",
                needed: material.qty,
                available: stock.get(material.product_id) ?? 0,
            }))
            .filter((line) => line.available < line.needed);
        if (short.length) {
            throw new AppError(
                status.CONFLICT,
                `Not enough stock: ${short
                    .map((line) => `${line.name} needs ${line.needed}${line.unit ? ` ${line.unit}` : ""}, has ${line.available}`)
                    .join("; ")}`
            );
        }

        const docNo = await resolveDocNo(tx, user.ownerId, payload.doc_no);
        const entry = await tx.manufactureEntry.create({
            data: {
                owner_id: user.ownerId,
                doc_no: docNo,
                date,
                product_id: finished.id,
                product_code: finished.product_code,
                product_name: finished.name,
                output_qty: payload.output_qty,
                update_product_price: payload.update_product_price ?? true,
                notes: payload.notes ?? "",
                created_by: user.userId,
            },
        });

        const costed: { qty: number; totalCost: number }[] = [];

        for (const material of payload.materials) {
            const product = products.get(material.product_id) as MaterialProduct;
            const draw = await drawStockFifo(tx, { productId: product.id, qty: material.qty }, user);
            const cost = lineCost(draw, actualDp(product.cost_price, product.dp_discount));

            const line = await tx.manufactureMaterial.create({
                data: {
                    owner_id: user.ownerId,
                    entry_id: entry.id,
                    product_id: product.id,
                    product_code: product.product_code,
                    product_name: product.name,
                    category: product.category ?? "",
                    unit: product.unit ?? "",
                    qty: material.qty,
                    unit_cost: cost.unitCost,
                    total_cost: cost.totalCost,
                },
            });
            costed.push({ qty: material.qty, totalCost: cost.totalCost });

            for (const take of draw.takes) {
                await tx.manufactureCostLayer.create({
                    data: {
                        owner_id: user.ownerId,
                        material_id: line.id,
                        inventory_batch_id: take.batchId,
                        qty: take.qty,
                        dp_price: take.dpPrice,
                        cost_amount: take.qty * take.dpPrice,
                    },
                });
            }
            // Only when the ledger said "in stock" but the batches ran dry - kept
            // as a layer with no batch, as Damage does, so the layers still add
            // up to the line's quantity.
            if (draw.shortfall > 0) {
                await tx.manufactureCostLayer.create({
                    data: {
                        owner_id: user.ownerId,
                        material_id: line.id,
                        inventory_batch_id: null,
                        qty: draw.shortfall,
                        dp_price: cost.shortfallRate,
                        cost_amount: roundTaka(draw.shortfall * cost.shortfallRate),
                    },
                });
            }

            await adjustInventoryLevel(
                tx,
                {
                    productId: product.id,
                    productName: product.name,
                    qtyChange: -material.qty,
                    changeType: "adjustment",
                    referenceId: entry.id,
                    referenceType: "manufacture_out",
                    notes: `Used to make ${finished.name} - ${docNo}`,
                },
                user
            );
        }

        const charges = (payload.charges ?? []).filter((charge) => roundTaka(charge.amount) > 0);
        for (const charge of charges) {
            await tx.manufactureCharge.create({
                data: {
                    owner_id: user.ownerId,
                    entry_id: entry.id,
                    label: charge.label.trim(),
                    amount: roundTaka(charge.amount),
                },
            });
        }

        const totals = manufactureTotals({
            materials: costed,
            charges,
            outputQty: payload.output_qty,
            profitPct: payload.profit_pct ?? 0,
        });
        // A typed price wins, and the % is worked out from it.
        const typedPrice = roundTaka(payload.selling_price);
        const sellingPrice = typedPrice > 0 ? typedPrice : totals.sellingPrice;
        const profitPct = typedPrice > 0 ? profitPctFromPrice(totals.unitCost, typedPrice) : totals.profitPct;

        const batch = await returnStockBatch(
            tx,
            {
                productId: finished.id,
                qty: payload.output_qty,
                dpPrice: totals.unitCost,
                mrpPrice: sellingPrice,
                receivedDate: date,
                sourceType: "manufacture",
            },
            user
        );

        await adjustInventoryLevel(
            tx,
            {
                productId: finished.id,
                productName: finished.name,
                qtyChange: payload.output_qty,
                changeType: "adjustment",
                referenceId: entry.id,
                referenceType: "manufacture_in",
                notes: `Made - ${docNo}`,
            },
            user
        );

        // The product's own DP/MRP follow the latest build, so the Product List
        // and the sale screen show what it now costs and sells for. The DP
        // discount is cleared because this cost is already the real one.
        if (payload.update_product_price ?? true) {
            await tx.product.update({
                where: { id: finished.id },
                data: { cost_price: totals.unitCost, dp_discount: 0, selling_price: sellingPrice },
            });
        }

        return tx.manufactureEntry.update({
            where: { id: entry.id },
            data: {
                material_cost: totals.materialCost,
                extra_cost: totals.extraCost,
                total_cost: totals.totalCost,
                unit_cost: totals.unitCost,
                profit_pct: profitPct,
                selling_price: sellingPrice,
                inventory_batch_id: batch?.id ?? null,
            },
            include: entryInclude,
        });
    });
};

const searchWhere = (options: ListOptions): Prisma.ManufactureEntryWhereInput =>
    options.search
        ? {
            OR: [
                { doc_no: { contains: escapeLikeTerm(options.search), mode: "insensitive" } },
                { product_name: { contains: escapeLikeTerm(options.search), mode: "insensitive" } },
                { product_code: { contains: escapeLikeTerm(options.search), mode: "insensitive" } },
            ],
        }
        : {};

const getAllManufactures = async (user: IRequestUser, options: ListOptions = {}) => {
    const where: Prisma.ManufactureEntryWhereInput = {
        owner_id: user.ownerId,
        ...dateRangeWhere(options),
        ...searchWhere(options),
    };
    const slice = pageSlice(options);
    const orderBy = [{ date: "desc" as const }, { created_at: "desc" as const }];

    const [rows, total] = await Promise.all([
        prisma.manufactureEntry.findMany({
            where,
            include: entryInclude,
            orderBy,
            ...(slice ? { skip: slice.skip, take: slice.take } : {}),
        }),
        prisma.manufactureEntry.count({ where }),
    ]);
    return { rows, total };
};

const getManufactureById = async (id: string, user: IRequestUser) => {
    const entry = await prisma.manufactureEntry.findFirst({
        where: { id, owner_id: user.ownerId },
        include: { ...entryInclude, inventory_batch: { select: { received_qty: true, remaining_qty: true } } },
    });
    if (!entry) throw new AppError(status.NOT_FOUND, "Build not found");
    return entry;
};

/**
 * What went into this product last time, to start the next build from.
 *
 * A saved recipe without a recipe table: the owner who made a khat last week
 * from 20 cft of wood and 200 nails will usually make the next one the same
 * way. Materials deleted since are left out rather than offered.
 */
const getLastRecipe = async (productId: string, user: IRequestUser) => {
    const last = await prisma.manufactureEntry.findFirst({
        where: { owner_id: user.ownerId, product_id: productId },
        orderBy: [{ date: "desc" }, { created_at: "desc" }],
        include: {
            materials: { include: { product: { select: { deleted_at: true } } }, orderBy: { created_at: "asc" } },
            charges: { orderBy: { created_at: "asc" } },
        },
    });
    if (!last) return null;

    return {
        doc_no: last.doc_no,
        date: last.date,
        output_qty: last.output_qty,
        profit_pct: Number(last.profit_pct),
        materials: last.materials
            .filter((material) => !material.product.deleted_at)
            .map((material) => ({ product_id: material.product_id, qty: material.qty })),
        charges: last.charges.map((charge) => ({ label: charge.label, amount: Number(charge.amount) })),
    };
};

/**
 * Undo a build: the materials go back, the finished goods come out.
 *
 * Refused once any of the goods it made have been sold or used - those units
 * are gone, and taking back stock that is not there would leave the product
 * negative with sales costed against a batch that no longer exists. The
 * materials return to the very batches they came off (the cost layers), so
 * FIFO order is exactly as it was before the build.
 *
 * The product's DP/MRP are left as they are: they may since have been edited
 * by hand or set by a later build, and guessing which is worse than leaving it.
 */
const deleteManufacture = async (id: string, user: IRequestUser) => {
    const entry = await prisma.manufactureEntry.findFirst({
        where: { id, owner_id: user.ownerId },
        include: { ...entryInclude, inventory_batch: true },
    });
    if (!entry) throw new AppError(status.NOT_FOUND, "Build not found");

    const batch = entry.inventory_batch;
    if (batch && batch.remaining_qty < batch.received_qty) {
        const used = batch.received_qty - batch.remaining_qty;
        throw new AppError(
            status.CONFLICT,
            `${used} of the ${batch.received_qty} made by ${entry.doc_no} have already been sold or used, so this build can no longer be undone`
        );
    }

    return prisma.$transaction(async (tx) => {
        for (const material of entry.materials) {
            for (const layer of material.cost_layers) {
                if (!layer.inventory_batch_id || layer.qty <= 0) continue;
                await tx.inventoryBatch.updateMany({
                    where: { id: layer.inventory_batch_id, owner_id: user.ownerId },
                    data: { remaining_qty: { increment: layer.qty } },
                });
            }
            await adjustInventoryLevel(
                tx,
                {
                    productId: material.product_id,
                    productName: material.product_name,
                    qtyChange: material.qty,
                    changeType: "adjustment",
                    referenceId: id,
                    referenceType: "manufacture_delete",
                    notes: `Build ${entry.doc_no} undone`,
                },
                user
            );
        }

        if (batch) {
            await tx.inventoryBatch.delete({ where: { id: batch.id } });
        }
        await adjustInventoryLevel(
            tx,
            {
                productId: entry.product_id,
                productName: entry.product_name,
                qtyChange: -(batch ? batch.remaining_qty : entry.output_qty),
                changeType: "adjustment",
                referenceId: id,
                referenceType: "manufacture_delete",
                notes: `Build ${entry.doc_no} undone`,
            },
            user
        );

        // Materials, their layers and the charges cascade.
        await tx.manufactureEntry.delete({ where: { id } });
        return { id };
    });
};

export const ManufactureService = {
    previewManufacture,
    createManufacture,
    getAllManufactures,
    getManufactureById,
    getLastRecipe,
    deleteManufacture,
};
