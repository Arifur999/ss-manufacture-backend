import { TEST_PURPOSE } from "../../utils/loginCode.js";
import { PRODUCT_NAME } from "../../config/brand.js";
import { BD_PHONE_MESSAGE, normalizeBdPhone } from "../../shared/bdPhone.js";
import { DEFAULT_OTP_SMS_TEMPLATE, OTP_SMS_TTL_MINUTES, otpSmsText, otpTemplateProblem, smsParts } from "../../shared/otpSms.js";
import { DEFAULT_REMINDER_BODY, DEFAULT_REMINDER_SUBJECT } from "../../utils/defaultReminderTemplate.js";
import { maskPhone } from "../../shared/loginIdentifier.js";
import { env } from "../../../config/env.js";
import status from "http-status";
import type { SmsPurchase, User } from "../../../generated/prisma/client.js";
import AppError from "../../errorHelpers/AppError.js";
import { IRequestUser } from "../../interfaces/requestUser.interface.js";
import { prisma } from "../../lib/prisma.js";
import { logAdminActivity } from "../../utils/activityLog.js";
import { escapeHtml, sendTemplatedEmail } from "../../utils/email.js";
import {
    countSegments,
    getMramBalance,
    isMramConfigured,
    isUnicodeMessage,
    normalizeNumber,
    sendSms as sendViaGateway,
} from "../../utils/mram.js";
import {
    ICreateSmsPackagePayload,
    ISendSmsPayload,
    ISubmitSmsPurchasePayload,
    IUpdateSmsPackagePayload,
    IUpdateSmsPurchasePayload,
} from "./sms.validation.js";

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

// Every owner has exactly one credit wallet; created lazily on first access.
const getOrCreateWallet = async (ownerId: string) => {
    const existing = await prisma.smsWallet.findUnique({ where: { owner_id: ownerId } });
    if (existing) return existing;
    return prisma.smsWallet.create({ data: { owner_id: ownerId, balance: 0 } });
};

const getMyWallet = async (user: IRequestUser) => {
    const wallet = await getOrCreateWallet(user.ownerId);
    return { balance: wallet.balance, updated_at: wallet.updated_at };
};

// ---------------------------------------------------------------------------
// Packages (owners see only active ones)
// ---------------------------------------------------------------------------

const getActivePackages = async () => {
    return prisma.smsPackage.findMany({
        where: { active: true },
        orderBy: { price: "asc" },
    });
};

// ---------------------------------------------------------------------------
// Purchases (owner side)
// ---------------------------------------------------------------------------

const submitPurchase = async (payload: ISubmitSmsPurchasePayload, user: IRequestUser) => {
    const pkg = await prisma.smsPackage.findUnique({ where: { id: payload.package_id } });
    if (!pkg || !pkg.active) {
        throw new AppError(status.NOT_FOUND, "SMS package not found or no longer available");
    }

    const duplicate = await prisma.smsPurchase.findFirst({ where: { trx_id: payload.trx_id } });
    if (duplicate) {
        throw new AppError(status.CONFLICT, "This transaction ID has already been submitted");
    }

    const purchase = await prisma.smsPurchase.create({
        data: {
            owner_id: user.ownerId,
            package_id: pkg.id,
            package_name: pkg.name,
            sms_count: pkg.sms_count,
            amount: pkg.price,
            status: "pending",
            method: "bkash_manual",
            sender_number: payload.sender_number,
            trx_id: payload.trx_id,
            invoice_no: `SMS-${Date.now()}`,
            notes: "Manual bKash SMS package purchase",
        },
    });

    await logAdminActivity({
        ownerId: user.ownerId,
        actorEmail: user.email,
        action: "sms_purchase_submitted",
        detail: `Submitted SMS package purchase "${pkg.name}" (${pkg.sms_count} SMS, trx: ${payload.trx_id}) - awaiting approval`,
    });

    return purchase;
};

const getMyPurchases = async (user: IRequestUser) => {
    return prisma.smsPurchase.findMany({
        where: { owner_id: user.ownerId },
        orderBy: { created_at: "desc" },
    });
};

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

