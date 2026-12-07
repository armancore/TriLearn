import { beforeEach, describe, expect, it } from '@jest/globals';

import { useNotificationsStore } from '@/src/store/notifications.store';
import type { NotificationItem } from '@/src/types/notification';

const item = (id: string, createdAt: string, isRead = false): NotificationItem => ({
  id, title: id, message: id, isRead, createdAt, type: 'GENERAL',
});

describe('notifications store', () => {
  beforeEach(() => useNotificationsStore.getState().reset());

  it('shows the server unread count, not the count of loaded items', () => {
    useNotificationsStore.getState().setNotifications([item('a', '2026-12-01T00:00:00Z')], 37);
    expect(useNotificationsStore.getState().unreadCount).toBe(37);
  });

  it('keeps a live arrival that a fetch has not reached yet', () => {
    const store = useNotificationsStore.getState();
    store.addNotification(item('live', '2026-12-05T00:00:00Z'));
    store.setNotifications([item('a', '2026-12-01T00:00:00Z')], 2);
    expect(useNotificationsStore.getState().items.map((entry) => entry.id)).toEqual(['live', 'a']);
  });

  it('applies the read of one notification once, whichever path reports it first', () => {
    const store = useNotificationsStore.getState();
    store.setNotifications([item('a', '2026-12-01T00:00:00Z'), item('b', '2026-12-02T00:00:00Z')], 5);
    store.markAsRead('a', 4);
    store.markAsRead('a');
    store.markAsRead('a', 4);
    expect(useNotificationsStore.getState().unreadCount).toBe(4);
  });
});
