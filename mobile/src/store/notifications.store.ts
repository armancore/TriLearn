import { create } from 'zustand';

import type { NotificationItem } from '@/src/types/notification';

interface NotificationsState {
  items: NotificationItem[];
  // The server's count of every unread notification, not only the loaded ones:
  // the inbox loads a page at a time, so counting the loaded items undercounts.
  unreadCount: number;
  setNotifications: (items: NotificationItem[], unreadCount: number) => void;
  setUnreadCount: (unreadCount: number) => void;
  addNotification: (item: NotificationItem) => void;
  markAsRead: (id: string, unreadCount?: number) => void;
  markAllAsRead: () => void;
  reset: () => void;
}

const newestFirst = (a: NotificationItem, b: NotificationItem) => (
  new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
);

export const useNotificationsStore = create<NotificationsState>((set) => ({
  items: [],
  unreadCount: 0,
  setNotifications: (fetched, unreadCount) =>
    set((state) => {
      // Live arrivals newer than anything fetched are kept until a fetch includes them.
      const newestFetched = fetched.reduce((latest, item) => Math.max(latest, new Date(item.createdAt).getTime()), 0);
      const fetchedIds = new Set(fetched.map((item) => item.id));
      const liveOnly = state.items.filter(
        (item) => !fetchedIds.has(item.id) && new Date(item.createdAt).getTime() > newestFetched
      );
      return { items: [...liveOnly, ...fetched].sort(newestFirst), unreadCount: Math.max(0, unreadCount) };
    }),
  setUnreadCount: (unreadCount) => set({ unreadCount: Math.max(0, unreadCount) }),
  addNotification: (item) =>
    set((state) => {
      if (state.items.some((existingItem) => existingItem.id === item.id)) {
        return state;
      }

      return {
        items: [item, ...state.items],
        unreadCount: state.unreadCount + (item.isRead ? 0 : 1),
      };
    }),
  markAsRead: (id, unreadCount) =>
    set((state) => {
      const wasUnread = state.items.some((item) => item.id === id && !item.isRead);
      const items = state.items.map((item) => (item.id === id ? { ...item, isRead: true } : item));
      // The server's remaining count wins; without one, only an item seen
      // going from unread to read lowers the count, so repeats change nothing.
      const nextCount = unreadCount ?? (wasUnread ? state.unreadCount - 1 : state.unreadCount);
      return { items, unreadCount: Math.max(0, nextCount) };
    }),
  markAllAsRead: () =>
    set((state) => ({
      items: state.items.map((item) => ({ ...item, isRead: true })),
      unreadCount: 0,
    })),
  reset: () => set({ items: [], unreadCount: 0 }),
}));