const parseRecipients = (recipients: string | string[]): string[] => {
    const rawList = Array.isArray(recipients)
        ? recipients
        : String(recipients).split(/[\s,;]+/);
    const normalized = rawList
        .map((r) => normalizeNumber(r))
        // A valid BD number normalizes to 8801XXXXXXXXX (13 digits).
        .filter((n) => /^8801[0-9]{9}$/.test(n));
    return [...new Set(normalized)];
};

const sendSms = async (payload: ISendSmsPayload, user: IRequestUser) => {
    const numbers = parseRecipients(payload.recipients);
    if (numbers.length === 0) {
        throw new AppError(status.BAD_REQUEST, "No valid recipient numbers found");
    }

    const message = payload.message.trim();
    const unicode = isUnicodeMessage(message);
    const segments = countSegments(message, unicode);
    const creditsNeeded = segments * numbers.length;

    const wallet = await getOrCreateWallet(user.ownerId);

    // Take the credits BEFORE calling the gateway, and take them with a
    // conditional update rather than a read followed by a write.
    //
    // The old order was: read the balance, compare it, call the paid gateway,
    // then decrement. Two sends from the same owner at the same moment both
    // passed the comparison and both decremented, so the wallet went negative
    // and the platform paid MRAM for the overspend. That is not hypothetical -
    // CustomerDashboard fires one send per customer in a loop.
    //
    // `updateMany` with the balance in the WHERE clause makes the check and the
    // decrement one statement, so the database decides who gets the last
    // credits: count 1 means they were ours, count 0 means somebody else took
    // them and nothing was deducted.
    const reserved = await prisma.smsWallet.updateMany({
        where: { owner_id: user.ownerId, balance: { gte: creditsNeeded } },
        data: { balance: { decrement: creditsNeeded } },
    });

    if (reserved.count !== 1) {
        // wallet.balance is what we read a moment ago - good enough to tell the
        // operator how short they are, even if a concurrent send moved it since.
        throw new AppError(
            status.PAYMENT_REQUIRED,
            `Not enough SMS credits. This batch needs ${creditsNeeded} (${segments} segment(s) x ${numbers.length} recipient(s)), but your balance is ${wallet.balance}.`
        );
    }

    const result = await sendViaGateway(numbers.join("+"), message, "transactional");

    if (!result.success) {
        // Nothing was sent, so put the reserved credits back and log the attempt
        // as costing nothing. One transaction: a refund without its log entry
        // would leave the balance unexplained.
        //
        // The log keeps the gateway's RAW body first and our reading of it
        // second. It used to keep only the reading, so when a long-working
        // account started answering 1007 there was no way to tell a genuinely
        // empty gateway from a reply we had misread - the evidence was
        // discarded at the moment it mattered.
        await prisma.$transaction([
            prisma.smsWallet.update({
                where: { owner_id: user.ownerId },
                data: { balance: { increment: creditsNeeded } },
            }),
            prisma.smsMessage.create({
                data: {
                    owner_id: user.ownerId,
                    recipient_count: numbers.length,
                    segments,
                    credits_used: 0,
                    message,
                    is_unicode: unicode,
                    status: "failed",
                    shoot_id: "",
                    response: [result.raw, result.error].filter(Boolean).join(" | ") || "Failed",
                },
            }),
        ]);
        throw new AppError(status.BAD_GATEWAY, result.error || "Could not send SMS");
    }

    // The credits are already gone; this only records what they bought.
    const smsMessage = await prisma.smsMessage.create({
        data: {
            owner_id: user.ownerId,
            recipient_count: numbers.length,
            segments,
            credits_used: creditsNeeded,
            message,
            is_unicode: unicode,
            status: "sent",
            shoot_id: result.shootId,
            response: result.raw,
        },
    });

    await logAdminActivity({
        ownerId: user.ownerId,
        actorEmail: user.email,
        action: "sms_sent",
        detail: `Sent SMS to ${numbers.length} recipient(s), used ${creditsNeeded} credit(s)`,
    });

    const updatedWallet = await prisma.smsWallet.findUnique({ where: { owner_id: user.ownerId } });

    return {
        message: smsMessage,
        recipients: numbers.length,
        segments,
        credits_used: creditsNeeded,
        balance: updatedWallet?.balance ?? 0,
    };
};

