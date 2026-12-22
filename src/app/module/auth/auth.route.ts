import { Router } from "express";
import { checkAuth } from "../../middleware/checkAuth.js";
import { authAttemptLimiter, authEmailLimiter, otpLoginLimiter, passwordLoginLimiter, registerLimiter, sessionLimiter, smsCodeLimiter } from "../../middleware/rateLimit.js";
import { validateRequest } from "../../middleware/validateRequest.js";
import { AuthController } from "./auth.controller.js";
import { AuthSignInController } from "./auth.signin.controller.js";
import {
    forgotPasswordAnyZodSchema,
    forgotPasswordZodSchema,
    loginOtpZodSchema,
    loginPasswordZodSchema,
    loginPhoneConfirmZodSchema,
    loginPhoneRequestZodSchema,
    loginStartZodSchema,
    loginZodSchema,
    registerOwnerZodSchema,
    resendOtpZodSchema,
    resetPasswordAnyZodSchema,
    resetPasswordZodSchema,
    twoFactorZodSchema,
    verifyOtpZodSchema,
} from "./auth.validation.js";

const router = Router();

// Every unauthenticated route here is rate limited - see middleware/rateLimit.ts
// for the reasoning and the numbers. The limits sit above normal use, so a
// customer signing in never meets them.
router.post("/register", registerLimiter, validateRequest(registerOwnerZodSchema), AuthController.registerOwner);
router.post("/login", authAttemptLimiter, validateRequest(loginZodSchema), AuthController.loginUser);
// Email OTP verification (step 2 of register / unverified login)
router.post("/verify-otp", authAttemptLimiter, validateRequest(verifyOtpZodSchema), AuthController.verifyOtp);
router.post("/resend-otp", authEmailLimiter, validateRequest(resendOtpZodSchema), AuthController.resendOtp);
// Forgot / reset password (email OTP)
router.post("/forgot-password", authEmailLimiter, validateRequest(forgotPasswordZodSchema), AuthController.forgotPassword);
router.post("/reset-password", authAttemptLimiter, validateRequest(resetPasswordZodSchema), AuthController.resetPassword);

// Signing in with a phone number (auth.signin.service.ts). The routes above
// stay exactly as they were for the phone app's installed builds.
//   /login/start     a number or an email -> the code screen, or the password box
//   /login/otp       the number and the code texted to it
//   /login/password  the password - and, sent again with the code, both
router.post("/login/start", smsCodeLimiter, validateRequest(loginStartZodSchema), AuthSignInController.loginStart);
router.post("/login/otp", otpLoginLimiter, validateRequest(loginOtpZodSchema), AuthSignInController.loginWithOtp);
router.post("/login/password", passwordLoginLimiter, validateRequest(loginPasswordZodSchema), AuthSignInController.loginWithPassword);
// Forgot / reset password by phone number or email.
router.post("/password/forgot", smsCodeLimiter, validateRequest(forgotPasswordAnyZodSchema), AuthController.forgotPassword);
router.post("/password/reset", authAttemptLimiter, validateRequest(resetPasswordAnyZodSchema), AuthController.resetPassword);
// Settings > Security, for whoever is signed in.
router.put("/two-factor", checkAuth(), validateRequest(twoFactorZodSchema), AuthSignInController.setTwoFactor);
router.post("/login-phone/request", checkAuth(), smsCodeLimiter, validateRequest(loginPhoneRequestZodSchema), AuthSignInController.requestLoginPhoneChange);
router.post("/login-phone/confirm", checkAuth(), authAttemptLimiter, validateRequest(loginPhoneConfirmZodSchema), AuthSignInController.confirmLoginPhoneChange);

router.get("/me", checkAuth(), AuthController.getMe);
router.post("/refresh-token", sessionLimiter, AuthController.refreshToken);
router.post("/logout", sessionLimiter, AuthController.logoutUser);
router.post("/touch-activity", checkAuth(), AuthController.touchActivity);

export const AuthRoutes = router;
