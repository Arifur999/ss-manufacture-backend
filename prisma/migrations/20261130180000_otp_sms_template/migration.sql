-- The wording of the sign-in code SMS, editable by the super admin.
--
-- The gateway refused the built-in wording as spam on its first real send.
-- What a gateway's content filter accepts - or which template it has approved
-- for the account - cannot be known from here, so the text becomes a setting
-- that can be changed and tested without a deploy. Empty keeps the built-in
-- wording.

-- AlterTable
ALTER TABLE "platform_settings" ADD COLUMN "otp_sms_template" TEXT NOT NULL DEFAULT '';