const getMyMessages = async (user: IRequestUser) => {
    return prisma.smsMessage.findMany({
        where: { owner_id: user.ownerId },
        orderBy: { created_at: "desc" },
        take: 100,
    });
};

// ---------------------------------------------------------------------------
// Super admin: packages CRUD
// ---------------------------------------------------------------------------

const getAllPackages = async () => {
    return prisma.smsPackage.findMany({ orderBy: { price: "asc" } });
};

const createPackage = async (payload: ICreateSmsPackagePayload) => {
    return prisma.smsPackage.create({
        data: {
            name: payload.name,
            sms_count: payload.sms_count,
            price: payload.price,
            active: payload.active ?? true,
        },
    });
};

const updatePackage = async (id: string, payload: IUpdateSmsPackagePayload) => {
    const pkg = await prisma.smsPackage.findUnique({ where: { id } });
    if (!pkg) throw new AppError(status.NOT_FOUND, "SMS package not found");
    return prisma.smsPackage.update({ where: { id }, data: payload });
};

const deletePackage = async (id: string) => {
    const pkg = await prisma.smsPackage.findUnique({ where: { id } });
    if (!pkg) throw new AppError(status.NOT_FOUND, "SMS package not found");
    await prisma.smsPackage.delete({ where: { id } });
    return { id };
};

// ---------------------------------------------------------------------------
// Super admin: purchases + approval
// ---------------------------------------------------------------------------

const getAllPurchases = async () => {
    const purchases = await prisma.smsPurchase.findMany({
        orderBy: { created_at: "desc" },
        include: { owner: { select: { full_name: true, email: true } } },
    });
    return purchases.map((p) => ({
        ...p,
        owner_name: p.owner?.full_name || "",
        owner_email: p.owner?.email || "",
    }));
};

const updatePurchaseStatus = async (
    id: string,
    payload: IUpdateSmsPurchasePayload,
    admin: IRequestUser
) => {
    const purchase = await prisma.smsPurchase.findUnique({ where: { id } });
    if (!purchase) throw new AppError(status.NOT_FOUND, "SMS purchase not found");

    // The purchase outlives its owner: owner_id is SET NULL when a customer is
    // deleted, so the money stays on the platform's books. There is then no
    // wallet to credit and nobody to email, so an orphaned purchase can be
    // marked but never approved into an effect.
    const ownerId = purchase.owner_id;
    const justApproved = payload.status === "paid" && purchase.status !== "paid" && Boolean(ownerId);

    const updated = await prisma.$transaction(async (tx) => {
        const next = await tx.smsPurchase.update({
            where: { id },
            data: { status: payload.status },
        });

        // Approving a payment tops up the owner's wallet with the pack credits.
        if (justApproved) {
            await tx.smsWallet.upsert({
                where: { owner_id: ownerId as string },
                create: { owner_id: ownerId as string, balance: purchase.sms_count },
                update: { balance: { increment: purchase.sms_count } },
            });
        }

        return next;
    });

    await logAdminActivity({
        ownerId: ownerId ?? "",
        actorEmail: admin.email,
        action: "sms_purchase_updated",
        detail: `SMS purchase ${purchase.invoice_no} marked as ${payload.status}${justApproved ? ` (+${purchase.sms_count} credits)` : ""}`,
    });

    if (justApproved) {
        const owner = await prisma.user.findUnique({ where: { id: ownerId as string } });
        if (owner?.email) {
            void sendTemplatedEmail(
                owner.email,
                `SMS package invoice - ${updated.invoice_no}`,
                buildSmsInvoiceHtml(owner, updated)
            );
        }
    }

    return updated;
};

// Master (platform) SMS balance held with MRAM.
const getMasterBalance = async () => {
    return getMramBalance();
};

