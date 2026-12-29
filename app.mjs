// Send to PC: starts the phone server, serves the dashboard to this PC only, and opens its window.
// Closing the window leaves it running by the clock, unless that is turned off in Settings.
// The launcher (Send to PC.exe) owns the icon by the clock. It writes commands to stdin and reads events from stdout.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createReceiver, readSmallBody } from './server.mjs';
import { qrPath } from './qr.mjs';
import { createUpdater } from './update.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The exe unpacks this program and passes its own path and the folder for settings.
const DATA = process.env.SENDTOPC_DATA || HERE;
const CONFIG = process.env.SENDTOPC_CONFIG || path.join(DATA, 'config.json');
const EXE = process.env.SENDTOPC_EXE || path.join(HERE, 'Send to PC.exe');
const TEST = process.env.SENDTOPC_TEST === '1'; // no window, phone server on this PC only
const LAUNCHER = process.env.SENDTOPC_LAUNCHER === '1';
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

function quit(message) {
  if (message) console.error(message);
  process.exit(message ? 1 : 0);
}

function randomPassword() {
  const pick = (set, n) => Array.from({ length: n }, () => set[crypto.randomInt(set.length)]).join('');
  return `${pick('abcdefghjkmnpqrstuvwxyz', 4)}-${pick('23456789', 4)}-${pick('abcdefghjkmnpqrstuvwxyz', 4)}`;
}

// ---------- settings ----------
let config;
try {
  config = fs.existsSync(CONFIG)
    ? JSON.parse(fs.readFileSync(CONFIG, 'utf8').replace(/^\uFEFF/, ''))
    : { username: 'user', password: randomPassword(), folder: path.join(os.homedir(), 'Desktop', 'iPhone Uploads'), port: 8080 };
} catch {
  quit('The settings file config.json is damaged. Fix it or delete it, then open the app again.');
}
config.username = String(config.username || 'user');
config.password = String(config.password || randomPassword());
config.folder = path.resolve(String(config.folder || path.join(os.homedir(), 'Desktop', 'iPhone Uploads')));
config.port = Number(config.port) || 8080;
config.cleared = Number(config.cleared) || 0;
config.background = config.background !== false; // keep running after the window is closed

function saveConfig() {
  fs.writeFileSync(CONFIG + '.new', JSON.stringify(config, null, 2) + '\n');
  fs.renameSync(CONFIG + '.new', CONFIG);
}
saveConfig();

const run = (file, args) => new Promise((resolve) => {
  execFile(file, args, { windowsHide: true, encoding: 'utf8' }, (err, out) => resolve({ ok: !err, out: String(out || '') }));
});
const AUTOSTART = `"${EXE}" --tray`; // starts by the clock, without a window
const autostartEntry = () => run('reg.exe', ['query', RUN_KEY, '/v', 'SendToPC']);
const autostartOn = async () => (await autostartEntry()).ok;
const setAutostart = (on) => run('reg.exe', on
  ? ['add', RUN_KEY, '/v', 'SendToPC', '/t', 'REG_SZ', '/d', AUTOSTART, '/f']
  : ['delete', RUN_KEY, '/v', 'SendToPC', '/f']);

// ---------- this PC's address ----------
// Asks Windows which address it would use to go out. connect() on UDP sends nothing.
function lanAddress() {
  // Skip virtual and VPN adapters: phones on the WiFi cannot reach those addresses.
  const real = Object.entries(os.networkInterfaces())
    .filter(([name]) => !/vethernet|virtual|vmware|loopback|bluetooth|tailscale|wireguard|vpn/i.test(name))
    .flatMap(([, list]) => list)
    .filter((n) => n.family === 'IPv4' && !n.internal && !n.address.startsWith('169.254.'))
    .map((n) => n.address);
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const done = (address) => { try { socket.close(); } catch {} resolve(real.includes(address) ? address : real[0] || null); };
    socket.once('error', () => done(null));
    socket.connect(53, '8.8.8.8', () => done(socket.address().address));
  });
}

// ---------- phone server ----------
let changed = true;
const receiver = createReceiver({ config, pagePath: path.join(HERE, 'page.html'), onChange: () => { changed = true; } });
try {
  await receiver.openFolder();
} catch {
  quit(`Can't open the folder ${config.folder}. Check that the drive is connected.`);
}

