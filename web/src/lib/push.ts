import { api, type Api } from './api.js';

export type PushState = 'unsupported' | 'needs-install' | 'denied' | 'default' | 'enabled';

export interface PushEnv {
  window: Window;
  navigator: Navigator;
  Notification?: typeof Notification;
  api: Pick<Api, 'pushKey' | 'pushSubscribe' | 'pushUnsubscribe'>;
}

function defaultEnv(): PushEnv {
  return {
    window: globalThis.window,
    navigator: globalThis.navigator,
    Notification: globalThis.Notification,
    api
  };
}

function getServiceWorker(env: PushEnv): ServiceWorkerContainer | undefined {
  return env.navigator.serviceWorker;
}

/** Decode a base64 / base64url VAPID public key into raw bytes. */
export function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = base64.length % 4;
  const padded = padding === 0 ? base64 : base64 + '='.repeat(4 - padding);
  const normalized = padded.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** True when the page is running as an installed / standalone app. */
export function isStandalone(env: PushEnv = defaultEnv()): boolean {
  const standaloneNavigator = env.navigator as Navigator & { standalone?: boolean };
  return (
    env.window.matchMedia('(display-mode: standalone)').matches ||
    standaloneNavigator.standalone === true
  );
}

export async function getPushState(env: PushEnv = defaultEnv()): Promise<PushState> {
  const serviceWorker = getServiceWorker(env);
  if (!serviceWorker || !('PushManager' in env.window)) {
    const isIOS = /iPhone|iPad/.test(env.navigator.userAgent);
    return isIOS && !isStandalone(env) ? 'needs-install' : 'unsupported';
  }

  if (env.Notification?.permission === 'denied') {
    return 'denied';
  }

  const reg = await serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  return sub ? 'enabled' : 'default';
}

export async function enablePush(env: PushEnv = defaultEnv()): Promise<PushState> {
  const state = await getPushState(env);
  if (state === 'unsupported' || state === 'needs-install') {
    return state;
  }

  const NotificationCtor = env.Notification;
  if (!NotificationCtor) {
    return 'unsupported';
  }

  const perm = await NotificationCtor.requestPermission();
  if (perm !== 'granted') {
    return perm === 'denied' ? 'denied' : 'default';
  }

  const serviceWorker = getServiceWorker(env);
  if (!serviceWorker) {
    return 'unsupported';
  }

  const reg = await serviceWorker.ready;
  const { publicKey } = await env.api.pushKey();
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey) as Uint8Array<ArrayBuffer>
    }));

  const json = sub.toJSON();
  await env.api.pushSubscribe({
    endpoint: json.endpoint!,
    keys: {
      p256dh: json.keys!.p256dh,
      auth: json.keys!.auth
    }
  });
  return 'enabled';
}

export async function disablePush(env: PushEnv = defaultEnv()): Promise<void> {
  const serviceWorker = getServiceWorker(env);
  if (!serviceWorker) {
    return;
  }

  const reg = await serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) {
    return;
  }

  await env.api.pushUnsubscribe(sub.endpoint);
  await sub.unsubscribe();
}
