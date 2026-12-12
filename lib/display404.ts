import type { Request, Response, NextFunction } from 'express';
import { getDb, getSetting } from '../db';
import { parseCookies, resolveSession } from './auth';

// These recovery routes keep the administrator able to sign in after a session expires.
const RECOVERY_ROUTES = new Set([
  '/admin', '/admin/login', '/admin-login.js', '/admin-login.css', '/admin/login-config',
  '/api/auth/login', '/api/auth/verify-otp',
]);

export function display404(req: Request, res: Response, next: NextFunction): void {
  if (getSetting('display_404') !== '1') { next(); return; }
  res.setHeader('Cache-Control', 'no-store');
  const db = getDb();
  db.transaction(() => {
    db.prepare('INSERT INTO connection_requests (requested_at, ip) VALUES (?, ?)')
      .run(Date.now(), req.ip ?? req.socket.remoteAddress ?? 'unknown');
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
