-- Tokens rotated from one sign-in share a family, so logout can revoke them together.
ALTER TABLE "RefreshToken" ADD COLUMN "familyId" TEXT;

CREATE INDEX "RefreshToken_familyId_idx" ON "RefreshToken"("familyId");
