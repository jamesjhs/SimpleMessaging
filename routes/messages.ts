/**
 * routes/messages.ts
 * Chat messages, typing indicator, view-once, reports, user preferences, and public config.
 */

import { Router, Request, Response }    from 'express';
import multer, { MulterError }          from 'multer';
import sharp                            from 'sharp';
import webpush                          from 'web-push';
import path                             from 'path';
import fs                               from 'fs';
import crypto                           from 'crypto';
import { getDb, getSetting }            from '../db';
import { requireAuth, sendMail }        from '../lib/auth';
import { rateLimiter }                  from '../lib/rateLimiter';
import { isColourSchemeAvailable, parseAvailableColourSchemes } from '../lib/colourSchemes';
import { getAppName, getMainHeader }    from '../lib/appName';
import { FONT_OPTION_IDS, normalizeFontOption } from '../lib/fontOptions';
import { MEDIA_SETTING_DEFAULTS, normalizeMediaSetting } from '../lib/mediaSettings';
import type { DbMessage, ApiPost, DbUserPreferences, UserRole } from '../types';
import { version as APP_VERSION }       from '../package.json';

const router      = Router();
const UPLOADS_DIR = path.join(__dirname, '..', 'uploads');

function getMediaSetting(key: keyof typeof MEDIA_SETTING_DEFAULTS): string {
  return normalizeMediaSetting(key, getSetting(key) ?? MEDIA_SETTING_DEFAULTS[key])
    ?? MEDIA_SETTING_DEFAULTS[key];
}

// ── VAPID initialisation ──────────────────────────────────────────────────────

const VAPID_PUBLIC_KEY  = process.env.VAPID_PUBLIC_KEY  ?? '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY ?? '';

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    `mailto:${process.env.SMTP_FROM?.replace(/.*<(.+)>/, '$1') ?? 'noreply@localhost'}`,
    VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY,
  );
}

function isPwaEnabled(): boolean {
  return getSetting('pwa_enabled') === '1';
}

function isPushAdminEnabled(): boolean {
  return getSetting('push_notifications_enabled') === '1';
}

function isPushConfigured(): boolean {
  return Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
}

function isPushAvailable(): boolean {
  return isPwaEnabled() && isPushAdminEnabled() && isPushConfigured();
}

// In-memory typing state (transient – not persisted)
const typingUsers = new Map<string, number>(); // displayName → timestamp

function isObserverRole(role: string): boolean {
  return role === 'admin' || role === 'adult';
}

interface PostViewer {
  id: number;
  role: UserRole;
}

interface MessageReportState {
  flagged: boolean;
  reporterOutcome: string | null;
  adultStatusText: string | null;
}

function getMessageReportState(messageId: string, viewer?: PostViewer): MessageReportState {
  const db = getDb();
  const rows = db.prepare(`
    SELECT reported_by, reviewed, outcome_message
    FROM reports
    WHERE message_id = ?
    ORDER BY reported_at ASC
  `).all(messageId) as Array<{ reported_by: number; reviewed: 0 | 1; outcome_message: string | null }>;

  const reporterOutcome = viewer
    ? rows.find(r => r.reported_by === viewer.id && r.reviewed === 1 && r.outcome_message)?.outcome_message ?? null
    : null;
  const reviewedWithOutcome = [...rows].reverse()
    .find(r => r.reviewed === 1 && r.outcome_message)?.outcome_message ?? null;

  return {
    flagged: rows.length > 0,
    reporterOutcome,
    adultStatusText: rows.length > 0 ? reviewedWithOutcome || 'Pending review' : null,
  };
}

async function notifyAdminsOfReport(messageId: string, reporterName: string, reason: string): Promise<void> {
  const db = getDb();
  const admins = db.prepare(`
    SELECT email FROM users
    WHERE role = 'admin' AND enabled = 1 AND email IS NOT NULL AND TRIM(email) != ''
  `).all() as Array<{ email: string }>;
  if (admins.length === 0) return;

  const appName = getAppName();
  const appUrl = process.env.APP_URL ?? 'http://localhost:3333';
  const subject = 'Message sent for moderation';
  const text = [
    `A message has been sent for moderation in ${appName}.`,
    '',
    `Reported by: ${reporterName}`,
    `Message ID: ${messageId}`,
    `Reason: ${reason || 'No reason supplied.'}`,
    '',
    `Review it in the admin panel: ${appUrl}/admin`,
  ].join('\n');
  const html = `
    <p>A message has been sent for moderation in <strong>${appName}</strong>.</p>
    <p><strong>Reported by:</strong> ${escapeHtmlForEmail(reporterName)}<br>
    <strong>Message ID:</strong> ${escapeHtmlForEmail(messageId)}<br>
    <strong>Reason:</strong> ${escapeHtmlForEmail(reason || 'No reason supplied.')}</p>
    <p><a href="${escapeHtmlForEmail(appUrl)}/admin">Open the admin panel</a></p>
  `;

  await Promise.allSettled(admins.map(admin => sendMail(admin.email, subject, text, html)));
}

