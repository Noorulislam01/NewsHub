// Base origin for the /api/* serverless functions.
//
// On the web the functions are same-origin, so the base is empty and every
// call keeps working unchanged. Inside a native Capacitor shell the app is
// served from the WebView origin (https://localhost), so a relative /api/*
// path would resolve to the WebView instead of the deployed site.
const REMOTE_SITE_URL = 'https://newshub-delta-nine.vercel.app';

function isNativeApp() {
  const capacitor = typeof window !== 'undefined' ? window.Capacitor : null;
  if (!capacitor) return false;
  return typeof capacitor.isNativePlatform === 'function'
    ? capacitor.isNativePlatform()
    : Boolean(capacitor.isNative);
}

export const API_BASE = isNativeApp()
  ? (import.meta.env.VITE_PUBLIC_SITE_URL?.trim() || REMOTE_SITE_URL).replace(/\/+$/, '')
  : '';

export function apiUrl(path) {
  return `${API_BASE}${path}`;
}
