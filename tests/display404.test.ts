import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { deriveDbKey, initDb, setSetting } from '../db';
import { connectionIp, display404, originIpv4 } from '../lib/display404';
import type { Request } from 'express';
import Database from '../lib/sqlite-driver.cjs';
import { openEncrypted } from '../lib/databaseMaintenance';
import adminRouter from '../routes/admin';
import authRouter from '../routes/auth';
import { createOtp } from '../lib/auth';

test('origin IPv4 is extracted only from IPv4 or IPv4-mapped IPv6', () => {
  assert.equal(originIpv4('203.0.113.7'), '203.0.113.7');
  assert.equal(originIpv4('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(originIpv4('::ffff:cb00:7107'), '203.0.113.7');
  for (const address of ['', 'unknown', '2001:db8::1', '::1', 'fe80::1%eth0', '203.0.113.7, 192.0.2.1']) {
    assert.equal(originIpv4(address), null, address);
  }
});

test('empty or invalid resolved IP falls back to the socket, with Cloudflare headers limited to trusted peers', () => {
  const app = express();
  const request = (ip: string | undefined, cloudflare?: string) => ({
    app, ip, socket: { remoteAddress: '127.0.0.1' },
    get: (name: string) => name === 'cf-connecting-ip' ? cloudflare : undefined,
  } as unknown as Request);
  for (const ip of ['', '  ', 'invalid', undefined]) {
    assert.equal(connectionIp(request(ip, '203.0.113.9')), '127.0.0.1');
  }
  app.set('trust proxy', 'loopback');
  assert.equal(connectionIp(request('', ' 203.0.113.9 ')), '203.0.113.9');
  assert.equal(connectionIp(request('', '2001:db8::9')), '2001:db8::9');
  assert.equal(connectionIp(request('', 'invalid')), '127.0.0.1');
  assert.equal(connectionIp(request('', '203.0.113.9, 203.0.113.8')), '127.0.0.1');
  assert.equal(connectionIp(request('203.0.113.10', '')), '203.0.113.10');
  const untrusted = request('', '203.0.113.9');
  Object.defineProperty(untrusted.socket, 'remoteAddress', { value: '192.0.2.1' });
  assert.equal(connectionIp(untrusted), '192.0.2.1');
});

test('404 mode protects data, trusts only configured proxies, bounds logs and persists them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-404-test-'));
  process.env.DB_PATH = path.join(dir, 'test.db');
  process.env.DB_ENCRYPTION_KEY = '404-test-key';
  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD = 'Password123!';
  process.env.TURNSTILE_SECRET_KEY = '';
  // Simulate upgrading an existing database whose log predates the new fields.
  const legacy = new Database(process.env.DB_PATH);
  legacy.pragma("cipher='sqlcipher'");
  legacy.pragma(`key="x'${deriveDbKey(process.env.DB_ENCRYPTION_KEY)}'"`);
  legacy.exec(`CREATE TABLE connection_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, requested_at INTEGER NOT NULL, ip TEXT NOT NULL
  ); INSERT INTO connection_requests (requested_at, ip) VALUES (1, '2001:db8::1');`);
  legacy.close();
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
    assert.equal((db.prepare('SELECT count(*) AS total FROM connection_requests').get() as { total: number }).total, 1);
    const oldLog = await (await fetch(`${base}/api/admin/connections`, { headers })).json() as { connections: Array<{ origin_ipv4: string | null; target_url: string | null }> };
    assert.equal(oldLog.connections[0].origin_ipv4, null);
    assert.equal(oldLog.connections[0].target_url, null);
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
    await fetch(base, { headers: { 'X-Forwarded-For': '203.0.113.7', 'CF-Connecting-IP': '203.0.113.9' } });
    let latest = db.prepare('SELECT ip FROM connection_requests ORDER BY id DESC LIMIT 1').get() as { ip: string };
    assert.ok(latest.ip.includes('127.0.0.1'));
    app.set('trust proxy', 1);
    for (const forwarded of ['', 'not-an-ip']) {
      await fetch(base, { headers: { 'X-Forwarded-For': forwarded } });
      const fallback = db.prepare('SELECT ip FROM connection_requests ORDER BY id DESC LIMIT 1').get() as { ip: string };
      assert.ok(fallback.ip.includes('127.0.0.1'));
    }
    await fetch(`${base}/tunnel-request`, { headers: { 'CF-Connecting-IP': '198.51.100.42' } });
    const tunnel = db.prepare('SELECT ip, origin_ipv4 FROM connection_requests ORDER BY id DESC LIMIT 1').get();
    assert.deepEqual(tunnel, { ip: '198.51.100.42', origin_ipv4: '198.51.100.42' });
    const tunnelPage = await (await fetch(`${base}/api/admin/connections`, { headers })).json() as {
      connections: Array<{ ip: string; origin_ipv4: string | null }>;
    };
    assert.ok(tunnelPage.connections.some(entry => entry.ip === '198.51.100.42' && entry.origin_ipv4 === '198.51.100.42'));
    await fetch(base, { headers: { 'X-Forwarded-For': '203.0.113.7' } });
    latest = db.prepare('SELECT ip FROM connection_requests ORDER BY id DESC LIMIT 1').get() as { ip: string };
    assert.equal(latest.ip, '203.0.113.7');
    await fetch(`${base}/intended/target?item=42`, { headers: {
      'X-Forwarded-For': '::ffff:203.0.113.9', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'site.example',
    } });
    const details = db.prepare('SELECT ip, origin_ipv4, target_url FROM connection_requests ORDER BY id DESC LIMIT 1').get();
    assert.deepEqual(details, {
      ip: '::ffff:203.0.113.9', origin_ipv4: '203.0.113.9', target_url: 'https://site.example/intended/target?item=42',
    });
    const detailPage = await (await fetch(`${base}/api/admin/connections`, { headers })).json() as { connections: unknown[] };
    assert.ok(detailPage.connections.some(entry => JSON.stringify(entry).includes('https://site.example/intended/target?item=42')));
    await fetch(base, { headers: { 'X-Forwarded-For': '2001:db8::7' } });
    assert.equal((db.prepare('SELECT origin_ipv4 FROM connection_requests ORDER BY id DESC LIMIT 1').get() as { origin_ipv4: null }).origin_ipv4, null);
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
