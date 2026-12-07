-- An application counts as coming from its email address only once the
-- owner of that address has confirmed it. Applications made before this
-- rule are taken as confirmed, as they could be converted until now.
ALTER TABLE "StudentApplication" ADD COLUMN "emailConfirmedAt" TIMESTAMP(3);
UPDATE "StudentApplication" SET "emailConfirmedAt" = "createdAt";
