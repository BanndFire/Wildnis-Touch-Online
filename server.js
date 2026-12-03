// Wildnis-Parcours Multiplayer-Server
// Läuft mit Node 18+ ohne Zusatzpakete: liefert das Spiel aus (Ordner public/),
// verbindet die Spieler über WebSocket (/ws) und speichert das Leaderboard.
//
// Leaderboard dauerhaft speichern:
//  - immer in data/leaderboard.json (geht bei kostenlosen Hostern beim Neustart verloren)
//  - zusätzlich in Upstash Redis, wenn UPSTASH_REDIS_REST_URL und UPSTASH_REDIS_REST_TOKEN gesetzt sind (bleibt erhalten)

'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
// Spieldateien im Ordner public/ – oder direkt neben server.js, falls der Ordner beim Hochladen verloren ging
const PUBLIC = fs.existsSync(path.join(__dirname, 'public', 'index.html')) ? path.join(__dirname, 'public') : __dirname;
const IN_ROOT = PUBLIC === __dirname;
const BLOCKED = new Set(['server.js', 'package.json', 'package-lock.json', 'README.md', '.gitignore']);
const DATA_FILE = path.join(__dirname, 'data', 'leaderboard.json');
const UP_URL = process.env.UPSTASH_REDIS_REST_URL;
const UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const LB_KEY = 'wildnis:leaderboard';

// ---------- Spielregeln ----------
const MAX_HP = 100;
const DMG = { rifle: 60, ar: 18, pistol: 25, shotgun: 12, xbow: 85, axe: 55, sword: 45, knife: 35 };
const PELLETS = { shotgun: 8 };
const MIN_GAP = { rifle: .75, ar: .08, pistol: .22, shotgun: .7, xbow: 1.1, axe: .5, sword: .33, knife: .22 }; // Sekunden zwischen Treffern
const SPAWN_SHIELD = 2000; // ms unverwundbar nach dem Start
const HEAD_BONUS = 1.5;
const MEAT = { deer: 30, fox: 20, rabbit: 10 }; // Leben pro Stück Fleisch

// ---------- Gemeinsame Uhrzeit (für alle gleich: Tag, Nacht und Wetter) ----------
// 2 echte Sekunden = 1 Spielminute, Start um 16:00. Nach 20 Spieltagen beginnt der Zähler von vorne.
const T0 = Date.now();
const gameMin = () => 16 * 60 + ((Date.now() - T0) / 1000 * .5) % (1440 * 20);

// ---------- Leaderboard ----------
let board = {}; // key (Name klein) -> {name, kills, deaths}
let saveTimer = null;

async function upstash(cmd) {
  const r = await fetch(UP_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + UP_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  if (!r.ok) throw new Error('Upstash ' + r.status);
  return (await r.json()).result;
}
async function loadBoard() {
  if (UP_URL && UP_TOKEN) {
    try { const s = await upstash(['GET', LB_KEY]); if (s) { board = JSON.parse(s); console.log('Leaderboard aus Upstash geladen'); return } }
    catch (e) { console.warn('Upstash nicht erreichbar:', e.message) }
  }
  try { board = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); console.log('Leaderboard aus Datei geladen') } catch (_) { board = {} }
}
function saveBoard() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const json = JSON.stringify(board);
    try { fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); fs.writeFileSync(DATA_FILE, json) } catch (e) { console.warn('Datei:', e.message) }
    if (UP_URL && UP_TOKEN) { try { await upstash(['SET', LB_KEY, json]) } catch (e) { console.warn('Upstash:', e.message) } }
  }, 1500);
}
function entry(name) {
  const k = name.toLowerCase();
  return board[k] || (board[k] = { name, kills: 0, deaths: 0 });
}
function lbData() {
  const all = Object.values(board);
  const top = (f) => all.filter(e => e[f] > 0).sort((a, b) => b[f] - a[f] || a.name.localeCompare(b.name)).slice(0, 20).map(e => [e.name, e.kills, e.deaths]);
  return { kills: top('kills'), deaths: top('deaths'), online: [...players.values()].filter(p => p.ready).map(p => ({ id: p.id, name: p.name, k: p.k, d: p.d })) };
}

