-- 004_whatsapp_optional.sql
-- Early waitlist members joined before the form asked for a WhatsApp number.
-- Payout will ask them to add and verify one.
alter table signups alter column whatsapp drop not null;