function escapeHtmlForEmail(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// ── Multer configuration ──────────────────────────────────────────────────────

const ALLOWED_MIMES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'video/mp4',  'video/webm', 'video/x-matroska', 'video/quicktime',
  'audio/webm', 'audio/ogg',  'audio/mpeg',       'audio/mp4',
  'audio/wav',  'audio/x-wav',
]);
const ALLOWED_MEDIA_LABEL = 'JPEG, PNG, GIF, WebP, MP4, WebM, MKV, MOV, MP3, OGG, WAV, M4A, or WebM audio';
const SAFE_UPLOAD_PATH_RE = /^\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:\.blur)?\.(?:jpg|jpeg|png|gif|webp|mp4|webm|mkv|mov|weba|mp3|ogg|wav|m4a|aac)$/i;

function normalizeStoredMediaPath(filePath: string | null): string | null {
  if (!filePath) return null;
  return SAFE_UPLOAD_PATH_RE.test(filePath) ? filePath : null;
}

function getMediaTypeFromPath(filePath: string | null): 'image' | 'video' | 'audio' | null {
  if (!filePath) return null;
  if (/\.(mp4|webm|mkv|mov)$/i.test(filePath)) return 'video';
  if (/\.(weba|mp3|ogg|wav|m4a|aac)$/i.test(filePath)) return 'audio';
  return 'image';
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits:  { fileSize: 100 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const baseMime = file.mimetype.split(';')[0];
    if (ALLOWED_MIMES.has(baseMime)) return cb(null, true);
    console.warn('[upload] rejected mime type:', file.mimetype);
    cb(new Error(`Unsupported media type. Please upload ${ALLOWED_MEDIA_LABEL}.`));
  },
});

type UploadFiles = Partial<Record<'image' | 'blurPreview', Express.Multer.File[]>>;

function getUploadedFiles(req: Request): UploadFiles {
  return (req.files ?? {}) as UploadFiles;
}

async function writeBlurredImagePreview(buffer: Buffer, filepath: string): Promise<void> {
  await sharp(buffer)
    .rotate()
    .resize(240, 240, { fit: 'cover', withoutEnlargement: true })
    .blur(16)
    .jpeg({ quality: 50 })
    .toFile(filepath);
}

// ── Helper: DB row → API post object ─────────────────────────────────────────

