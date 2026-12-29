// CORS for the /api routes.
//
// The website calls these endpoints same-origin, so its behaviour is unchanged.
// The packaged mobile app runs from a WebView origin — https://localhost on
// Android, capacitor://localhost on iOS — which browsers treat as cross-origin.
// Those responses therefore need a matching Access-Control-Allow-Origin header,
// and the JSON POST routes need their OPTIONS preflight answered.
export const NATIVE_ORIGINS = ['https://localhost', 'http://localhost', 'capacitor://localhost'];

function normalizeOrigin(value) {
  try { return new URL(String(value).trim()).origin; } catch { return ''; }
}

// Returns the origin to echo back, or '' when the request should get no header.
export function allowedOrigin(origin, configuredOrigin) {
  if (!origin) return '';
  const requestOrigin = normalizeOrigin(origin);
  if (!requestOrigin) return '';
  const configured = String(configuredOrigin || '').split(',').map(normalizeOrigin).filter(Boolean);
  if (configured.includes(requestOrigin) || NATIVE_ORIGINS.includes(requestOrigin)) return requestOrigin;
  return '';
}

export function withCors(handler) {
  return async function corsWrapped(request) {
    const allow = allowedOrigin(request.headers.get('origin'), process.env.ALLOWED_ORIGIN);
    if (request.method === 'OPTIONS') {
      const headers = {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin'
      };
      if (allow) headers['Access-Control-Allow-Origin'] = allow;
      return new Response(null, { status: 204, headers });
    }
    const response = await handler(request);
    if (!allow) return response;
    const headers = new Headers(response.headers);
    headers.set('Access-Control-Allow-Origin', allow);
    if (!headers.has('Vary')) headers.set('Vary', 'Origin');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
}
