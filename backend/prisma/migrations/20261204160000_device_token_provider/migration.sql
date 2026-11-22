-- Record which push service issued each device token. iOS tokens registered so
-- far are APNs device tokens, which FCM cannot deliver to; the app now
-- registers FCM tokens on iOS as well.
CREATE TYPE "PushProvider" AS ENUM ('FCM', 'APNS');

ALTER TABLE "DeviceToken" ADD COLUMN "provider" "PushProvider" NOT NULL DEFAULT 'FCM';

UPDATE "DeviceToken" SET "provider" = 'APNS' WHERE "platform" = 'IOS';
