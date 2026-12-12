/**
 * server.ts
 * Entry point: configures Express, mounts routes, and starts the HTTP server.
 */

import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import path   from 'path';
import fs     from 'fs';
import { initDb, getDb, getSetting } from './db';
import { applyPendingRestore } from './lib/databaseMaintenance';
import { getAppName } from './lib/appName';
import { parseCookies, resolveSession } from './lib/auth';
import { rateLimiter } from './lib/rateLimiter';
import { display404 } from './lib/display404';
import authRouter     from './routes/auth';
import messagesRouter from './routes/messages';
import adminRouter    from './routes/admin';
import { version as APP_VERSION } from './package.json';

const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Pre-process sw.js once at startup: inject the real app version into the
// cache-name placeholder so every deploy gets a fresh cache bucket and the
// SW's activate handler automatically evicts the previous version's assets.
const swTemplate = fs
  .readFileSync(path.join(__dirname, 'public', 'sw.js'), 'utf8')
  .replace(/tls-__APP_VERSION__/g, `tls-${APP_VERSION}`);

const app = express();

function getPwaManifest(): Record<string, unknown> {
  const siteTitle = getAppName();
  const hasCustomIcon = getSetting('chat_icon_url') === '/pwa-icon-192.png' &&
    fs.existsSync(path.join(__dirname, 'public', 'pwa-icon-192.png')) &&
    fs.existsSync(path.join(__dirname, 'public', 'pwa-icon-512.png'));

  return {
    name: siteTitle,
    short_name: siteTitle.slice(0, 12) || 'Messaging',
    description: `${siteTitle} secure messaging`,
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#2c2c2c',
    theme_color: '#2c2c2c',
    icons: hasCustomIcon
      ? [
          { src: '/pwa-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/pwa-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/pwa-icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: '/pwa-icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ]
      : [
          { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' },
        ],
  };
}

function parseTrustProxySetting(value: string | undefined): boolean | number | string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  return trimmed;
}

const trustProxy = parseTrustProxySetting(process.env.TRUST_PROXY);
if (trustProxy !== undefined) {
  app.set('trust proxy', trustProxy);
}

function isUnsafeMethod(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method);
}

function getFirstHeaderValue(value: string | undefined): string | null {
  return value?.split(',')[0]?.trim() || null;
}

function getCloudflareVisitorScheme(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as { scheme?: unknown };
    return typeof parsed.scheme === 'string' ? parsed.scheme : null;
  } catch {
    return null;
  }
}

function addOrigin(origins: Set<string>, protocol: string | null | undefined, host: string | null | undefined): void {
  if (!protocol || !host) return;
  const normalizedProtocol = protocol.replace(/:$/, '').toLowerCase();
  if (normalizedProtocol !== 'http' && normalizedProtocol !== 'https') return;
  origins.add(`${normalizedProtocol}://${host.toLowerCase()}`);
}

function addUrlOrigin(origins: Set<string>, value: string | undefined): void {
  const trimmed = value?.trim();
  if (!trimmed) return;
  try {
    origins.add(new URL(trimmed).origin.toLowerCase());
  } catch {
    console.warn('[server] ignoring invalid APP_URL:', trimmed);
  }
}

function getAllowedOrigins(req: Request): Set<string> {
  const origins = new Set<string>();
  const host = req.get('host');
  const forwardedHost = getFirstHeaderValue(req.get('x-forwarded-host'));
  const forwardedProto = getFirstHeaderValue(req.get('x-forwarded-proto'));
  const cfScheme = getCloudflareVisitorScheme(req.get('cf-visitor'));

  addUrlOrigin(origins, process.env.APP_URL);
  addOrigin(origins, req.protocol, host);
  addOrigin(origins, forwardedProto, forwardedHost ?? host);
  addOrigin(origins, cfScheme, forwardedHost ?? host);
  return origins;
}

function isAllowedOrigin(value: string, allowedOrigins: Set<string>): boolean {
  try {
    return allowedOrigins.has(new URL(value).origin.toLowerCase());
  } catch {
    return false;
  }
}

// ── Security / CORS headers ────────────────────────────────────────────────────
// COOP + COEP are required for SharedArrayBuffer (FFmpeg WASM video compression)
app.use((req: Request, res: Response, next: NextFunction): void => {
  res.setHeader('Cross-Origin-Opener-Policy',  'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(self), fullscreen=(self)');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://challenges.cloudflare.com 'wasm-unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' blob: data:",
      "media-src 'self' blob:",
      "connect-src 'self' https://challenges.cloudflare.com",
      "frame-src https://challenges.cloudflare.com",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
  );
  if (req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  next();
});

// ── Body parsing ──────────────────────────────────────────────────────────────
// Run before parsing, rate limits and static files so public requests always get 404.
app.use(display404);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

