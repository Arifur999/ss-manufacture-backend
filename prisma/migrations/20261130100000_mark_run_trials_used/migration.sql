-- Make trial_used true for every account something has already run on.
--
-- The flag was set only by the owner's own free-trial card. A trial the super
-- admin switched on by hand (the owner edit, or "Grant +7 Days Trial") left it
-- false, so when that trial ran out the plan page still offered the free card,
-- and pressing it gave a second fourteen days. Both the website and the phone
-- app decide whether to offer the trial from this column.
--
-- "Something ran" is read off the dates: a plan that ran has an expiry after
-- its start, and an account that never started anything has the two equal.
-- Those untouched accounts keep their trial.
--
-- Nobody loses access: this changes only whether a NEW free trial may be
-- started later, not anything a running plan is read from.

UPDATE owner_subscriptions
SET trial_used = true
WHERE trial_used = false
  AND start_date IS NOT NULL
  AND expiry_date IS NOT NULL
  AND expiry_date > start_date;
