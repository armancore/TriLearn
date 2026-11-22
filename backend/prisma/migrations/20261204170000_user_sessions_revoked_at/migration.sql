-- A per-account cutoff kept in the database: access and refresh tokens issued
-- at or before it are refused. It backs up the Redis revocation records, so
-- containment does not depend on Redis being reachable.
ALTER TABLE "User" ADD COLUMN "sessionsRevokedAt" TIMESTAMP(3);
