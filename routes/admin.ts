/**
 * routes/admin.ts
 * Admin API: users, reports, settings, icon upload, posts.json import, invites.
 */

import { Router, Request, Response } from 'express';
import multer                        from 'multer';
import crypto                        from 'crypto';
import path                          from 'path';
import fs                            from 'fs';
import sharp                         from 'sharp';
import { getDb, hashPassword, getSetting, setSetting } from '../db';
import { requireAdmin, createOtp, sendMail }           from '../lib/auth';
import { rateLimiter }                                 from '../lib/rateLimiter';
import { COLOUR_SCHEME_IDS, parseAvailableColourSchemes } from '../lib/colourSchemes';
import { getAppName, getMainHeader }                   from '../lib/appName';
import { FONT_OPTION_IDS, normalizeFontOption }         from '../lib/fontOptions';
import { MEDIA_SETTING_KEYS, MEDIA_SETTING_OPTIONS, normalizeMediaSetting } from '../lib/mediaSettings';
import { getPasswordPolicyError }                  from '../lib/passwordPolicy';
import type { DbUser, UserRole }                       from '../types';
import databaseRouter from './database';

const router  = Router();
const jsonUp  = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const imageUp = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const publicDir = path.join(__dirname, '..', 'public');
const pwaIconSizes = [72, 96, 128, 144, 152, 180, 192, 384, 512] as const;
const MIN_SITE_TITLE_LENGTH = 2;
const MAX_IMPORT_POSTS = 10_000;
const MAX_IMPORTED_TEXT_LENGTH = 10_000;
const MAX_IMPORTED_NAME_LENGTH = 120;
const MESSAGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UPLOAD_PATH_RE = /^\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:\.blur)?\.(?:jpg|jpeg|png|gif|webp|mp4|webm|mkv|mov|weba|mp3|ogg|wav|m4a|aac)$/i;

