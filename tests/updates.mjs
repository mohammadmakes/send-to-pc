// Stands in for GitHub in try.ps1: offers the given setup file as version 99.0.0, on this PC only.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';

const PORT = 8160, body = fs.readFileSync(process.argv[2]);
const release = {
  tag_name: 'v99.0.0', draft: false, prerelease: false,
  assets: [{
    name: 'SendToPC-setup.exe', size: body.length, browser_download_url: `http://127.0.0.1:${PORT}/setup`,
    digest: 'sha256:' + crypto.createHash('sha256').update(body).digest('hex'),
  }],
};
http.createServer((req, res) => res.end(req.url === '/setup' ? body : JSON.stringify(release))).listen(PORT, '127.0.0.1');
