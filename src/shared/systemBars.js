import { registerPlugin } from '@capacitor/core';
import { isNativeApp } from './incomingPdf.js';

const SystemBars = registerPlugin('SystemBars');

// The status bar (top) and navigation bar (bottom) areas belong to the Android
// window, not the web page, so they don't follow the app's CSS theme on their own.
// Ask the native layer to paint them with the current theme surface colour so they
// blend with the app instead of showing the platform's grey.
export function applySystemBarBackground(theme) {
  if (!isNativeApp()) return;
  const surface = window.getComputedStyle(document.documentElement)
    .getPropertyValue('--surface')
    .trim();
  if (!surface) return;
  SystemBars.setBackground({ color: surface, dark: theme === 'dark' }).catch(() => {});
}
