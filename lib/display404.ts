import type { Request, Response, NextFunction } from 'express';
import { isIP } from 'node:net';
import { getDb, getSetting } from '../db';
import { parseCookies, resolveSession } from './auth';

// These recovery routes keep the administrator able to sign in after a session expires.
const RECOVERY_ROUTES = new Set([
  '/admin', '/admin/login', '/admin-login.js', '/admin-login.css', '/admin/login-config',
  '/api/auth/login', '/api/auth/verify-otp',
]);

function validIp(value: string | undefined): string | null {
  const address = value?.trim();
  return address && isIP(address) ? address : null;
}

export function connectionIp(req: Request): string {
  const peer = validIp(req.socket.remoteAddress);
  const trust = req.app.get('trust proxy fn') as ((address: string, hop: number) => boolean) | undefined;
  // Only accept Cloudflare headers through a configured trusted proxy. For Tunnel,
  // the origin should be reachable only through the trusted cloudflared connector.
  if (peer && trust?.(peer, 0)) {
    const cloudflare = validIp(req.get('cf-connecting-ip'));
    if (cloudflare) return cloudflare;
  }
  // Empty/malformed forwarded values must not suppress the actual socket address.
  return validIp(req.ip) || peer || '';
}

export function originIpv4(address: string): string | null {
  if (isIP(address) === 4) return address;
  if (isIP(address) !== 6) return null;
  // IPv4-mapped IPv6 contains the originating IPv4; native IPv6 has no IPv4 equivalent.
  let mapped: RegExpMatchArray | null;
  try {
    mapped = new URL(`http://[${address}]/`).hostname.match(/^\[::ffff:([\da-f]+):([\da-f]+)\]$/i);
  } catch { return null; }
  if (!mapped) return null;
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

function targetUrl(req: Request): string | null {
  const host = req.host?.trim();
  if (!host || !req.originalUrl?.trim()) return null;
  const value = `${req.protocol}://${host}${req.originalUrl}`;
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) ? value : null;
  } catch { return null; }
}

export function display404(req: Request, res: Response, next: NextFunction): void {
  if (getSetting('display_404') !== '1') { next(); return; }
  res.setHeader('Cache-Control', 'no-store');
  const db = getDb();
  const ip = connectionIp(req);
  db.transaction(() => {
    db.prepare('INSERT INTO connection_requests (requested_at, ip, origin_ipv4, target_url) VALUES (?, ?, ?, ?)')
      .run(Date.now(), ip, originIpv4(ip), targetUrl(req));
    db.prepare(`DELETE FROM connection_requests WHERE id <= (
      SELECT id FROM connection_requests ORDER BY id DESC LIMIT 1 OFFSET 10000
    )`).run();
  })();

  let admin = false;
  try {
    const user = resolveSession(parseCookies(req).session);
    admin = !!user?.enabled && user.role === 'admin';
  } catch (err) {
    if (!(err instanceof URIError)) throw err;
  }
  if (RECOVERY_ROUTES.has(req.path) || (admin && (
    req.path.startsWith('/api/admin/') || req.path.startsWith('/api/auth/') || req.path.startsWith('/uploads/') ||
    ['/admin.html', '/admin.js', '/admin.css', '/api/config'].includes(req.path)
  ))) {
    next();
    return;
  }
  res.status(404).type('text/plain').send('Not Found');
}
