// The part phones talk to: login page and file uploads. Started by app.mjs.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const SESSION_MS = 12 * 60 * 60 * 1000;
const LOCK_MS = 5 * 60 * 1000;
const MAX_FAILS = 8;
const PART = /^\.[0-9a-f]{16}\.part$/;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const clientIp = (req) => (req.socket.remoteAddress || '').replace(/^::ffff:/, '');

// Only office/home (private) addresses may connect, even if a port is ever forwarded.
function isLocal(ip) {
  if (ip === '::1' || /^f[cd]|^fe80:/i.test(ip)) return true;
  const [a, b] = ip.split('.').map(Number);
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

function deviceName(agent = '') {
  if (/iPhone/.test(agent)) return 'iPhone';
  if (/iPad/.test(agent)) return 'iPad';
  if (/Android/.test(agent)) return 'Android phone';
  return 'Computer';
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

export async function readSmallBody(req, limit = 4096) {
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('body too large');
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString('utf8');
}

function safeName(raw) {
  let name = String(raw).split(/[\\/]/).pop();
  name = name.replace(/[<>:"|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '_').replace(/[. ]+$/, '').trim();
  if (!name) name = 'file';
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `_${name}`;
  const ext = path.extname(name).slice(0, 20);
  return path.basename(name, path.extname(name)).slice(0, 150) + ext;
}

// Reserve a free name so nothing already in the folder is ever overwritten.
async function reserveName(folder, name) {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  for (let i = 1; i < 100000; i++) {
    const candidate = path.join(folder, i === 1 ? name : `${base} (${i})${ext}`);
    try {
      await (await fsp.open(candidate, 'wx')).close();
      return candidate;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw new Error('no free file name');
}

// Keep 200 MB free on the PC.
async function fits(folder, bytes) {
  const disk = await fsp.statfs(folder);
  return bytes + 200 * 1048576 <= disk.bavail * disk.bsize;
}

const startOfToday = () => new Date().setHours(0, 0, 0, 0);

// `config` is the live settings object: { username, password, folder, cleared }.
// `cleared` is when the list of received files was last cleared (0 = never).
export function createReceiver({ config, pagePath, onChange }) {
  const sessions = new Map(); // token -> { expiry, phone, name, ip }
  const fails = new Map(); // ip -> { count, until }
  const uploads = new Set(); // running requests: { req, token, temp }
  const activity = new Map(); // token -> progress of what that phone is sending
  let received = []; // { name, size, time }, newest first

  function session(req) {
    const match = /(?:^|;\s*)upload_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
    const found = match && sessions.get(match[1]);
    if (!found) return null;
    if (found.expiry < Date.now()) { sessions.delete(match[1]); return null; }
    return match[1];
  }

  async function login(req, res) {
    const ip = clientIp(req);
    const record = fails.get(ip);
    if (record && record.until > Date.now()) return send(res, 429, { error: 'locked' }, { Connection: 'close' });
    let data;
    try {
      data = JSON.parse(await readSmallBody(req));
    } catch {
      return send(res, 400, { error: 'bad request' }, { Connection: 'close' });
    }
    const userOk = same(String(data?.username ?? '').trim().toLowerCase(), config.username.toLowerCase());
    const passOk = same(data?.password ?? '', config.password);
    if (!userOk || !passOk) {
      const count = (record && !record.until ? record.count : 0) + 1;
      fails.set(ip, { count, until: count >= MAX_FAILS ? Date.now() + LOCK_MS : 0 });
      return send(res, 401, { error: 'wrong login' });
    }
    fails.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    const name = deviceName(req.headers['user-agent']);
    sessions.set(token, { expiry: Date.now() + SESSION_MS, phone: `${ip}|${name}`, name, ip });
    onChange();
    send(res, 200, { ok: true }, {
      'Set-Cookie': `upload_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`,
    });
  }

  // The phone says where this file sits in its batch: "index,total,bytes sent before,bytes in total".
  function batchInfo(req, size) {
    const n = String(req.headers['x-batch'] || '').split(',').map(Number);
    const ok = n.length === 4 && n.every((v) => Number.isSafeInteger(v) && v >= 0) && n[0] >= 1 && n[0] <= n[1] && n[2] + size <= n[3] + 1;
    return ok ? { index: n[0], total: n[1], before: n[2], bytes: n[3] } : { index: 1, total: 1, before: 0, bytes: size };
  }

  async function upload(req, res) {
    const refuse = (status, error) => {
      send(res, status, { error }, { Connection: 'close' });
      req.resume();
      setTimeout(() => req.destroy(), 1000).unref();
    };
    const token = session(req);
    if (!token) return refuse(401, 'login');
    let name;
    try {
      name = safeName(decodeURIComponent(req.headers['x-file-name'] || ''));
    } catch {
      return refuse(400, 'bad name');
    }
    const expected = Number(req.headers['content-length']);
    if (!Number.isFinite(expected)) return refuse(411, 'length required');
    const folder = config.folder; // settings may change while a file is arriving
    if (!(await fits(folder, expected))) return refuse(507, 'disk full');

    const temp = path.join(folder, `.${crypto.randomBytes(8).toString('hex')}.part`);
    const running = { req, token, temp };
    uploads.add(running);
    const old = activity.get(token);
    const now = { ...batchInfo(req, expected), name, current: 0, moved: old?.moved || 0, samples: old?.samples || [], until: 0 };
    activity.set(token, now);
    onChange();
    const counter = new Transform({
      transform(chunk, _, next) { now.current += chunk.length; now.moved += chunk.length; next(null, chunk); },
    });

    let reserved;
    try {
      await pipeline(req, counter, fs.createWriteStream(temp, { flags: 'wx' }));
      const { size } = await fsp.stat(temp);
      if (size !== expected) throw new Error('incomplete upload');
      reserved = await reserveName(folder, name);
      await fsp.rename(temp, reserved);
      received.unshift({ name: path.basename(reserved), size, time: Date.now() });
      send(res, 200, { ok: true, name: path.basename(reserved), size });
    } catch {
      await fsp.rm(temp, { force: true }).catch(() => {});
      if (reserved) await fsp.rm(reserved, { force: true }).catch(() => {});
      if (!res.headersSent && !res.destroyed) send(res, 500, { error: 'failed' }, { Connection: 'close' });
    } finally {
      uploads.delete(running);
      // Between two files of one batch keep the progress on screen for a moment.
      if (activity.get(token) === now) {
        if (now.index < now.total && sessions.has(token)) now.until = Date.now() + 2500;
        else activity.delete(token);
      }
      onChange();
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!isLocal(clientIp(req))) return void req.socket.destroy();
      const url = req.url.split('?')[0];
      if (req.method === 'GET' && url === '/') {
        const page = await fsp.readFile(pagePath);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        });
        return res.end(page);
      }
      if (req.method === 'GET' && url === '/api/me') {
        const loggedIn = !!session(req);
        const size = Number(new URL(req.url, 'http://x').searchParams.get('size')) || 0;
        return send(res, 200, { loggedIn, fits: loggedIn && (await fits(config.folder, size)) });
      }
      if (req.method === 'POST' && url === '/api/login') return await login(req, res);
      if (req.method === 'POST' && url === '/api/logout') {
        const token = session(req);
        if (token) dropSessions((t) => t === token);
        return send(res, 200, { ok: true }, { 'Set-Cookie': 'upload_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
      }
      if (req.method === 'POST' && url === '/api/upload') return await upload(req, res);
      send(res, 404, { error: 'not found' }, { Connection: 'close' });
    } catch {
      if (!res.headersSent) send(res, 500, { error: 'failed' }, { Connection: 'close' });
    }
  });
  server.requestTimeout = 0; // big videos can take longer than Node's 5 minute default

  function dropSessions(match) {
    for (const [token, s] of sessions) if (match(token, s)) { sessions.delete(token); activity.delete(token); }
    for (const u of uploads) if (!sessions.has(u.token)) u.req.destroy();
    onChange();
  }

  return {
    server,
    busy: () => activity.size > 0,
    disconnect: (phone) => dropSessions((_, s) => s.phone === phone),
    disconnectAll() { fails.clear(); dropSessions(() => true); },
    phones() {
      const list = new Map();
      for (const s of sessions.values()) if (s.expiry > Date.now()) list.set(s.phone, { id: s.phone, name: s.name, ip: s.ip });
      return [...list.values()];
    },
    // Call about twice a second while busy(): speed is what arrived during the last 3 seconds.
    transfers() {
      const time = Date.now();
      const list = [];
      for (const [token, a] of activity) {
        if (a.until && a.until < time) { activity.delete(token); continue; }
        a.samples.push({ time, moved: a.moved });
        while (a.samples.length > 2 && time - a.samples[0].time > 3000) a.samples.shift();
        const seconds = (time - a.samples[0].time) / 1000;
        const done = a.before + a.current;
        list.push({
          name: a.name, index: a.index, total: a.total, device: sessions.get(token)?.name || 'Phone',
          percent: a.bytes ? Math.min(99, Math.floor((done / a.bytes) * 100)) : 0,
          speed: seconds < 0.9 ? null : (a.moved - a.samples[0].moved) / seconds,
          left: Math.max(0, a.bytes - done),
        });
      }
      return list;
    },
    today() {
      const start = startOfToday();
      const cleared = config.cleared <= Date.now() ? config.cleared : 0; // ignore it if the PC's clock was set back
      received = received.filter((f) => f.time >= start && f.time > cleared);
      return { count: received.length, bytes: received.reduce((n, f) => n + f.size, 0), files: received.slice(0, 200), cleared: cleared >= start };
    },
    // Read today's files from the folder, and clear parts left behind if the PC lost power mid-upload.
    async openFolder() {
      await fsp.mkdir(config.folder, { recursive: true });
      const start = startOfToday();
      const found = [];
      for (const entry of await fsp.readdir(config.folder, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const full = path.join(config.folder, entry.name);
        if (PART.test(entry.name)) {
          if (![...uploads].some((u) => u.temp === full)) await fsp.rm(full, { force: true }).catch(() => {});
          continue;
        }
        const info = await fsp.stat(full).catch(() => null);
        if (info && info.mtimeMs >= start && entry.name !== 'desktop.ini') found.push({ name: entry.name, size: info.size, time: info.mtimeMs });
      }
      received = found.sort((a, b) => b.time - a.time);
    },
    removeUnfinished() {
      for (const u of uploads) { try { fs.rmSync(u.temp, { force: true }); } catch {} }
    },
  };
}
