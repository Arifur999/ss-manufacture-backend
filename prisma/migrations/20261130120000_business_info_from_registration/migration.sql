-- Give every owner who has no Business Info the one they registered with.
--
-- Registration now fills Business Info from what the owner typed there. The
-- owners who registered before that have no row at all, so their profile menu
-- opens an empty form and their invoices are headed "My Furniture". This
-- writes for them what registration would have written.
--
-- Only where there is no row. An owner who has opened Business Info and saved
-- it - even once, even with different details - is left exactly as they are.
--
-- The name, email and address come from the subscription row registration
-- created; the phone from the owner's user row.

INSERT INTO business_settings (id, owner_id, name_bn, name_en, phone, email, address, updated_at)
SELECT
    gen_random_uuid()::text,
    s.owner_id,
    BTRIM(s.business_name),
    BTRIM(s.business_name),
    BTRIM(COALESCE(u.phone, '')),
    BTRIM(COALESCE(NULLIF(s.owner_email, ''), u.email, '')),
    BTRIM(COALESCE(s.address, '')),
    NOW()
FROM owner_subscriptions s
JOIN users u ON u.id = s.owner_id
WHERE BTRIM(COALESCE(s.business_name, '')) <> ''
  AND NOT EXISTS (SELECT 1 FROM business_settings b WHERE b.owner_id = s.owner_id);
