import { Request, Response } from "express";
import status from "http-status";
import { IRequestUser } from "../../interfaces/requestUser.interface.js";
import catchAsync from "../../shared/catchAsync.js";
import { sendResponse } from "../../shared/sendResponse.js";
import { deliverSession } from "./auth.controller.js";
import { AuthSignInService } from "./auth.signin.service.js";

// The routes for signing in with a phone number. Each service call answers in
// one of two shapes: a session (carrying accessToken), handed over as cookies
// or as tokens by deliverSession exactly as the email routes do it; or a
// "what comes next" object ({ next: "otp" | "password", ... }), passed
// through as it is.

type Session = Parameters<typeof deliverSession>[2] & {
    user: unknown;
    profile: unknown;
    subscription: unknown;
};

const isSession = (result: object): result is Session => "accessToken" in result;

const sendSession = (req: Request, res: Response, result: Session, message: string) => {
    const session = deliverSession(req, res, result);
    sendResponse(res, {
        success: true,
        httpStatus: status.OK,
        message,
        data: {
            user: result.user,
            profile: result.profile,
            subscription: result.subscription,
            ...session,
        },
    });
};

const codeSentMessage = (channel: unknown) =>
    channel === "email" ? "A verification code has been sent to your email" : "A verification code has been sent to your phone";

const loginStart = catchAsync(async (req: Request, res: Response) => {
    const result = await AuthSignInService.loginStart(req.body.identifier, req.ip ?? "");

    sendResponse(res, {
        success: true,
        httpStatus: status.OK,
        message: result.next === "otp" ? codeSentMessage(result.channel) : "Enter your password to continue",
        data: result,
    });
});

const loginWithOtp = catchAsync(async (req: Request, res: Response) => {
    const result = await AuthSignInService.loginWithOtp(req.body.phone, req.body.otp);
    sendSession(req, res, result, "Logged in successfully");
});

const loginWithPassword = catchAsync(async (req: Request, res: Response) => {
    const result = await AuthSignInService.loginWithPassword(req.body, req.ip ?? "");

    if (isSession(result)) {
        sendSession(req, res, result, "Logged in successfully");
        return;
    }

    // The password was right and a code is needed as well; it has been sent.
    sendResponse(res, {
        success: true,
        httpStatus: status.OK,
        message: codeSentMessage(result.channel),
        data: result,
    });
});

const setTwoFactor = catchAsync(async (req: Request, res: Response) => {
    const result = await AuthSignInService.setTwoFactor(req.user as IRequestUser, req.body.enabled, req.body.password);

    sendResponse(res, {
        success: true,
        httpStatus: status.OK,
        message: req.body.enabled ? "Two-step sign-in is on" : "Two-step sign-in is off",
        data: result,
    });
});

const requestLoginPhoneChange = catchAsync(async (req: Request, res: Response) => {
    const result = await AuthSignInService.requestLoginPhoneChange(
        req.user as IRequestUser,
        req.body.phone,
        req.body.password,
        req.ip ?? "",
    );

    sendResponse(res, {
        success: true,
        httpStatus: status.OK,
        message: "A verification code has been sent to the new number",
        data: result,
    });
});

const confirmLoginPhoneChange = catchAsync(async (req: Request, res: Response) => {
    const result = await AuthSignInService.confirmLoginPhoneChange(req.user as IRequestUser, req.body.phone, req.body.otp);

    sendResponse(res, {
        success: true,
        httpStatus: status.OK,
        message: "Your sign-in number has been updated",
        data: result,
    });
});

export const AuthSignInController = {
    loginStart,
    loginWithOtp,
    loginWithPassword,
    setTwoFactor,
    requestLoginPhoneChange,
    confirmLoginPhoneChange,
};