// ---------- WebSocket (RFC 6455, nur das Nötige) ----------
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function frame(str) {
  const data = Buffer.from(str);
  const n = data.length;
  let head;
  if (n < 126) head = Buffer.from([0x81, n]);
  else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(n, 2) }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2) }
  return Buffer.concat([head, data]);
}
function ctrl(op, payload = Buffer.alloc(0)) { return Buffer.concat([Buffer.from([0x80 | op, payload.length]), payload]) }

class Conn {
  constructor(sock, onMsg, onClose) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.frag = []; this.alive = true; this.closed = false;
    this.onMsg = onMsg; this.onClose = onClose;
    sock.setNoDelay(true);
    sock.on('data', d => this.data(d));
    sock.on('close', () => this.end());
    sock.on('error', () => this.end());
  }
  data(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    if (this.buf.length > 1 << 20) return this.kill();
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = b[0] & 0x80, op = b[0] & 0x0f, masked = b[1] & 0x80;
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4 }
      else if (len === 127) { if (b.length < 10) return; const big = b.readBigUInt64BE(2); if (big > 65536n) return this.kill(); len = Number(big); off = 10 }
      if (len > 65536) return this.kill();
      const mOff = off; if (masked) off += 4;
      if (b.length < off + len) return;
      const p = Buffer.from(b.subarray(off, off + len));
      if (masked) for (let i = 0; i < len; i++) p[i] ^= b[mOff + (i & 3)];
      this.buf = b.subarray(off + len);
      this.alive = true;
      if (op === 8) { this.write(ctrl(8)); return this.kill() }
      if (op === 9) { this.write(ctrl(10, p.subarray(0, 125))); continue }
      if (op === 10) continue;
      if (op === 1 || op === 0) {
        this.frag.push(p);
        if (fin) { const msg = Buffer.concat(this.frag).toString('utf8'); this.frag = []; try { this.onMsg(JSON.parse(msg)) } catch (_) {} }
      }
    }
  }
  write(buf) { if (!this.closed && this.sock.writable) this.sock.write(buf) }
  send(obj) { this.write(frame(typeof obj === 'string' ? obj : JSON.stringify(obj))) }
  kill() { this.end(); try { this.sock.destroy() } catch (_) {} }
  end() { if (this.closed) return; this.closed = true; this.onClose() }
}

