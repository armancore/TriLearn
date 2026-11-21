import { describe, expect, it } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertProductionEndpoints, firebaseConfig, withFirebase } = require('../../app.config.js') as {
  assertProductionEndpoints: (env: Record<string, string | undefined>) => void;
  firebaseConfig: (env: Record<string, string | undefined>) => { ios: string; android: string };
  withFirebase: (
    config: { ios?: object; android?: object; plugins: unknown[] },
    files: { ios: string; android: string },
  ) => { ios?: { googleServicesFile?: string }; android?: { googleServicesFile?: string }; plugins: unknown[] };
};

const secureEndpoints = {
  EXPO_PUBLIC_API_URL: 'https://api.trilearn.example/api/v1',
  EXPO_PUBLIC_SOCKET_URL: 'wss://api.trilearn.example',
  EXPO_PUBLIC_WEB_URL: 'https://trilearn.example',
};

describe('production build endpoints', () => {
  it('allows development builds to use the LAN fallback', () => {
    expect(() => assertProductionEndpoints({ NODE_ENV: 'development' })).not.toThrow();
  });

  it('refuses a production build with missing endpoints', () => {
    expect(() => assertProductionEndpoints({ NODE_ENV: 'production' })).toThrow(/EXPO_PUBLIC_API_URL is not set/);
  });

  it('refuses a production build that uses plain HTTP', () => {
    expect(() => assertProductionEndpoints({
      EAS_BUILD_PROFILE: 'production',
      ...secureEndpoints,
      EXPO_PUBLIC_API_URL: 'http://192.168.1.73:5000/api/v1',
    })).toThrow(/EXPO_PUBLIC_API_URL must use HTTPS/);
  });

  it('accepts HTTPS endpoints in production', () => {
    expect(() => assertProductionEndpoints({ NODE_ENV: 'production', ...secureEndpoints })).not.toThrow();
  });
});

describe('Firebase push configuration', () => {
  it('leaves the Firebase plugins out when no config files are given', () => {
    const config = { ios: {}, android: {}, plugins: ['expo-router'] };
    expect(withFirebase(config, firebaseConfig({ NODE_ENV: 'development' }))).toBe(config);
  });

  it('refuses a production build without both Firebase config files', () => {
    expect(() => firebaseConfig({ NODE_ENV: 'production', GOOGLE_SERVICES_JSON: './google-services.json' }))
      .toThrow(/GOOGLE_SERVICE_INFO_PLIST/);
  });

  it('adds the Firebase plugins and config files when they are given', () => {
    const files = firebaseConfig({ GOOGLE_SERVICE_INFO_PLIST: './GoogleService-Info.plist', GOOGLE_SERVICES_JSON: './google-services.json' });
    const config = withFirebase({ ios: {}, android: {}, plugins: ['expo-router'] }, files);
    expect(config.ios?.googleServicesFile).toBe('./GoogleService-Info.plist');
    expect(config.android?.googleServicesFile).toBe('./google-services.json');
    expect(config.plugins).toEqual(expect.arrayContaining([
      '@react-native-firebase/app',
      '@react-native-firebase/messaging',
      ['expo-build-properties', { ios: { useFrameworks: 'static' } }],
    ]));
  });
});
