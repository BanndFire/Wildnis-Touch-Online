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
let brk = 0, brkTotal = 0; // brk = Startzeit der Pause (0 = läuft)
const gameMin = () => 16 * 60 + (((brk || Date.now()) - T0 - brkTotal) / 1000 * .5) % (1440 * 20);

// ---------- Pause (/break) und Combat ----------
const COMBAT_MS = 20000;
const timers = new Set(); // Spiel-Timer, die während der Pause stehen bleiben
function later(fn, ms) {
  const h = { left: ms };
  h.run = () => { h.t0 = Date.now(); h.id = setTimeout(() => { timers.delete(h); fn() }, h.left) };
  timers.add(h); if (!brk) h.run();
  return h;
}
const cancel = h => { if (h) { clearTimeout(h.id); timers.delete(h) } };
function setBreak(on) {
  if (!!brk === on) return;
  const now = Date.now();
  if (on) {
    brk = now;
    for (const h of timers) { clearTimeout(h.id); h.left = Math.max(0, h.left - (now - h.t0)) }
  } else {
    const d = now - brk; brk = 0; brkTotal += d;
    for (const h of timers) h.run();
    if (drop) { drop.openAt += d; drop.born += d }
    nextDropAt += d;
    for (const q of players.values()) { q.spawnAt += d; if (q.combatUntil) q.combatUntil += d }
    for (const inv of invites.values()) inv.at += d;
  }
  broadcast({ t: 'break', on });
}

// ---------- Manhunt (/manhunt Name, /end) und fallen gelassene Gegenstände ----------
let mh = null, nextPile = 1;
const piles = new Map(), opened = new Set();
const ready = () => [...players.values()].filter(q => q.ready);
const unseen = v => { for (const w of ready()) if (w !== v) w.conn.send({ t: 'hide', id: v.id }) };
const clearLoot = () => { opened.clear(); piles.clear(); broadcast({ t: 'lootreset' }) };
function mhSpectate(q) { q.dead = true; q.mhRole = 'spec'; unseen(q); q.conn.send({ t: 'mhspec' }) }
function mhLeak(on) {
  mh.leak = on; broadcast({ t: 'leak', on });
  mh.timer = later(() => mhLeak(!on), on ? 15000 : 105000); // alle 2 min für 15 s
}
function mhStart(sr) {
  mh = { sid: sr.id, name: sr.name, live: false, leak: false };
  if (drop) removeDrop('expired');
  dq.clear(); tq.clear(); invites.clear();
  for (const d of [...duels.values()]) endDuel(d, null, 'leave');
  for (const q of ready()) if (q.tm) matchLeave(q, 'leave');
  clearLoot();
  const all = ready(), hunters = all.filter(q => q !== sr && !q.admin);
  for (const q of all) {
    releaseItems(q, null);
    Object.assign(q, { hp: MAX_HP, dead: false, state: null, combatUntil: 0, imun: false, fly: false, mhRole: q === sr ? 'runner' : q.admin ? 'spec' : 'hunter' });
    q.conn.send({ t: 'fly', on: false });
    q.conn.send({ t: 'mhstart', sid: sr.id, name: sr.name, role: q.mhRole, i: hunters.indexOf(q), n: hunters.length });
  }
  for (const q of all) if (q.mhRole === 'spec') mhSpectate(q);
  mh.timer = later(() => { mh.live = true; broadcast({ t: 'mhgo' }); mh.timer = later(() => mhLeak(true), 120000) }, 5000);
}
function mhEnd(msg) {
  if (!mh) return;
  cancel(mh.timer); mh = null;
  const all = ready(), hidden = all.filter(q => q.dead);
  for (const q of all) { Object.assign(q, { hp: MAX_HP, dead: false, mhRole: null, state: null, combatUntil: 0, spawnAt: Date.now() }); q.conn.send({ t: 'mhend', msg }) }
  for (const q of hidden) for (const w of all) if (w !== q) w.conn.send({ t: 'show', id: q.id, name: q.name, look: q.look, hp: MAX_HP, dead: false });
  clearLoot();
}
function mhCheck() {
  if (mh && !ready().some(q => q.mhRole === 'hunter' && !q.dead)) mhEnd(mh.name + ' (Speedrunner) gewinnt!');
}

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

