-- Signing in with a phone number.
--
-- Three columns on users, one on otps, and a log of the codes sent by SMS.
-- Everything is added with a default, so the code that is running while this
-- applies - which knows none of it - carries on working.

-- AlterTable
ALTER TABLE "users"
    ADD COLUMN "login_phone" TEXT,
    ADD COLUMN "phone_verified" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "two_factor_enabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "otps" ADD COLUMN "channel" TEXT NOT NULL DEFAULT 'email';

-- CreateTable
CREATE TABLE "otp_sms_log" (
    "id" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "user_id" TEXT,
    "ip" TEXT NOT NULL DEFAULT '',
    "success" BOOLEAN NOT NULL DEFAULT false,
    "error" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "otp_sms_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "otp_sms_log_phone_created_at_idx" ON "otp_sms_log"("phone", "created_at");

-- CreateIndex
CREATE INDEX "otp_sms_log_created_at_idx" ON "otp_sms_log"("created_at");

-- Give each existing account its sign-in number, from the phone it already has.
--
-- The number is normalised the way shared/bdPhone.ts does it: punctuation
-- stripped, +880 / 880 / 88 and a dropped leading zero all folded to
-- 01XXXXXXXXX, and anything that is not an eleven-digit Bangladeshi mobile
-- number left out - that account keeps signing in with its email until its
-- owner sets a number.
--
-- A sign-in number can belong to one account only, and several accounts share
-- a phone today (the same person registering twice; an owner typing their own
-- number for a member of staff). One of them gets it: an owner before staff,
-- then whoever used the software most recently, then the newest account. The
-- others keep signing in with their email and password, exactly as now.
--
-- phone_verified stays false for all of them. Nobody has proved these numbers
-- by SMS, so a text message alone does not open any of these accounts until
-- the holder has confirmed the number once with their password.
WITH normalised AS (
    SELECT
        id,
        role,
        last_active,
        created_at,
        CASE
            WHEN length(digits) = 13 AND digits LIKE '880%' THEN substr(digits, 3)
            WHEN length(digits) = 12 AND digits LIKE '88%' THEN substr(digits, 3)
            WHEN length(digits) = 10 AND digits LIKE '1%' THEN '0' || digits
            ELSE digits
        END AS number
    FROM (
        SELECT id, role, last_active, created_at, regexp_replace(phone, '[^0-9]', '', 'g') AS digits
        FROM "users"
        -- Punctuation is forgiven, prose is not: "call 017... after six" is
        -- not a phone number.
        WHERE btrim(phone) ~ '^[+]?[0-9 ().-]+$'
    ) raw
),
ranked AS (
    SELECT
        id,
        number,
        ROW_NUMBER() OVER (
            PARTITION BY number
            ORDER BY
                (role::text IN ('owner', 'super_admin')) DESC,
                last_active DESC NULLS LAST,
                created_at DESC,
                id
        ) AS place
    FROM normalised
    WHERE number ~ '^01[0-9]{9}$'
)
UPDATE "users" u
SET "login_phone" = ranked.number
FROM ranked
WHERE ranked.id = u.id
  AND ranked.place = 1;

-- CreateIndex
CREATE UNIQUE INDEX "users_login_phone_key" ON "users"("login_phone");
