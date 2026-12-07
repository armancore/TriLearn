import { describe, expect, it, jest } from '@jest/globals';

import type { Notification, NotificationResponse } from 'expo-notifications';
import {
  handlePushNotificationResponse,
  handleReceivedPushNotification,
  isForSignedInAccount,
  receivePushNotificationResponse,
  routeForNotification,
  setPushSessionReady,
} from '@/src/services/pushNotifications';
import type { NotificationItem } from '@/src/types/notification';

jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
}));

jest.mock('@/src/services/api', () => ({
  api: { patch: jest.fn(async () => ({ data: {} })) },
}));

jest.mock('@/src/services/queryClient', () => ({
  queryClient: { invalidateQueries: jest.fn() },
}));

const mockAddNotification = jest.fn();
const mockMarkAsRead = jest.fn();
jest.mock('@/src/store/notifications.store', () => ({
  useNotificationsStore: {
    getState: () => ({
      addNotification: mockAddNotification,
      markAsRead: mockMarkAsRead,
      setUnreadCount: jest.fn(),
    }),
  },
}));

let mockSignedInUserId: string | null = 'user-b';
jest.mock('@/src/store/auth.store', () => ({
  useAuthStore: {
    getState: () => ({ user: mockSignedInUserId ? { id: mockSignedInUserId } : null }),
  },
}));

const notification = (overrides: Partial<NotificationItem>): NotificationItem => ({
  id: 'notification-1',
  title: 'Title',
  message: 'Message',
  isRead: false,
  createdAt: new Date(0).toISOString(),
  type: 'GENERAL',
  link: null,
  ...overrides,
});

describe('routeForNotification', () => {
  it('allows known notification routes from payload links', () => {
    expect(routeForNotification(notification({ link: '/student/notices' }))).toBe('/(student)/notices');
  });

  it('rejects unexpected internal routes from payload links', () => {
    expect(routeForNotification(notification({ link: '/admin/users' }))).toBeUndefined();
  });

  it('still maps known notification types without trusting the link', () => {
    expect(routeForNotification(notification({ type: 'ASSIGNMENT_DUE', link: '/admin/users' }))).toBe(
      '/(student)/assignments',
    );
  });
});

const pushFor = (recipientId?: string): Notification => ({
  date: 0,
  request: {
    identifier: 'push-1',
    content: {
      title: 'Marks published',
      body: 'Private details for the recipient',
      data: { notificationId: 'n-1', type: 'MARKS_PUBLISHED', ...(recipientId ? { recipientId } : {}) },
    },
    trigger: null,
  },
} as unknown as Notification);

describe('push notifications after an account switch', () => {
  it('ignores a push addressed to the previous account', () => {
    const { router } = jest.requireMock('expo-router') as { router: { push: jest.Mock } };
    const { api } = jest.requireMock('@/src/services/api') as { api: { patch: jest.Mock } };
    router.push.mockClear();
    api.patch.mockClear();

    handleReceivedPushNotification(pushFor('user-a'));
    handlePushNotificationResponse({ notification: pushFor('user-a') } as NotificationResponse);
    handleReceivedPushNotification(pushFor());

    expect(mockAddNotification).not.toHaveBeenCalled();
    expect(mockMarkAsRead).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('opens a push addressed to the signed-in account without storing its content', () => {
    const { router } = jest.requireMock('expo-router') as { router: { push: jest.Mock } };
    router.push.mockClear();

    handlePushNotificationResponse({ notification: pushFor('user-b') } as NotificationResponse);

    expect(mockAddNotification).not.toHaveBeenCalled();
    expect(mockMarkAsRead).toHaveBeenCalledWith('n-1');
    expect(router.push).toHaveBeenCalledWith('/(student)/marks');
  });

  it('treats only a push for the signed-in account as showable', () => {
    expect(isForSignedInAccount(pushFor('user-b'))).toBe(true);
    expect(isForSignedInAccount(pushFor('user-a'))).toBe(false);
    expect(isForSignedInAccount(pushFor())).toBe(false);
  });
});

describe('a tap that launches the app', () => {
  it('waits for the session to be restored, then is handled once and consumed', () => {
    const { router } = jest.requireMock('expo-router') as { router: { push: jest.Mock } };
    router.push.mockClear();
    const consume = jest.fn();
    const launchTap = {
      notification: { ...pushFor('user-b'), request: { ...pushFor('user-b').request, identifier: 'launch-1' } },
      actionIdentifier: 'default',
    } as unknown as NotificationResponse;

    setPushSessionReady(false);
    mockSignedInUserId = null;
    receivePushNotificationResponse(launchTap, consume);
    expect(router.push).not.toHaveBeenCalled();

    // The saved session for user-b is restored.
    mockSignedInUserId = 'user-b';
    setPushSessionReady(true);
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledTimes(1);

    // The same tap reported again (listener and launch lookup) does nothing more.
    receivePushNotificationResponse(launchTap, consume);
    expect(router.push).toHaveBeenCalledTimes(1);
  });
});
