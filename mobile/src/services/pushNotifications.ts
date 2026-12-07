import Constants from 'expo-constants';
import type { Notification, NotificationResponse } from 'expo-notifications';
import { router, type Href } from 'expo-router';
import { Platform } from 'react-native';

import { api } from '@/src/services/api';
import { queryClient } from '@/src/services/queryClient';
import { useAuthStore } from '@/src/store/auth.store';
import { useNotificationsStore } from '@/src/store/notifications.store';
import type { NotificationItem } from '@/src/types/notification';

const notificationRouteMap: Record<string, Href> = {
  notice: '/(student)/notices',
  notices: '/(student)/notices',
  NOTICE_POSTED: '/(student)/notices',
  assignment: '/(student)/assignments',
  assignments: '/(student)/assignments',
  ASSIGNMENT_DUE: '/(student)/assignments',
  material: '/(student)/materials',
  materials: '/(student)/materials',
  marks: '/(student)/marks',
  MARKS_PUBLISHED: '/(student)/marks',
  attendance: '/(student)/attendance',
  ABSENCE_TICKET_REVIEWED: '/(student)/attendance',
  routine: '/(student)/routine',
  ROUTINE_UPDATED: '/(student)/routine',
  ticket: '/(student)/tickets',
  tickets: '/(student)/tickets',
};

const allowedNotificationRoutes = new Set<string>(Object.values(notificationRouteMap) as string[]);

export const isPushUnsupportedRuntime = Platform.OS === 'web' || (Constants.appOwnership === 'expo' && Platform.OS === 'android');

const notificationRouteForType = (type: string): Href | undefined =>
  notificationRouteMap[type] ?? notificationRouteMap[type.toLowerCase()];

const routeFromLink = (link: string | null): Href | undefined => {
  if (!link?.startsWith('/')) {
    return undefined;
  }

  const normalizedLink = link.replace(/^\/(student|instructor|coordinator|admin|gatekeeper)\//, '/($1)/');
  return allowedNotificationRoutes.has(normalizedLink) ? (normalizedLink as Href) : undefined;
};

export const notificationFromExpo = (notification: Notification): NotificationItem => {
  const { content } = notification.request;
  const data = content.data ?? {};

  return {
    id: String(data.notificationId || notification.request.identifier),
    title: content.title || 'TriLearn',
    message: content.body || '',
    isRead: false,
    createdAt: new Date().toISOString(),
    type: String(data.type || 'GENERAL'),
    link: typeof data.link === 'string' && data.link.length > 0 ? data.link : null,
  };
};

export const routeForNotification = (notification: NotificationItem): Href | undefined =>
  notificationRouteForType(notification.type) ?? routeFromLink(notification.link ?? null);

// A push can arrive (or be tapped, or be replayed at startup) after the device
// has switched accounts. Only act on one addressed to the signed-in user.
export const isForSignedInAccount = (notification: Notification): boolean => {
  const signedInUserId = useAuthStore.getState().user?.id;
  const recipientId = notification.request.content.data?.recipientId;
  return Boolean(signedInUserId) && typeof recipientId === 'string' && recipientId === signedInUserId;
};

// The push's title and body are not stored. The list is reloaded from the
// server, which only returns the signed-in user's notifications.
export const handleReceivedPushNotification = (notification: Notification): void => {
  if (!isForSignedInAccount(notification)) {
    return;
  }

  void queryClient.invalidateQueries({ queryKey: ['notifications'] });
};

export const handlePushNotificationResponse = (response: NotificationResponse): void => {
  if (!isForSignedInAccount(response.notification)) {
    return;
  }

  const notification = notificationFromExpo(response.notification);
  const route = routeForNotification(notification);
  const notificationId = notification.id;

  useNotificationsStore.getState().markAsRead(notificationId);
  void queryClient.invalidateQueries({ queryKey: ['notifications'] });
  void api.patch<{ unreadCount?: number }>(`/notifications/${notificationId}/read`)
    .then((reply) => {
      const remaining = reply.data?.unreadCount;
      if (typeof remaining === 'number') useNotificationsStore.getState().setUnreadCount(remaining);
    })
    .catch(() => {});

  if (route) {
    router.push(route);
  }
};

// A tap that opens the app arrives before the saved session is restored, when
// no account is signed in yet. It waits here until the session is known, so a
// tap addressed to the restoring account is not dropped as someone else's.
let pushSessionReady = false;
let pendingResponse: { response: NotificationResponse; consume?: () => void } | null = null;
const handledResponseKeys = new Set<string>();

const responseKey = (response: NotificationResponse) => (
  `${response.notification.request.identifier}:${response.actionIdentifier ?? ''}`
);

/**
 * Takes a tap on a push. Each tap is handled once: `consume` clears the
 * platform's saved launch response, so the same tap is not replayed on the
 * next launch, and a tap reported twice (by the listener and the launch
 * lookup) is ignored the second time.
 */
export const receivePushNotificationResponse = (response: NotificationResponse, consume?: () => void): void => {
  const key = responseKey(response);
  if (handledResponseKeys.has(key)) {
    consume?.();
    return;
  }
  if (!pushSessionReady) {
    pendingResponse = { response, consume };
    return;
  }

  handledResponseKeys.add(key);
  consume?.();
  handlePushNotificationResponse(response);
};

/** Called once the saved session has been restored (or found missing). */
export const setPushSessionReady = (ready: boolean): void => {
  pushSessionReady = ready;
  if (ready && pendingResponse) {
    const { response, consume } = pendingResponse;
    pendingResponse = null;
    receivePushNotificationResponse(response, consume);
  }
};

/** Removes notifications already shown on the device, for sign-out. */
export const clearDeliveredNotifications = async (): Promise<void> => {
  if (isPushUnsupportedRuntime) {
    return;
  }

  try {
    const Notifications = await import('expo-notifications');
    await Promise.all([
      Notifications.dismissAllNotificationsAsync(),
      Notifications.setBadgeCountAsync(0),
    ]);
  } catch {
    // Nothing more to clear if notifications are unavailable.
  }
};
