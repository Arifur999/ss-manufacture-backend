import status from "http-status";
import { Prisma } from "../../../generated/prisma/client.js";
import AppError from "../../errorHelpers/AppError.js";
import { IRequestUser } from "../../interfaces/requestUser.interface.js";
import { prisma } from "../../lib/prisma.js";
import { planBatchDraw } from "../../shared/batchDraw.js";
import { escapeLikeTerm, dateRangeWhere, pageSlice, type ListOptions } from "../../shared/listQuery.js";
import { manufactureTotals, profitPctFromPrice } from "../../shared/manufactureCost.js";
import {
    addDays,
    dhakaToday,
    fillMonths,
    lastMonths,
    LOW_COVER_DAYS,
    monthAfter,
    parseDayRange,
    runningLow,
    USAGE_WINDOW_DAYS,
    type DayRange,
    type MaterialStock,
} from "../../shared/manufactureDashboard.js";
import { actualDp, roundTaka } from "../../shared/money.js";
import { adjustInventoryLevel, drawStockFifo, returnStockBatch } from "../inventory/fifo.helpers.js";
import { ICreateManufacturePayload, IPreviewManufacturePayload } from "./manufacture.validation.js";

type Tx = Prisma.TransactionClient;

const entryInclude = {
    materials: { include: { cost_layers: true }, orderBy: { created_at: "asc" } },
    charges: { orderBy: { created_at: "asc" } },
} as const;

const FIFO_ORDER = [{ received_date: "asc" as const }, { created_at: "asc" as const }];

// A build and an undo each read stock, then change it. Postgres's default
// isolation does not stop two of them reading the same "20 cft left" and both
// spending it, so every build and undo in a workspace takes this lock first
// and they run one after another. Builds are a few a day; waiting a moment
// behind another one costs nothing, a negative stock of wood does.
const TX_OPTIONS = { timeout: 60_000, maxWait: 15_000 };

