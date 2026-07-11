// Security middleware: response headers and cross-site request rejection.

export function securityHeaders(req, res, next) {
  res.set({
    'Content-Security-Policy': [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "font-src 'self'",
      "manifest-src 'self'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  next();
}

// CSRF defense in depth, on top of SameSite=Lax cookies:
//  1. Every state-changing request must carry a custom header. Cross-origin
//     pages cannot add custom headers without a CORS preflight, and this app
//     never answers preflights.
//  2. If the browser sent an Origin header, it must match the request host.
export function rejectCrossSite(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();

  if (req.get('x-milestone-client') !== '1') {
    return res.status(403).json({ error: 'missing_client_header' });
  }
  const origin = req.get('origin');
  if (origin) {
    let host;
    try {
      host = new URL(origin).host;
    } catch {
      return res.status(403).json({ error: 'bad_origin' });
    }
    if (host !== req.get('host')) {
      return res.status(403).json({ error: 'cross_origin_rejected' });
    }
  }
  next();
}