function rowToPost(row: DbMessage, viewer?: PostViewer): ApiPost {
  const db = getDb();
  const reportState = getMessageReportState(row.id, viewer);
  const isNormalViewer = viewer?.role === 'user';
  const isAdultViewer = viewer?.role === 'adult';
  const hiddenForNormal = reportState.flagged && isNormalViewer;
  const outcomeText = hiddenForNormal ? reportState.reporterOutcome : null;

  const seenBy = (db.prepare(`
    SELECT u.display_name FROM message_views mv
    JOIN users u ON u.id = mv.user_id
    WHERE mv.message_id = ? AND u.role = 'user'
  `).all(row.id) as Array<{ display_name: string }>).map(r => r.display_name);

  const reactionRows = db.prepare(`
    SELECT r.emoji, u.display_name FROM message_reactions r
    JOIN users u ON u.id = r.user_id
    WHERE r.message_id = ?
    ORDER BY r.created_at
  `).all(row.id) as Array<{ emoji: string; display_name: string }>;

  const reactionsMap = new Map<string, string[]>();
  for (const r of reactionRows) {
    const users = reactionsMap.get(r.emoji) ?? [];
    users.push(r.display_name);
    reactionsMap.set(r.emoji, users);
  }
  const reactions = [...reactionsMap.entries()].map(([emoji, users]) => ({ emoji, users }));

  // For view-once messages, withhold the file path once the requesting user
  // has already opened it.  Observer roles always receive the path (no view
  // record is written for them) so moderation workflows are not broken.
  let imagePath = normalizeStoredMediaPath(row.image_path ?? null);
  let blurPreviewPath = normalizeStoredMediaPath(row.blur_preview_path ?? null);
  if (row.view_once === 1 && imagePath && viewer?.role === 'user') {
    const alreadyViewed = db.prepare(
      'SELECT 1 FROM message_views WHERE message_id = ? AND user_id = ?',
    ).get(row.id, viewer.id);
    if (alreadyViewed) imagePath = null;
  }

  if (hiddenForNormal) imagePath = null;

  return {
    id:        row.id,
    user:      row.display_name ?? '',
    text:      outcomeText || (hiddenForNormal ? 'Message flagged' : row.text ?? ''),
    imagePath,
    blurPreviewPath: !hiddenForNormal && row.is_blurred === 1 ? blurPreviewPath : null,
    mediaType: getMediaTypeFromPath(imagePath),
    viewOnce:  !hiddenForNormal && row.view_once  === 1,
    isBlurred: !hiddenForNormal && row.is_blurred === 1,
    createdAt: row.created_at,
    seenBy,
    replyUser: hiddenForNormal ? null : row.reply_user  ?? null,
    replyText: hiddenForNormal ? null : row.reply_text  ?? null,
    replyId:   hiddenForNormal ? null : row.reply_to_id ?? null,
    reactions: hiddenForNormal ? [] : reactions,
    flagged:   reportState.flagged,
    flagState: outcomeText ? 'outcome' : hiddenForNormal ? 'hidden' : isAdultViewer && reportState.flagged ? 'adult' : 'none',
    moderationOutcome: outcomeText,
    flagStatusText: isAdultViewer && reportState.flagged ? reportState.adultStatusText : null,
  };
}

// ── GET /api/me ───────────────────────────────────────────────────────────────

router.get('/me', requireAuth, (req: Request, res: Response): void => {
  res.json({
    user:                req.user!.display_name,
    role:                req.user!.role,
    forcePasswordChange: req.user!.force_password_change === 1,
    twoFaEnabled:        req.user!.two_fa_enabled         === 1,
  });
});

// ── GET /api/config ───────────────────────────────────────────────────────────

router.get('/config', (_req: Request, res: Response): void => {
  res.json({
    siteTitle:                  getAppName(),
    mainHeader:                 getMainHeader(),
    readStatusSeen:             getSetting('read_status_seen')      ?? '✓✓',
    readStatusUnread:           getSetting('read_status_unread')    ?? '✓',
    deleteButton:               getSetting('delete_button')         ?? '✗',
    replyButton:                getSetting('reply_button')          ?? '↩',
    enableDeleteButton:         getSetting('enable_delete_button') !== '0',
    enableViewOnce:             getSetting('enable_view_once')     !== '0',
    enableBlur:                 getSetting('enable_blur')          !== '0',
    enableEmergencyExit:        getSetting('enable_emergency_exit') !== '0',
    enableReport:               getSetting('report_enabled')        === '1',
    pwaEnabled:                 getSetting('pwa_enabled')           === '1',
    pushNotificationsEnabled:   getSetting('push_notifications_enabled') === '1',
    vapidPublicKey:             VAPID_PUBLIC_KEY || null,
    turnstileSiteKey:           process.env.TURNSTILE_SITE_KEY      ?? null,
    chatIconUrl:                getSetting('chat_icon_url')         ?? null,
    availableColourSchemes:     parseAvailableColourSchemes(getSetting('available_colour_schemes')),
    fontOptions:                FONT_OPTION_IDS,
    defaultFontFamily:          normalizeFontOption(getSetting('default_font_family')),
    media: {
      videoRecordingSize:         getMediaSetting('video_recording_size'),
      videoRecordingFps:          getMediaSetting('video_recording_fps'),
      videoRecordingVideoBitrate: getMediaSetting('video_recording_video_bitrate'),
      videoRecordingAudioBitrate: getMediaSetting('video_recording_audio_bitrate'),
      videoConversionSize:        getMediaSetting('video_conversion_size'),
      videoConversionFps:         getMediaSetting('video_conversion_fps'),
      videoConversionVideoBitrate:getMediaSetting('video_conversion_video_bitrate'),
      videoConversionAudioBitrate:getMediaSetting('video_conversion_audio_bitrate'),
      audioUploadFormat:          getMediaSetting('audio_upload_format'),
      audioUploadBitrate:         getMediaSetting('audio_upload_bitrate'),
      audioRecordingSampleRate:   getMediaSetting('audio_recording_sample_rate'),
      audioRecordingMaxSeconds:   getMediaSetting('audio_recording_max_seconds'),
      audioEchoCancellation:      getMediaSetting('audio_echo_cancellation') === '1',
      audioNoiseSuppression:      getMediaSetting('audio_noise_suppression') === '1',
      audioAutoGainControl:       getMediaSetting('audio_auto_gain_control') === '1',
    },
    appVersion:                 APP_VERSION,
  });
});

