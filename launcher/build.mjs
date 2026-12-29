// Builds two files with the C# compiler that is part of Windows:
// The version is the VERSION file plus the number of the GitHub build, or 0 when built on a PC.
//   Send to PC.exe      launcher.cs + identity.cs + the program files + this PC's node.exe, all in one file
//   SendToPC-setup.exe  setup.cs + identity.cs + Send to PC.exe + Uninstall.exe
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const HERE = import.meta.dirname, APP = path.join(HERE, '..'), TMP = path.join(HERE, 'build');
const version = `${fs.readFileSync(path.join(APP, 'VERSION'), 'utf8').trim()}.${process.env.GITHUB_RUN_NUMBER || 0}`;
const repo = process.env.GITHUB_REPOSITORY_ID || '1516348578'; // where updates come from
const files = ['app.mjs', 'server.mjs', 'update.mjs', 'qr.mjs', 'page.html', 'dashboard.html', 'icon.png', 'LICENSE', 'NODE-LICENSE.txt'];
const icon = path.join(HERE, 'app.ico');
fs.mkdirSync(TMP, { recursive: true });

function compile(out, title, source, options = []) {
  const info = path.join(TMP, 'info.cs');
  fs.writeFileSync(info, `using System.Reflection;
[assembly: AssemblyTitle("${title}")] [assembly: AssemblyProduct("Send to PC")]
[assembly: AssemblyVersion("${version}.0")] [assembly: AssemblyFileVersion("${version}.0")]`);
  execFileSync(path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), [
    '/nologo', '/target:winexe', '/platform:x64', '/optimize', `/win32icon:${icon}`, `/out:${out}`,
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', ...options, info, path.join(HERE, 'identity.cs'), path.join(HERE, source),
  ], { stdio: 'inherit' });
  console.log(path.basename(out), (fs.statSync(out).size / 1048576).toFixed(1), 'MB');
}

const updateInfo = path.join(TMP, 'update.json');
fs.writeFileSync(updateInfo, JSON.stringify({ repo, version }));
const hash = crypto.createHash('sha256').update(process.version + repo + version);
for (const f of files) hash.update(fs.readFileSync(path.join(APP, f)));
fs.writeFileSync(path.join(TMP, 'build.txt'), hash.digest('hex').slice(0, 12));
fs.writeFileSync(path.join(TMP, 'node.gz'), zlib.gzipSync(fs.readFileSync(process.execPath), { level: 9 }));

const app = path.join(APP, 'Send to PC.exe'), uninstaller = path.join(TMP, 'Uninstall.exe');
const picture = `/resource:${path.join(APP, 'icon.png')},picture`;
const manifest = `/win32manifest:${path.join(HERE, 'setup.manifest')}`;
compile(app, 'Send to PC', 'launcher.cs', [
  `/resource:${path.join(TMP, 'build.txt')},build`, `/resource:${path.join(TMP, 'node.gz')},node`, `/resource:${updateInfo},file:update.json`,
  ...files.map((f) => `/resource:${path.join(APP, f)},file:${f}`),
]);
compile(uninstaller, 'Send to PC Uninstall', 'setup.cs', [manifest, picture]);
compile(path.join(APP, 'SendToPC-setup.exe'), 'Send to PC Setup', 'setup.cs', [
  '/define:SETUP', manifest, picture, `/resource:${app},app`, `/resource:${uninstaller},uninstaller`,
]);
fs.rmSync(TMP, { recursive: true });
