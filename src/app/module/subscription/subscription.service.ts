import status from "http-status";
import { PlanStatus, SubscriptionStatus } from "../../../generated/prisma/enums.js";
import AppError from "../../errorHelpers/AppError.js";
import { IRequestUser } from "../../interfaces/requestUser.interface.js";
import { prisma } from "../../lib/prisma.js";
import { logAdminActivity } from "../../utils/activityLog.js";
import { invalidateOwnerAccess } from "../../utils/authCache.js";
import { checkOwnerSubscriptionExpiry } from "../../utils/subscription.js";
import { PlatformSettingsService } from "../platformSettings/platformSettings.service.js";
import { TRIAL_DAYS, planSelectionFields, planSelectionStatus, trialRefusal } from "./planSelection.js";
import { IChoosePlanPayload, ISubmitManualPaymentPayload } from "./subscription.validation.js";

// Returns the subscription plus any payment still awaiting super-admin
// approval. The pending payment is what lets the checkout / plans screens show
// "waiting for approval" instead of the plan cards after a page reload - the
// state lives on the server, not in localStorage.
const getMySubscription = async (user: IRequestUser) => {
    const subscription = await checkOwnerSubscriptionExpiry(user.ownerId);
    if (!subscription) return null;

    const pendingPayment = await prisma.subscriptionPayment.findFirst({
        where: { owner_id: user.ownerId, status: "pending" },
        orderBy: { created_at: "desc" },
    });

    return {
        ...subscription,
        pending_payment: pendingPayment
            ? {
                id: pendingPayment.id,
                invoice_no: pendingPayment.invoice_no,
                plan_type: pendingPayment.plan_type,
                amount: pendingPayment.amount,
                trx_id: pendingPayment.trx_id,
                submitted_at: pendingPayment.created_at,
            }
            : null,
    };
};

// What picking a plan does:
// - free_trial: active immediately, for TRIAL_DAYS, and it is the one plan
//   that needs no approval.
// - monthly / yearly: records WHICH plan is being bought (pending_plan_type)
//   and sends the owner to the manual bKash checkout. Nothing is charged, no
//   payment row is created, no plan or date is written - the owner's access is
//   and status are left exactly as they were. That only changes when a super admin approves the
//   payment they submit via submitManualPayment() below.
const choosePlan = async (payload: IChoosePlanPayload, user: IRequestUser) => {
    const existing = await prisma.ownerSubscription.findUnique({
        where: { owner_id: user.ownerId },
    });

    if (!existing) {
        throw new AppError(status.NOT_FOUND, "Subscription not found for this owner");
    }

    const now = new Date();
    const isTrial = payload.plan_type === "free_trial";

    // The free trial can be started exactly once, never on top of a plan that
    // is actually live, and never by an owner the super admin blocked or
    // suspended - see trialRefusal. Merely having opened a paid checkout does
    // NOT refuse it: nothing is owned until the super admin approves a payment.
    // Only the super admin's grant-trial-extension can revive a used trial.
    const refusal = isTrial ? trialRefusal(existing, now) : null;
    if (refusal === "locked") {
        throw new AppError(status.FORBIDDEN, "This account is blocked or suspended. Please contact the super admin.");
    }
    if (refusal === "used") {
        throw new AppError(
            status.FORBIDDEN,
            "The free trial isn't available on this account. Please choose the monthly or yearly plan, or ask your super admin to grant a trial extension."
        );
    }

    // Contact info from the free-trial popup (for super-admin follow-up).
    // Persist the address on the subscription and name/phone on the user when
    // supplied; blanks are ignored so existing values aren't wiped.
    if (payload.full_name?.trim() || payload.phone?.trim()) {
        await prisma.user.update({
            where: { id: user.userId },
            data: {
                ...(payload.full_name?.trim() ? { full_name: payload.full_name.trim() } : {}),
                ...(payload.phone?.trim() ? { phone: payload.phone.trim() } : {}),
            },
        });
    }

    // The rule lives in planSelection.ts, where it can be tested without a
    // database - see planSelection.test.ts for what it is allowed to change.
    const selectionFields = planSelectionFields(payload.plan_type, existing, now);
    const selectionStatus = planSelectionStatus(payload.plan_type);

    const subscription = await prisma.ownerSubscription.update({
        where: { owner_id: user.ownerId },
        data: {
            // Only the trial changes the status. A paid selection is not a
            // payment - see planSelectionStatus.
            ...(selectionStatus ? { status: selectionStatus } : {}),
            ...selectionFields,
            ...(payload.address?.trim() ? { address: payload.address.trim() } : {}),
        },
    });

    await logAdminActivity({
        ownerId: user.ownerId,
        actorEmail: user.email,
        action: isTrial ? "trial_started" : "plan_selected",
        detail: isTrial
            ? `Started ${TRIAL_DAYS}-day free trial`
            : "Selected yearly plan - redirected to manual bKash checkout",
    });

    // Starting a trial grants access, and that has to apply on the very next
    // request. (Picking a paid plan changes no access at all.)
    invalidateOwnerAccess(user.ownerId);

    return subscription;
};

