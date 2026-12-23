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

function normalizeDocument(payload) {
  if (!payload?.path) return null;
  const name = payload.name || 'Shared document';
  const format = payload.format === 'epub' || /\.epub$/i.test(name) ? 'epub' : 'pdf';
  return { name, src: nativeFileUrl(payload.path), format };
}

// On a cold start from Android's "Open with" chooser, the document is parked in the
// native plugin before the WebView loads. Reading it before the first render lets the
// app open directly in the book reader instead of flashing the News tab first.
export async function readPendingIncomingDocument() {
  if (!isNativeApp()) return null;
  try {
    return normalizeDocument(await IncomingPdf.getPendingDocument());
  } catch {
    return null;
  }
}

// Fires whenever Android hands the app another PDF or EPUB while it is already running.
export function subscribeToIncomingPdf(handler) {
  if (!isNativeApp()) return () => {};
  let cancelled = false;
  let listener;
  IncomingPdf.addListener('incomingPdf', payload => {
    const document = normalizeDocument(payload);
    if (document) handler(document);
  }).then(handle => {
    if (cancelled) handle.remove();
    else listener = handle;
  });
  return () => {
    cancelled = true;
    listener?.remove?.();
  };
}