async function listen(server, host, ports) {
  for (const port of ports) {
    const ok = await new Promise((resolve) => {
      const failed = () => resolve(false);
      server.once('error', failed);
      server.listen(port, host, () => { server.off('error', failed); resolve(true); });
    });
    if (ok) return server.address().port;
  }
  return null;
}
const phonePort = await listen(receiver.server, process.env.SENDTOPC_HOST || (TEST ? '127.0.0.1' : '0.0.0.0'), Array.from({ length: 10 }, (_, i) => config.port + i));
if (!phonePort) quit('No free port was found for phones to connect to.');

// ---------- dashboard ----------
const KEY = crypto.randomBytes(24).toString('hex');
const streams = new Set();
const KEEP = TEST && process.env.SENDTOPC_TEST_EXIT !== '1';
let closing = null;
let ip = await lanAddress();
const entry = await autostartEntry();
let autostart = entry.ok;
if (autostart && !TEST && !entry.out.includes(AUTOSTART)) await setAutostart(true); // the exe was moved
let qr = null, qrFor = null;

// ---------- launcher ----------
const tell = (line) => { if (LAUNCHER) process.stdout.write(line + '\n'); };
let told = '';
const updater = createUpdater({
  infoPath: path.join(HERE, 'update.json'), folder: path.join(DATA, 'update'), busy: () => receiver.busy(),
  install: (file) => { if (LAUNCHER) tell('install ' + file); else updater.failed('Open the app from its icon to update it.'); },
  onChange() {
    changed = true;
    if (updater.status.state === 'available' && told !== updater.status.latest) { told = updater.status.latest; tell('update ' + told); }
  },
});
const commands = {
  open: () => openWindow(),
  update: () => { openWindow(); updater.start(); },
  folder: () => actions['/open-folder'](),
  quit: () => { if (receiver.busy()) tell('busy'); else quit(); },
  'quit now': () => quit(),
  'install failed': () => updater.failed("The update couldn't be installed. Try again."),
};

function state() {
  const address = ip ? `http://${ip}:${phonePort}` : null;
  if (address !== qrFor) { qr = address && qrPath(address); qrFor = address; }
  return {
    address, qr, autostart, background: config.background, update: updater.status, username: config.username, password: config.password, folder: config.folder,
    phones: receiver.phones(), transfers: receiver.transfers(), today: receiver.today(),
  };
}
setInterval(() => {
  if (!changed && !receiver.busy()) return;
  changed = false;
  const line = `data: ${JSON.stringify(state())}\n\n`;
  for (const res of streams) res.write(line);
}, 400);
setInterval(async () => {
  const now = await lanAddress();
  if (now !== ip) { ip = now; changed = true; }
}, 3000);
let day = new Date().getDate();
setInterval(() => { if (day !== new Date().getDate()) { day = new Date().getDate(); changed = true; } }, 30000);

async function saveSettings(data) {
  const username = String(data.username ?? '').trim();
  const password = String(data.password ?? '');
  const folder = String(data.folder ?? '');
  if (!username || username.length > 60) return 'Enter a User ID.';
  if (password.length < 6 || password.length > 200) return 'The password needs at least 6 characters.';
  if (!path.isAbsolute(folder)) return 'Choose a folder.';
  const before = { ...config };
  const newFolder = path.resolve(folder) !== config.folder;
  if (newFolder) {
    config.folder = path.resolve(folder);
    try {
      await receiver.openFolder();
      const probe = path.join(config.folder, `.${crypto.randomBytes(8).toString('hex')}.part`);
      await fsp.writeFile(probe, '');
      await fsp.rm(probe);
    } catch {
      config.folder = before.folder;
      await receiver.openFolder().catch(() => {});
      return "Files can't be saved in that folder. Choose another one.";
    }
  }
  config.username = username;
  config.password = password;
  config.background = !!data.background;
  saveConfig();
  if (username !== before.username || password !== before.password) receiver.disconnectAll();
  if (!!data.autostart !== autostart) {
    await setAutostart(!!data.autostart);
    autostart = await autostartOn();
  }
  changed = true;
  return autostart === !!data.autostart ? null : "Windows didn't allow the Open with Windows change. The rest is saved.";
}

