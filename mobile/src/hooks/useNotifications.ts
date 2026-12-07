import { useEffect } from 'react';
import { Platform } from 'react-native';

import { useInfiniteQuery } from '@tanstack/react-query';

import { api } from '@/src/services/api';
import { useAuth } from '@/src/hooks/useAuth';
import { useAuthStore } from '@/src/store/auth.store';
import { useNotificationsStore } from '@/src/store/notifications.store';
import { isPushUnsupportedRuntime } from '@/src/services/pushNotifications';
import { getPushRegistration } from '@/src/services/pushToken';
import type { NotificationsResponse } from '@/src/types/notification';

const PAGE_SIZE = 20;

const devicePlatform = Platform.select({
  android: 'ANDROID',
  ios: 'IOS',
} as const);

export const useNotifications = () => {
  const { isAuthenticated } = useAuth();
  const sessionVersion = useAuthStore((state) => state.sessionVersion);
  const storedPushToken = useAuthStore((state) => state.pushToken);
  const setPushToken = useAuthStore((state) => state.setPushToken);
  const items = useNotificationsStore((state) => state.items);
  const markAsReadInStore = useNotificationsStore((state) => state.markAsRead);
  const markAllAsReadInStore = useNotificationsStore((state) => state.markAllAsRead);
  const unreadCount = useNotificationsStore((state) => state.unreadCount);
  const setNotifications = useNotificationsStore((state) => state.setNotifications);

  const query = useInfiniteQuery({
    queryKey: ['notifications', sessionVersion],
    queryFn: async ({ pageParam }) => {
      const response = await api.get<NotificationsResponse>('/notifications', {
        params: { page: pageParam, limit: PAGE_SIZE },
      });
      return response.data;
    },
    initialPageParam: 1,
    getNextPageParam: (lastPage) => (
      lastPage.page * lastPage.limit < lastPage.total ? lastPage.page + 1 : undefined
    ),
    enabled: isAuthenticated,
  });

  useEffect(() => {
    const pages = query.data?.pages;
    if (isAuthenticated && useAuthStore.getState().sessionVersion === sessionVersion && pages?.length) {
      // The most recently fetched page carries the freshest unread count.
      const latest = pages.reduce((newest, page) => (page.page > newest.page ? page : newest), pages[0]);
      setNotifications(pages.flatMap((page) => page.notifications), latest.unreadCount);
    }
  }, [isAuthenticated, query.data, sessionVersion, setNotifications]);

  useEffect(() => {
    if (!isAuthenticated || isPushUnsupportedRuntime || !devicePlatform) {
      return undefined;
    }

    let isMounted = true;

    const registerDeviceToken = async () => {
      const Notifications = await import('expo-notifications');
      const existingPermissions = await Notifications.getPermissionsAsync();
      const finalPermissions = existingPermissions.granted
        ? existingPermissions
        : await Notifications.requestPermissionsAsync();

      if (!finalPermissions.granted) {
        return;
      }

      const registration = await getPushRegistration(Platform.OS);
      const token = registration?.token ?? '';

      if (!registration || !token || token === storedPushToken) {
        return;
      }

      await api.post('/notifications/device-token', {
        token,
        platform: devicePlatform,
        provider: registration.provider,
      });

      if (isMounted) {
        setPushToken(token);
      }
    };

    void registerDeviceToken().catch(() => {});

    return () => {
      isMounted = false;
    };
  }, [isAuthenticated, setPushToken, storedPushToken]);

  const markAsRead = async (id: string) => {
    const response = await api.patch<{ unreadCount?: number }>(`/notifications/${id}/read`);
    const remaining = response.data?.unreadCount;
    markAsReadInStore(id, typeof remaining === 'number' ? remaining : undefined);
  };

  const markAllAsRead = async () => {
    await api.patch('/notifications/read-all');
    markAllAsReadInStore();
    await query.refetch();
  };

  return {
    notifications: items,
    unreadCount,
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
    hasMore: Boolean(query.hasNextPage),
    isLoadingMore: query.isFetchingNextPage,
    loadMore: () => {
      if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
    },
    markAsRead,
    markAllAsRead,
  };
};
