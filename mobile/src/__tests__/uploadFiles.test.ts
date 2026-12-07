import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AuthUser } from '@/src/types/auth';
import { useAuthStore } from '@/src/store/auth.store';
import { clearDownloadedFiles, openAuthenticatedUpload } from '@/src/utils/uploadFiles';

type DownloadOptions = {
  headers?: Record<string, string>;
};

type ShareOptions = {
  mimeType?: string;
  dialogTitle?: string;
};

const mockDownloadAsync = jest.fn(
  async (_url: string, _fileUri: string, _options?: DownloadOptions) => ({ status: 200, uri: 'file://download.pdf' })
);
const mockShareAsync = jest.fn(async (_uri: string, _options?: ShareOptions) => undefined);

const mockDeleteAsync = jest.fn(async (_uri: string, _options?: unknown) => undefined);
const mockReadDirectoryAsync = jest.fn(async (_uri: string) => [] as string[]);

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file://documents/',
  cacheDirectory: 'file://cache/',
  downloadAsync: (url: string, fileUri: string, options?: DownloadOptions) => mockDownloadAsync(url, fileUri, options),
  deleteAsync: (uri: string, options?: unknown) => mockDeleteAsync(uri, options),
  makeDirectoryAsync: jest.fn(async () => undefined),
  readDirectoryAsync: (uri: string) => mockReadDirectoryAsync(uri),
}));

jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn(async () => true),
  shareAsync: (uri: string, options?: ShareOptions) => mockShareAsync(uri, options),
}));

const mockOpenBrowserAsync = jest.fn(async (_url: string) => ({ type: 'opened' }));

jest.mock('expo-web-browser', () => ({
  openBrowserAsync: (url: string) => mockOpenBrowserAsync(url),
}));

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined),
}));

jest.mock('@/src/services/queryClient', () => ({
  queryClient: {
    cancelQueries: jest.fn(), clear: jest.fn(),
  },
}));

const mockRefreshSessionToken = jest.fn(async () => 'renewed-access-token');

jest.mock('@/src/services/api', () => ({
  refreshSessionToken: () => mockRefreshSessionToken(),
}));

jest.mock('@/src/constants/config', () => ({
  BACKEND_ORIGIN: 'https://api.trilearn.test',
}));

const testUser: AuthUser = {
  id: 'user-1',
  name: 'Test User',
  email: 'test@example.com',
  role: 'STUDENT',
  mustChangePassword: false,
  profileCompleted: true,
};

describe('openAuthenticatedUpload', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    useAuthStore.setState({
      user: testUser,
      accessToken: 'student-access-token',
      refreshToken: 'refresh-token',
      isHydrated: true,
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('opens external material in the browser instead of downloading it', async () => {
    await openAuthenticatedUpload('https://cdn.example.com/materials/week-1.pdf');

    expect(mockOpenBrowserAsync).toHaveBeenCalledWith('https://cdn.example.com/materials/week-1.pdf');
    expect(mockDownloadAsync).not.toHaveBeenCalled();
  });

  it('sends the bearer token only for protected backend upload URLs', async () => {
    await openAuthenticatedUpload('/api/v1/uploads/week-1.pdf');

    expect(mockDownloadAsync).toHaveBeenCalledWith(
      'https://api.trilearn.test/api/v1/uploads/week-1.pdf',
      expect.any(String),
      {
        headers: {
          Authorization: 'Bearer student-access-token',
        },
      }
    );
  });

  it('renews an expired access token once and downloads again', async () => {
    mockDownloadAsync.mockImplementationOnce(async () => ({ status: 401, uri: 'file://download.pdf' }));

    await openAuthenticatedUpload('/api/v1/uploads/week-1.pdf');

    expect(mockRefreshSessionToken).toHaveBeenCalledTimes(1);
    expect(mockDownloadAsync).toHaveBeenCalledTimes(2);
    expect(mockDownloadAsync.mock.calls[1]?.[2]).toEqual({ headers: { Authorization: 'Bearer renewed-access-token' } });
    expect(mockShareAsync).toHaveBeenCalled();
  });

  it('asks the user to sign in again when the renewed token is refused too', async () => {
    mockDownloadAsync
      .mockImplementationOnce(async () => ({ status: 401, uri: 'file://download.pdf' }))
      .mockImplementationOnce(async () => ({ status: 401, uri: 'file://download.pdf' }));

    await expect(openAuthenticatedUpload('/api/v1/uploads/week-1.pdf')).rejects.toThrow('log in again');

    expect(mockRefreshSessionToken).toHaveBeenCalledTimes(1);
    expect(mockShareAsync).not.toHaveBeenCalled();
  });

  it('downloads into the cache folder rather than backed-up documents', async () => {
    await openAuthenticatedUpload('/api/v1/uploads/week-1.pdf');

    expect(mockDownloadAsync.mock.calls[0]?.[1]).toMatch(/^file:\/\/cache\/trilearn-downloads\/\d+_week-1\.pdf$/);
  });

  it('discards a download when the session ends while the share sheet is being prepared', async () => {
    const Sharing = jest.requireMock('expo-sharing') as { isAvailableAsync: jest.Mock<() => Promise<boolean>> };
    Sharing.isAvailableAsync.mockImplementationOnce(async () => {
      useAuthStore.getState().logout();
      return true;
    });

    await expect(openAuthenticatedUpload('/api/v1/uploads/report.pdf')).rejects.toThrow('signed out');

    expect(mockShareAsync).not.toHaveBeenCalled();
  });

  it('discards a download that finishes after its session ended', async () => {
    mockDownloadAsync.mockImplementationOnce(async (_url, fileUri) => {
      // The user signs out while the file is still downloading.
      useAuthStore.getState().logout();
      return { status: 200, uri: fileUri };
    });

    await expect(openAuthenticatedUpload('/api/v1/uploads/report.pdf')).rejects.toThrow('signed out');

    expect(mockShareAsync).not.toHaveBeenCalled();
    expect(mockDeleteAsync).toHaveBeenCalledWith(mockDownloadAsync.mock.calls[0]?.[1], { idempotent: true });
  });
});

describe('clearDownloadedFiles', () => {
  it('removes the downloads folder and files left in documents by older versions', async () => {
    mockReadDirectoryAsync.mockResolvedValueOnce(['1712345678901_notes.pdf', 'settings.json']);

    await clearDownloadedFiles();

    const deleted = mockDeleteAsync.mock.calls.map(([uri]) => uri);
    expect(deleted).toContain('file://cache/trilearn-downloads/');
    expect(deleted).toContain('file://documents/1712345678901_notes.pdf');
    expect(deleted).not.toContain('file://documents/settings.json');
  });
});