// ---------- Random Drop ----------
// Alle DROP_EVERY startet für alle Spieler ein Countdown. Danach lässt sich die Kiste öffnen. Wer zuerst öffnet, bekommt einen
// zufälligen Spezial-Gegenstand, der noch niemandem gehört. Stirbt man oder verlässt man das Spiel, geht er zurück in den Zufallsgenerator.
// Einstellbar über Umgebungsvariablen: DROP_INTERVAL_SEC (Standard 600), DROP_COUNTDOWN_SEC (Standard 60)
const DROP_EVERY = Math.max(10, +process.env.DROP_INTERVAL_SEC || 600) * 1000;
const DROP_COUNT = Math.max(3, +process.env.DROP_COUNTDOWN_SEC || 60) * 1000;
const DROP_LIFE = Math.min(DROP_EVERY * .85, 8 * 60 * 1000);       // ungeöffnete Kiste verschwindet nach dieser Zeit
const ITEMS = { aimscope: 'Autoaim-Zielfernrohr', goggles: 'Tech-Brille', vest: 'Kampfschutzweste', boots: 'Sprint-Schuhe' };
const holder = {};                                                   // Gegenstand -> Spieler-ID, der ihn gerade hat
const freeItems = () => Object.keys(ITEMS).filter(k => !holder[k]);
let drop = null, nextDropId = 1, nextDropAt = Date.now() + DROP_EVERY;
const dropInfo = () => drop && !drop.taken ? { id: drop.id, c: drop.cands, left: Math.max(0, (drop.openAt - (brk || Date.now())) / 1000), total: drop.total } : null;
function spawnDrop(sec) {
  if (!freeItems().length) return false;                             // alle Gegenstände sind vergeben
  if (![...players.values()].some(q => q.ready)) return false;
  if (drop) removeDrop('expired');
  const cands = [];                                                  // mögliche Orte; der Client nimmt den ersten, der auf der Karte frei ist
  for (let i = 0; i < 40; i++) cands.push([Math.round((Math.random() * 440 - 220) * 10) / 10, Math.round((Math.random() * 460 - 200) * 10) / 10]);
  const ms = sec ? sec * 1000 : DROP_COUNT;
  drop = { id: nextDropId++, cands, openAt: Date.now() + ms, total: ms / 1000, taken: false, born: Date.now() };
  broadcast({ t: 'drop', id: drop.id, c: cands, left: ms / 1000, total: ms / 1000 });
  console.log('Random Drop #' + drop.id + ' (Countdown ' + ms / 1000 + ' s, frei: ' + freeItems().join(', ') + ')');
  return true;
}
function removeDrop(why, by, item) {
  if (!drop) return;
  const d = drop; drop = null;
  broadcast({ t: 'dropgone', id: d.id, why, by: by ? by.name : '', byId: by ? by.id : 0, item: item || '' });
}
function releaseItems(p, killer) {
  if (!p.items || !p.items.size) return;
  const lost = [...p.items];
  for (const k of lost) if (holder[k] === p.id) delete holder[k];
  p.items.clear();
  p.conn.send({ t: 'items', items: [], lost });
  if (p.ready) broadcast({ t: 'itemlost', n: p.name, lost, killed: !!killer }, p);
  console.log(p.name + ' verliert ' + lost.join(', ') + ' (zurück in den Zufallsgenerator)');
}
setInterval(() => {
  if (brk || mh) return;
  const now = Date.now();
  if (drop && now - drop.born > DROP_LIFE) removeDrop('expired');
  if (now < nextDropAt) return;
  if (![...players.values()].some(q => q.ready)) { nextDropAt = now + DROP_EVERY; return }   // niemand online: Zyklus beginnt erst mit dem ersten Spieler
  nextDropAt = now + DROP_EVERY;
  spawnDrop();
}, 1000);

