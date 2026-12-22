import z from "zod";
import { passwordSchema } from "../../utils/password.js";
import { BD_PHONE_MESSAGE, normalizeBdPhone } from "../../shared/bdPhone.js";

export const registerOwnerZodSchema = z.object({
    fullName: z.string("Full name must be string").min(2, "Full name must be at least 2 characters").max(100, "Full name must be at most 100 characters"),
    businessName: z.string("Business name must be string").min(2, "Business name must be at least 2 characters").max(150, "Business name must be at most 150 characters"),
    /**
     * Eleven digits, and stored that way whatever the owner typed.
     *
     * "At least 6 characters" is what a length check looks like when nobody
     * has decided what a phone number is: ten digits registered accounts, and
     * a workspace whose owner cannot be telephoned cannot be supported,
     * chased for a renewal, or shown to be real.
     */
    phone: z.string("Phone must be string")
        .transform((value) => normalizeBdPhone(value))
        .refine((value) => value !== "", BD_PHONE_MESSAGE),
    email: z.email("Email must be a valid email address"),
    password: passwordSchema(),
    address: z.string("Address must be string").optional(),
    // "sms" sends the confirmation code by text message. The phone app's
    // installed builds send nothing here and keep getting the emailed code.
    otpChannel: z.enum(["sms", "email"], "otpChannel must be sms or email").optional(),
});

export const loginZodSchema = z.object({
    email: z.email("Email must be a valid email address"),
    password: z.string("Password must be string").min(1, "Password is required"),
});

// The 6-digit code the user copies from their inbox.
export const verifyOtpZodSchema = z.object({
    email: z.email("Email must be a valid email address"),
    otp: z.string("OTP must be string").length(6, "OTP must be exactly 6 digits"),
});

export const resendOtpZodSchema = z.object({
    email: z.email("Email must be a valid email address"),
});

// Forgot password: request a reset code by email.
export const forgotPasswordZodSchema = z.object({
    email: z.email("Email must be a valid email address"),
});

// Reset password: the emailed code + the new password.
export const resetPasswordZodSchema = z.object({
    email: z.email("Email must be a valid email address"),
    otp: z.string("OTP must be string").length(6, "OTP must be exactly 6 digits"),
    password: passwordSchema(),
});

// ---------------------------------------------------------------------------
// Signing in with a phone number - see auth.signin.service.ts.
// ---------------------------------------------------------------------------

// What was typed into "phone number or email". Read properly by
// shared/loginIdentifier.ts; here it only has to be a short string.
const identifier = z.string("Phone number or email must be string").trim().min(1, "Phone number or email is required").max(200, "Too long");
const sixDigits = z.string("Code must be string").regex(/^\d{6}$/, "The code is 6 digits");
// Not passwordSchema(): that is the rule for CHOOSING a password. A sign-in
// only has to carry one, and an account from before the rule tightened must
// still be able to type the password it has.
const currentPassword = z.string("Password must be string").min(1, "Password is required").max(200, "Password is too long");

export const loginStartZodSchema = z.object({ identifier });

export const loginOtpZodSchema = z.object({
    phone: z.string("Phone must be string").trim().min(1, "Phone number is required").max(40, "Too long"),
    otp: sixDigits,
});

export const loginPasswordZodSchema = z.object({
    identifier,
    password: currentPassword,
    otp: sixDigits.optional(),
    channel: z.enum(["sms", "email"], "channel must be sms or email").optional(),
});

export const forgotPasswordAnyZodSchema = z.object({ identifier });

export const resetPasswordAnyZodSchema = z.object({
    identifier,
    otp: sixDigits,
    password: passwordSchema(),
});

export const twoFactorZodSchema = z.object({
    enabled: z.boolean("enabled must be true or false"),
    password: currentPassword,
});

export const loginPhoneRequestZodSchema = z.object({
    phone: z.string("Phone must be string").trim().min(1, "Phone number is required").max(40, "Too long"),
    password: currentPassword,
});

export const loginPhoneConfirmZodSchema = z.object({
    phone: z.string("Phone must be string").trim().min(1, "Phone number is required").max(40, "Too long"),
    otp: sixDigits,
});
