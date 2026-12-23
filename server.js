// Comet Cup on a local network or hotspot. Needs only Node: run start-lan.bat, or "node server.js".
// This computer plays the match. Everyone else opens the printed address in a browser and joins.
// The server hands out the game page and passes messages between the host page and the guests, nothing else.
'use strict';
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');

const LIB = path.join(__dirname, 'three.min.js');          // optional: with this file present no internet is needed
const CDN = 'https://cdn.jsdelivr.net/npm/three@0.147.0/build/three.min.js';
const MAX_GUESTS = 8;
let port = +process.env.PORT || 8080, tries = 0;

let host = null, nextId = 1;
const guests = new Map();                                  // id -> socket

// The host page must be opened on this computer as localhost. Any other address is a guest.
const isLocal = q => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(q.headers.host || '') && /^(::1|(::ffff:)?127\.)/.test(q.socket.remoteAddress || '');

function addresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (/vEthernet|WSL|VirtualBox|VMware|Docker/i.test(name)) continue;   // virtual adapters nobody else can reach (0a:00:27 is VirtualBox)
    for (const a of list) if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.') && !a.mac.startsWith('0a:00:27')) out.push(`http://${a.address}:${port}`);
  }
  return out;
}

const server = http.createServer((q, r) => {
  const url = q.url.split('?')[0];
  if (url === '/three.min.js' && fs.existsSync(LIB)) {
    r.setHeader('content-type', 'text/javascript');
    return fs.createReadStream(LIB).pipe(r);
  }
  if (url !== '/') { r.statusCode = 404; return r.end('Not found'); }
  const asHost = isLocal(q) && !q.url.includes('join');
  let html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  if (fs.existsSync(LIB)) html = html.replace(CDN, '/three.min.js');
  html = html.replace('<link rel="stylesheet"', `<link rel="stylesheet" media="print" onload="this.media='all'"`);   // never wait for the web fonts: a hotspot may have no internet
  html = html.replace('</head>', () => `<script>window.COMET_NET=${JSON.stringify({ host: asHost, urls: asHost ? addresses() : [] })}</script></head>`);
  r.setHeader('content-type', 'text/html; charset=utf-8');
  r.setHeader('cache-control', 'no-store');
  r.end(html);
});

/* ── WebSocket: just enough for short text messages ── */
function send(s, data, op = 1) {
  if (!s || s.destroyed || (op === 1 && s.writableLength > 200000)) return;   // skip a guest whose connection has stalled
  const b = Buffer.from(data), n = b.length;
  const h = n < 126 ? Buffer.from([128 | op, n]) : Buffer.from([128 | op, 126, n >> 8, n & 255]);
  s.write(Buffer.concat([h, b]));
}
function listen(s, max, onText) {
  let buf = Buffer.alloc(0);
  s.on('data', d => {
    s.seen = Date.now();
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    while (buf.length >= 2) {
      const op = buf[0] & 15; let n = buf[1] & 127, o = 2;
      if (!(buf[0] & 128) || !(buf[1] & 128) || n === 127) return s.destroy();
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); o = 4; }
      if (n > max) return s.destroy();
      if (buf.length < o + 4 + n) return;
      const mask = buf.subarray(o, o + 4), p = Buffer.from(buf.subarray(o + 4, o + 4 + n));
      for (let i = 0; i < n; i++) p[i] ^= mask[i & 3];
      buf = buf.subarray(o + 4 + n);
      if (op === 8) return s.end();
      if (op === 9) send(s, p, 10);
      if (op === 1) onText(p.toString());
    }
  });
}

server.on('upgrade', (q, s) => {
  s.on('error', () => s.destroy());
  const key = q.headers['sec-websocket-key'], u = new URL(q.url, 'http://x');
  let same = false; try { same = new URL(q.headers.origin).host === q.headers.host; } catch { /* no origin */ }
  if (!key || !same || u.pathname !== '/ws') return s.destroy();
  const asHost = u.searchParams.has('host');
  if (asHost ? !isLocal(q) : guests.size >= MAX_GUESTS) return s.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  s.setNoDelay(true); s.setTimeout(0); s.seen = Date.now();

  if (asHost) {
    if (host) { send(host, 'taken'); host.end(); }
    host = s;
    for (const [id, g] of guests) send(s, `+${id}|${g.key}`);
    listen(s, 60000, t => {                                // "*text" goes to every guest, "3|text" to guest 3
      if (t[0] === '*') { const m = t.slice(1); for (const g of guests.values()) send(g, m); return; }
      const i = t.indexOf('|'); send(guests.get(+t.slice(0, i)), t.slice(i + 1));
    });
    s.on('close', () => { if (host === s) { host = null; for (const g of guests.values()) send(g, '{"k":"nohost"}'); } });
  } else {
    const id = nextId++;
    s.key = (u.searchParams.get('key') || '').replace(/[^a-z0-9]/gi, '').slice(0, 24);   // lets a phone that drops out get its place back
    guests.set(id, s);
    if (host) send(host, `+${id}|${s.key}`); else send(s, '{"k":"nohost"}');
    listen(s, 1000, t => send(host, `${id}|${t}`));
    s.on('close', () => { guests.delete(id); send(host, `-${id}|`); });
  }
});
setInterval(() => {
  for (const s of [host, ...guests.values()]) if (s) { if (Date.now() - s.seen > 20000) s.destroy(); else send(s, '', 9); }
}, 5000);

server.on('error', e => {
  if (e.code === 'EADDRINUSE' && tries++ < 20) { port++; start(); } else { console.error('Could not start: ' + e.message); process.exit(1); }
});
server.on('listening', () => {
  const list = addresses();
  console.log(`\n  Comet Cup is running.\n\n  Host the match on this computer:  http://localhost:${port}\n`);
  console.log(list.length ? '  Everyone else, on the same network:\n' + list.map(a => '    ' + a).join('\n') : '  No network found. Connect to Wi-Fi or a hotspot, then start this again.');
  console.log('\n  Keep this window open while you play. Close it to stop.\n');
  if (process.argv.includes('--open') && process.platform === 'win32') require('child_process').exec(`start "" http://localhost:${port}`);
});
const start = () => process.env.HOST ? server.listen(port, process.env.HOST) : server.listen(port);
start();
