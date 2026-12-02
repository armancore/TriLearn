import { describe, expect, it, jest } from '@jest/globals';

import { getPushRegistration } from '@/src/services/pushToken';

type MessagingModule = NonNullable<Parameters<typeof getPushRegistration>[1]>['messaging'];

const firebaseMessaging = (token: string) => {
  const registerDeviceForRemoteMessages = jest.fn(async () => undefined);
  const module = {
    getMessaging: () => ({}),
    registerDeviceForRemoteMessages,
    getToken: async () => token,
  };
  return { module, registerDeviceForRemoteMessages };
};

describe('getPushRegistration', () => {
  it('registers the FCM token from Firebase on iOS, never the APNs device token', async () => {
    const apnsLookup = jest.fn(async () => ({ type: 'ios', data: 'apns-device-token' }));
    const { module, registerDeviceForRemoteMessages } = firebaseMessaging('fcm-ios-token');

    const registration = await getPushRegistration('ios', {
      expoNotifications: async () => ({ getDevicePushTokenAsync: apnsLookup }) as never,
      messaging: (async () => module) as unknown as MessagingModule,
    });

    expect(registration).toEqual({ token: 'fcm-ios-token', provider: 'FCM' });
    expect(registerDeviceForRemoteMessages).toHaveBeenCalled();
    expect(apnsLookup).not.toHaveBeenCalled();
  });

  it('registers nothing on iOS when Firebase is not available in this build', async () => {
    const registration = await getPushRegistration('ios', {
      messaging: (async () => null) as unknown as MessagingModule,
    });
    expect(registration).toBeNull();
  });

  it('registers nothing on iOS when Firebase is not configured', async () => {
    const registration = await getPushRegistration('ios', {
      messaging: (async () => ({
        getMessaging: () => { throw new Error('No Firebase App has been created'); },
      })) as unknown as MessagingModule,
    });
    expect(registration).toBeNull();
  });

  it('uses the FCM token from expo-notifications on Android', async () => {
    const registration = await getPushRegistration('android', {
      expoNotifications: async () => ({
        getDevicePushTokenAsync: async () => ({ type: 'android', data: 'fcm-android-token' }),
      }) as never,
    });
    expect(registration).toEqual({ token: 'fcm-android-token', provider: 'FCM' });
  });
});
