import type { GenerateQrResponse } from '@/src/types/instructorOps';

export type QrTiming = { expiresAt: number; totalSeconds: number };

/**
 * When to treat a generated class QR as expired, from the server's reply alone.
 * The minutes field can change while the request is in flight, so it is never
 * used here. The signed expiry is what the server enforces, so the countdown
 * ends exactly then whenever the reply carries it. Only a reply without one
 * falls back to the granted minutes, counted from when the request was sent.
 */
export const getQrTiming = (
  response: Pick<GenerateQrResponse, 'validMinutes' | 'expiresAt'>,
  requestStartedAt: number,
): QrTiming | null => {
  const signed = response.expiresAt ? Date.parse(response.expiresAt) : Number.NaN;
  const minutes = Number(response.validMinutes);
  let expiresAt: number;
  if (Number.isFinite(signed)) {
    expiresAt = signed;
  } else if (Number.isFinite(minutes) && minutes > 0) {
    expiresAt = requestStartedAt + minutes * 60 * 1000;
  } else {
    return null;
  }
  return { expiresAt, totalSeconds: Math.max(1, Math.round((expiresAt - requestStartedAt) / 1000)) };
};