// The sign-in codes the platform has tried to send by SMS.
//
// These are paid for from the master balance above, and when one cannot be
// sent the code quietly goes to the account's email instead - which is right
// for the person signing up, and invisible to whoever runs the platform. This
// is where it becomes visible: how many went, how many did not, and the
// gateway's own reason for each one that did not.
// Save the wording of the sign-in code SMS. Empty goes back to the built-in
// text. The gateway decides what it will carry - its content filter refused
// the built-in wording as spam on the first real send - so the wording has to
// be changeable without a deploy.
const setOtpSmsTemplate = async (rawTemplate: string) => {
    const template = String(rawTemplate ?? "").trim();
    const problem = otpTemplateProblem(template);
    if (problem) throw new AppError(status.BAD_REQUEST, problem);

    const existing = await prisma.platformSetting.findFirst({ select: { id: true } });
    if (existing) {
        await prisma.platformSetting.update({ where: { id: existing.id }, data: { otp_sms_template: template } });
    } else {
        // The settings table has one row, created on first use.
        await prisma.platformSetting.create({
            data: { reminder_subject: DEFAULT_REMINDER_SUBJECT, reminder_body: DEFAULT_REMINDER_BODY, otp_sms_template: template },
        });
    }

    return getOtpSmsLog();
};

// Send one sample code SMS to a number the super admin names, and hand back
// what the gateway said. The code in it (123456) opens nothing: no code is
// stored anywhere. This is how a wording is tried before it is saved.
//
// A test is deliberately looser than what may be saved. It may be any text at
// all - with no {{code}} in it - and may go out under either gateway label,
// because the question a refused test raises is WHAT the gateway objects to:
// the wording, codes in general, or this account sending anything. A plain
// "hello" that is also refused answers that in one press.
const sendOtpSmsTest = async (
    rawPhone: string,
    rawTemplate: string | undefined,
    label: "transactional" | "promotional" = "transactional",
) => {
    const phone = normalizeBdPhone(rawPhone);
    if (!phone) throw new AppError(status.BAD_REQUEST, BD_PHONE_MESSAGE);

    let template = rawTemplate;
    if (template === undefined) {
        const settings = await prisma.platformSetting.findFirst({ select: { otp_sms_template: true } }).catch(() => null);
        template = settings?.otp_sms_template ?? "";
    }
    const typed = String(template ?? "").trim();
    if (typed.length > 400) throw new AppError(status.BAD_REQUEST, "The message is too long.");

    // With a {{code}} it is rendered as the real thing would be; without one
    // it goes exactly as typed.
    const message = typed && otpTemplateProblem(typed) !== null
        ? typed
        : otpSmsText(PRODUCT_NAME, "123456", OTP_SMS_TTL_MINUTES, typed);
    const result = await sendViaGateway(normalizeNumber(phone), message, label);

    await prisma.otpSmsLog.create({
        data: { phone, purpose: TEST_PURPOSE, success: result.success, error: result.success ? "" : result.error.slice(0, 300) },
    });

    return {
        success: result.success,
        error: result.error,
        // The gateway's own words, whatever we read them as.
        raw: result.raw.slice(0, 300),
        message,
        label,
        parts: smsParts(message),
    };
};

