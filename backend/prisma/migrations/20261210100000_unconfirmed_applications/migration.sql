-- Applications made before confirmation was required were all marked
-- confirmed, though nobody had shown they own the email. Only those already
-- made into accounts stay confirmed; the rest wait for the owner of the
-- email to confirm them (staff can send the link again). An application
-- confirmed from a link since then has its own time and is left as it is.
UPDATE "StudentApplication"
SET "emailConfirmedAt" = NULL
WHERE "status" <> 'CONVERTED' AND "emailConfirmedAt" = "createdAt";
