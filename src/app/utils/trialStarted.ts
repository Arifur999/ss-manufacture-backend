import { PRODUCT_NAME, PRODUCT_TAGLINE, PRODUCT_URL, SUPPORT_NUMBER_FALLBACK, telHref } from "../config/brand.js";
import { formatBanglaDate, toBanglaDigits } from "../shared/banglaFormat.js";
import { escapeHtml } from "./escapeHtml.js";

// ---------------------------------------------------------------------------
// The email a new owner gets the moment their account becomes real.
//
// Registration starts the free trial by itself, with no card to press, so
// nothing on screen is guaranteed to have told the owner it is running or when
// it ends. This says both, once, to the inbox they just proved they own.
//
// In Bangla first, like the expiry reminder: the people signing up are shop
// owners in Bangladesh, and this is the first thing the product says to them.
// One English line follows for anyone whose mail client cannot draw Bangla.
//
// Table-based layout, inline styles, no images and no web fonts, for the same
// reason as the other emails here: Outlook desktop renders mail through Word's
// engine, which drops <style> blocks, flexbox and grid.
// ---------------------------------------------------------------------------

// The app's palette, from ss-manufacture/tailwind.config.js.
const INK = "#0F1117";
const INK_SOFT = "#1F2430";
const GREEN = "#16A34A";
const SURFACE = "#EEF0F6";
const BORDER = "#E2E6EF";
const MUTED = "#6B7280";
const BODY = "#374151";
const PAGE = "#F5F6F8";

export type TrialStartedInput = {
    /** Who to greet. */
    ownerName: string;
    /** The customer's own business, as they typed it at signup. */
    businessName: string;
    /** How long the trial runs - TRIAL_DAYS, passed in so this cannot drift from it. */
    trialDays: number;
    /** When the trial runs out. */
    expiry: Date | string | null | undefined;
    /** From platform settings; the fallback is used when that is blank. */
    supportNumber?: string | null;
};

/** "13 Dec 2026", or an empty string when the date cannot be read. */
const formatDate = (value: Date | string | null | undefined): string => {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
};

export const trialStartedSubject = (trialDays: number): string =>
    `আপনার ${toBanglaDigits(trialDays)} দিনের ফ্রি ট্রায়াল শুরু হয়েছে - ${PRODUCT_NAME}`;

export const buildTrialStartedHtml = (input: TrialStartedInput): string => {
    const support = String(input.supportNumber || "").trim() || SUPPORT_NUMBER_FALLBACK;
    const name = escapeHtml(input.ownerName);
    const business = escapeHtml(input.businessName || "");
    const days = Math.max(1, Math.round(Number(input.trialDays) || 0));
    const bnDays = toBanglaDigits(days);
    const bnExpiry = escapeHtml(formatBanglaDate(input.expiry));
    const enExpiry = escapeHtml(formatDate(input.expiry));
    const safeSupport = escapeHtml(support);

    return `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${PAGE};padding:32px 16px;">
  <tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background-color:#ffffff;border:1px solid ${BORDER};border-radius:20px;overflow:hidden;font-family:Inter,Arial,Helvetica,sans-serif;">

      <!-- Who this is from -->
      <tr>
        <td style="background-color:${INK};padding:20px 28px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
            <td>
              <div style="font-size:18px;font-weight:bold;color:#ffffff;letter-spacing:-0.01em;">${PRODUCT_NAME}</div>
              <div style="margin-top:2px;font-size:11px;color:#9CA3AF;">${PRODUCT_TAGLINE}</div>
            </td>
            <td align="right">
              <span style="display:inline-block;background-color:${GREEN};color:#ffffff;font-size:11px;font-weight:bold;padding:6px 12px;border-radius:999px;">ফ্রি ট্রায়াল চালু</span>
            </td>
          </tr></table>
        </td>
      </tr>

      <!-- The length and the end date, which are the whole point of the email -->
      <tr>
        <td style="padding:28px 28px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${INK_SOFT};border-radius:16px;">
            <tr>
              <td style="padding:26px;">
                <div style="font-size:12px;font-weight:bold;color:#86EFAC;">আপনার ফ্রি ট্রায়াল শুরু হয়েছে</div>
                <div style="margin-top:8px;font-size:30px;font-weight:bold;color:#ffffff;">${bnDays} দিন ফ্রি</div>
                ${bnExpiry
            ? `<div style="margin-top:10px;font-size:13px;color:#9CA3AF;">ট্রায়াল চলবে <span style="color:#ffffff;font-weight:bold;">${bnExpiry}</span> পর্যন্ত</div>`
            : ""}
              </td>
            </tr>
          </table>
        </td>
      </tr>

      <!-- What it means, in plain words -->
      <tr>
        <td style="padding:24px 28px 0;">
          <p style="margin:0;font-size:15px;color:${BODY};line-height:1.7;">${name ? `প্রিয় ${name},` : "আসসালামু আলাইকুম,"}</p>
          <p style="margin:12px 0 0;font-size:15px;color:${BODY};line-height:1.7;">
            ${PRODUCT_NAME}-এ স্বাগতম! ${business ? `<strong>${business}</strong>-এর জন্য আপনার` : "আপনার"} <strong>${bnDays} দিনের ফ্রি ট্রায়াল</strong> চালু হয়ে গেছে।
            আপনাকে আর কিছুই করতে হবে না - কোনো পেমেন্ট নয়, কোনো অনুমোদনের অপেক্ষা নয়। এখনই লগইন করে সব ফিচার ব্যবহার শুরু করুন।
          </p>
          <p style="margin:12px 0 0;font-size:13px;color:${MUTED};line-height:1.6;">
            Your ${days}-day free trial of ${PRODUCT_NAME} has started${enExpiry ? ` and runs until ${enExpiry}` : ""}. There is nothing to pay and nothing to approve - just sign in.
          </p>
        </td>
      </tr>

      <!-- The way in -->
      <tr>
        <td align="center" style="padding:24px 28px 0;">
          <a href="${PRODUCT_URL}" style="display:inline-block;background-color:${INK};color:#ffffff;font-size:15px;font-weight:bold;text-decoration:none;padding:13px 30px;border-radius:999px;">সফটওয়্যার ব্যবহার শুরু করুন</a>
        </td>
      </tr>

      <!-- A human, named in the body rather than buried in the footer -->
      <tr>
        <td style="padding:24px 28px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${SURFACE};border:1px solid ${BORDER};border-radius:14px;">
            <tr>
              <td style="padding:16px 18px;">
                <div style="font-size:12px;font-weight:bold;color:${MUTED};">সাহায্য লাগবে?</div>
                <div style="margin-top:6px;font-size:15px;color:${BODY};line-height:1.7;">
                  কল বা WhatsApp করুন
                  <a href="${telHref(support)}" style="color:${INK};font-weight:bold;text-decoration:none;">${safeSupport}</a>
                  নম্বরে - আমরা সব কিছু দেখিয়ে দেব।
                </div>
              </td>
            </tr>
          </table>
        </td>
      </tr>

      <tr>
        <td style="padding:22px 28px 28px;">
          <div style="border-top:1px solid ${BORDER};padding-top:16px;font-size:12px;color:${MUTED};line-height:1.6;">
            আপনি ${PRODUCT_NAME}-এ রেজিস্ট্রেশন করেছেন বলে এই ইমেইলটি পাঠানো হয়েছে।
          </div>
        </td>
      </tr>

    </table>
  </td></tr>
</table>`;
};