const getOtpSmsLog = async () => {
    const now = Date.now();
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const weekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);

    const [sentToday, failedToday, sentWeek, failedWeek, recent] = await Promise.all([
        prisma.otpSmsLog.count({ where: { success: true, created_at: { gte: startOfDay } } }),
        prisma.otpSmsLog.count({ where: { success: false, created_at: { gte: startOfDay } } }),
        prisma.otpSmsLog.count({ where: { success: true, created_at: { gte: weekAgo } } }),
        prisma.otpSmsLog.count({ where: { success: false, created_at: { gte: weekAgo } } }),
        prisma.otpSmsLog.findMany({ orderBy: { created_at: "desc" }, take: 300 }),
    ]);

    const settings = await prisma.platformSetting.findFirst({ select: { otp_sms_template: true } }).catch(() => null);
    const template = settings?.otp_sms_template ?? "";
    const preview = otpSmsText(PRODUCT_NAME, "123456", OTP_SMS_TTL_MINUTES, template);

    return {
        // The wording in use: the saved one, or the built-in one when none is
        // saved. `preview` is exactly what a phone would receive.
        template,
        default_template: DEFAULT_OTP_SMS_TEMPLATE,
        preview,
        preview_parts: smsParts(preview),
        // False means MRAM_API_KEY / MRAM_SENDER_ID are missing on the server:
        // every code goes by email and nothing is even attempted.
        gateway_configured: isMramConfigured(),
        daily_cap: env.OTP_SMS_DAILY_CAP,
        sent_today: sentToday,
        failed_today: failedToday,
        sent_7_days: sentWeek,
        failed_7_days: failedWeek,
        recent: recent.map((row) => ({
            id: row.id,
            // Masked: this list is for seeing what the gateway said, not for
            // reading off who signed in.
            phone: maskPhone(row.phone),
            purpose: row.purpose,
            success: row.success,
            error: row.error,
            created_at: row.created_at,
        })),
    };
};

// Renders the SMS-package purchase invoice email sent to an owner on approval.
const buildSmsInvoiceHtml = (owner: User, purchase: SmsPurchase) => {
    const money = (n: number) => `Tk ${Number(n || 0).toLocaleString("en-US")}`;
    const day = (d?: Date | null) =>
        d ? new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "-";
    // Escaped for the same reason as the plan invoice: package_name and trx_id
    // are owner-supplied and end up inside emailed HTML.
    const row = (label: string, value: string, bold = false) =>
        `<tr><td style="padding:8px 0;color:#64748b;">${label}</td><td style="padding:8px 0;text-align:right;${bold ? "font-weight:600;" : ""}">${escapeHtml(value)}</td></tr>`;

    return `
    <div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0f172a;">
      <div style="background:#0b0b0f;color:#ffffff;padding:20px 24px;border-radius:12px 12px 0 0;">
        <h2 style="margin:0;font-size:20px;">SMS Package Invoice</h2>
        <p style="margin:4px 0 0;font-size:13px;color:#cbd5e1;">Invoice #${escapeHtml(purchase.invoice_no)}</p>
      </div>
      <div style="border:1px solid #e2e8f0;border-top:none;border-radius:0 0 12px 12px;padding:24px;">
        <p style="margin:0 0 16px;font-size:14px;">Hi ${escapeHtml(owner.full_name) || "there"}, thank you for your purchase - your SMS credits have been added to your wallet.</p>
        <table style="width:100%;border-collapse:collapse;font-size:14px;">
          ${row("Package", purchase.package_name || "-", true)}
          ${row("SMS credits", `${purchase.sms_count}`, true)}
          ${row("Purchase date", day(purchase.date))}
          ${row("Method", "bKash (manual)")}
          ${row("Transaction ID", purchase.trx_id || "-")}
          ${row("Paid from", purchase.sender_number || "-")}
        </table>
        <div style="margin-top:16px;padding:16px;background:#f1f5f9;border-radius:10px;">
          <table style="width:100%;"><tr>
            <td style="font-weight:700;font-size:15px;">Amount paid</td>
            <td style="text-align:right;font-weight:800;font-size:22px;">${money(Number(purchase.amount))}</td>
          </tr></table>
        </div>
        <p style="margin:16px 0 0;font-size:12px;color:#94a3b8;">This is a system-generated invoice for your records.</p>
      </div>
    </div>`;
};

export const SmsService = {
    getMyWallet,
    getActivePackages,
    submitPurchase,
    getMyPurchases,
    sendSms,
    getMyMessages,
    // super admin
    getAllPackages,
    createPackage,
    updatePackage,
    deletePackage,
    getAllPurchases,
    updatePurchaseStatus,
    getMasterBalance,
    getOtpSmsLog,
    setOtpSmsTemplate,
    sendOtpSmsTest,
};