function hasVapidConfiguration(): boolean {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

function normalizeRole(role: unknown): UserRole {
  return role === 'admin' || role === 'adult' ? role : 'user';
}

function cleanImportedString(value: unknown, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function normalizeImportedPath(value: unknown): string | undefined {
  const pathValue = cleanImportedString(value, 512);
  if (!pathValue) return undefined;
  if (!UPLOAD_PATH_RE.test(pathValue)) {
    throw new Error(`Invalid imported media path: ${pathValue}`);
  }
  return pathValue;
}

function normalizeLegacyPost(raw: unknown): LegacyPost {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Each imported post must be an object');
  }
  const p = raw as Record<string, unknown>;
  const id = cleanImportedString(p.id, 80);
  const replyId = cleanImportedString(p.replyId, 80);
  if (id && !MESSAGE_ID_RE.test(id)) throw new Error(`Invalid imported message id: ${id}`);
  if (replyId && !MESSAGE_ID_RE.test(replyId)) throw new Error(`Invalid imported reply id: ${replyId}`);

  const createdAt = p.createdAt === undefined || p.createdAt === null
    ? undefined
    : Number(p.createdAt);
  if (createdAt !== undefined && (!Number.isFinite(createdAt) || createdAt < 0 || createdAt > Date.now() + 24 * 60 * 60 * 1000)) {
    throw new Error('Invalid imported createdAt timestamp');
  }

  return {
    id,
    user: cleanImportedString(p.user, MAX_IMPORTED_NAME_LENGTH),
    text: cleanImportedString(p.text, MAX_IMPORTED_TEXT_LENGTH) ?? '',
    imagePath: normalizeImportedPath(p.imagePath),
    blurPreviewPath: normalizeImportedPath(p.blurPreviewPath),
    viewOnce: p.viewOnce === true,
    isBlurred: p.isBlurred === true,
    replyId,
    replyUser: cleanImportedString(p.replyUser, MAX_IMPORTED_NAME_LENGTH),
    replyText: cleanImportedString(p.replyText, MAX_IMPORTED_TEXT_LENGTH),
    createdAt,
    seenBy: Array.isArray(p.seenBy)
      ? p.seenBy.map(n => cleanImportedString(n, MAX_IMPORTED_NAME_LENGTH)).filter((n): n is string => Boolean(n))
      : [],
  };
}

async function writePwaIcons(buffer: Buffer): Promise<string> {
  const source = sharp(buffer, { failOn: 'error' }).rotate();
  const metadata = await source.metadata();
  if (!metadata.width || !metadata.height) throw new Error('Uploaded file is not a valid image');

  await fs.promises.mkdir(publicDir, { recursive: true });

  await Promise.all(pwaIconSizes.map(size =>
    sharp(buffer, { failOn: 'error' })
      .rotate()
      .resize(size, size, { fit: 'cover', position: 'centre' })
      .png({ compressionLevel: 9, adaptiveFiltering: true })
      .toFile(path.join(publicDir, `pwa-icon-${size}.png`)),
  ));

  await Promise.all([192, 512].map(size => {
    const innerSize = Math.round(size * 0.8);
    return sharp(buffer, { failOn: 'error' })
      .rotate()
      .resize(innerSize, innerSize, { fit: 'cover', position: 'centre' })
      .extend({
        top: Math.floor((size - innerSize) / 2),
        bottom: Math.ceil((size - innerSize) / 2),
        left: Math.floor((size - innerSize) / 2),
        right: Math.ceil((size - innerSize) / 2),
        background: '#2c2c2c',
      })
      .png({ compressionLevel: 9, adaptiveFiltering: true })
      .toFile(path.join(publicDir, `pwa-icon-maskable-${size}.png`));
  }));

  await sharp(buffer, { failOn: 'error' })
    .rotate()
    .resize(32, 32, { fit: 'cover', position: 'centre' })
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toFile(path.join(publicDir, 'favicon-32.png'));

  return '/pwa-icon-192.png';
}

// All routes in this file require admin role, with moderate rate limiting
router.use(
  requireAdmin,
  rateLimiter({ windowMs: 60_000, max: 120 }),
);
router.use('/database', databaseRouter);

router.get('/connections', (req: Request, res: Response): void => {
  const offset = Number(req.query.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    res.status(400).json({ error: 'Invalid connection offset' });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  const db = getDb();
  const connections = db.prepare(
    'SELECT id, requested_at, ip, origin_ipv4, target_url FROM connection_requests ORDER BY id DESC LIMIT 50 OFFSET ?',
  ).all(offset);
  const { total } = db.prepare('SELECT COUNT(*) AS total FROM connection_requests').get() as { total: number };
  res.json({ connections, total });
});

// Retained messages, including deleted and flagged messages, for administrator audit.
function getMessageFilter(req: Request, res: Response, defaultStatus: string) {
  const status = req.query.status ?? defaultStatus;
  if (typeof status !== 'string' || !['all', 'active', 'deleted'].includes(status)) {
    res.status(400).json({ error: 'Invalid message status' });
    return null;
  }
  const conditions: string[] = [];
  const params: number[] = [];
  if (status === 'active') conditions.push('m.deleted_at IS NULL');
  if (status === 'deleted') conditions.push('m.deleted_at IS NOT NULL');
  if (req.query.userId !== undefined) {
    const userId = Number(req.query.userId);
    if (typeof req.query.userId !== 'string' || !/^\d+$/.test(req.query.userId)
        || !Number.isSafeInteger(userId) || userId <= 0) {
      res.status(400).json({ error: 'Invalid message user' });
      return null;
    }
    conditions.push('m.user_id = ?');
    params.push(userId);
  }
  return { condition: conditions.join(' AND ') || '1 = 1', params };
}

router.get('/messages', (req: Request, res: Response): void => {
  const offset = Number(req.query.offset ?? 0);
  const filter = getMessageFilter(req, res, 'all');
  if (!filter) return;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    res.status(400).json({ error: 'Invalid message offset' });
    return;
  }
  const db = getDb();
  const { condition, params } = filter;
  res.setHeader('Cache-Control', 'no-store');
  const messages = db.prepare(`
    SELECT m.id, m.text AS message_text, m.image_path, m.created_at,
           m.deleted_at, m.deleted_by, deleter.display_name AS deleted_by_name,
           u.display_name AS author_name
    FROM messages m JOIN users u ON u.id = m.user_id
    LEFT JOIN users deleter ON deleter.id = m.deleted_by
    WHERE ${condition}
    ORDER BY m.created_at DESC, m.id DESC LIMIT 50 OFFSET ?
  `).all(...params, offset);
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM messages m WHERE ${condition}`)
    .get(...params) as { total: number };
  const { active_total } = db.prepare('SELECT COUNT(*) AS active_total FROM messages WHERE deleted_at IS NULL')
    .get() as { active_total: number };
  res.json({ messages, total, active_total });
});

router.delete('/messages', (req: Request, res: Response): void => {
  if (req.body?.confirm !== 'DELETE ALL MESSAGES') {
    res.status(400).json({ error: 'Confirmation is required to delete all messages' });
    return;
  }
  // Preserve existing deletion records and retain content and media for audit.
  const result = getDb().prepare(`
    UPDATE messages SET deleted_at = ?, deleted_by = ? WHERE deleted_at IS NULL
  `).run(Date.now(), req.user!.id);
  res.json({ deleted: result.changes });
});

// ── In-memory preview store for two-step import ───────────────────────────────

interface LegacyPost {
  id?:        string;
  user?:      string;
  text?:      string;
  imagePath?: string;
  blurPreviewPath?: string;
  viewOnce?:  boolean;
  isBlurred?: boolean;
  replyId?:   string;
  replyUser?: string;
  replyText?: string;
  createdAt?: number;
  /** Display names of users who have already viewed this view-once message */
  seenBy?:    string[];
}

interface ExportMessageRow {
  id: string;
  user: string;
  text: string | null;
  image_path: string | null;
  blur_preview_path: string | null;
  view_once: 0 | 1;
  is_blurred: 0 | 1;
  reply_to_id: string | null;
  reply_user: string | null;
  reply_text: string | null;
  created_at: number;
}

const importPreviews = new Map<string, { posts: LegacyPost[]; expiresAt: number }>();

// Purge stale previews every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of importPreviews) {
    if (v.expiresAt < now) importPreviews.delete(k);
  }
}, 5 * 60_000).unref();

// ── GET /api/admin/users ──────────────────────────────────────────────────────

router.get('/users', (_req: Request, res: Response): void => {
  const users = getDb().prepare(`
    SELECT id, username, display_name, email, role, force_password_change,
           two_fa_enabled, enabled, created_at, last_seen
    FROM users ORDER BY id
  `).all();
  res.json(users);
});

// ── POST /api/admin/users ─────────────────────────────────────────────────────

router.post('/users', async (req: Request, res: Response): Promise<void> => {
  const { username, displayName, password, email, role } = req.body as {
    username?:    string;
    displayName?: string;
    password?:    string;
    email?:       string;
    role?:        string;
  };

  if (!username || !displayName || !password) {
    res.status(400).json({ error: 'username, displayName and password required' });
    return;
  }
  const policyError = getPasswordPolicyError(password);
  if (policyError) {
    res.status(400).json({ error: policyError });
    return;
  }

  const safeRole = normalizeRole(role);
  const db = getDb();

  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (exists) { res.status(409).json({ error: 'Username already taken' }); return; }

  const hash = await hashPassword(password);
  const info = db.prepare(`
    INSERT INTO users (username, display_name, password_hash, email, role, force_password_change, enabled, created_at)
    VALUES (?, ?, ?, ?, ?, 1, 1, ?)
  `).run(username, displayName, hash, email ?? null, safeRole, Date.now());

  res.status(201).json({ id: info.lastInsertRowid });
});

// ── PATCH /api/admin/users/:id ────────────────────────────────────────────────

router.patch('/users/:id', async (req: Request, res: Response): Promise<void> => {
  const db   = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id) as DbUser | undefined;
  if (!user) { res.sendStatus(404); return; }

  const {
    displayName, email, role, enabled, twoFaEnabled,
    forcePasswordChange, newPassword, loginLocked,
  } = req.body as Record<string, unknown>;

  const updates: string[] = [];
  const vals:    unknown[] = [];
  let revokeSessions = false;

  if (displayName         !== undefined) { updates.push('display_name = ?');          vals.push(String(displayName)); }
  if (email               !== undefined) { updates.push('email = ?');                  vals.push((email as string) || null); }
  if (role                !== undefined) { updates.push('role = ?');                   vals.push(normalizeRole(role)); revokeSessions = true; }
  if (enabled             !== undefined) { updates.push('enabled = ?');                vals.push(enabled ? 1 : 0); revokeSessions = true; }
  if (twoFaEnabled        !== undefined) { updates.push('two_fa_enabled = ?');         vals.push(twoFaEnabled ? 1 : 0); revokeSessions = true; }
  if (forcePasswordChange !== undefined) { updates.push('force_password_change = ?'); vals.push(forcePasswordChange ? 1 : 0); revokeSessions = true; }
  if (loginLocked !== undefined) {
    updates.push('login_locked = ?');
    vals.push(loginLocked ? 1 : 0);
    revokeSessions = true;
    if (!loginLocked) {
      // Reset failure counters when admin unlocks the account
      updates.push('failed_login_attempts = ?');
      vals.push(0);
      updates.push('locked_until = ?');
      vals.push(null);
    }
  }
  if (newPassword) {
    const password = String(newPassword);
    const policyError = getPasswordPolicyError(password);
    if (policyError) {
      res.status(400).json({ error: policyError });
      return;
    }
    const hash = await hashPassword(password);
    updates.push('password_hash = ?');
    vals.push(hash);
    revokeSessions = true;
  }

  if (updates.length === 0) { res.status(400).json({ error: 'No fields to update' }); return; }

  vals.push(req.params.id);
  db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...vals);
  if (revokeSessions) {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(req.params.id);
  }
  res.sendStatus(204);
});

// ── DELETE /api/admin/users/:id ───────────────────────────────────────────────

router.delete('/users/:id', (req: Request, res: Response): void => {
  const db = getDb();

  const adminCount = (db.prepare(
    "SELECT COUNT(*) as c FROM users WHERE role = 'admin' AND enabled = 1",
  ).get() as { c: number }).c;

  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id) as DbUser | undefined;
  if (!target) { res.sendStatus(404); return; }

  if (target.role === 'admin' && adminCount <= 1) {
    res.status(400).json({ error: 'Cannot delete the last admin account' });
    return;
  }

  // Soft-disable rather than hard-delete to preserve message history
  db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(req.params.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(req.params.id);
  res.sendStatus(204);
});

// ── POST /api/admin/invite ────────────────────────────────────────────────────

router.post('/invite', async (req: Request, res: Response): Promise<void> => {
  const { userId } = req.body as { userId?: number | string };
  if (!userId) { res.status(400).json({ error: 'userId required' }); return; }

  const db   = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as DbUser | undefined;
  if (!user) { res.sendStatus(404); return; }
  if (!user.email) { res.status(400).json({ error: 'User has no email address' }); return; }

  const { otp: inviteCode } = createOtp(user.id, 'invite');
  const appUrl = process.env.APP_URL ?? 'http://localhost:3333';
  const appName = getAppName();

  try {
    await sendMail(
      user.email,
      `You have been invited to ${appName}`,
      `You have been invited to ${appName} secure messaging.\n\nSign in at: ${appUrl}\nUsername: ${user.username}\nTemporary code: ${inviteCode}\n\nThis code expires in 10 minutes. You will be asked to change your password on first login.`,
      `<p>You have been invited to <strong>${appName}</strong> secure messaging.</p>
       <p>Sign in at: <a href="${appUrl}">${appUrl}</a><br>
       Username: <strong>${user.username}</strong><br>
       Temporary code: <strong>${inviteCode}</strong></p>
       <p>This code expires in 10&nbsp;minutes. You will be asked to set a new password on first login.</p>`,
    );
    res.json({ status: 'sent' });
  } catch (err) {
    console.error('[admin] invite email failed:', (err as Error).message);
    res.status(500).json({ error: 'Failed to send invite email' });
  }
});

// ── GET /api/admin/reports ────────────────────────────────────────────────────

router.get('/reports', (_req: Request, res: Response): void => {
  const reports = getDb().prepare(`
    SELECT r.id, r.message_id, r.reported_at, r.reason, r.reviewed, r.action_taken, r.outcome_message,
           reporter.display_name AS reporter_name,
           reviewer.display_name AS reviewer_name,
           m.text                AS message_text,
           m.image_path,
           m.view_once,
           m.is_blurred,
           m.created_at          AS message_at,
           author.display_name   AS author_name
    FROM reports r
    JOIN users    reporter ON reporter.id = r.reported_by
    JOIN messages m         ON m.id        = r.message_id
    JOIN users    author   ON author.id   = m.user_id
    LEFT JOIN users reviewer ON reviewer.id = r.reviewed_by
    ORDER BY r.reported_at DESC
  `).all();
  res.json(reports);
});

// ── PATCH /api/admin/reports/:id ──────────────────────────────────────────────

router.patch('/reports/:id', (req: Request, res: Response): void => {
  const db     = getDb();
  const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(req.params.id);
  if (!report) { res.sendStatus(404); return; }

  const { actionTaken, outcomeMessage } = req.body as { actionTaken?: string; outcomeMessage?: string };
  db.prepare(
    'UPDATE reports SET reviewed = 1, reviewed_by = ?, reviewed_at = ?, action_taken = ?, outcome_message = ? WHERE id = ?',
  ).run(
    req.user!.id,
    Date.now(),
    actionTaken ?? 'Hidden from chat',
    String(outcomeMessage ?? '').trim() || null,
    req.params.id,
  );

  res.sendStatus(204);
});

// ── GET /api/admin/settings ───────────────────────────────────────────────────

router.get('/settings', (_req: Request, res: Response): void => {
  const keys = [
    'display_404',
    'pwa_enabled',          'report_enabled',        'push_notifications_enabled',
    'available_colour_schemes', 'default_font_family',
    'site_title',           'main_header',            'enable_view_once',
    'enable_blur',          'enable_emergency_exit',  'enable_delete_button',
    'delete_button',        'reply_button',           'read_status_seen',
    'read_status_unread',   'chat_icon_url',
    ...MEDIA_SETTING_KEYS,
  ];
  const out: Record<string, string | null> = {};
  for (const k of keys) out[k] = getSetting(k);
  for (const k of MEDIA_SETTING_KEYS) out[k] = normalizeMediaSetting(k, out[k]) ?? getSetting(k);
  out.site_title = getAppName();
  out.main_header = getMainHeader();
  out.vapid_configured = hasVapidConfiguration() ? '1' : '0';
  out.colour_scheme_catalog = JSON.stringify(COLOUR_SCHEME_IDS);
  out.font_option_catalog = JSON.stringify(FONT_OPTION_IDS);
  out.media_setting_options = JSON.stringify(MEDIA_SETTING_OPTIONS);
  res.json(out);
});

// ── PATCH /api/admin/settings ─────────────────────────────────────────────────

router.patch('/settings', (req: Request, res: Response): void => {
  const allowed = [
    'report_enabled',
    'site_title',           'main_header',            'enable_view_once',
    'enable_blur',          'enable_emergency_exit',  'enable_delete_button',
    'delete_button',        'reply_button',           'read_status_seen',
    'read_status_unread',
  ];
  const body = req.body as Record<string, unknown>;

  if ('display_404' in body && !['0', '1'].includes(String(body.display_404))) {
    res.status(400).json({ error: 'Display 404 must be 0 or 1.' });
    return;
  }

  const requestedPwaEnabled = 'pwa_enabled' in body
    ? String(body.pwa_enabled) === '1'
    : getSetting('pwa_enabled') === '1';
  const requestedPushEnabled = 'push_notifications_enabled' in body
    ? String(body.push_notifications_enabled) === '1'
    : getSetting('push_notifications_enabled') === '1';

  if (requestedPushEnabled && !requestedPwaEnabled) {
    res.status(400).json({ error: 'Enable the PWA before enabling push notifications.' });
    return;
  }
  if (requestedPushEnabled && !hasVapidConfiguration()) {
    res.status(400).json({ error: 'Configure VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY before enabling push notifications.' });
    return;
  }

  if ('site_title' in body) {
    const siteTitle = String(body.site_title).trim();
    if (siteTitle.length > 0 && siteTitle.length < MIN_SITE_TITLE_LENGTH) {
      res.status(400).json({ error: `Site Title must be at least ${MIN_SITE_TITLE_LENGTH} characters.` });
      return;
    }
    body.site_title = siteTitle;
  }

  for (const k of allowed) {
    if (k in body) setSetting(k, String(body[k]));
  }
  if ('display_404' in body) setSetting('display_404', String(body.display_404));

  if ('available_colour_schemes' in body) {
    const value = Array.isArray(body.available_colour_schemes)
      ? body.available_colour_schemes.join(',')
      : String(body.available_colour_schemes);
    setSetting('available_colour_schemes', parseAvailableColourSchemes(value).join(','));
  }
  if ('default_font_family' in body) {
    setSetting('default_font_family', normalizeFontOption(String(body.default_font_family)));
  }
  for (const k of MEDIA_SETTING_KEYS) {
    if (k in body) {
      const value = normalizeMediaSetting(k, body[k]);
      if (value !== null) setSetting(k, value);
    }
  }

  if ('pwa_enabled' in body) {
    setSetting('pwa_enabled', requestedPwaEnabled ? '1' : '0');
  }

  const finalPushEnabled = requestedPwaEnabled && requestedPushEnabled;
  if ('push_notifications_enabled' in body || !requestedPwaEnabled) {
    setSetting('push_notifications_enabled', finalPushEnabled ? '1' : '0');
  }
  if (!finalPushEnabled) {
    getDb().prepare('DELETE FROM push_subscriptions').run();
  }

  res.sendStatus(204);
});

// ── POST /api/admin/icon ──────────────────────────────────────────────────────

router.post('/icon', imageUp.single('icon'), async (req: Request, res: Response): Promise<void> => {
  if (!req.file) { res.status(400).json({ error: 'No file uploaded' }); return; }

  const allowed = ['image/jpeg', 'image/png', 'image/webp'];
  const mime    = req.file.mimetype.split(';')[0];
  if (!allowed.includes(mime)) { res.status(400).json({ error: 'Invalid image type' }); return; }

  try {
    const url = await writePwaIcons(req.file.buffer);
    setSetting('chat_icon_url', url);
    res.json({
      url,
      manifestIcons: [
        '/pwa-icon-192.png',
        '/pwa-icon-512.png',
        '/pwa-icon-maskable-192.png',
        '/pwa-icon-maskable-512.png',
      ],
    });
  } catch (err) {
    console.error('[admin] icon processing failed:', (err as Error).message);
    res.status(400).json({ error: 'Failed to process icon image' });
  }
});

// ── POST /api/admin/import/preview ───────────────────────────────────────────

router.post('/import/preview', jsonUp.single('file'), (req: Request, res: Response): void => {
  if (!req.file) { res.status(400).json({ error: 'No file uploaded' }); return; }

  let posts: LegacyPost[];
  try {
    const parsed = JSON.parse(req.file.buffer.toString('utf8')) as unknown;
    if (!Array.isArray(parsed)) throw new Error('Expected a JSON array');
    if (parsed.length > MAX_IMPORT_POSTS) throw new Error(`Import contains too many posts (max ${MAX_IMPORT_POSTS})`);
    posts = parsed.map(normalizeLegacyPost);
  } catch (err) {
    res.status(400).json({ error: `Invalid JSON: ${(err as Error).message}` });
    return;
  }

  const db = getDb();
  const existingUsers = db.prepare(
    'SELECT id, username, display_name FROM users WHERE enabled = 1 ORDER BY display_name',
  ).all() as Array<{ id: number; username: string; display_name: string }>;

  // Build lookup map for auto-suggestions
  const nameToUser = new Map<string, { id: number; display_name: string; username: string }>();
  existingUsers.forEach(u => nameToUser.set(u.display_name.trim().toLowerCase(), u));

  // Collect all unique display names (post authors + seenBy viewers)
  const uniqueNames = new Map<string, string>(); // trimmed name → original casing
  posts.forEach(p => {
    if (p.user) uniqueNames.set(p.user.trim().toLowerCase(), p.user.trim());
    if (Array.isArray(p.seenBy)) {
      p.seenBy.forEach(n => { if (n) uniqueNames.set(n.trim().toLowerCase(), n.trim()); });
    }
  });

  const nameSuggestions = Array.from(uniqueNames.entries()).map(([key, name]) => {
    const matched = nameToUser.get(key);
    return {
      name,
      suggestedUserId:      matched?.id          ?? null,
      suggestedDisplayName: matched?.display_name ?? null,
      suggestedUsername:    matched?.username     ?? null,
    };
  });

  // Store parsed posts under a one-time token (30-minute TTL)
  const previewToken = crypto.randomUUID();
  importPreviews.set(previewToken, { posts, expiresAt: Date.now() + 30 * 60_000 });

  res.json({
    previewToken,
    postCount:    posts.length,
    uniqueNames:  nameSuggestions,
    existingUsers: existingUsers.map(u => ({ id: u.id, display_name: u.display_name, username: u.username })),
  });
});

// ── GET /api/admin/export/posts ──────────────────────────────────────────────

router.get('/export/posts', (req: Request, res: Response): void => {
  const filter = getMessageFilter(req, res, 'active');
  if (!filter) return;
  const db = getDb();
  const rows = db.prepare(`
    SELECT m.id, u.display_name AS user, m.text, m.image_path, m.blur_preview_path,
           m.view_once, m.is_blurred, m.reply_to_id, m.reply_user, m.reply_text, m.created_at
    FROM messages m
    JOIN users u ON u.id = m.user_id
    WHERE ${filter.condition}
    ORDER BY m.created_at ASC
  `).all(...filter.params) as ExportMessageRow[];

  const seenRows = db.prepare(`
    SELECT mv.message_id, u.display_name
    FROM message_views mv
    JOIN users u ON u.id = mv.user_id
    ORDER BY mv.viewed_at ASC
  `).all() as Array<{ message_id: string; display_name: string }>;

  const seenBy = new Map<string, string[]>();
  for (const row of seenRows) {
    const names = seenBy.get(row.message_id) ?? [];
    names.push(row.display_name);
    seenBy.set(row.message_id, names);
  }

  const posts: LegacyPost[] = rows.map(row => ({
    id: row.id,
    user: row.user,
    text: row.text ?? '',
    imagePath: row.image_path ?? undefined,
    blurPreviewPath: row.blur_preview_path ?? undefined,
    viewOnce: row.view_once === 1,
    isBlurred: row.is_blurred === 1,
    replyId: row.reply_to_id ?? undefined,
    replyUser: row.reply_user ?? undefined,
    replyText: row.reply_text ?? undefined,
    createdAt: row.created_at,
    seenBy: seenBy.get(row.id) ?? [],
  }));

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="posts-${stamp}.json"`);
  res.send(JSON.stringify(posts, null, 2));
});

