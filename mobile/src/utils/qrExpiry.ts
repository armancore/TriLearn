import type { GenerateQrResponse } from '@/src/types/instructorOps';

export type QrTiming = { expiresAt: number; totalSeconds: number };

/**
 * When to treat a generated class QR as expired, from the server's reply alone.
 * The minutes field can change while the request is in flight, so it is never
 * used here. The countdown starts from when the request was sent, so it ends
 * no later than the signed expiry even on a slow network, and the signed
 * expiry time caps it in case the server granted less than expected.
 */
export const getQrTiming = (
  response: Pick<GenerateQrResponse, 'validMinutes' | 'expiresAt'>,
  requestStartedAt: number,
): QrTiming | null => {
  const minutes = Number(response.validMinutes);
  const candidates: number[] = [];
  if (Number.isFinite(minutes) && minutes > 0) candidates.push(requestStartedAt + minutes * 60 * 1000);
  const signed = response.expiresAt ? Date.parse(response.expiresAt) : Number.NaN;
  if (Number.isFinite(signed)) candidates.push(signed);
  if (candidates.length === 0) return null;
  const expiresAt = Math.min(...candidates);
  return { expiresAt, totalSeconds: Math.max(1, Math.round((expiresAt - requestStartedAt) / 1000)) };
};
