import { Capacitor, registerPlugin } from '@capacitor/core';

const IncomingPdf = registerPlugin('IncomingPdf');

export function isNativeApp() {
  return typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform();
}

// The web layer cannot read a native file directly, so the path handed over by the
// Android plugin is turned into a URL Capacitor's local server can serve.
export function nativeFileUrl(path) {
  return Capacitor.convertFileSrc(path);
}

// Fires whenever Android hands the app a PDF from its "Open with" chooser. On a cold
// start the event is retained natively, so a listener added on mount still receives it.
export function subscribeToIncomingPdf(handler) {
  if (!isNativeApp()) return () => {};
  let cancelled = false;
  let listener;
  IncomingPdf.addListener('incomingPdf', payload => {
    if (!payload?.path) return;
    handler({ name: payload.name, src: nativeFileUrl(payload.path) });
  }).then(handle => {
    if (cancelled) handle.remove();
    else listener = handle;
  });
  return () => {
    cancelled = true;
    listener?.remove?.();
  };
}
