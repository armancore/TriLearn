-- The sign-in a push registration belongs to. A later sign-out of an
-- earlier sign-in on the same phone, such as one retried after the phone
-- was offline, then leaves the newer sign-in's registration in place.
-- Registrations made before this column existed have none and are removed
-- by any sign-out of their account, as before.
ALTER TABLE "DeviceToken" ADD COLUMN "sessionId" TEXT;
