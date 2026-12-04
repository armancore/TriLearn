import { describe, expect, it } from '@jest/globals';

import { getQrTiming } from '@/src/utils/qrExpiry';

describe('class QR timing', () => {
  const sentAt = Date.parse('2026-12-04T10:00:00.000Z');

  it('counts down the duration the server signed, not the minutes field', () => {
    // The field said 10 when the request went out, then changed; the server signed 5.
    // The countdown ends exactly at the signed expiry, not before it.
    const timing = getQrTiming({ validMinutes: 5, expiresAt: '2026-12-04T10:05:00.400Z' }, sentAt);
    expect(timing).toEqual({ expiresAt: Date.parse('2026-12-04T10:05:00.400Z'), totalSeconds: 300 });
  });

  it('falls back to the granted minutes only when the reply has no signed expiry', () => {
    expect(getQrTiming({ validMinutes: 5 }, sentAt)).toEqual({ expiresAt: sentAt + 5 * 60 * 1000, totalSeconds: 300 });
  });

  it('never runs past the signed expiry', () => {
    // A device clock behind the server would otherwise extend the countdown.
    const timing = getQrTiming({ validMinutes: 5, expiresAt: '2026-12-04T10:03:00.000Z' }, sentAt);
    expect(timing?.expiresAt).toBe(Date.parse('2026-12-04T10:03:00.000Z'));
  });

  it('gives no countdown when the reply has no expiry', () => {
    expect(getQrTiming({}, sentAt)).toBeNull();
  });
});
