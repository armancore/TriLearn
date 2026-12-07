import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import Constants from 'expo-constants';

import { API_BASE_URL } from '@/src/constants/config';
import { refreshAccessToken, logout as revokeSession } from '@/src/services/auth.service';
import { APP_PLATFORM, CLIENT_TYPE } from '@/src/services/mobileClientSignature';
import { isSessionRejected } from '@/src/services/sessionErrors';
import { updateSocketToken } from '@/src/services/socket.service';
import { useAuthStore } from '@/src/store/auth.store';
import type { RefreshTokenResponse } from '@/src/types/auth';

interface RetryableRequestConfig extends InternalAxiosRequestConfig {
  _retry?: boolean;
  _sessionVersion?: number;
}

let refreshPromise: Promise<RefreshTokenResponse> | null = null;
let refreshVersion: number | null = null;
const APP_VERSION = Constants.expoConfig?.version ?? '1.0.0';

export const resetRefreshState = (): void => {
  refreshPromise = null;
  refreshVersion = null;
};

/**
 * Exchanges the saved refresh token for a new access token, sharing one request
 * between every caller that needs it. Resolves to the new access token.
 * Callers must check that a refresh token exists first.
 */
export const refreshSessionToken = async (): Promise<string> => {
  const authState = useAuthStore.getState();
  const savedRefreshToken = authState.refreshToken;
  if (!savedRefreshToken) throw new Error('Please log in again.');
  try {
    if (!refreshPromise || refreshVersion !== authState.sessionVersion) {
      refreshVersion = authState.sessionVersion;
      refreshPromise = refreshAccessToken(savedRefreshToken);
    }

    const refreshed = await refreshPromise;
    if (useAuthStore.getState().sessionVersion !== authState.sessionVersion) {
      await revokeSession(refreshed.accessToken, refreshed.refreshToken ?? savedRefreshToken, null).catch(() => {});
      throw new Error('Session changed');
    }

    authState.setTokens({
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? savedRefreshToken,
    });
    updateSocketToken(refreshed.accessToken);
    refreshPromise = null;
    return refreshed.accessToken;
  } catch (refreshError) {
    refreshPromise = null;
    if (useAuthStore.getState().sessionVersion !== authState.sessionVersion) throw refreshError;
    // Only a definitive refusal signs the user out. A dropped connection,
    // 429 or 503 keeps the saved session so the next request can refresh.
    if (isSessionRejected(refreshError)) {
      authState.clearSession();
    }
    throw refreshError;
  }
};

export const api = axios.create({
  baseURL: API_BASE_URL,
  timeout: 15000,
  withCredentials: false,
  headers: {
    'X-Client-Type': CLIENT_TYPE,
    'X-Client-Version': APP_VERSION,
    'X-App-Version': APP_VERSION,
    'X-App-Platform': APP_PLATFORM,
  },
});

api.interceptors.request.use((config) => {
  const state = useAuthStore.getState();
  const token = state.accessToken;
  const request = config as RetryableRequestConfig;
  if (request._sessionVersion !== undefined && request._sessionVersion !== state.sessionVersion) throw new Error('Session changed');
  request._sessionVersion = state.sessionVersion;

  if (token) {
    config.headers = config.headers ?? {};
    (config.headers as Record<string, string>).Authorization = `Bearer ${token}`;
  }

  config.headers = config.headers ?? {};
  (config.headers as Record<string, string>)['X-Client-Type'] = CLIENT_TYPE;
  (config.headers as Record<string, string>)['X-Client-Version'] = APP_VERSION;
  (config.headers as Record<string, string>)['X-App-Version'] = APP_VERSION;
  (config.headers as Record<string, string>)['X-App-Platform'] = APP_PLATFORM;

  return config;
});

api.interceptors.response.use(
  (response) => {
    const version = (response.config as RetryableRequestConfig)._sessionVersion;
    if (version !== undefined && version !== useAuthStore.getState().sessionVersion) return Promise.reject(new Error('Session changed'));
    return response;
  },
  async (error: AxiosError) => {
    const originalRequest = error.config as RetryableRequestConfig | undefined;
    const authState = useAuthStore.getState();
    if (originalRequest?._sessionVersion !== undefined && originalRequest._sessionVersion !== authState.sessionVersion) return Promise.reject(error);

    if (error.response?.status === 426) {
      authState.clearSession();
      refreshPromise = null;
      return Promise.reject(error);
    }

    if (error.response?.status !== 401 || !originalRequest || originalRequest._retry) {
      return Promise.reject(error);
    }

    if (!authState.refreshToken) {
      authState.clearSession();
      return Promise.reject(error);
    }

    originalRequest._retry = true;

    try {
      const accessToken = await refreshSessionToken();

      originalRequest.headers = originalRequest.headers ?? {};
      (originalRequest.headers as Record<string, string>).Authorization = `Bearer ${accessToken}`;
      (originalRequest.headers as Record<string, string>)['X-Client-Type'] = CLIENT_TYPE;
      (originalRequest.headers as Record<string, string>)['X-Client-Version'] = APP_VERSION;
      (originalRequest.headers as Record<string, string>)['X-App-Version'] = APP_VERSION;
      (originalRequest.headers as Record<string, string>)['X-App-Platform'] = APP_PLATFORM;

      return api(originalRequest);
    } catch (refreshError) {
      return Promise.reject(refreshError);
    }
  },
);
