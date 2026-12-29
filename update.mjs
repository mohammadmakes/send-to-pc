// Looks for a newer release on GitHub and downloads its setup file when the person asks for it.
// update.json is written by launcher/build.mjs: {"repo": "123", "version": "1.2.7"}. Without it, updating is off.
// The repository's number is used and not its name: a name can be taken over by someone else after a rename.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SETUP = 'SendToPC-setup.exe';
const EVERY = 3 * 3600 * 1000;

const numbers = (version) => String(version || '').split('.').map((n) => parseInt(n, 10) || 0);
function newer(a, b) {
  const x = numbers(a), y = numbers(b);
  for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

// `install(file)` is called with the checked setup file.
export function createUpdater({ infoPath, folder, busy, onChange, install }) {
  let info = {};
  try { info = JSON.parse(fs.readFileSync(infoPath, 'utf8')); } catch {}
  // For tests only: another source, and only one on this same PC.
  const local = /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.SENDTOPC_UPDATES || '') ? process.env.SENDTOPC_UPDATES : null;
  const api = local || 'https://api.github.com';
  const downloads = local ? local + '/' : 'https://github.com/';
  const status = { version: info.version || '', state: 'none', latest: '', percent: 0, error: '' };
  let asset = null;
  const set = (change) => { Object.assign(status, change); onChange(); };

  // Returns false when GitHub could not be asked.
  async function check() {
    if (!info.repo) return false;
    if (status.state === 'downloading' || status.state === 'installing') return true;
    try {
      const res = await fetch(`${api}/repositories/${info.repo}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'send-to-pc' }, signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) return false;
      const release = await res.json();
      const latest = String(release.tag_name).replace(/^v/, '');
      const found = release.assets.find((a) => a.name === SETUP);
      if (found && !release.draft && !release.prerelease && newer(latest, status.version)) {
        asset = found;
        if (status.state !== 'available' || status.latest !== latest) set({ state: 'available', latest, error: '' });
      }
      return true;
    } catch {
      return false; // offline is normal
    }
  }

  async function start() {
    if (!asset || status.state !== 'available') return;
    if (busy()) return set({ error: 'Files are arriving. Update when they are done.' });
    set({ state: 'downloading', percent: 0, error: '' });
    const file = path.join(folder, SETUP);
    try {
      const digest = String(asset.digest || '');
      if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error('no checksum');
      if (!asset.browser_download_url.startsWith(downloads)) throw new Error('not on GitHub');
      await fs.promises.mkdir(folder, { recursive: true });
      const res = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(30 * 60000) });
      if (!res.ok) throw new Error('download');
      const hash = crypto.createHash('sha256');
      const out = await fs.promises.open(file, 'w');
      let done = 0;
      try {
        for await (const block of res.body) {
          await out.writeFile(block);
          hash.update(block);
          done += block.length;
          const percent = Math.min(99, Math.floor((done / asset.size) * 100)) || 0;
          if (percent !== status.percent) set({ percent });
        }
      } finally { await out.close(); }
      if ('sha256:' + hash.digest('hex') !== digest) throw new Error('checksum');
      if (busy()) {
        await fs.promises.rm(file, { force: true });
        return set({ state: 'available', error: 'Files are arriving. Update when they are done.' });
      }
      set({ state: 'installing', percent: 100 });
      install(file);
    } catch {
      await fs.promises.rm(file, { force: true }).catch(() => {});
      set({ state: 'available', error: "The update couldn't be downloaded. Try again." });
    }
  }

  return {
    status, check, start,
    watch() {
      fs.rmSync(path.join(folder, SETUP), { force: true }); // already installed, or never finished
      if (!info.repo) return;
      setTimeout(check, 5000);
      setInterval(check, EVERY);
    },
    failed: (error) => set({ state: 'available', error }),
  };
}
