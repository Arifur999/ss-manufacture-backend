import z from "zod";

const materialZodSchema = z.object({
    product_id: z.uuid("Material id must be a valid UUID"),
    qty: z
        .number("Qty must be a number")
        .int("Qty must be a whole number")
        .positive("Qty must be positive")
        .max(1_000_000_000, "Qty is too large"),
});

// Upper limits keep an over-long number a clear 400 instead of a database
// overflow (quantities are Int, money is Decimal(15,2)).
const MAX_MONEY = 10_000_000_000;

const chargeZodSchema = z.object({
    label: z.string("Charge name must be string").trim().min(1, "Charge name is required").max(60, "Charge name is too long"),
    amount: z
        .number("Charge amount must be a number")
        .nonnegative("Charge amount cannot be negative")
        .max(MAX_MONEY, "Charge amount is too large"),
});

const noRepeatedMaterial = (payload: { materials: { product_id: string }[] }) =>
    new Set(payload.materials.map((material) => material.product_id)).size === payload.materials.length;

export const previewManufactureZodSchema = z
    .object({
        materials: z.array(materialZodSchema).min(1, "Add at least one raw material").max(200, "Too many materials"),
    })
    .refine(noRepeatedMaterial, { message: "A material is listed twice", path: ["materials"] });

export const createManufactureZodSchema = z
    .object({
        // Optional: the server numbers the build when it is left out.
        doc_no: z.string("Doc no must be string").optional(),
        date: z.string("Date must be string (YYYY-MM-DD)").min(1, "Date is required"),
        product_id: z.uuid("Choose the product being made"),
        output_qty: z
            .number("Quantity made must be a number")
            .int("Quantity made must be a whole number")
            .positive("Quantity made must be at least 1")
            .max(1_000_000, "Quantity made is too large"),
        materials: z.array(materialZodSchema).min(1, "Add at least one raw material").max(200, "Too many materials"),
        charges: z.array(chargeZodSchema).max(30, "Too many charges").optional(),
        profit_pct: z.number("Profit % must be a number").min(0, "Profit % cannot be negative").max(1000, "Profit % is too high").optional(),
        /**
         * A selling price the owner typed instead of a %. When given it wins,
         * and the stored % is worked out from it - so the price on the screen is
         * the price that lands in inventory, to the taka.
         */
        selling_price: z
            .number("Selling price must be a number")
            .nonnegative("Selling price cannot be negative")
            .max(MAX_MONEY, "Selling price is too large")
            .optional(),
        update_product_price: z.boolean("update_product_price must be a boolean").optional(),
        notes: z.string("Notes must be string").max(500, "Notes are too long").optional(),
    })
    .refine(noRepeatedMaterial, { message: "A material is listed twice", path: ["materials"] })
    .refine((payload) => !payload.materials.some((material) => material.product_id === payload.product_id), {
        message: "A product cannot be made from itself",
        path: ["materials"],
    });

export type IPreviewManufacturePayload = z.infer<typeof previewManufactureZodSchema>;
export type ICreateManufacturePayload = z.infer<typeof createManufactureZodSchema>;