// Reject browser-initiated cross-site state changes before route handlers run.
app.use((req: Request, res: Response, next: NextFunction): void => {
  if (!isUnsafeMethod(req.method)) { next(); return; }

  const secFetchSite = req.get('sec-fetch-site');
  if (secFetchSite && !['same-origin', 'same-site', 'none'].includes(secFetchSite)) {
    res.status(403).json({ error: 'Cross-site request blocked' });
    return;
  }

  const allowedOrigins = getAllowedOrigins(req);
  const origin = req.get('origin');
  if (origin && allowedOrigins.size > 0 && !isAllowedOrigin(origin, allowedOrigins)) {
    res.status(403).json({ error: 'Invalid request origin' });
    return;
  }

  if (!origin) {
    const referer = req.get('referer');
    if (referer && allowedOrigins.size > 0) {
      if (!isAllowedOrigin(referer, allowedOrigins)) {
        res.status(403).json({ error: 'Invalid request referer' });
        return;
      }
    }
  }

  next();
});

// ── PWA manifest (only when enabled) ─────────────────────────────────────────
app.get('/manifest.json', rateLimiter({ windowMs: 60_000, max: 60 }), (_req: Request, res: Response): void => {
  if (getSetting('pwa_enabled') !== '1') {
    res.status(404).json({ error: 'PWA not enabled' });
    return;
  }
  res.setHeader('Cache-Control', 'no-cache');
  res.json(getPwaManifest());
});

// ── Service worker (only when PWA enabled) ────────────────────────────────────
app.get('/sw.js', rateLimiter({ windowMs: 60_000, max: 60 }), (_req: Request, res: Response): void => {
  if (getSetting('pwa_enabled') !== '1') {
    res.status(404).send('');
    return;
  }
  res.setHeader('Content-Type', 'application/javascript; charset=UTF-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.send(swTemplate.replace(/__APP_NAME__/g, JSON.stringify(getAppName())));
});

// ── Block direct access to admin static files ─────────────────────────────────
// The protected /admin route is the only legitimate entry-point for admin HTML;
// serving admin.html (and its assets) as plain static files would let any
// authenticated or unauthenticated user load the admin shell by URL.
const ADMIN_STATIC = new Set(['/admin.html', '/admin.js', '/admin.css']);
app.use((req: Request, res: Response, next: NextFunction): void => {
  if (ADMIN_STATIC.has(req.path)) {
    const cookies = parseCookies(req);
    const user    = resolveSession(cookies.session);
    if (!user || user.role !== 'admin') {
      res.redirect('/?redirect=admin');
      return;
    }
  }
  next();
});

// ── Public static files ───────────────────────────────────────────────────────
app.get('/admin/login', (_req: Request, res: Response): void => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'admin-login.html'));
});
app.get('/admin-login.css', (_req: Request, res: Response): void => {
  res.sendFile(path.join(__dirname, 'public', 'admin.css'));
});
app.get('/admin/login-config', (_req: Request, res: Response): void => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ turnstileSiteKey: process.env.TURNSTILE_SITE_KEY ?? '' });
});
// index.html is served with no-cache so browsers always revalidate and pick up
// new asset fingerprints immediately, even when the Service Worker is bypassed.
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res: Response, filePath: string) => {
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
    if (filePath.endsWith('.wasm')) {
      res.setHeader('Content-Type', 'application/wasm');
    }
  },
}));

// ── Protected uploads – session cookie required ───────────────────────────────
app.use('/uploads', (req: Request, res: Response, next: NextFunction): void => {
  const cookies = parseCookies(req);
  const user    = resolveSession(cookies.session);
  if (!user?.enabled) { res.sendStatus(401); return; }
  next();
}, express.static(UPLOADS_DIR, {
  setHeaders: (res: Response, filePath: string) => {
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    if (filePath.endsWith('.weba')) res.setHeader('Content-Type', 'audio/webm');
  },
}));

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/readyz', (_req: Request, res: Response): void => {
  res.json({ ok: true, service: getAppName(), version: APP_VERSION, timestamp: new Date().toISOString() });
});

// ── API routes ────────────────────────────────────────────────────────────────
app.use('/api/auth',  authRouter);
app.use('/api',       messagesRouter);
app.use('/api/admin', adminRouter);

// ── Admin panel HTML (protected) ──────────────────────────────────────────────
app.get('/admin', rateLimiter({ windowMs: 60_000, max: 30 }), (req: Request, res: Response): void => {
  const cookies = parseCookies(req);
  const user    = resolveSession(cookies.session);
  if (!user?.enabled || user.role !== 'admin') {
    res.redirect('/admin/login');
    return;
  }
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// ── Global error handler ──────────────────────────────────────────────────────
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction): void => {
  console.error('[server] unhandled error:', err instanceof Error ? err.stack : err);
  res.status(500).json({ error: 'Internal server error' });
});

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT ?? '3333', 10);

Promise.resolve().then(() => applyPendingRestore()).then(() => initDb()).then(() => {
  const server = app.listen(PORT, () => {
    console.log(`${getAppName()} v${APP_VERSION} listening on http://localhost:${PORT}`);
  });
  let restarting = false;
  app.locals.restart = () => {
    if (restarting) return;
    restarting = true;
    console.log('[server] Administrator requested restart');
    server.close(() => { getDb().close(); process.exit(0); });
    setTimeout(() => process.exit(0), 10_000).unref();
  };
}).catch((err: Error) => {
  console.error('[startup] Fatal:', err.message);
  process.exit(1);
});
