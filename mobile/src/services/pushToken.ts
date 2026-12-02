// The server delivers pushes through Firebase Cloud Messaging only, so every
// device registers an FCM registration token:
// - Android: expo-notifications returns the FCM token directly.
// - iOS: expo-notifications would return an APNs device token, which FCM
//   cannot deliver to, so the token comes from Firebase Messaging instead.
// Returns null when no FCM token can be obtained (for example a build made
// without the Firebase config files); the device is then not registered.

export type PushRegistration = { token: string; provider: 'FCM' };

type Messaging = typeof import('@react-native-firebase/messaging');

const loadMessaging = async (): Promise<Messaging | null> => {
  try {
    return await import('@react-native-firebase/messaging');
  } catch {
    return null;
  }
};

export const getPushRegistration = async (
  platform: string,
  loaders: {
    expoNotifications?: () => Promise<Pick<typeof import('expo-notifications'), 'getDevicePushTokenAsync'>>;
    messaging?: () => Promise<Messaging | null>;
  } = {},
): Promise<PushRegistration | null> => {
  if (platform === 'android') {
    const Notifications = await (loaders.expoNotifications ?? (() => import('expo-notifications')))();
    const response = await Notifications.getDevicePushTokenAsync();
    const token = String(response.data || '');
    return token ? { token, provider: 'FCM' } : null;
  }

  if (platform === 'ios') {
    const firebase = await (loaders.messaging ?? loadMessaging)();
    if (!firebase) {
      return null;
    }
    try {
      const messaging = firebase.getMessaging();
      await firebase.registerDeviceForRemoteMessages(messaging);
      const token = await firebase.getToken(messaging);
      return token ? { token, provider: 'FCM' } : null;
    } catch {
      // Firebase is not configured in this build (no GoogleService-Info.plist).
      return null;
    }
  }

  return null;
};