// Every plan payment this owner has ever submitted - the plan half of their
// billing history page. (The SMS half comes from the sms module.)
const getMyPayments = async (user: IRequestUser) => {
    return prisma.subscriptionPayment.findMany({
        where: { owner_id: user.ownerId },
        orderBy: { created_at: "desc" },
    });
};

// Step 2 of the manual bKash checkout: the owner has already sent money to
// the platform's bKash number (shown on the checkout page) and now submits
// the number they paid FROM plus the bKash transaction id, for a super admin
// to manually cross-check and approve.
const submitManualPayment = async (payload: ISubmitManualPaymentPayload, user: IRequestUser) => {
    // Guard against the same transaction id being submitted twice (by this
    // owner or, in theory, copy-pasted by another one).
    const duplicate = await prisma.subscriptionPayment.findFirst({
        where: { trx_id: payload.trx_id },
    });

    if (duplicate) {
        throw new AppError(status.CONFLICT, "This transaction ID has already been submitted");
    }

    // Amount is always taken from the server-side settings, never trusted
    // from the client, so a tampered request can't under-report what's owed.
    // The plan the owner is paying for was set on their subscription by
    // choosePlan (monthly or yearly); the amount follows that plan.
    const { yearly_price, monthly_price } = await PlatformSettingsService.getPaymentInfo();
    const existingSub = await prisma.ownerSubscription.findUnique({
        where: { owner_id: user.ownerId },
    });
    // The plan being paid for: what the checkout sent (renew / switch), else
    // what choosePlan recorded when the owner opened the checkout.
    //
    // pending_plan_type, NOT plan_type: plan_type is what the owner already
    // has, so falling back to it would bill a trial owner for whatever plan
    // their last subscription happened to be rather than the one they just
    // picked. Yearly remains the last resort, as it was.
    const planType =
        payload.plan_type === "monthly"
            ? "monthly"
            : payload.plan_type === "yearly"
                ? "yearly"
                : existingSub?.pending_plan_type === "monthly"
                    ? "monthly"
                    : existingSub?.pending_plan_type === "yearly"
                        ? "yearly"
                        : "yearly";
    const amount = planType === "monthly" ? monthly_price : yearly_price;

    const now = new Date();

    const payment = await prisma.$transaction(async (tx) => {
        const created = await tx.subscriptionPayment.create({
            data: {
                owner_id: user.ownerId,
                invoice_no: `SUB-${Date.now()}`,
                plan_type: planType,
                method: "bkash_manual",
                status: "pending",
                amount,
                sender_number: payload.sender_number,
                trx_id: payload.trx_id,
                date: now,
                notes: "Manual bKash payment submitted by owner",
            },
        });

        // If the owner is renewing while STILL ACTIVE, don't lock them out -
        // leave the subscription active; approval will extend the expiry. Only
        // owners who are expired/pending get flipped to "awaiting approval".
        const activeNow =
            existingSub?.plan_status === PlanStatus.active &&
            existingSub?.expiry_date != null &&
            existingSub.expiry_date.getTime() > Date.now();

        // Submitting records that a payment is awaiting approval. It does not
        // write plan_type: the owner still has whatever they had until a super
        // admin approves this payment, and writing it here is what used to make
        // the Current Plan page show a plan nobody had paid for.
        if (!activeNow) {
            await tx.ownerSubscription.update({
                where: { owner_id: user.ownerId },
                data: {
                    status: SubscriptionStatus.pending,
                    pending_plan_type: planType,
                    plan_status: PlanStatus.expired,
                },
            });
        }

        return created;
    });

    await logAdminActivity({
        ownerId: user.ownerId,
        actorEmail: user.email,
        action: "payment_submitted",
        detail: `Submitted bKash payment (trx: ${payload.trx_id}) - awaiting super admin approval`,
    });

    // Submitting can move an expired owner to "awaiting approval".
    invalidateOwnerAccess(user.ownerId);

    return payment;
};

export const SubscriptionService = {
    getMySubscription,
    getMyPayments,
    choosePlan,
    submitManualPayment,
};