// ---------- Spieler ----------
const players = new Map();
let nextId = 1;
const cleanName = s => String(s || '').replace(/[<>&"'`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16) || 'Jäger';
const cleanLook = l => (l && typeof l === 'object' && JSON.stringify(l).length < 400) ? l : {};
function broadcast(obj, except) { const s = JSON.stringify(obj); for (const p of players.values()) if (p !== except && p.ready) p.conn.send(s) }

function join(conn) {
  const p = { id: nextId++, conn, ready: false, name: 'Jäger', look: {}, hp: MAX_HP, dead: false, spawnAt: Date.now(), k: 0, d: 0, last: {}, state: null };
  players.set(p.id, p);
  return p;
}
function handle(p, m) {
  if (!m || typeof m.t !== 'string') return;
  const now = Date.now();
  switch (m.t) {
    case 'hello': {
      p.name = cleanName(m.name); p.look = cleanLook(m.look); p.ready = true; p.hp = MAX_HP; p.dead = false; p.spawnAt = now;
      const e = entry(p.name); e.name = p.name;
      p.conn.send({ t: 'welcome', id: p.id, maxHp: MAX_HP, time: gameMin(), players: [...players.values()].filter(q => q.ready && q !== p).map(q => ({ id: q.id, name: q.name, look: q.look, hp: q.hp, dead: q.dead, s: q.state })), lb: lbData() });
      broadcast({ t: 'join', id: p.id, name: p.name, look: p.look }, p);
      broadcast({ t: 'lb', lb: lbData() });
      console.log(p.name + ' ist da (' + [...players.values()].filter(q => q.ready).length + ' online)');
      break;
    }
    case 's': // Position + Pose, wird an alle anderen weitergegeben
      if (!p.ready || p.dead) return;
      p.state = { p: m.p, q: m.q, w: m.w, l: m.l, k: m.k ? 1 : 0, sc: m.sc ? 1 : 0 };
      broadcast(Object.assign({ t: 's', id: p.id }, p.state), p);
      break;
    case 'look':
      if (!p.ready) return; p.look = cleanLook(m.look); broadcast({ t: 'look', id: p.id, look: p.look }, p); break;
    case 'shot':
      if (!p.ready || p.dead || !Array.isArray(m.e)) return;
      broadcast({ t: 'shot', id: p.id, e: m.e.slice(0, 3).map(Number) }, p); break;
    case 'hit': {
      const v = players.get(m.id), w = m.w;
      if (!p.ready || p.dead || !v || !v.ready || v.dead || v === p || !(w in DMG)) return;
      if (now - v.spawnAt < SPAWN_SHIELD) return;
      const gap = MIN_GAP[w] * 1000 * .8;
      if (p.last[w] && now - p.last[w] < gap) return; p.last[w] = now;
      const n = Math.max(1, Math.min(PELLETS[w] || 1, m.c | 0 || 1));
      const dmg = Math.round(DMG[w] * n * (m.h ? HEAD_BONUS : 1));
      v.hp = Math.max(0, v.hp - dmg);
      broadcast({ t: 'hp', id: v.id, hp: v.hp, by: p.id, dmg });
      if (v.hp <= 0) {
        v.dead = true; p.k++; v.d++;
        entry(p.name).kills++; entry(v.name).deaths++; saveBoard();
        broadcast({ t: 'kill', k: p.id, kn: p.name, v: v.id, vn: v.name, w });
        broadcast({ t: 'lb', lb: lbData() });
      }
      break;
    }
    case 'eat': { // Fleisch essen heilt
      const add = MEAT[m.a];
      if (!p.ready || p.dead || !add || p.hp >= MAX_HP) return;
      if (p.lastEat && now - p.lastEat < 700) return; p.lastEat = now;
      p.hp = Math.min(MAX_HP, p.hp + add);
      broadcast({ t: 'hp', id: p.id, hp: p.hp, heal: add });
      break;
    }
    case 'respawn':
      if (!p.ready || !p.dead) return;
      p.dead = false; p.hp = MAX_HP; p.spawnAt = now;
      broadcast({ t: 'spawn', id: p.id, hp: p.hp }); break;
    case 'chat': { // Chatnachricht an alle (auch an den Absender, damit er sie oben rechts sieht)
      if (!p.ready) return;
      if (p.lastChat && now - p.lastChat < 700) return; p.lastChat = now;
      const x = String(m.x || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!x) return;
      broadcast({ t: 'chat', id: p.id, n: p.name, x });
      break;
    }
    case 'lb':
      p.conn.send({ t: 'lb', lb: lbData() }); break;
  }
}
function leave(p) {
  if (!players.has(p.id)) return;
  players.delete(p.id);
  if (p.ready) { broadcast({ t: 'leave', id: p.id }); broadcast({ t: 'lb', lb: lbData() }); console.log(p.name + ' ist gegangen') }
}

// ---------- HTTP ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.css': 'text/css; charset=utf-8' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (url.pathname === '/leaderboard') { res.writeHead(200, { 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(lbData())) }
  if (url.pathname === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok') }
  let rel = decodeURIComponent(url.pathname); if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end() }
  if (IN_ROOT && (BLOCKED.has(path.basename(file)) || file.startsWith(path.join(__dirname, 'data')) || file.includes(path.sep + '.git'))) { res.writeHead(404); return res.end('Nicht gefunden') }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      if (rel.endsWith('index.html')) return res.end('Das Spiel (index.html) fehlt auf dem Server. Lade index.html in den Ordner public/ oder direkt neben server.js hoch. Gesucht in: ' + PUBLIC);
      return res.end('Nicht gefunden');
    }
    const ext = path.extname(file);
    res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': ext === '.png' ? 'public, max-age=86400' : 'no-cache' });
    res.end(data);
  });
});
server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { sock.destroy(); return }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  let p = null;
  const conn = new Conn(sock, m => handle(p, m), () => p && leave(p));
  p = join(conn);
});
// Uhrzeit regelmässig an alle schicken
setInterval(() => broadcast({ t: 'time', m: gameMin() }), 10000);
// Tote Verbindungen aufräumen
setInterval(() => {
  for (const p of players.values()) {
    if (!p.conn.alive) { p.conn.kill(); continue }
    p.conn.alive = false; p.conn.write(ctrl(9));
  }
}, 20000);

loadBoard().then(() => server.listen(PORT, () => console.log('Wildnis-Server läuft auf Port ' + PORT + ', Spieldateien aus ' + (IN_ROOT ? 'dem Hauptordner' : 'public/') + (fs.existsSync(path.join(PUBLIC, 'index.html')) ? '' : ' – ACHTUNG: index.html fehlt!'))));
