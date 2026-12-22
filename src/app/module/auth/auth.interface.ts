export interface IRegisterOwnerPayload {
    fullName: string;
    businessName: string;
    phone: string;
    email: string;
    password: string;
    address?: string;
    /** "sms" asks for the confirmation code by text message; absent means the emailed code. */
    otpChannel?: "sms" | "email";
}

export interface ILoginPayload {
    email: string;
    password: string;
}