// ── POST /api/admin/import/commit ─────────────────────────────────────────────

router.post('/import/commit', async (req: Request, res: Response): Promise<void> => {
  const { previewToken, mapping } = req.body as {
    previewToken?: string;
    mapping?: Record<string, number | null>;
  };

  if (!previewToken || !mapping) {
    res.status(400).json({ error: 'previewToken and mapping are required' });
    return;
  }

  const preview = importPreviews.get(previewToken);
  if (!preview || preview.expiresAt < Date.now()) {
    importPreviews.delete(previewToken);
    res.status(400).json({ error: 'Preview session expired. Please re-upload the file.' });
    return;
  }
  importPreviews.delete(previewToken); // single-use

  const db = getDb();

  // Build trimmed-name → userId from the admin's mapping.
  // Entries where userId is null trigger auto-creation of a stub account.
  const nameToUserId = new Map<string, number>(); // trimmed original-case name → userId
  const created: Array<{ displayName: string; username: string; temporaryPassword: string }> = [];

  for (const [importedName, userId] of Object.entries(mapping)) {
    const trimmed = importedName.trim();
    if (userId !== null && userId !== undefined && Number.isInteger(Number(userId))) {
      const user = db.prepare('SELECT id FROM users WHERE id = ?').get(Number(userId));
      if (user) nameToUserId.set(trimmed, Number(userId));
    } else {
      // Auto-create a stub user for this display name
      const base    = trimmed.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase().slice(0, 28);
      let username  = `${base}_imported`;
      let attempt   = 0;
      while (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) {
        attempt++;
        username = `${base}_imported_${attempt}`;
      }
      const password = crypto.randomBytes(8).toString('hex');
      const hash     = await hashPassword(password);
      try {
        const info = db.prepare(`
          INSERT INTO users (username, display_name, password_hash, role, force_password_change, enabled, created_at)
          VALUES (?, ?, ?, 'user', 1, 1, ?)
        `).run(username, trimmed, hash, Date.now());
        const newId = Number(info.lastInsertRowid);
        nameToUserId.set(trimmed, newId);
        created.push({ displayName: trimmed, username, temporaryPassword: password });
      } catch { /* skip if creation fails */ }
    }
  }

  // Also populate from existing users by display name (for seenBy names that
  // may not have appeared as post authors and thus have no mapping entry)
  (db.prepare('SELECT id, display_name FROM users').all() as Array<{ id: number; display_name: string }>)
    .forEach(u => {
      const t = u.display_name.trim();
      if (!nameToUserId.has(t)) nameToUserId.set(t, u.id);
    });

  const posts    = preview.posts;
  let imported   = 0;
  let skipped    = 0;

  for (const p of posts) {
    if (!p?.user) { skipped++; continue; }

    const userId = nameToUserId.get(p.user.trim());
    if (!userId) { skipped++; continue; }

    if (p.id) {
      const exists = db.prepare('SELECT id FROM messages WHERE id = ?').get(p.id);
      if (exists) { skipped++; continue; }
    }

    const msgId = p.id ?? crypto.randomUUID();
    try {
      db.prepare(`
        INSERT INTO messages
          (id, user_id, text, image_path, blur_preview_path, view_once, is_blurred,
           reply_to_id, reply_user, reply_text, created_at, submitted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        msgId, userId,
        p.text      ?? '',
        p.imagePath ?? null,
        p.blurPreviewPath ?? null,
        p.viewOnce  ? 1 : 0,
        p.isBlurred ? 1 : 0,
        p.replyId   ?? null,
        p.replyUser ?? null,
        p.replyText ?? null,
        p.createdAt ?? Date.now(),
        p.createdAt ?? null,
      );
      imported++;

      // Restore view-once seen state using the same name→userId mapping
      if (p.viewOnce && Array.isArray(p.seenBy) && p.seenBy.length > 0) {
        for (const viewerName of p.seenBy) {
          const viewerUserId = nameToUserId.get(viewerName.trim());
          if (viewerUserId) {
            try {
              db.prepare(
                'INSERT OR IGNORE INTO message_views (message_id, user_id, viewed_at) VALUES (?, ?, ?)',
              ).run(msgId, viewerUserId, p.createdAt ?? Date.now());
            } catch { /* ignore */ }
          }
        }
      }
    } catch (err) {
      console.warn('[import] failed row:', (err as Error).message);
      skipped++;
    }
  }

  res.json({ imported, skipped, createdUsers: created });
});

export default router;
