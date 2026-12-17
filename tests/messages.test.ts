import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { initDb } from '../db';
import adminRouter from '../routes/admin';
import messagesRouter from '../routes/messages';

test('admin message deletion enforces roles, confirms bulk deletion and preserves audit records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-messages-test-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  process.env.DB_ENCRYPTION_KEY = 'messages-test-only-key';
  process.env.ADMIN_USERNAME = 'testadmin';
  process.env.ADMIN_PASSWORD = 'TestPassword123!';
  const db = await initDb();
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api', messagesRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const request = (route: string, method = 'GET', session = 'admin', body?: unknown, csrf = true) => fetch(base + route, {
    method,
    headers: { Cookie: `session=${session}`, ...(csrf ? { 'X-CSRF-Token': 'test-csrf' } : {}), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    const adminId = (db.prepare("SELECT id FROM users WHERE role = 'admin'").get() as { id: number }).id;
    db.prepare('UPDATE users SET force_password_change = 0 WHERE id = ?').run(adminId);
    const ids: Record<string, number> = { admin: adminId };
    for (const role of ['user', 'adult']) {
      ids[role] = Number(db.prepare(`INSERT INTO users
        (username, display_name, password_hash, role, enabled, created_at)
        VALUES (?, ?, 'unused', ?, 1, ?)`).run(role, role, role, Date.now()).lastInsertRowid);
    }
    for (const [role, id] of Object.entries(ids)) {
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run(role, id, 'test-csrf', Date.now(), Date.now() + 3600000);
    }
    const messageIds = Array.from({ length: 51 }, () => crypto.randomUUID());
    for (const id of messageIds) {
      db.prepare('INSERT INTO messages (id, user_id, text, created_at) VALUES (?, ?, ?, ?)')
        .run(id, ids.user, 'Retain for audit', 12345);
    }
    for (const role of ['missing', 'user', 'adult']) {
      assert.equal((await request('/api/admin/messages', 'GET', role)).status, role === 'missing' ? 401 : 403);
      assert.equal((await request('/api/admin/messages', 'DELETE', role, { confirm: 'DELETE ALL MESSAGES' })).status, role === 'missing' ? 401 : 403);
    }
    type MessagePage = {
      total: number; active_total: number;
      messages: Array<{ id: string; message_text: string; image_path: string | null; deleted_at: number | null; deleted_by: number | null; deleted_by_name: string | null }>;
    };
    const page1 = await (await request('/api/admin/messages')).json() as MessagePage;
    const page2 = await (await request('/api/admin/messages?offset=50')).json() as MessagePage;
    assert.equal(page1.total, 51);
    assert.equal(page1.messages.length, 50);
    assert.equal(page2.messages.length, 1);
    assert.equal(new Set([...page1.messages, ...page2.messages].map(m => m.id)).size, 51);
    assert.equal((await request('/api/admin/messages?offset=-1')).status, 400);
    assert.equal((await request('/api/admin/messages?status=unknown')).status, 400);
    const historicalId = crypto.randomUUID();
    const historicalMedia = `/uploads/${crypto.randomUUID()}.jpg`;
    db.prepare(`INSERT INTO messages (id, user_id, text, image_path, created_at, deleted_at, deleted_by)
      VALUES (?, ?, 'Previously deleted', ?, 1, 1234, ?)`)
      .run(historicalId, ids.user, historicalMedia, ids.user);
    const historical = await (await request('/api/admin/messages?status=deleted')).json() as MessagePage;
    assert.equal(historical.total, 1);
    assert.equal(historical.active_total, 51);
    assert.deepEqual(historical.messages[0], {
      id: historicalId, message_text: 'Previously deleted', image_path: historicalMedia,
      created_at: 1, author_name: 'user', deleted_at: 1234, deleted_by: ids.user, deleted_by_name: 'user',
    });
    assert.equal((await (await request('/api/admin/messages?offset=50')).json() as MessagePage).messages.length, 2);
    assert.equal((await (await request('/api/admin/messages?status=active')).json() as MessagePage).total, 51);
    const otherActiveId = crypto.randomUUID();
    const otherDeletedId = crypto.randomUUID();
    db.prepare('INSERT INTO messages (id, user_id, text, created_at) VALUES (?, ?, ?, ?)')
      .run(otherActiveId, ids.adult, 'Other active message', 12346);
    db.prepare('INSERT INTO messages (id, user_id, text, created_at, deleted_at) VALUES (?, ?, ?, ?, ?)')
      .run(otherDeletedId, ids.adult, 'Other deleted message', 12347, 12348);
    for (const [userId, active, deleted] of [[null, 52, 2], [ids.user, 51, 1], [ids.adult, 1, 1]] as const) {
      for (const [status, expected] of [['active', active], ['deleted', deleted], ['all', active + deleted]] as const) {
        const query = new URLSearchParams({ status });
        if (userId !== null) query.set('userId', String(userId));
        const page = await (await request(`/api/admin/messages?${query}`)).json() as MessagePage;
        assert.equal(page.total, expected);
        assert.equal(page.active_total, 52);
        const exported = await request(`/api/admin/export/posts?${query}`);
        assert.equal(exported.status, 200);
        assert.match(exported.headers.get('content-disposition') ?? '', /attachment; filename="posts-/);
        const posts = await exported.json() as Array<{ id: string; user: string; imagePath?: string }>;
        assert.equal(posts.length, expected);
        if (userId !== null) assert.ok(posts.every(post => post.user === (userId === ids.user ? 'user' : 'adult')));
        if (status === 'deleted' && userId === ids.user) {
          assert.equal(posts[0].id, historicalId);
          assert.equal(posts[0].imagePath, historicalMedia);
        }
      }
    }
    assert.equal((await (await request('/api/admin/export/posts')).json() as unknown[]).length, 52);
    for (const route of ['/api/admin/messages', '/api/admin/export/posts']) {
      for (const query of ['status=unknown', 'status=all&status=active', 'userId=invalid', 'userId=0', 'userId=-1', 'userId=1.5', 'userId=1&userId=2']) {
        assert.equal((await request(`${route}?${query}`)).status, 400);
      }
      const empty = await (await request(`${route}?userId=999999`)).json() as MessagePage | unknown[];
      assert.equal(Array.isArray(empty) ? empty.length : empty.total, 0);
    }
    db.prepare('DELETE FROM messages WHERE id IN (?, ?)').run(otherActiveId, otherDeletedId);
    assert.equal((await request(`/api/messages/${messageIds[0]}`, 'DELETE', 'adult')).status, 403);
    assert.equal((await request(`/api/messages/${messageIds[0]}`, 'DELETE')).status, 204);
    const firstDeletion = db.prepare('SELECT deleted_at, deleted_by FROM messages WHERE id = ?').get(messageIds[0]);
    assert.equal((await request(`/api/messages/${messageIds[0]}`, 'DELETE', 'user')).status, 204);
    assert.deepEqual(db.prepare('SELECT deleted_at, deleted_by FROM messages WHERE id = ?').get(messageIds[0]), firstDeletion);
    assert.equal((await request('/api/admin/messages', 'DELETE', 'admin', {})).status, 400);
    assert.equal((await request('/api/admin/messages', 'DELETE', 'admin', { confirm: 'DELETE ALL MESSAGES' }, false)).status, 403);
    const bulk = await request('/api/admin/messages', 'DELETE', 'admin', { confirm: 'DELETE ALL MESSAGES' });
    assert.equal(bulk.status, 200);
    assert.deepEqual(await bulk.json(), { deleted: 50 });
    assert.deepEqual(db.prepare('SELECT deleted_at, deleted_by FROM messages WHERE id = ?').get(messageIds[0]), firstDeletion);
    assert.equal((db.prepare('SELECT COUNT(*) AS total FROM messages WHERE text = ? AND deleted_at IS NOT NULL AND deleted_by = ?').get('Retain for audit', adminId) as { total: number }).total, 51);
    const allDeleted = await (await request('/api/admin/messages')).json() as MessagePage;
    assert.equal(allDeleted.total, 52);
    assert.equal(allDeleted.active_total, 0);
    assert.ok(allDeleted.messages.every(message => message.deleted_at !== null));
    assert.equal((await (await request('/api/admin/messages?status=active')).json() as MessagePage).total, 0);
    assert.equal((await (await request('/api/admin/messages?status=deleted')).json() as MessagePage).total, 52);
    assert.equal((await (await request('/api/messages')).json() as { posts: unknown[] }).posts.length, 0);
    assert.equal((await (await request('/api/messages', 'GET', 'user')).json() as { posts: unknown[] }).posts.length, 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