// Jeder Spieler ist entweder in der Welt ('w') oder in einem Duell ('d<id>'). Spielmeldungen gehen nur an Spieler im selben Raum.
const duels = new Map(); let nextDuel = 1;
const invites = new Map(); // Ziel-ID -> { from, at }
const DUEL_CD = 3000, INVITE_MS = 60000, DUEL_WIN = 5, DUEL_END_MS = 4500; // wer zuerst DUEL_WIN Kills hat, gewinnt
// Admin / Bann: ADMIN_PASSWORD (Umgebungsvariable) ist optional. Ist sie gesetzt, muss man /admin <passwort> schreiben.
const ADMIN_PW = process.env.ADMIN_PASSWORD || '';
const BAN_MS = 120000, bans = new Map(); // 'n:name' | 'c:geräte-id' -> Ablaufzeit
const banLeft = p => { const now = Date.now(); let left = 0; for (const k of ['n:' + String(p.name || '').toLowerCase(), p.cid ? 'c:' + p.cid : '']) { if (!k) continue; const e = bans.get(k); if (e) { if (e > now) left = Math.max(left, e - now); else bans.delete(k) } } return left };
const roomOf = p => p.duel ? 'd' + p.duel.id : p.tm ? 'm' + p.tm.m.id : 'w';
function sendRoom(obj, p, self) { const s = JSON.stringify(obj), r = roomOf(p); for (const q of players.values()) if (q.ready && (self || q !== p) && roomOf(q) === r) q.conn.send(s) }
const sys = (p, x, big) => p.conn.send({ t: 'sys', x, big: big || '' });
const norm = s => String(s || '').replace(/[\u201a\u2018\u2019\u201e\u201c\u201d\"'`\u00ab\u00bb]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
function findPlayer(name, except) {
  const n = norm(name); if (!n) return null;
  const list = [...players.values()].filter(q => q.ready && q !== except);
  const exact = list.find(q => norm(q.name) === n); if (exact) return exact;
  const pre = list.filter(q => norm(q.name).startsWith(n)); return pre.length === 1 ? pre[0] : null;
}
const worldList = me => [...players.values()].filter(q => q.ready && q !== me && !q.duel && !q.tm).map(q => ({ id: q.id, name: q.name, look: q.look, hp: q.hp, dead: q.dead, s: q.state }));

function startDuel(a, b, map) {
  dq.delete(a.id); dq.delete(b.id);
  const d = { map: (map >= 0 && map < 3) ? map | 0 : Math.floor(Math.random() * 3), id: nextDuel++, a: a.id, b: b.id, live: false, score: { [a.id]: 0, [b.id]: 0 }, timer: null };
  duels.set(d.id, d);
  for (const q of [a, b]) { q.combatUntil = 0; q.imun = false; q.fly = false; q.duel = d; q.hp = MAX_HP; q.dead = false; q.state = null; invites.delete(q.id) }
  for (const [id, inv] of [...invites]) if (inv.from === a.id || inv.from === b.id) invites.delete(id);
  // Die Welt sieht die beiden nicht mehr
  for (const w of players.values()) if (w.ready && !w.duel) { w.conn.send({ t: 'hide', id: a.id }); w.conn.send({ t: 'hide', id: b.id }) }
  [[a, b, 0], [b, a, 1]].forEach(([me, opp, side]) => me.conn.send({ t: 'duelstart', side, cd: DUEL_CD / 1000, map: d.map, opp: { id: opp.id, name: opp.name, look: opp.look } }));
  d.timer = later(() => { if (!duels.has(d.id)) return; d.live = true; a.spawnAt = b.spawnAt = 0; sendRoom({ t: 'duelgo' }, a, true) }, DUEL_CD + 300);
  console.log('Duell: ' + a.name + ' gegen ' + b.name + ' (Karte ' + d.map + ')');
}
function duelOver(d, w) { // Sieger steht fest: kurz Ergebnis zeigen, dann beide zurück
  d.over = true; d.live = false; d.winner = w.id;
  for (const id of [d.a, d.b]) { const q = players.get(id); if (q) q.conn.send({ t: 'duelover', res: q === w ? 'win' : 'lose', sc: d.score, need: DUEL_WIN }) }
  d.endTimer = later(() => endDuel(d, null, 'done'), DUEL_END_MS);
  console.log('Duell beendet: ' + w.name + ' gewinnt ' + (d.score[d.a] | 0) + ':' + (d.score[d.b] | 0));
}
function endDuel(d, by, why) {
  if (!duels.delete(d.id)) return;
  cancel(d.timer); cancel(d.endTimer);
  const ps = [players.get(d.a), players.get(d.b)].filter(Boolean);
  for (const q of ps) { q.combatUntil = 0; q.duel = null; q.hp = MAX_HP; q.dead = false; q.spawnAt = Date.now(); q.state = null }
  for (const q of ps) {
    if (q.leaving) continue;
    const other = ps.find(o => o !== q), my = d.score[q.id] | 0, op = other ? d.score[other.id] | 0 : 0;
    const res = d.over ? (d.winner === q.id ? 'win' : 'lose') : '';
    const msg = d.over ? (res === 'win' ? 'Gewonnen' : 'Verloren') + ' · ' + my + ' : ' + op : (by === q ? 'Duell verlassen' : (by ? by.name : 'Der Gegner') + (why === 'dc' ? ' hat die Verbindung verloren' : ' hat das Duell verlassen')) + ' · ' + my + ' : ' + op;
    q.conn.send({ t: 'duelend', msg, res, my, op, map: d.map, opp: other ? { id: other.id, name: other.name } : null, players: worldList(q) });
  }
  // Die Welt sieht die Zurückgekehrten wieder
  for (const q of ps) if (!q.leaving) for (const w of players.values()) if (w.ready && !w.duel && w !== q && !ps.includes(w)) w.conn.send({ t: 'show', id: q.id, name: q.name, look: q.look, hp: q.hp, dead: false });
}

// ---------- Team-Modus (4 gegen 4) ----------
// Warteraum (tq) -> bei genug Spielern zwei Teams -> Abstimmung über die Karte -> Countdown -> Match. Ein Match ist ein eigener Raum 'm<id>'.
// Zum Testen: TEAM_SIZE=1 (2 Spieler reichen)
// Teamgrößen 2v2 bis 5v5 (jede Größe hat ihren eigenen Warteraum). Zum Testen: TEAM_SIZE=1 -> pro Team reicht 1 Spieler
const TEAM_ENV = Math.max(0, +process.env.TEAM_SIZE || 0), teamReal = n => TEAM_ENV ? Math.min(n, TEAM_ENV) : n;
const TM_VOTE = 15000, TM_CD = 5000, TM_MAX = 8 * 60 * 1000;
const tq = new Set(), matches = new Map(); let nextMatch = 1;
// Duell-Warteliste: sobald zwei Spieler 'Duell' gewählt haben, startet ein Duell auf einer zufälligen Karte
const dq = new Set();
function dqUpdate() {
  if (mh) return;
  for (const id of [...dq]) if (!players.get(id)) dq.delete(id);
  while (dq.size >= 2) { const [a, b] = [...dq].slice(0, 2).map(id => players.get(id)); dq.delete(a.id); dq.delete(b.id); startDuel(a, b) }
  for (const id of dq) players.get(id).conn.send({ t: 'dqn', n: dq.size });
}
const tmSend = (m, obj, except) => { const s = JSON.stringify(obj); for (const id of m.ps) { const q = players.get(id); if (q && q.ready && q.tm && q.tm.m === m && q !== except) q.conn.send(s) } };
const tmCounts = m => { const c = [0, 0]; for (const id of m.ps) { const q = players.get(id); if (q && q.tm && q.tm.m === m && !q.dead) c[q.tm.side]++ } return c };
const showToWorld = (qs) => { for (const q of qs) for (const w of players.values()) if (w.ready && !w.duel && !w.tm && w !== q && !qs.includes(w)) w.conn.send({ t: 'show', id: q.id, name: q.name, look: q.look, hp: MAX_HP, dead: false }) };
function tqUpdate() {
  if (mh) return;
  for (const id of [...tq]) if (!players.get(id)) tq.delete(id);
  for (const n of [2, 3, 4, 5]) {
    const grp = [...tq].map(id => players.get(id)).filter(q => q && q.tqn === n), need = teamReal(n) * 2;
    for (const q of grp) q.conn.send({ t: 'tqn', n: grp.length, need, size: n });
    if (grp.length >= need) startMatch(grp.slice(0, need), teamReal(n));
  }
}
function startMatch(list, N) {
  const ps = list.slice().sort(() => Math.random() - .5);
  const m = { n: N, id: nextMatch++, ps: ps.map(q => q.id), live: false, over: false, votes: {}, map: -1, seed: Math.floor(Math.random() * 1e9), timers: [] };
  matches.set(m.id, m);
  ps.forEach((q, i) => { tq.delete(q.id); dq.delete(q.id); releaseItems(q, null); q.combatUntil = 0; q.imun = false; q.fly = false; q.tm = { m, side: i < N ? 0 : 1, idx: i % N }; q.hp = MAX_HP; q.dead = false; q.state = null; invites.delete(q.id) });
  for (const w of players.values()) if (w.ready && !w.duel && !w.tm) for (const q of ps) w.conn.send({ t: 'hide', id: q.id });
  const info = ps.map(q => ({ id: q.id, name: q.name, look: q.look, side: q.tm.side }));
  for (const q of ps) q.conn.send({ t: 'tmatch', side: q.tm.side, idx: q.tm.idx, ps: info, left: TM_VOTE / 1000, size: N });
  m.timers.push(later(() => tmStart(m), TM_VOTE));
  console.log('Team-Match #' + m.id + ' (' + N + 'v' + N + '): ' + ps.map(q => q.name + (q.tm.side ? ' (blau)' : ' (rot)')).join(', '));
  tqUpdate();
}
function tmStart(m) {
  if (m.over) return;
  const cnt = [0, 0, 0]; for (const k in m.votes) cnt[m.votes[k]]++;
  const mx = Math.max(...cnt), best = cnt.map((c, i) => c === mx ? i : -1).filter(i => i >= 0);
  m.map = best[Math.floor(Math.random() * best.length)];
  for (const id of m.ps) { const q = players.get(id); if (q && q.tm && q.tm.m === m) q.conn.send({ t: 'tstart', map: m.map, seed: m.seed, side: q.tm.side, idx: q.tm.idx, cd: TM_CD / 1000 }) }
  m.timers.push(later(() => { if (m.over) return; m.live = true; for (const id of m.ps) { const q = players.get(id); if (q && q.tm && q.tm.m === m) q.spawnAt = 0 } tmSend(m, { t: 'tgo' }); tmSend(m, { t: 'tcnt', c: tmCounts(m) }) }, TM_CD + 300));
  m.timers.push(later(() => { const c = tmCounts(m); tmEnd(m, c[0] === c[1] ? -1 : c[0] > c[1] ? 0 : 1, 'time') }, TM_MAX));
}
function tmCheck(m) {
  if (m.over || m.map < 0) return;
  const c = tmCounts(m); tmSend(m, { t: 'tcnt', c });
  if (c[0] === 0 || c[1] === 0) tmEnd(m, c[0] === 0 && c[1] === 0 ? -1 : c[0] === 0 ? 1 : 0, 'wipe');
}
function tmFinish(m) { m.over = true; m.timers.forEach(cancel); matches.delete(m.id); }
function tmEnd(m, win, why) {
  if (m.over) return; tmFinish(m);
  const ps = m.ps.map(id => players.get(id)).filter(q => q && q.tm && q.tm.m === m), sides = new Map(ps.map(q => [q.id, q.tm.side]));
  for (const q of ps) { q.combatUntil = 0; q.tm = null; q.hp = MAX_HP; q.dead = false; q.spawnAt = Date.now(); q.state = null }
  for (const q of ps) q.conn.send({ t: 'tmend', win, side: sides.get(q.id), why: why || '', players: worldList(q) });
  showToWorld(ps);
  console.log('Team-Match #' + m.id + ' beendet: ' + (win < 0 ? 'unentschieden' : win ? 'blau' : 'rot') + ' (' + why + ')');
}
function tmCancel(m) { // Abstimmung abgebrochen: die Übrigen bleiben in der Warteschlange
  if (m.over) return; tmFinish(m);
  const ps = m.ps.map(id => players.get(id)).filter(q => q && q.tm && q.tm.m === m);
  for (const q of ps) { q.tm = null; q.hp = MAX_HP; q.dead = false; q.state = null; tq.add(q.id) }
  for (const q of ps) q.conn.send({ t: 'tmend', win: -2, why: 'cancel', players: worldList(q) });
  showToWorld(ps); tqUpdate();
}
function matchLeave(p, why) {
  const t = p.tm; if (!t) return; const m = t.m;
  tmSend(m, { t: 'leave', id: p.id }, p);
  p.combatUntil = 0; p.tm = null; p.hp = MAX_HP; p.dead = false; p.spawnAt = Date.now(); p.state = null;
  if (!p.leaving) { p.conn.send({ t: 'tmend', win: -3, why, players: worldList(p) }); showToWorld([p]) }
  if (m.over) return;
  if (m.map < 0) return tmCancel(m);
  tmCheck(m);
}
const DUEL_MAPS = 3;
function duelInvite(p, arg, map, now) {
  map = (map >= 0 && map < DUEL_MAPS) ? map | 0 : 0;
  if (p.tm || tq.has(p.id)) return sys(p, 'Im Team-Modus gibt es keine Duelle.');
  if (p.duel) return sys(p, 'Du bist schon im Duell. Mit /leave verlässt du es.');
  if (!norm(arg)) return sys(p, 'Bitte gib den Namen des Herausgeforderten ein.');
  const v = findPlayer(arg, null);
  if (!v) return sys(p, 'Spieler „' + String(arg).slice(0, 16) + '“ ist nicht online.');
  if (v === p) return sys(p, 'Du kannst dich nicht selbst herausfordern.');
  if (v.tm || tq.has(v.id)) return sys(p, v.name + ' ist gerade im Team-Modus.');
  if (v.duel) return sys(p, v.name + ' ist gerade in einem Duell.');
  const mine = invites.get(p.id);
  if (mine && mine.from === v.id && now - mine.at < INVITE_MS) { invites.delete(p.id); tq.delete(p.id); tq.delete(v.id); tqUpdate(); return startDuel(v, p) }
  invites.set(v.id, { from: p.id, at: now, map });
  v.conn.send({ t: 'duelinv', from: p.name, ttl: INVITE_MS / 1000 });
  sys(v, p.name + ' fordert dich zum Duell heraus! Schreibe /duelaccept zum Annehmen (oder /duelno).', 'Duell-Anfrage von ' + p.name);
  return sys(p, 'Anfrage an ' + v.name + ' geschickt. Sie gilt 60 Sekunden.');
}
function command(p, x, now) {
  const sp = x.indexOf(' '), cmd = (sp < 0 ? x : x.slice(0, sp)).toLowerCase(), arg = sp < 0 ? '' : x.slice(sp + 1).trim();
  if (brk && !p.admin && cmd !== '/admin') return sys(p, 'Das Spiel ist pausiert.');
  if (cmd === '/leave' && p.combatUntil > now && !p.dead) return sys(p, 'Du bist im Combat: noch ' + Math.ceil((p.combatUntil - now) / 1000) + ' s.');
  if (mh && (cmd.startsWith('/duel') || cmd === '/imun' || cmd === '/fly' || cmd === '/drop')) return sys(p, 'Im Manhunt nicht möglich.');
  switch (cmd) {
    case '/break':
      if (!p.admin) break;
      setBreak(!brk);
      return sys(p, brk ? 'Pause für alle. Nochmal /break zum Weiterspielen.' : 'Weiter geht’s.');
    case '/manhunt': {
      if (!p.admin) break;
      if (mh || brk) return sys(p, 'Erst /end bzw. /break beenden.');
      const v = findPlayer(arg, null);
      if (!v) return sys(p, 'Spieler „' + arg.slice(0, 16) + '“ ist nicht online.');
      if (!ready().some(q => q !== v && !q.admin)) return sys(p, 'Es braucht mindestens einen Hunter (kein Admin).');
      return mhStart(v);
    }
    case '/kill': {
      if (!p.admin) break;
      const v = findPlayer(arg, null);
      if (!v || !v.ready) return sys(p, 'Spieler „' + arg.slice(0, 16) + '“ ist nicht online.');
      if (v.dead) return sys(p, v.name + ' ist schon tot.');
      if (v.duel) return sys(p, v.name + ' ist im Duell. Beende es zuerst.');
      if (inLobby(v)) return sys(p, v.name + ' ist in der Lobby.');
      v.hp = 0; v.dead = true; v.combatUntil = 0;
      sendRoom({ t: 'hp', id: v.id, hp: 0, by: 0, dmg: 0 }, v, true);
      const kill = { t: 'kill', k: 0, kn: 'Admin', v: v.id, vn: v.name, w: '' };
      if (v.tm) { sendRoom(Object.assign(kill, { tm: 1 }), v, true); tmCheck(v.tm.m) }
      else if (mh) {
        sendRoom(Object.assign(kill, { tm: 1 }), v, true);
        if (v.id === mh.sid) mhEnd('Der Speedrunner wurde vom Admin getötet. Niemand gewinnt.'); else { mhSpectate(v); mhCheck() }
      } else {
        v.d++; entry(v.name).deaths++; saveBoard(); releaseItems(v, null);
        sendRoom(kill, v, true); broadcast({ t: 'lb', lb: lbData() });
      }
      return sys(p, v.name + ' wurde getötet.');
    }
    case '/end':
      if (!p.admin) break;
      if (!mh) return sys(p, 'Es läuft kein Manhunt.');
      setBreak(false);
      return mhEnd('Spiel abgebrochen. Niemand gewinnt.');
    case '/duel': return duelInvite(p, arg, 0, now);
    case '/duelaccept': {
      const inv = invites.get(p.id);
      if (p.duel) return sys(p, 'Du bist schon im Duell.');
      if (!inv || now - inv.at > INVITE_MS) { invites.delete(p.id); return sys(p, 'Du hast keine offene Duell-Anfrage.') }
      invites.delete(p.id);
      const c = players.get(inv.from);
      if (!c || !c.ready || c.duel || c.tm || p.tm) return sys(p, 'Der Herausforderer ist nicht mehr verfügbar.');
      tq.delete(c.id); tq.delete(p.id); tqUpdate();
      return startDuel(c, p);
    }
    case '/duelno': {
      const inv = invites.get(p.id); if (!inv) return sys(p, 'Du hast keine offene Duell-Anfrage.');
      invites.delete(p.id); const c = players.get(inv.from);
      if (c) sys(c, p.name + ' hat dein Duell abgelehnt.');
      return sys(p, 'Anfrage abgelehnt.');
    }
    case '/leave':
      if (p.tm) return matchLeave(p, 'leave');
      if (!p.duel) return sys(p, 'Du bist in keinem Duell.');
      return endDuel(p.duel, p, 'leave');
    // ---- Admin-Befehle (für andere unsichtbar, Nicht-Admins sehen nur „Unbekannter Befehl“) ----
    case '/admin':
      if (ADMIN_PW && arg !== ADMIN_PW) break;
      p.admin = !p.admin; if (!p.admin) { p.imun = false; p.fly = false; p.conn.send({ t: 'fly', on: false }) }
      if (brk && ![...players.values()].some(q => q.admin)) setBreak(false);
      return p.conn.send({ t: 'adm', x: p.admin ? 'Admin aktiv' : 'Admin aus' });
    case '/ban': {
      if (!p.admin) break;
      const v = findPlayer(arg, null);
      if (!v) return sys(p, 'Spieler „' + arg.slice(0, 16) + '“ ist nicht online.');
      if (v === p) return sys(p, 'Du kannst dich nicht selbst bannen.');
      if (v.admin) return sys(p, 'Admins kann man nicht bannen.');
      bans.set('n:' + v.name.toLowerCase(), now + BAN_MS); if (v.cid) bans.set('c:' + v.cid, now + BAN_MS);
      v.conn.send({ t: 'banned', s: BAN_MS / 1000 }); setTimeout(() => v.conn.kill(), 300);
      console.log(p.name + ' hat ' + v.name + ' für 2 Minuten gebannt');
      return sys(p, v.name + ' ist für 2 Minuten gebannt.');
    }
    case '/drop': { // Admin: sofort einen Drop starten, z. B. /drop 10 für 10 Sekunden Countdown (zum Testen)
      if (!p.admin) break;
      const sec = +arg;
      if (spawnDrop(sec >= 3 && sec <= 300 ? sec : 0)) return sys(p, 'Drop gestartet.');
      return sys(p, 'Kein Drop möglich: alle Gegenstände sind schon vergeben.');
    }
    case '/imun':
      if (!p.admin) break;
      if (p.duel) return sys(p, 'Im Duell nicht möglich.');
      p.imun = !p.imun; return p.conn.send({ t: 'adm', x: p.imun ? 'Unverwundbar: an' : 'Unverwundbar: aus' });
    case '/fly':
      if (!p.admin) break;
      if (p.duel) return sys(p, 'Im Duell nicht möglich.');
      p.fly = !p.fly; return p.conn.send({ t: 'fly', on: p.fly, x: p.fly ? 'Fliegen: an (Leertaste hoch, Shift runter)' : 'Fliegen: aus' });
  }
  switch (0) {
    default:
      return sys(p, 'Unbekannter Befehl. Es gibt: /duel Name, /duelaccept, /duelno, /leave');
  }
}

function join(conn) {
  const p = { id: nextId++, conn, ready: false, name: 'Jäger', look: {}, hp: MAX_HP, dead: false, spawnAt: Date.now(), k: 0, d: 0, last: {}, state: null, duel: null, tm: null, items: new Set() };
  players.set(p.id, p);
  return p;
}
// Lobby schwebt hoch über der Karte: wer dort oben ist, kann nicht getroffen werden und nichts treffen
const inLobby = q => !q.duel && !q.tm && !!(q.state && Array.isArray(q.state.p) && q.state.p[1] > 250 && q.state.p[1] < 400);
function handle(p, m) {
  if (!m || typeof m.t !== 'string') return;
  const now = Date.now();
  if (brk && !['hello', 'chat', 'lb'].includes(m.t)) return; // Pause: nur Chat und Befehle
  if (mh && ['duelreq', 'duelans', 'dq', 'tq', 'respawn'].includes(m.t)) return;
  switch (m.t) {
    case 'wco': // Kiste im Manhunt geöffnet: für alle offen
      if (!mh || !mh.live || p.dead || !/^x?\d{1,3}$/.test(m.k)) return;
      opened.add(m.k); broadcast({ t: 'wco', k: m.k }, p); break;
    case 'idrop': {
      if (!p.ready || p.dead || p.duel || p.tm || inLobby(p) || piles.size >= 150) return;
      if (!((m.k in DMG) || (m.k in MEAT)) || !Array.isArray(m.p) || !m.p.every(Number.isFinite)) return;
      const q = { id: nextPile++, k: m.k, p: m.p.slice(0, 3) };
      piles.set(q.id, q); sendRoom({ t: 'pile', pile: q }, p, true); break;
    }
    case 'itake': {
      const q = piles.get(m.id);
      if (!q || !p.ready || p.dead || p.duel || p.tm) return;
      piles.delete(q.id); sendRoom({ t: 'unpile', id: q.id }, p, true); p.conn.send({ t: 'give', k: q.k }); break;
    }
    case 'hello': {
      p.name = cleanName(m.name); p.cid = String(m.cid || '').replace(/[^\w-]/g, '').slice(0, 40);
      { const left = banLeft(p); if (left > 0) { p.conn.send({ t: 'banned', s: Math.ceil(left / 1000) }); setTimeout(() => p.conn.kill(), 300); return } }
      p.look = cleanLook(m.look); p.ready = true; p.hp = MAX_HP; p.dead = false; p.spawnAt = now;
      const e = entry(p.name); e.name = p.name;
      p.conn.send({ t: 'welcome', id: p.id, maxHp: MAX_HP, time: gameMin(), players: worldList(p), lb: lbData(), drop: dropInfo(), items: [], brk: !!brk, piles: [...piles.values()] });
      if (mh) { p.conn.send({ t: 'mhstart', sid: mh.sid, name: mh.name, role: 'spec', late: 1 }); for (const k of opened) p.conn.send({ t: 'wco', k }); }
      sendRoom({ t: 'join', id: p.id, name: p.name, look: p.look }, p);
      if (mh) mhSpectate(p);
      broadcast({ t: 'lb', lb: lbData() });
      console.log(p.name + ' ist da (' + [...players.values()].filter(q => q.ready).length + ' online)');
      break;
    }
    case 's': // Position + Pose, wird an alle anderen weitergegeben
      if (!p.ready || p.dead) return;
      p.state = { p: m.p, q: m.q, w: m.w, l: m.l, k: m.k ? 1 : 0, sc: m.sc ? 1 : 0 };
      sendRoom(Object.assign({ t: 's', id: p.id }, p.state), p);
      break;
    case 'rename': { // Namen in der Umkleide ändern
      if (!p.ready) return;
      const n = cleanName(m.name);
      if (n === p.name || now - (p.last.rename || 0) < 2000) return;
      p.last.rename = now; p.name = n; entry(n).name = n;
      sendRoom({ t: 'rename', id: p.id, name: n }, p);
      broadcast({ t: 'lb', lb: lbData() });
      break;
    }
    case 'look':
      if (!p.ready) return; p.look = cleanLook(m.look); sendRoom({ t: 'look', id: p.id, look: p.look }, p); break;
    case 'shot':
      if (!p.ready || p.dead || !Array.isArray(m.e)) return;
      sendRoom({ t: 'shot', id: p.id, e: m.e.slice(0, 3).map(Number) }, p); break;
    case 'hit': {
      const v = players.get(m.id), w = m.w;
      if (!p.ready || p.dead || !v || !v.ready || v.dead || v === p || !(w in DMG)) return;
      if (roomOf(p) !== roomOf(v)) return;                 // Welt und Duell sind getrennt
      if (inLobby(p) || inLobby(v)) return;                // in der Lobby ist Waffenstillstand
      if (p.tm && (!p.tm.m.live || v.tm.side === p.tm.side)) return; // Team-Match: erst nach dem Countdown, kein Friendly Fire
      if (p.duel && (!p.duel.live || (w !== 'rifle' && w !== 'ar'))) return; // im Duell: erst nach dem Countdown, nur Sturm- und Jagdgewehr
      if (v.imun) return;
      if (mh && (!mh.live || p.mhRole === v.mhRole)) return; // Hunter verletzen sich nicht gegenseitig
      if (now - v.spawnAt < SPAWN_SHIELD) return;
      const gap = MIN_GAP[w] * 1000 * .8;
      if (p.last[w] && now - p.last[w] < gap) return; p.last[w] = now;
      const n = Math.max(1, Math.min(PELLETS[w] || 1, m.c | 0 || 1));
      let dmg = Math.round(DMG[w] * n * (m.h ? HEAD_BONUS : 1));
      if (v.items.has('vest') && !v.duel && !v.tm) dmg = Math.max(1, Math.round(dmg / 2)); // Kampfschutzweste: halber Schaden
      v.hp = Math.max(0, v.hp - dmg);
      v.combatUntil = v.hp > 0 ? now + COMBAT_MS : 0;
      sendRoom({ t: 'hp', id: v.id, hp: v.hp, by: p.id, dmg }, v, true);
      if (v.hp <= 0) {
        v.dead = true;
        if (p.duel) { // Duell-Kills zählen nicht fürs Leaderboard
          p.duel.score[p.id] = (p.duel.score[p.id] | 0) + 1;
          sendRoom({ t: 'kill', k: p.id, kn: p.name, v: v.id, vn: v.name, w, duel: 1, sc: p.duel.score }, p, true);
          if (p.duel.score[p.id] >= DUEL_WIN && !p.duel.over) duelOver(p.duel, p);
        } else if (p.tm) { // Team-Kills zählen nicht fürs Leaderboard
          sendRoom({ t: 'kill', k: p.id, kn: p.name, v: v.id, vn: v.name, w, tm: 1 }, p, true);
          tmCheck(p.tm.m);
        } else if (mh) {
          sendRoom({ t: 'kill', k: p.id, kn: p.name, v: v.id, vn: v.name, w, tm: 1 }, p, true);
          if (v.id === mh.sid) mhEnd('Die Hunter gewinnen!'); else { mhSpectate(v); mhCheck() }
        } else {
          p.k++; v.d++;
          entry(p.name).kills++; entry(v.name).deaths++; saveBoard();
          releaseItems(v, p);
          sendRoom({ t: 'kill', k: p.id, kn: p.name, v: v.id, vn: v.name, w }, p, true);
          broadcast({ t: 'lb', lb: lbData() });
        }
      }
      break;
    }
    case 'eat': { // Fleisch essen heilt
      const add = MEAT[m.a];
      if (!p.ready || p.dead || !add || p.hp >= MAX_HP) return;
      if (p.lastEat && now - p.lastEat < 700) return; p.lastEat = now;
      p.hp = Math.min(MAX_HP, p.hp + add);
      sendRoom({ t: 'hp', id: p.id, hp: p.hp, heal: add }, p, true);
      break;
    }
    case 'respawn':
      if (!p.ready || !p.dead || p.tm) return;
      p.dead = false; p.hp = MAX_HP; p.spawnAt = now;
      sendRoom({ t: 'spawn', id: p.id, hp: p.hp }, p, true); break;
    case 'chat': { // Chatnachricht an alle (auch an den Absender, damit er sie oben rechts sieht)
      if (!p.ready) return;
      if (p.lastChat && now - p.lastChat < 700) return; p.lastChat = now;
      const x = String(m.x || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!x) return;
      if (x[0] === '/') return command(p, x, now);
      broadcast({ t: 'chat', id: p.id, n: p.name, x });
      break;
    }
    case 'dropopen': {
      if (!p.ready || p.dead || p.duel || p.tm || inLobby(p)) return;
      if (!drop || drop.taken || m.id !== drop.id) return;
      if (now < drop.openAt - 700) return p.conn.send({ t: 'dropno', x: 'Die Kiste ist noch verschlossen.' });
      const pool = freeItems(); if (!pool.length) return;
      const item = pool[Math.floor(Math.random() * pool.length)];
      drop.taken = true; holder[item] = p.id; p.items.add(item);
      console.log(p.name + ' öffnet Drop #' + drop.id + ' und bekommt ' + item);
      p.conn.send({ t: 'items', items: [...p.items], got: item });
      removeDrop('taken', p, item);
      break;
    }
    case 'duelreq': // Duell-Menü: Name + Karte
      if (!p.ready) return;
      if (now - (p.last.duelreq || 0) < 1500) return; p.last.duelreq = now;
      duelInvite(p, String(m.name || '').slice(0, 24), +m.map, now); break;
    case 'duelans': // Annehmen / Ablehnen per Knopf
      if (!p.ready) return;
      command(p, m.yes ? '/duelaccept' : '/duelno', now); break;
    case 'dq': // Duell-Warteliste betreten/verlassen
      if (!p.ready) return;
      if (m.on) { if (p.dead || p.duel || p.tm || tq.has(p.id)) return; dq.add(p.id) } else dq.delete(p.id);
      dqUpdate(); break;
    case 'tq': // Warteraum für den Team-Modus betreten/verlassen
      if (!p.ready || p.duel || p.tm) return;
      if (m.on) { if (p.dead) return; dq.delete(p.id); p.tqn = [2, 3, 4, 5].includes(m.size) ? m.size : 4; tq.add(p.id) } else tq.delete(p.id);
      tqUpdate(); break;
    case 'tvote':
      if (!p.tm || p.tm.m.map >= 0 || !(m.map >= 0 && m.map <= 2)) return;
      p.tm.m.votes[p.id] = m.map | 0;
      { const c = [0, 0, 0]; for (const k in p.tm.m.votes) c[p.tm.m.votes[k]]++; tmSend(p.tm.m, { t: 'tvotes', v: c }) }
      break;
    case 'tleave':
      if (p.tm) matchLeave(p, 'leave');
      break;
    case 'tco': // Kiste im Team-Match geöffnet: für alle anderen verschwindet sie
      if (!p.tm || !p.tm.m.live || !Number.isInteger(m.i)) return;
      tmSend(p.tm.m, { t: 'tco', i: m.i, by: p.id }, p); break;
    case 'lb':
      p.conn.send({ t: 'lb', lb: lbData() }); break;
  }
}
function leave(p) {
  if (!players.has(p.id)) return;
  p.leaving = true;
  if (p.duel) endDuel(p.duel, p, 'dc');
  if (p.tm) matchLeave(p, 'dc');
  releaseItems(p, null);
  invites.delete(p.id);
  tq.delete(p.id); dq.delete(p.id);
  players.delete(p.id);
  if (brk && ![...players.values()].some(q => q.admin)) setBreak(false); // sonst bliebe das Spiel für immer stehen
  tqUpdate(); dqUpdate();
  if (mh) { if (p.id === mh.sid) mhEnd('Der Speedrunner ist weg. Niemand gewinnt.'); else mhCheck() }
  if (p.ready) { sendRoom({ t: 'leave', id: p.id }, p); broadcast({ t: 'lb', lb: lbData() }); console.log(p.name + ' ist gegangen') }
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