const lockWorkspaceBuilds = (tx: Tx, ownerId: string) =>
    tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`manufacture:${ownerId}`}))`;

/**
 * Lock the stock rows a build is about to spend, in a fixed order.
 *
 * The workspace lock already keeps builds apart; this also makes a purchase,
 * sale or adjustment touching the same materials wait until the build is
 * done, so the stock the build checked is the stock it spends.
 */
const lockStockRows = (tx: Tx, ownerId: string, productIds: string[]) => {
    const sorted = [...new Set(productIds)].sort();
    return tx.$queryRaw`SELECT id FROM inventory WHERE owner_id = ${ownerId} AND product_id IN (${Prisma.join(sorted)}) ORDER BY product_id FOR UPDATE`;
};

// profit_pct is Decimal(7,2). A typed price far above the cost - almost always
// a slip of the keyboard - would overflow it and fail with a database error.
const MAX_PROFIT_PCT = 99_999;

/**
 * The next build number: MFG-0001, MFG-0002...
 *
 * Counted rather than timestamped (Damage uses DMG-<ms>) because a builder
 * reads these off a slip on the workshop floor. It follows the highest number
 * used so far, not the count of builds: undone builds leave gaps, and counting
 * would keep landing on numbers that are still taken. The workspace lock means
 * two saves cannot pick the same number.
 */
const resolveDocNo = async (tx: Tx, ownerId: string, requested?: string) => {
    const typed = (requested || "").trim();
    const [{ highest }] = await tx.$queryRaw<{ highest: number }[]>`
        SELECT COALESCE(MAX(CAST(substring(doc_no FROM '^MFG-([0-9]{1,9})$') AS INTEGER)), 0)::int AS highest
        FROM manufacture_entries WHERE owner_id = ${ownerId}`;
    for (let attempt = 0; attempt < 20; attempt++) {
        // A typed number gets -1, -2 on a clash; a generated one moves on to
        // the next number.
        const candidate = typed
            ? (attempt === 0 ? typed : `${typed}-${attempt}`)
            : `MFG-${String(Number(highest) + 1 + attempt).padStart(4, "0")}`;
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
        // Checked inside the transaction, after taking the locks, against the
        // same rows it is about to change - so two builds saved together (two
        // managers, or a double-click) cannot both spend the last plank.
        await lockWorkspaceBuilds(tx, user.ownerId);
        await lockStockRows(tx, user.ownerId, ids);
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
        if (Math.abs(profitPct) > MAX_PROFIT_PCT) {
            throw new AppError(
                status.BAD_REQUEST,
                `A selling price of Tk ${sellingPrice} is more than 1,000 times the cost per unit (Tk ${totals.unitCost}) - please check it`
            );
        }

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
    }, TX_OPTIONS);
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
        include: entryInclude,
    });
    if (!entry) throw new AppError(status.NOT_FOUND, "Build not found");

    return prisma.$transaction(async (tx) => {
        await lockWorkspaceBuilds(tx, user.ownerId);
        // The finished goods' batch is read again here, locked, rather than
        // trusted from the read above: a sale saved in between would otherwise
        // pass the check, then lose its batch, and the stock would go negative.
        // Locked, a sale that arrives now waits for this undo and then finds
        // the batch gone instead of selling goods that no longer exist.
        const [batch] = entry.inventory_batch_id
            ? await tx.$queryRaw<{ id: string; received_qty: number; remaining_qty: number }[]>`
                SELECT id, received_qty, remaining_qty FROM inventory_batches
                WHERE id = ${entry.inventory_batch_id} AND owner_id = ${user.ownerId} FOR UPDATE`
            : [];
        const stillThere = await tx.manufactureEntry.findFirst({ where: { id, owner_id: user.ownerId }, select: { id: true } });
        if (!stillThere) throw new AppError(status.NOT_FOUND, "Build not found - it may already have been undone");
        if (batch && batch.remaining_qty < batch.received_qty) {
            const used = batch.received_qty - batch.remaining_qty;
            throw new AppError(
                status.CONFLICT,
                `${used} of the ${batch.received_qty} made by ${entry.doc_no} have already been sold or used, so this build can no longer be undone`
            );
        }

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
    }, TX_OPTIONS);
};

const num = (value: unknown) => Number(value ?? 0);

/** `AND e.date >= .. AND e.date <= ..` for whichever ends the range has. */
const entryDateSql = (range: DayRange) => {
    const parts: Prisma.Sql[] = [];
    if (range.from) parts.push(Prisma.sql`AND e.date >= ${range.from}::date`);
    if (range.to) parts.push(Prisma.sql`AND e.date <= ${range.to}::date`);
    return parts.length ? Prisma.join(parts, " ") : Prisma.empty;
};

/** Months in the dashboard's cost chart, this one included. */
const TREND_MONTHS = 6;
const TOP_ROWS = 5;

/**
 * Everything the Manufacture Dashboard shows, for builds dated in the range.
 *
 * The stock figures - built goods still in hand, raw material on the shelf,
 * what is running low - are as of now whatever the range, and the cost chart
 * is always the last six months: those answer "where do I stand", the range
 * answers "what did I make".
 */
const getManufactureSummary = async (user: IRequestUser, query: { from?: unknown; to?: unknown }) => {
    const range = parseDayRange(query.from, query.to);
    if ("error" in range) throw new AppError(status.BAD_REQUEST, range.error);

    const ownerId = user.ownerId;
    const inRange = entryDateSql(range);
    const today = dhakaToday();
    const usageFrom = addDays(today, -(USAGE_WINDOW_DAYS - 1));
    const months = lastMonths(today, TREND_MONTHS);

    const [totalsRows, builtRows, materialRows, monthRows, topProducts, topMaterials, recent] = await Promise.all([
        prisma.$queryRaw<Record<string, unknown>[]>`
            SELECT COUNT(*)::int AS builds,
                   COALESCE(SUM(e.output_qty), 0)::bigint AS units,
                   COALESCE(SUM(e.material_cost), 0) AS material_cost,
                   COALESCE(SUM(e.extra_cost), 0) AS extra_cost,
                   COALESCE(SUM(e.total_cost), 0) AS total_cost,
                   COALESCE(SUM(e.selling_price * e.output_qty), 0) AS sales_value,
                   COALESCE(SUM(GREATEST(b.received_qty - b.remaining_qty, 0)), 0)::bigint AS units_out
            FROM manufacture_entries e
            LEFT JOIN inventory_batches b ON b.id = e.inventory_batch_id AND b.owner_id = e.owner_id
            WHERE e.owner_id = ${ownerId} ${inRange}`,
        prisma.$queryRaw<Record<string, unknown>[]>`
            SELECT COALESCE(SUM(b.remaining_qty), 0)::bigint AS units,
                   COALESCE(SUM(b.remaining_qty * b.dp_price), 0) AS value
            FROM inventory_batches b
            JOIN products p ON p.id = b.product_id
            WHERE b.owner_id = ${ownerId} AND b.source_type = 'manufacture'
              AND b.remaining_qty > 0 AND p.deleted_at IS NULL`,
        prisma.$queryRaw<Record<string, unknown>[]>`
            SELECT p.id AS product_id, p.product_code, p.name AS product_name, COALESCE(p.unit, '') AS unit,
                   COALESCE(i.available_qty, 0)::int AS available_qty,
                   COALESCE(v.value, 0) AS stock_value,
                   COALESCE(u.used_qty, 0)::bigint AS used_qty
            FROM products p
            LEFT JOIN inventory i ON i.product_id = p.id AND i.owner_id = p.owner_id
            LEFT JOIN (
                SELECT product_id, SUM(remaining_qty * dp_price) AS value
                FROM inventory_batches
                WHERE owner_id = ${ownerId} AND remaining_qty > 0
                GROUP BY product_id
            ) v ON v.product_id = p.id
            LEFT JOIN (
                SELECT m.product_id, SUM(m.qty) AS used_qty
                FROM manufacture_materials m
                JOIN manufacture_entries e ON e.id = m.entry_id
                WHERE m.owner_id = ${ownerId} AND e.owner_id = ${ownerId} AND e.date >= ${usageFrom}::date
                GROUP BY m.product_id
            ) u ON u.product_id = p.id
            WHERE p.owner_id = ${ownerId} AND p.item_type = 'raw_material' AND p.deleted_at IS NULL`,
        prisma.$queryRaw<Record<string, unknown>[]>`
            SELECT to_char(e.date, 'YYYY-MM') AS month,
                   COUNT(*)::int AS builds,
                   COALESCE(SUM(e.output_qty), 0)::bigint AS units,
                   COALESCE(SUM(e.material_cost), 0) AS material_cost,
                   COALESCE(SUM(e.extra_cost), 0) AS extra_cost
            FROM manufacture_entries e
            WHERE e.owner_id = ${ownerId}
              AND e.date >= ${`${months[0]}-01`}::date AND e.date < ${monthAfter(months[months.length - 1])}::date
            GROUP BY 1`,
        prisma.$queryRaw<Record<string, unknown>[]>`
            SELECT e.product_id,
                   (array_agg(e.product_name ORDER BY e.created_at DESC))[1] AS product_name,
                   (array_agg(e.product_code ORDER BY e.created_at DESC))[1] AS product_code,
                   COUNT(*)::int AS builds,
                   SUM(e.output_qty)::bigint AS units,
                   SUM(e.total_cost) AS total_cost
            FROM manufacture_entries e
            WHERE e.owner_id = ${ownerId} ${inRange}
            GROUP BY e.product_id
            ORDER BY units DESC, total_cost DESC
            LIMIT ${TOP_ROWS}`,
        prisma.$queryRaw<Record<string, unknown>[]>`
            SELECT m.product_id,
                   (array_agg(m.product_name ORDER BY m.created_at DESC))[1] AS product_name,
                   (array_agg(m.unit ORDER BY m.created_at DESC))[1] AS unit,
                   SUM(m.qty)::bigint AS qty,
                   SUM(m.total_cost) AS total_cost
            FROM manufacture_materials m
            JOIN manufacture_entries e ON e.id = m.entry_id
            WHERE m.owner_id = ${ownerId} AND e.owner_id = ${ownerId} ${inRange}
            GROUP BY m.product_id
            ORDER BY total_cost DESC, qty DESC
            LIMIT ${TOP_ROWS}`,
        prisma.manufactureEntry.findMany({
            where: { owner_id: ownerId },
            orderBy: [{ date: "desc" }, { created_at: "desc" }],
            take: TOP_ROWS,
            select: { id: true, doc_no: true, date: true, product_name: true, output_qty: true, total_cost: true, unit_cost: true },
        }),
    ]);

    const totals = totalsRows[0] ?? {};
    const built = builtRows[0] ?? {};
    const materials: MaterialStock[] = materialRows.map((row) => ({
        product_id: String(row.product_id),
        product_code: String(row.product_code ?? ""),
        product_name: String(row.product_name ?? ""),
        unit: String(row.unit ?? ""),
        available_qty: num(row.available_qty),
        used_qty: num(row.used_qty),
    }));
    const low = runningLow(materials);

    return {
        range,
        totals: {
            builds: num(totals.builds),
            units: num(totals.units),
            material_cost: num(totals.material_cost),
            extra_cost: num(totals.extra_cost),
            total_cost: num(totals.total_cost),
            /** What the period's builds are worth at the selling price each was given. */
            sales_value: num(totals.sales_value),
            /** Of the units made in the period, how many have since been sold or used. */
            units_out: num(totals.units_out),
        },
        built_stock: { units: num(built.units), value: num(built.value) },
        materials: {
            count: materials.length,
            stock_value: materialRows.reduce((sum, row) => sum + num(row.stock_value), 0),
            out_of_stock: materials.filter((material) => material.available_qty <= 0).length,
            running_low_total: low.length,
            running_low: low.slice(0, 8),
            usage_window_days: USAGE_WINDOW_DAYS,
            low_cover_days: LOW_COVER_DAYS,
        },
        monthly: fillMonths(months, monthRows.map((row) => ({
            month: String(row.month),
            builds: num(row.builds),
            units: num(row.units),
            material_cost: num(row.material_cost),
            extra_cost: num(row.extra_cost),
        }))),
        top_products: topProducts.map((row) => ({
            product_id: String(row.product_id),
            product_name: String(row.product_name ?? ""),
            product_code: String(row.product_code ?? ""),
            builds: num(row.builds),
            units: num(row.units),
            total_cost: num(row.total_cost),
        })),
        top_materials: topMaterials.map((row) => ({
            product_id: String(row.product_id),
            product_name: String(row.product_name ?? ""),
            unit: String(row.unit ?? ""),
            qty: num(row.qty),
            total_cost: num(row.total_cost),
        })),
        recent: recent.map((entry) => ({
            ...entry,
            total_cost: num(entry.total_cost),
            unit_cost: num(entry.unit_cost),
        })),
    };
};

export const ManufactureService = {
    getManufactureSummary,
    previewManufacture,
    createManufacture,
    getAllManufactures,
    getManufactureById,
    getLastRecipe,
    deleteManufacture,
};