// ── GET /api/messages ─────────────────────────────────────────────────────────

router.get('/messages', requireAuth, rateLimiter({ windowMs: 60_000, max: 120 }), (req: Request, res: Response): void => {
  const db  = getDb();
  const now = Date.now();

  if (req.query.active !== 'false' && req.user!.role === 'user') {
    db.prepare('UPDATE users SET last_seen = ? WHERE id = ?').run(now, req.user!.id);
  }

  // Prune stale typing entries (> 5 s)
  for (const [name, ts] of typingUsers) {
    if (now - ts > 5000) typingUsers.delete(name);
  }

  const limit  = parseInt(String(req.query.limit  ?? '50'), 10);
  const before = req.query.before ? parseInt(String(req.query.before), 10) : null;

  const rows: DbMessage[] = before
    ? (db.prepare(`
        SELECT m.*, u.display_name FROM messages m
        JOIN users u ON u.id = m.user_id
        WHERE m.deleted_at IS NULL AND m.created_at < ?
        ORDER BY m.created_at DESC LIMIT ?
      `).all(before, limit) as DbMessage[]).reverse()
    : (db.prepare(`
        SELECT m.*, u.display_name FROM messages m
        JOIN users u ON u.id = m.user_id
        WHERE m.deleted_at IS NULL
        ORDER BY m.created_at DESC LIMIT ?
      `).all(limit) as DbMessage[]).reverse();

  const userRows = db.prepare(
    `SELECT display_name, last_seen FROM users WHERE last_seen IS NOT NULL AND role = 'user'`,
  ).all() as Array<{ display_name: string; last_seen: number }>;

  const lastSeen: Record<string, number> = {};
  for (const u of userRows) lastSeen[u.display_name] = u.last_seen;

  const typing = [...typingUsers.keys()].filter(n => n !== req.user!.display_name);
  // Pass the requesting user's ID so view-once images are withheld after first
  // view.  Admins receive full imagePaths for moderation; no view record is
  // written for them so requestingUserId stays undefined.
  const posts  = rows.map(row => rowToPost(row, { id: req.user!.id, role: req.user!.role }));

  res.json({ posts, total: posts.length, typing, lastSeen });
});

// ── POST /api/messages ────────────────────────────────────────────────────────

