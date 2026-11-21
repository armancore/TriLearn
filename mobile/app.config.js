const os = require('os');

const base = require('./app.json');

const BACKEND_PORT = 5000;
const WEB_PORT = 5173;

/**
 * Virtual adapters (Hyper-V, WSL, VirtualBox, VMware, Docker) hand out IPv4
 * addresses that a phone on the Wi-Fi cannot route to, so they are skipped.
 */
const VIRTUAL_ADAPTER = /vEthernet|WSL|Hyper-V|VirtualBox|VMware|Docker|Loopback|Bluetooth/i;

/** Private ranges, best first: Wi-Fi/LAN subnets before carrier-grade ranges. */
const PRIVATE_RANGE_RANK = [/^192\.168\./, /^10\./, /^172\.(1[6-9]|2\d|3[01])\./];

const rank = (address) => {
  const index = PRIVATE_RANGE_RANK.findIndex((pattern) => pattern.test(address));
  return index === -1 ? PRIVATE_RANGE_RANK.length : index;
};

/**
 * Resolves the LAN address a physical device can reach this machine on.
 *
 * The dev-server host changes every time the laptop joins a different network,
 * and a stale hardcoded IP shows up in the app as "cannot connect to the
 * TriLearn server". Detecting it at config time keeps the two in step.
 */
const detectLanHost = () => {
  const candidates = [];

  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_ADAPTER.test(name)) {
      continue;
    }

    for (const entry of addresses ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        candidates.push({ name, address: entry.address });
      }
    }
  }

  candidates.sort((left, right) => rank(left.address) - rank(right.address));

  return candidates[0]?.address ?? 'localhost';
};

const PRODUCTION_URL_VARIABLES = ['EXPO_PUBLIC_API_URL', 'EXPO_PUBLIC_SOCKET_URL', 'EXPO_PUBLIC_WEB_URL'];

const isProductionBuild = (env) => env.NODE_ENV === 'production' || env.EAS_BUILD_PROFILE === 'production';

/**
 * A production build must not fall back to the detected LAN address over plain
 * HTTP: tokens and student data would travel unencrypted. Every endpoint has to
 * be set explicitly and use HTTPS (WSS is accepted for the socket).
 */
const assertProductionEndpoints = (env = process.env) => {
  if (!isProductionBuild(env)) {
    return;
  }

  const problems = PRODUCTION_URL_VARIABLES.flatMap((name) => {
    const value = String(env[name] || '').trim();
    if (!value) {
      return [`${name} is not set`];
    }
    let url;
    try {
      url = new URL(value);
    } catch {
      return [`${name} is not a valid URL`];
    }
    const secure = url.protocol === 'https:' || (name === 'EXPO_PUBLIC_SOCKET_URL' && url.protocol === 'wss:');
    return secure ? [] : [`${name} must use HTTPS (got ${url.protocol})`];
  });

  if (problems.length > 0) {
    throw new Error(`[trilearn] Production build refused: ${problems.join('; ')}.`);
  }
};

/**
 * Firebase Cloud Messaging config files, supplied per build (for example as EAS
 * file secrets) rather than committed. Without them the Firebase plugins are
 * left out, so local builds still work but cannot receive background pushes.
 * Production builds require both.
 */
const firebaseConfig = (env = process.env) => {
  const ios = String(env.GOOGLE_SERVICE_INFO_PLIST || '').trim();
  const android = String(env.GOOGLE_SERVICES_JSON || '').trim();

  if (isProductionBuild(env) && (!ios || !android)) {
    throw new Error('[trilearn] Production build refused: GOOGLE_SERVICE_INFO_PLIST and GOOGLE_SERVICES_JSON must point to the Firebase config files for push notifications.');
  }

  return { ios, android };
};

const withFirebase = (config, files) => {
  if (!files.ios && !files.android) {
    return config;
  }

  return {
    ...config,
    ios: { ...config.ios, ...(files.ios ? { googleServicesFile: files.ios } : {}) },
    android: { ...config.android, ...(files.android ? { googleServicesFile: files.android } : {}) },
    plugins: [
      ...config.plugins,
      '@react-native-firebase/app',
      '@react-native-firebase/messaging',
      // React Native Firebase needs static frameworks on iOS.
      ['expo-build-properties', { ios: { useFrameworks: 'static' } }],
    ],
  };
};

module.exports = () => {
  assertProductionEndpoints();
  const firebaseFiles = firebaseConfig();

  // An explicit EXPO_PUBLIC_* value in .env always wins; these are the
  // fallbacks that `src/constants/config.ts` reads from `extra`.
  const host = process.env.EXPO_PUBLIC_DEV_HOST || detectLanHost();

  if (process.env.NODE_ENV !== 'production') {
    console.log(`[trilearn] API host resolved to ${host}`);
  }

  return withFirebase({
    ...base.expo,
    extra: {
      ...base.expo.extra,
      apiBaseUrl: `http://${host}:${BACKEND_PORT}/api/v1`,
      socketUrl: `http://${host}:${BACKEND_PORT}`,
      webAppUrl: `http://${host}:${WEB_PORT}`,
    },
  }, firebaseFiles);
};

module.exports.assertProductionEndpoints = assertProductionEndpoints;
module.exports.firebaseConfig = firebaseConfig;
module.exports.withFirebase = withFirebase;