const actions = {
  '/open-folder': async () => {
    await fsp.mkdir(config.folder, { recursive: true });
    if (!TEST) spawn('explorer.exe', [config.folder], { stdio: 'ignore', detached: true }).unref();
    return { ok: true };
  },
  // Empties the list on the dashboard only. The files stay in the folder.
  '/clear-list': async () => { config.cleared = Date.now(); saveConfig(); changed = true; return { ok: true }; },
  '/disconnect': async (data) => { receiver.disconnect(String(data.id)); return { ok: true }; },
  '/update': async () => { updater.start(); return { ok: true }; },
  '/check-update': async () => ({ ok: await updater.check(), ...updater.status }),
  '/new-password': async () => ({ password: randomPassword() }),
  '/pick-folder': async (data) => ({ folder: (await run(EXE, ['--pick-folder', String(data.folder || '')])).out.trim() || null }),
  '/settings': async (data) => ({ error: await saveSettings(data) }),
};

const dashboard = http.createServer(async (req, res) => {
  const reply = (status, type, body) => {
    res.writeHead(status, {
      'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    res.end(body);
  };
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.headers.host !== `127.0.0.1:${dashboard.address().port}`) return reply(403, 'text/plain', 'no');
    if (req.method === 'GET' && url.pathname === '/icon.png') return reply(200, 'image/png', await fsp.readFile(path.join(HERE, 'icon.png')));
    if ((req.headers['x-key'] || url.searchParams.get('k')) !== KEY) return reply(403, 'text/plain', 'no');
    if (req.method === 'GET' && url.pathname === '/') return reply(200, 'text/html; charset=utf-8', await fsp.readFile(path.join(HERE, 'dashboard.html')));
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write(`data: ${JSON.stringify(state())}\n\n`);
      streams.add(res);
      clearTimeout(closing);
      return void res.on('close', () => {
        streams.delete(res);
        // The window is gone, even if Edge itself hangs.
        if (!streams.size && !KEEP && (view || TEST)) closing = setTimeout(windowGone, 5000);
      });
    }
    const action = req.method === 'POST' && actions[url.pathname];
    if (!action) return reply(404, 'text/plain', 'not found');
    const body = await readSmallBody(req, 16384);
    reply(200, 'application/json', JSON.stringify(await action(body ? JSON.parse(body) : {})));
  } catch {
    if (!res.headersSent) reply(500, 'application/json', '{"error":"Something went wrong. Try again."}');
  }
});
dashboard.requestTimeout = 0;
const dashboardPort = await listen(dashboard, '127.0.0.1', [0]);
const dashboardUrl = `http://127.0.0.1:${dashboardPort}/?k=${KEY}`;

process.on('exit', () => receiver.removeUnfinished());

// ---------- window ----------
let view = null;

function openWindow() {
  if (TEST || view) return;
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
    .filter(Boolean).map((p) => path.join(p, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find((p) => fs.existsSync(p));
  if (!edge) quit('Microsoft Edge is needed to show the app window, and it was not found on this PC.');
  const mine = view = spawn(edge, [
    `--app=${dashboardUrl}`, `--user-data-dir=${path.join(DATA, 'window')}`, '--window-size=1100,740',
    '--no-first-run', '--no-default-browser-check', '--disable-background-mode', '--disable-extensions', '--disable-sync',
    '--hide-crash-restore-bubble', '--disable-features=Translate,msSleepingTabs',
  ], { stdio: 'ignore' });
  if (view.pid) tell('window ' + view.pid);
  view.on('error', () => quit("The app window couldn't be opened."));
  view.on('exit', () => { if (view === mine) windowGone(); });
  clearTimeout(closing);
  closing = setTimeout(() => quit("The app window couldn't be opened. Try again."), 45000);
}

function windowGone() {
  clearTimeout(closing);
  const old = view;
  view = null;
  if (old && old.exitCode === null) old.kill();
  // Without the launcher there is no icon by the clock to come back from.
  if (!config.background || !LAUNCHER) quit();
  if (!config.hinted) { config.hinted = true; saveConfig(); tell('hint'); } // say once where the app went
}

if (TEST) console.log(JSON.stringify({ dashboardUrl, phonePort }));
else if (process.env.SENDTOPC_HIDDEN !== '1') openWindow();
if (LAUNCHER) {
  let rest = '';
  process.stdin.setEncoding('utf8').on('data', (text) => {
    const lines = (rest + text).split(/\r?\n/);
    rest = lines.pop();
    for (const line of lines) commands[line]?.();
  }).on('end', () => quit()); // the launcher is gone
}
updater.watch();
