import { storage } from './storage.js';

const GEMINI_KEY_STORAGE = 'inh_gemini_api_key';
const MAX_KEY_LENGTH = 200;

// Users can bring their own Gemini API key so AI features run on their quota
// instead of the deployment's shared key. The key stays on the device and is
// sent with each AI request; the server falls back to its own key when absent.
export function getUserGeminiKey() {
  const key = storage.get(GEMINI_KEY_STORAGE, '');
  return typeof key === 'string' ? key.trim() : '';
}

export function saveUserGeminiKey(key) {
  const trimmed = String(key || '').trim().slice(0, MAX_KEY_LENGTH);
  if (trimmed) storage.set(GEMINI_KEY_STORAGE, trimmed);
  else storage.set(GEMINI_KEY_STORAGE, '');
  return trimmed;
}

export function clearUserGeminiKey() {
  storage.set(GEMINI_KEY_STORAGE, '');
}