router.post(
  '/messages',
  requireAuth,
  rateLimiter({ windowMs: 60_000, max: 30, message: 'Sending too fast. Please slow down.' }),
  upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'blurPreview', maxCount: 1 },
  ]),
  async (req: Request, res: Response): Promise<void> => {
    if (isObserverRole(req.user!.role)) {
      res.status(403).json({ error: 'Observer accounts cannot send chat messages' });
      return;
    }

    const { text, viewOnce, isBlurred, replyUser, replyText, replyId, submittedAt } =
      (req.body ?? {}) as Record<string, string | undefined>;
    const files = getUploadedFiles(req);
    const mediaFile = files.image?.[0] ?? null;
    const clientBlurPreview = files.blurPreview?.[0] ?? null;
    const wantsBlur = isBlurred === 'true';

    const hasText  = !!text && text.trim() !== '';
    const hasMedia = !!mediaFile;

    if (!hasText && !hasMedia) {
      res.status(400).json({ error: 'Post content required' });
      return;
    }

    let imagePath: string | null = null;
    let blurPreviewPath: string | null = null;

    if (mediaFile) {
      const baseMime = mediaFile.mimetype.split(';')[0];
      const isVideo  = baseMime.startsWith('video/');
      const isAudio  = baseMime.startsWith('audio/');
      const ext      = isVideo
        ? (baseMime.includes('webm') || baseMime.includes('matroska') ? '.webm' : '.mp4')
        : isAudio
          ? baseMime.includes('ogg') ? '.ogg'
            : baseMime.includes('mpeg') ? '.mp3'
              : baseMime.includes('wav') ? '.wav'
                : baseMime.includes('mp4') ? '.m4a'
                  : '.weba'
          : '.jpg';
      const idBase = crypto.randomUUID();
      const filename = `${idBase}${ext}`;
      const filepath = path.join(UPLOADS_DIR, filename);

      try {
        if (isVideo || isAudio) {
          fs.writeFileSync(filepath, mediaFile.buffer);
        } else {
          const imageMaxDimension = parseInt(getMediaSetting('image_max_dimension'), 10);
          await sharp(mediaFile.buffer)
            .rotate()
            .resize(imageMaxDimension, imageMaxDimension, { fit: 'inside', withoutEnlargement: true })
            .toFormat('jpeg')
            .jpeg({ quality: 85 })
            .withMetadata()
            .toFile(filepath);
          if (wantsBlur) {
            const previewFilename = `${idBase}.blur.jpg`;
            await writeBlurredImagePreview(mediaFile.buffer, path.join(UPLOADS_DIR, previewFilename));
            blurPreviewPath = `/uploads/${previewFilename}`;
          }
        }
        if (wantsBlur && isVideo && clientBlurPreview) {
          const previewMime = clientBlurPreview.mimetype.split(';')[0];
          if (previewMime.startsWith('image/')) {
            const previewFilename = `${idBase}.blur.jpg`;
            await writeBlurredImagePreview(clientBlurPreview.buffer, path.join(UPLOADS_DIR, previewFilename));
            blurPreviewPath = `/uploads/${previewFilename}`;
          }
        }
        imagePath = `/uploads/${filename}`;
      } catch (err) {
        console.error('[upload] processing error:', (err as Error).message);
        res.status(500).json({ error: 'Media processing failed' });
        return;
      }
    }

    const now        = Date.now();
    const clientTime = parseInt(submittedAt ?? '', 10);
    const createdAt  = Number.isFinite(clientTime) && Math.abs(clientTime - now) < 5 * 60 * 1000
      ? clientTime
      : now;

    const id = crypto.randomUUID();
    getDb().prepare(`
      INSERT INTO messages
        (id, user_id, text, image_path, blur_preview_path, view_once, is_blurred,
         reply_to_id, reply_user, reply_text, created_at, submitted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      req.user!.id,
      text?.trim() ?? '',
      imagePath,
      blurPreviewPath,
      viewOnce  === 'true' ? 1 : 0,
      wantsBlur ? 1 : 0,
      (replyId && replyId !== 'undefined') ? replyId : null,
      replyUser ?? null,
      replyText ?? null,
      createdAt,
      parseInt(submittedAt ?? '', 10) || now,
    );

    // Dispatch push notifications to all other subscribed users (fire-and-forget)
    if (isPushAvailable()) {
      const senderName = req.user!.display_name;
      const preview    = text?.trim()
        ? (text.trim().length > 80 ? text.trim().slice(0, 80) + '…' : text.trim())
        : '📎 Media';
      const payload = JSON.stringify({ title: senderName, body: preview });

      const subs = getDb().prepare(`
        SELECT ps.endpoint, ps.p256dh, ps.auth
        FROM push_subscriptions ps
        JOIN users u ON u.id = ps.user_id
        WHERE ps.user_id != ? AND u.enabled = 1 AND u.role = 'user'
      `).all(req.user!.id) as Array<{ endpoint: string; p256dh: string; auth: string }>;

      for (const sub of subs) {
        webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload,
        ).catch(err => {
          // Remove stale subscriptions (410 Gone / 404 Not Found)
          if (err.statusCode === 410 || err.statusCode === 404) {
            getDb().prepare(
              'DELETE FROM push_subscriptions WHERE endpoint = ?',
            ).run(sub.endpoint);
          }
        });
      }
    }

    res.status(201).json({ success: true });
  },
);

// ── DELETE /api/messages/:id ──────────────────────────────────────────────────

router.delete('/messages/:id', requireAuth, rateLimiter({ windowMs: 60_000, max: 30 }), (req: Request, res: Response): void => {
  const db  = getDb();
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(req.params.id) as DbMessage | undefined;
  if (!msg) { res.sendStatus(404); return; }

  if (req.user!.role === 'adult') {
    res.sendStatus(403);
    return;
  }

  if (msg.user_id !== req.user!.id && req.user!.role !== 'admin') {
    res.sendStatus(403);
    return;
  }

  // Soft-delete – content and media path are retained for audit purposes
  db.prepare('UPDATE messages SET deleted_at = ?, deleted_by = ? WHERE id = ? AND deleted_at IS NULL')
    .run(Date.now(), req.user!.id, req.params.id);

  res.sendStatus(204);
});

// ── POST /api/messages/:id/view  (view-once) ─────────────────────────────────

router.post('/messages/:id/view', requireAuth, rateLimiter({ windowMs: 60_000, max: 60 }), (req: Request, res: Response): void => {
  const db  = getDb();
  const msg = db.prepare(
    'SELECT * FROM messages WHERE id = ? AND deleted_at IS NULL',
  ).get(req.params.id) as DbMessage | undefined;

  if (!msg) { res.sendStatus(404); return; }
  if (req.user!.role === 'user') {
    const flagged = db.prepare('SELECT 1 FROM reports WHERE message_id = ? LIMIT 1').get(msg.id);
    if (flagged) {
      res.status(403).json({ error: 'Message has been flagged for moderation' });
      return;
    }
  }

  if (msg.view_once && !isObserverRole(req.user!.role)) {
    // Enforce true one-time access: once a user has viewed the message the
    // image path is never returned again.
    const alreadyViewed = db.prepare(
      'SELECT 1 FROM message_views WHERE message_id = ? AND user_id = ?',
    ).get(msg.id, req.user!.id);

    if (alreadyViewed) {
      res.status(403).json({ error: 'Message already viewed' });
      return;
    }

    db.prepare('INSERT INTO message_views (message_id, user_id, viewed_at) VALUES (?, ?, ?)')
      .run(msg.id, req.user!.id, Date.now());
  }

  const imagePath = normalizeStoredMediaPath(msg.image_path ?? null);
  if (!imagePath) {
    res.status(404).json({ error: 'Media unavailable' });
    return;
  }
  res.json({ imagePath, mediaType: getMediaTypeFromPath(imagePath) });
});

// ── POST /api/messages/:id/report ────────────────────────────────────────────

router.post('/messages/:id/report', requireAuth, rateLimiter({ windowMs: 60_000, max: 10 }), async (req: Request, res: Response): Promise<void> => {
  if (getSetting('report_enabled') !== '1') {
    res.status(403).json({ error: 'Reporting is not enabled' });
    return;
  }

  const db  = getDb();
  const { reason } = (req.body ?? {}) as { reason?: string };
  const safeReason = String(reason ?? '').trim().slice(0, 1000);
  const msg = db.prepare(
    'SELECT * FROM messages WHERE id = ? AND deleted_at IS NULL',
  ).get(req.params.id) as DbMessage | undefined;

  if (!msg) { res.sendStatus(404); return; }
  if (msg.user_id === req.user!.id) {
    res.status(400).json({ error: 'Cannot report your own message' });
    return;
  }

  const existing = db.prepare(
    'SELECT id FROM reports WHERE message_id = ? AND reported_by = ? AND reviewed = 0',
  ).get(msg.id, req.user!.id) as { id: number } | undefined;

  if (existing) { res.status(409).json({ error: 'Already reported' }); return; }

  db.prepare('INSERT INTO reports (message_id, reported_by, reported_at, reason) VALUES (?, ?, ?, ?)')
    .run(msg.id, req.user!.id, Date.now(), safeReason || null);

  notifyAdminsOfReport(msg.id, req.user!.display_name, safeReason).catch(err => {
    console.error('[reports] admin notification failed:', (err as Error).message);
  });

  res.json({ status: 'reported' });
});

// ── POST /api/typing ──────────────────────────────────────────────────────────

router.post('/typing', requireAuth, rateLimiter({ windowMs: 60_000, max: 120 }), (req: Request, res: Response): void => {
  if (isObserverRole(req.user!.role)) {
    res.sendStatus(204);
    return;
  }
  const { isTyping } = req.body as { isTyping?: boolean };
  if (isTyping) typingUsers.set(req.user!.display_name, Date.now());
  else          typingUsers.delete(req.user!.display_name);
  res.sendStatus(204);
});

// ── GET /api/preferences ──────────────────────────────────────────────────────

router.get('/preferences', requireAuth, (req: Request, res: Response): void => {
  const db  = getDb();
  const row = db.prepare('SELECT * FROM user_preferences WHERE user_id = ?')
    .get(req.user!.id) as DbUserPreferences | undefined;

  const availableSchemes = parseAvailableColourSchemes(getSetting('available_colour_schemes'));
  const savedScheme = row?.colour_scheme ?? 'default';

  res.json({
    scheme:      availableSchemes.includes(savedScheme) ? savedScheme : availableSchemes[0],
    enterToSend: row?.enter_to_send === 1,
    pushEnabled: row?.push_enabled === 1,
    fontSize:    row?.font_size ?? 15,
    fontFamily:  row?.font_family ? normalizeFontOption(row.font_family) : normalizeFontOption(getSetting('default_font_family')),
  });
});

// ── POST /api/preferences ─────────────────────────────────────────────────────

router.post('/preferences', requireAuth, rateLimiter({ windowMs: 60_000, max: 30 }), (req: Request, res: Response): void => {
  const { scheme, enterToSend, pushEnabled, fontSize, fontFamily } = req.body as {
    scheme?:      string;
    enterToSend?: boolean;
    pushEnabled?: boolean;
    fontSize?:    number;
    fontFamily?:  string;
  };

  if (fontSize !== undefined) {
    const size = Math.round(Number(fontSize));
    if (!Number.isFinite(size) || size < 11 || size > 24) {
      res.status(400).json({ error: 'fontSize must be an integer between 11 and 24' });
      return;
    }
  }
  if (scheme !== undefined && !isColourSchemeAvailable(String(scheme), getSetting('available_colour_schemes'))) {
    res.status(400).json({ error: 'Selected colour scheme is not available' });
    return;
  }
  if (fontFamily !== undefined && normalizeFontOption(String(fontFamily)) !== String(fontFamily)) {
    res.status(400).json({ error: 'Selected font is not available' });
    return;
  }

  const db  = getDb();
  const now = Date.now();
  const row = db.prepare('SELECT * FROM user_preferences WHERE user_id = ?').get(req.user!.id) as DbUserPreferences | undefined;

  if (row) {
    const updates: string[] = [];
    const vals:    unknown[] = [];
    if (scheme      !== undefined) { updates.push('colour_scheme = ?'); vals.push(String(scheme)); }
    if (enterToSend !== undefined) { updates.push('enter_to_send = ?'); vals.push(enterToSend ? 1 : 0); }
    if (pushEnabled !== undefined) { updates.push('push_enabled = ?');   vals.push(pushEnabled ? 1 : 0); }
    if (fontSize    !== undefined) { updates.push('font_size = ?');     vals.push(Math.round(Number(fontSize))); }
    if (fontFamily  !== undefined) { updates.push('font_family = ?');   vals.push(normalizeFontOption(String(fontFamily))); }
    if (updates.length > 0) {
      updates.push('updated_at = ?');
      vals.push(now, req.user!.id);
      db.prepare(`UPDATE user_preferences SET ${updates.join(', ')} WHERE user_id = ?`).run(...vals);
    }
  } else {
    db.prepare(
      'INSERT INTO user_preferences (user_id, colour_scheme, enter_to_send, push_enabled, font_size, font_family, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      req.user!.id,
      scheme ?? 'default',
      enterToSend ? 1 : 0,
      pushEnabled ? 1 : 0,
      fontSize !== undefined ? Math.round(Number(fontSize)) : null,
      fontFamily !== undefined ? normalizeFontOption(String(fontFamily)) : null,
      now,
    );
  }

  res.sendStatus(204);
});

// ── POST /api/messages/:id/react ─────────────────────────────────────────────

const ALLOWED_REACTION_EMOJIS = new Set(['👍', '❤️', '😂', '😮', '😢', '👏', '🔥', '😡']);

router.post('/messages/:id/react', requireAuth, rateLimiter({ windowMs: 60_000, max: 60 }), (req: Request, res: Response): void => {
  if (isObserverRole(req.user!.role)) {
    res.status(403).json({ error: 'Observer accounts cannot react to messages' });
    return;
  }

  const { emoji } = req.body as { emoji?: string };

  if (!emoji || typeof emoji !== 'string') {
    res.status(400).json({ error: 'emoji required' });
    return;
  }
  if (!ALLOWED_REACTION_EMOJIS.has(emoji)) {
    res.status(400).json({ error: 'Invalid emoji' });
    return;
  }

  const db  = getDb();
  const msg = db.prepare(
    'SELECT id FROM messages WHERE id = ? AND deleted_at IS NULL',
  ).get(req.params.id) as { id: string } | undefined;

  if (!msg) { res.sendStatus(404); return; }

  db.prepare(`
    INSERT OR REPLACE INTO message_reactions (message_id, user_id, emoji, created_at)
    VALUES (?, ?, ?, ?)
  `).run(req.params.id, req.user!.id, emoji, Date.now());

  res.sendStatus(204);
});

// ── DELETE /api/messages/:id/react ───────────────────────────────────────────

router.delete('/messages/:id/react', requireAuth, rateLimiter({ windowMs: 60_000, max: 60 }), (req: Request, res: Response): void => {
  if (isObserverRole(req.user!.role)) {
    res.status(403).json({ error: 'Observer accounts cannot react to messages' });
    return;
  }

  const { emoji } = req.body as { emoji?: string };

  if (!emoji || typeof emoji !== 'string' || !ALLOWED_REACTION_EMOJIS.has(emoji)) {
    res.status(400).json({ error: 'Valid emoji required' });
    return;
  }

  const db  = getDb();
  const msg = db.prepare(
    'SELECT id FROM messages WHERE id = ? AND deleted_at IS NULL',
  ).get(req.params.id) as { id: string } | undefined;

  if (!msg) { res.sendStatus(404); return; }

  db.prepare(
    'DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?',
  ).run(req.params.id, req.user!.id, emoji);

  res.sendStatus(204);
});

// ── GET /api/push/vapid-public-key ────────────────────────────────────────────

router.get('/push/vapid-public-key', (_req: Request, res: Response): void => {
  if (!VAPID_PUBLIC_KEY) {
    res.status(503).json({ error: 'Push notifications not configured' });
    return;
  }
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

// ── POST /api/push/subscribe ──────────────────────────────────────────────────

router.post('/push/subscribe', requireAuth, rateLimiter({ windowMs: 60_000, max: 20 }), (req: Request, res: Response): void => {
  if (isObserverRole(req.user!.role)) {
    res.status(403).json({ error: 'Observer accounts cannot subscribe to push notifications' });
    return;
  }

  if (!isPushConfigured()) {
    res.status(503).json({ error: 'Push notifications not configured on this server' });
    return;
  }
  if (!isPwaEnabled()) {
    res.status(403).json({ error: 'Install the PWA before enabling push notifications.' });
    return;
  }
  if (!isPushAdminEnabled()) {
    res.status(403).json({ error: 'Push notifications are not enabled' });
    return;
  }

  const { endpoint, keys } = req.body as {
    endpoint?: string;
    keys?: { p256dh?: string; auth?: string };
  };

  if (!endpoint || !keys?.p256dh || !keys?.auth) {
    res.status(400).json({ error: 'endpoint and keys (p256dh, auth) are required' });
    return;
  }

  const db = getDb();
  db.prepare(`
    INSERT OR REPLACE INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(req.user!.id, endpoint, keys.p256dh, keys.auth, Date.now());

  res.status(201).json({ status: 'subscribed' });
});

// ── DELETE /api/push/unsubscribe ──────────────────────────────────────────────

router.delete('/push/unsubscribe', requireAuth, rateLimiter({ windowMs: 60_000, max: 20 }), (req: Request, res: Response): void => {
  const { endpoint } = req.body as { endpoint?: string };

  if (!endpoint) {
    // Remove all subscriptions for this user
    getDb().prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(req.user!.id);
  } else {
    getDb().prepare(
      'DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?',
    ).run(req.user!.id, endpoint);
  }

  res.sendStatus(204);
});

// ── Multer error handler ──────────────────────────────────────────────────────

router.use((err: unknown, _req: Request, res: Response, _next: () => void): void => {
  if (err instanceof MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ error: 'File too large (max 100 MB)' });
      return;
    }
    res.status(400).json({ error: err.message });
    return;
  }
  if (err instanceof Error && err.message.startsWith('Unsupported media type')) {
    res.status(415).json({ error: err.message });
    return;
  }
  console.error('[messages] unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

export default router;
