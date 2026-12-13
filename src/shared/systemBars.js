import { registerPlugin } from '@capacitor/core';
import { isNativeApp } from './incomingPdf.js';

const SystemBars = registerPlugin('SystemBars');

// Android's Color.parseColor only understands #RRGGBB and #AARRGGBB, and rejects the
// short #RGB / #RGBA forms the stylesheet uses for light theme (--surface is #fff), so
// they are expanded here before the colour crosses the bridge.
function expandShortHex(color) {
  const match = /^#([0-9a-f]{3,4})$/i.exec(color);
  if (!match) return color;
  const [red, green, blue, alpha] = match[1];
  return `#${red}${red}${green}${green}${blue}${blue}${alpha ? alpha + alpha : ''}`;
}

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
  SystemBars.setBackground({ color: expandShortHex(surface), dark: theme === 'dark' }).catch(() => {});
}
