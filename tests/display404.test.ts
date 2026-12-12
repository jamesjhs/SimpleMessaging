import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { initDb, setSetting } from '../db';
import { display404 } from '../lib/display404';
import { openEncrypted } from '../lib/databaseMaintenance';
import adminRouter from '../routes/admin';
import authRouter from '../routes/auth';
import { createOtp } from '../lib/auth';

test('404 mode protects data, trusts only configured proxies, bounds logs and persists them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-404-test-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  process.env.DB_ENCRYPTION_KEY = '404-test-key';
  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD = 'Password123!';
  process.env.TURNSTILE_SECRET_KEY = '';
  const db = await initDb();
  const app = express();
  app.use(display404);
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use('/api/auth', authRouter);
  app.use((_req, res) => { res.send('available'); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { Cookie: 'session=admin', 'X-CSRF-Token': 'csrf', 'Content-Type': 'application/json' };
  try {
    const adminId = (db.prepare("SELECT id FROM users WHERE role = 'admin'").get() as { id: number }).id;
    const userId = Number(db.prepare(`INSERT INTO users (username, display_name, password_hash, role, enabled, created_at)
      VALUES ('user', 'User', 'unused', 'user', 1, ?)`).run(Date.now()).lastInsertRowid);
    for (const [token, id] of [['admin', adminId], ['user', userId]] as const) {
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run(token, id, 'csrf', Date.now(), Date.now() + 3600000);
    }
    assert.equal((await fetch(base)).status, 200);
    assert.equal((db.prepare('SELECT count(*) AS total FROM connection_requests').get() as { total: number }).total, 0);
    assert.equal((await fetch(`${base}/api/admin/settings`, { method: 'PATCH', headers, body: '{"display_404":"bad"}' })).status, 400);
    for (const cookie of ['', 'session=user']) {
      assert.equal((await fetch(`${base}/api/admin/connections`, { headers: { Cookie: cookie } })).status, cookie ? 403 : 401);
    }
    setSetting('display_404', '1');
    for (const cookie of ['', 'session=user', 'session=%ZZ']) {
      assert.equal((await fetch(`${base}/api/messages`, { headers: { Cookie: cookie } })).status, 404);
    }
    assert.equal((await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"username":"user","password":"unused"}',
    })).status, 404);
    for (const [id, status] of [[userId, 404], [adminId, 200]]) {
      const { otp, tempToken } = createOtp(id, '2fa_login');
      assert.equal((await fetch(`${base}/api/auth/verify-otp`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ otp, tempToken }),
      })).status, status);
    }
    await fetch(base, { headers: { 'X-Forwarded-For': '203.0.113.7' } });
    let latest = db.prepare('SELECT ip FROM connection_requests ORDER BY id DESC LIMIT 1').get() as { ip: string };
    assert.ok(latest.ip.includes('127.0.0.1'));
    app.set('trust proxy', 1);
    await fetch(base, { headers: { 'X-Forwarded-For': '203.0.113.7' } });
    latest = db.prepare('SELECT ip FROM connection_requests ORDER BY id DESC LIMIT 1').get() as { ip: string };
    assert.equal(latest.ip, '203.0.113.7');
    db.transaction(() => {
      const insert = db.prepare('INSERT INTO connection_requests (requested_at, ip) VALUES (?, ?)');
      for (let i = 0; i < 10001; i++) insert.run(i, 'test');
    })();
    await fetch(base);
    assert.equal((db.prepare('SELECT count(*) AS total FROM connection_requests').get() as { total: number }).total, 10000);
    assert.equal((await fetch(`${base}/api/admin/connections?offset=-1`, { headers })).status, 400);
    const page = await (await fetch(`${base}/api/admin/connections?offset=50`, { headers })).json() as { total: number; connections: unknown[] };
    assert.equal(page.total, 10000);
    assert.equal(page.connections.length, 50);
    db.prepare('UPDATE users SET enabled = 0 WHERE id = ?').run(adminId);
    assert.equal((await fetch(`${base}/api/admin/connections`, { headers })).status, 404);
    setSetting('display_404', '0');
    await fetch(base);
    assert.equal((db.prepare('SELECT count(*) AS total FROM connection_requests').get() as { total: number }).total, 10000);
    db.pragma('wal_checkpoint(TRUNCATE)');
    const persisted = openEncrypted(process.env.DB_PATH);
    try {
      assert.equal((persisted.prepare('SELECT count(*) AS total FROM connection_requests').get() as { total: number }).total, 10000);
    } finally { persisted.close(); }
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
