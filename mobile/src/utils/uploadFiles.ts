import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as WebBrowser from 'expo-web-browser';

import { BACKEND_ORIGIN } from '@/src/constants/config';
import { refreshSessionToken } from '@/src/services/api';
import { useAuthStore } from '@/src/store/auth.store';

const CLEANUP_DELAY_MS = 5 * 60 * 1000;
const DOWNLOADS_FOLDER = 'trilearn-downloads/';
// Earlier versions saved downloads as `<timestamp>_<name>` in the document
// directory, which is backed up and survives app restarts.
const LEGACY_DOWNLOAD_NAME = /^\d{13}_/;

const getDownloadsDirectory = () => (
  FileSystem.cacheDirectory ? `${FileSystem.cacheDirectory}${DOWNLOADS_FOLDER}` : null
);

/**
 * Removes every downloaded file. Called at startup and at sign-out so a
 * document opened by one account is not left on the device for the next.
 */
export const clearDownloadedFiles = async (): Promise<void> => {
  const downloadsDirectory = getDownloadsDirectory();
  if (downloadsDirectory) {
    await FileSystem.deleteAsync(downloadsDirectory, { idempotent: true }).catch(() => undefined);
  }

  const documentDirectory = FileSystem.documentDirectory;
  if (!documentDirectory) {
    return;
  }

  const entries = await FileSystem.readDirectoryAsync(documentDirectory).catch(() => [] as string[]);
  await Promise.all(entries
    .filter((entry) => LEGACY_DOWNLOAD_NAME.test(entry))
    .map((entry) => FileSystem.deleteAsync(`${documentDirectory}${entry}`, { idempotent: true }).catch(() => undefined)));
};

const getUploadUrl = (fileUrl: string) => {
  if (/^https?:\/\//i.test(fileUrl)) {
    return fileUrl;
  }

  const normalizedPath = fileUrl.startsWith('/') ? fileUrl : `/${fileUrl}`;
  return `${BACKEND_ORIGIN}${normalizedPath}`;
};

const isProtectedBackendUploadUrl = (url: string) => {
  try {
    const parsedUrl = new URL(url);
    const backendUrl = new URL(BACKEND_ORIGIN);

    return parsedUrl.origin === backendUrl.origin && /^\/(?:api\/v\d+\/)?uploads\//i.test(parsedUrl.pathname);
  } catch {
    return false;
  }
};

const getSafeFileName = (fileUrl: string) => {
  const pathPart = fileUrl.split('?')[0] ?? '';
  const name = pathPart.split('/').filter(Boolean).pop() || 'trilearn-file.pdf';
  return name.replace(/[^a-zA-Z0-9._-]/g, '_');
};

export const getMimeType = (filename: string): string => {
  const extension = filename.split('?')[0]?.split('.').pop()?.toLowerCase();

  const mimeTypes: Record<string, string> = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    zip: 'application/zip',
    txt: 'text/plain',
  };

  return extension ? mimeTypes[extension] ?? 'application/octet-stream' : 'application/octet-stream';
};

// A download can outlive the session that started it. Before a file is handed
// to the share sheet, the same session must still be signed in, so a shared
// device never shows the next user a document fetched for the previous one.
const isSameSession = (sessionVersion: number, accessTokenRequired: boolean) => {
  const state = useAuthStore.getState();
  return state.sessionVersion === sessionVersion && (!accessTokenRequired || Boolean(state.user && state.accessToken));
};

export const downloadFile = async (
  url: string,
  filename: string,
  accessToken?: string
): Promise<void> => {
  const sessionVersion = useAuthStore.getState().sessionVersion;
  const downloadsDirectory = getDownloadsDirectory();
  if (!downloadsDirectory) {
    throw new Error('Temporary file storage is not available on this device.');
  }

  await FileSystem.makeDirectoryAsync(downloadsDirectory, { intermediates: true }).catch(() => undefined);

  const safeFilename = getSafeFileName(filename);
  const localUri = `${downloadsDirectory}${Date.now()}_${safeFilename}`;
  let shouldScheduleCleanup = false;

  const download = (token?: string) => FileSystem.downloadAsync(
    url,
    localUri,
    token ? { headers: { Authorization: `Bearer ${token}` } } : undefined
  );

  try {
    let result = await download(accessToken);

    // An access token that expired while the screen sat idle is renewed once,
    // as API requests are, instead of failing while the session is still valid.
    if (result.status === 401 && accessToken && useAuthStore.getState().refreshToken) {
      await FileSystem.deleteAsync(localUri, { idempotent: true });
      if (!isSameSession(sessionVersion, true)) {
        throw new Error('You signed out while this file was downloading.');
      }
      const renewedToken = await refreshSessionToken();
      if (!isSameSession(sessionVersion, true)) {
        throw new Error('You signed out while this file was downloading.');
      }
      result = await download(renewedToken);
    }

    if (result.status === 401) {
      throw new Error('Please log in again to open this file.');
    }

    if (result.status < 200 || result.status >= 300) {
      throw new Error(`Could not download file. Server returned ${result.status}.`);
    }

    if (await Sharing.isAvailableAsync()) {
      // Checked right before the share sheet opens, after every await.
      if (!isSameSession(sessionVersion, Boolean(accessToken))) {
        throw new Error('You signed out while this file was downloading.');
      }
      await Sharing.shareAsync(result.uri, {
        mimeType: getMimeType(safeFilename),
        dialogTitle: 'Open file',
      });
      shouldScheduleCleanup = true;
      return;
    }

    throw new Error('No file viewer is available on this device.');
  } finally {
    if (shouldScheduleCleanup) {
      setTimeout(() => {
        void FileSystem.deleteAsync(localUri, { idempotent: true });
      }, CLEANUP_DELAY_MS);
    } else {
      await FileSystem.deleteAsync(localUri, { idempotent: true });
    }
  }
};

export const openAuthenticatedUpload = async (fileUrl: string) => {
  const targetUrl = getUploadUrl(fileUrl);

  if (!isProtectedBackendUploadUrl(targetUrl)) {
    // Material hosted elsewhere has no size the app can vouch for, so the
    // browser opens it instead of the app downloading it to the device.
    await WebBrowser.openBrowserAsync(targetUrl);
    return;
  }

  const accessToken = useAuthStore.getState().accessToken;

  if (!accessToken) {
    throw new Error('Please log in again to open this file.');
  }

  await downloadFile(targetUrl, getSafeFileName(fileUrl), accessToken);
};
