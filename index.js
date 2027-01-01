'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const express = require('express');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  downloadMediaMessage,
} = require('@whiskeysockets/baileys');

// ================= ENV =================
const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const INVITE_CODE = process.env.INVITE_CODE || '';
const OWNER_NUMBER = digits(process.env.OWNER_NUMBER || '');
const CONTACT_NUMBER = process.env.CONTACT_NUMBER || OWNER_NUMBER;
const PAIR_URL = process.env.PAIR_URL || '';
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || './auth');
const MAX_USERS = Number(process.env.MAX_USERS || 3);
const AUTO_STATUS_REACT = String(process.env.AUTO_STATUS_REACT || 'true').toLowerCase() !== 'false';
const STATUS_REACT_EMOJIS = (process.env.STATUS_REACT_EMOJIS || '❤️,🔥,😍,👍,😂')
  .split(',').map((s) => s.trim()).filter(Boolean);
const YTDLP_PATH = process.env.YTDLP_PATH || 'yt-dlp';

// ================= CONSTANTS =================
const MAX_SECONDS = 600;
const MAX_MB = 60;
const MAX_DOWNLOADS = 2;
const CACHE_LIMIT = 500;
const LOG_LIMIT = 50;
const REVOKE = 0;
const TICKET_TTL = 3 * 60 * 1000;
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

const DEFAULT_SETTINGS = {
  seen: true,
  statusSeen: true,
  statusReact: AUTO_STATUS_REACT,
  statusEmoji: '',
  antiDelete: 'off',
};

const DELETE_LABEL = {
  off: 'OFF ⛔',
  owner: 'Owner ට යවනවා ✅',
  chat: 'ඒ chat එකටම යවනවා ✅',
};

const MEDIA_LABEL = {
  image: '📷 Image',
  video: '🎥 Video',
  audio: '🎵 Audio',
  voice: '🎤 Voice',
  sticker: '🏷️ Sticker',
  document: '📄 Document',
};

const ABOUT_TEXT = `🤖 BLACKED V7
👑 Owner: THRAUSHA MALSHAN
📦 WhatsApp Bot (Baileys)
📥 Download, Status tools & more`;

const MENU_TEXT = `🤖 *BLACKED V7*
━━━━━━━━━━━━━━
📌 *Commands*
.ping  — Bot live ද බලන්න
.time  — දැනට වෙලාව
.pair  — Pair link
.dl    — 📥 Tool (Play, YouTube, Facebook, Dp, Status)
.about — Bot info
.stop  — ඔයාගේ session remove කරන්න
━━━━━━━━━━━━━━
👑 Owner: THRAUSHA MALSHAN`;

const TOOL_TEXT = `📥 *Tool Commands*

🎵 .play <නම>      — YouTube audio (search)
🎬 .yt <link>       — YouTube video
🎧 .ytdl <link>     — YouTube audio (link)
📘 .fb <link>       — Facebook video
🖼️ .dp              — Profile picture
❤️ .statusreact     — Status react on/off / emoji
👀 .statusview      — Status view on/off
🔒 .privacy         — Privacy settings`;

if (!OWNER_NUMBER) { console.error('❌ OWNER_NUMBER set කරන්න'); process.exit(1); }
if (ADMIN_PASSWORD.length < 8) { console.error('❌ ADMIN_PASSWORD අවම characters 8ක් වෙන්න ඕන'); process.exit(1); }
if (INVITE_CODE.length < 6) { console.error('❌ INVITE_CODE අවම characters 6ක් වෙන්න ඕන'); process.exit(1); }

fs.mkdirSync(AUTH_DIR, { recursive: true });
const AUDIT_FILE = path.join(AUTH_DIR, 'audit.log');

// ================= HELPERS =================
function digits(v) { return String(v || '').replace(/\D/g, ''); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function onOff(v) { return v ? 'ON ✅' : 'OFF ⛔'; }
function parseOnOff(v) {
  const x = String(v || '').toLowerCase();
  if (x === 'on') return true;
  if (x === 'off') return false;
  return null;
}
function safeEqual(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function audit(action, number, detail = '') {
  const line = `${new Date().toISOString()} | ${action} | +${number} | ${detail}\n`;
  fs.appendFile(AUDIT_FILE, line, () => {});
}

function unwrap(m = {}) {
  return m.ephemeralMessage?.message
    || m.viewOnceMessage?.message
    || m.viewOnceMessageV2?.message
    || m.documentWithCaptionMessage?.message
    || m;
}

function extractText(msg) {
  const m = unwrap(msg.message);
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

function mediaKind(m) {
  if (m.imageMessage) return 'image';
  if (m.videoMessage) return 'video';
  if (m.audioMessage) return m.audioMessage.ptt ? 'voice' : 'audio';
  if (m.stickerMessage) return 'sticker';
  if (m.documentMessage) return 'document';
  return null;
}

// Log එකට දාන text. Text නැති media වලට label එකක් දෙනවා.
// Log කරන්න ඕන නැති system messages වලට null.
function messageLabel(msg) {
  const m = unwrap(msg.message);
  if (m.protocolMessage || m.reactionMessage || m.senderKeyDistributionMessage) return null;

  const text = extractText(msg);
  if (text) return text;

  const kind = mediaKind(m);
  if (kind) return `[${MEDIA_LABEL[kind]}]`;

  return null;
}

function buildMedia(kind, m, buffer) {
  switch (kind) {
    case 'image': return { image: buffer, caption: m.imageMessage.caption || '' };
    case 'video': return { video: buffer, caption: m.videoMessage.caption || '' };
    case 'audio':
    case 'voice':
      return { audio: buffer, mimetype: m.audioMessage.mimetype || 'audio/mp4', ptt: !!m.audioMessage.ptt };
    case 'sticker': return { sticker: buffer };
    default: return {
      document: buffer,
      mimetype: m.documentMessage.mimetype || 'application/octet-stream',
      fileName: m.documentMessage.fileName || 'file',
    };
  }
}

function parseEmojiList(input) {
  const raw = Array.isArray(input) ? input.join(' ') : String(input || '');
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(raw)]
    .map((x) => x.segment);
  return graphemes.filter((g) => g.trim() && EMOJI.test(g));
}

function pickStatusEmoji(s) {
  const list = parseEmojiList(s.statusEmoji);
  const pool = list.length ? list : (STATUS_REACT_EMOJIS.length ? STATUS_REACT_EMOJIS : ['❤️']);
  return pool[Math.floor(Math.random() * pool.length)];
}

// ================= MESSAGE LOG =================
const messageLogs = new Map(); // number -> array (oldest first)

function logMessage(number, entry) {
  if (!entry.text) return;
  let list = messageLogs.get(number);
  if (!list) {
    list = [];
    messageLogs.set(number, list);
  }
  list.push(entry);
  if (list.length > LOG_LIMIT) list.splice(0, list.length - LOG_LIMIT);
}

function getMessageLog(number) {
  return (messageLogs.get(number) || []).slice().reverse();
}

// ================= SETTINGS =================
function settingsPath(number) {
  return path.join(AUTH_DIR, number, 'settings.json');
}

function loadSettings(number) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(settingsPath(number), 'utf8')); } catch {}

  const s = { ...DEFAULT_SETTINGS, ...raw };

  // පරණ 'seen' key එක status view වුණා. statusSeen නැත්නම් ඒකෙන් migrate කරනවා
  if (raw.statusSeen === undefined && typeof raw.seen === 'boolean') {
    s.statusSeen = raw.seen;
  }
  if (Array.isArray(s.statusEmoji)) s.statusEmoji = s.statusEmoji.join(' ');
  if (typeof s.statusEmoji !== 'string') s.statusEmoji = '';
  if (!['off', 'owner', 'chat'].includes(s.antiDelete)) s.antiDelete = 'off';
  return s;
}

function saveSettings(number, s) {
  fs.mkdirSync(path.dirname(settingsPath(number)), { recursive: true });
  fs.writeFileSync(settingsPath(number), JSON.stringify(s, null, 2));
}

function cfg(s) {
  return {
    seen: s.seen,
    statusSeen: s.statusSeen,
    statusReact: s.statusReact,
    statusEmoji: s.statusEmoji,
    antiDelete: s.antiDelete,
  };
}

function describe(s) {
  return [
    `👁️ Auto seen: ${onOff(s.seen)}`,
    `👀 Status view: ${onOff(s.statusSeen)}`,
    `❤️ Status react: ${onOff(s.statusReact)}${s.statusEmoji ? ` (${s.statusEmoji})` : ' (random)'}`,
    `🗑️ Anti-delete: ${DELETE_LABEL[s.antiDelete] || DELETE_LABEL.off}`,
  ].join('\n');
}

// ================= SESSIONS & TICKETS =================
const sessions = new Map(); // number -> session
const pending = new Map();  // ticket -> { number, status, code, message, expires }

function updateTicket(ticket, patch) {
  if (!ticket) return;
  const t = pending.get(ticket);
  if (t) Object.assign(t, patch);
}

function countUsers() {
  return [...sessions.values()].filter((s) => s.number !== OWNER_NUMBER).length;
}

function listUsers() {
  return [...sessions.values()].map((s) => ({
    number: s.number,
    connected: s.connected,
    name: s.name,
    photo: s.photo,
    settings: cfg(s.settings),
  }));
}

function dropSession(number) {
  const s = sessions.get(number);
  if (!s) return;
  s.stopped = true;
  try { s.sock.end(undefined); } catch {}
  sessions.delete(number);
}

async function removeUser(number) {
  const s = sessions.get(number);
  if (s && s.connected) {
    await s.sock.logout().catch(() => {});
  }
  dropSession(number);
  messageLogs.delete(number);
  fs.rmSync(path.join(AUTH_DIR, number), { recursive: true, force: true });
}

async function notifyUser(number, text) {
  const s = sessions.get(number);
  if (!s || !s.connected) return;
  await s.sock.sendMessage(`${number}@s.whatsapp.net`, { text });
}

async function startSession(number, ticket) {
  const dir = path.join(AUTH_DIR, number);
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const latest = await fetchLatestBaileysVersion().catch(() => null);

  const sock = makeWASocket({
    ...(latest?.version ? { version: latest.version } : {}),
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    getMessage: async () => undefined,
  });

  if (sessions.has(number)) dropSession(number);

  const session = {
    number,
    sock,
    connected: false,
    stopped: false,
    name: '',
    photo: '',
    settings: loadSettings(number),
    reacted: new Set(),
    reactQueue: Promise.resolve(),
    cache: new Map(),
  };
  sessions.set(number, session);

  sock.ev.on('creds.update', saveCreds);

  if (!state.creds.registered && ticket) {
    setTimeout(async () => {
      if (session.stopped) return;
      try {
        const code = await sock.requestPairingCode(number);
        updateTicket(ticket, { status: 'code', code, message: '' });
      } catch (e) {
        updateTicket(ticket, { status: 'error', message: 'Pairing code හදන්න බැරි වුණා, නැවත try කරන්න' });
      }
    }, 3000);
  }

  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (sessions.get(number) !== session || session.stopped) return;

    if (connection === 'open') {
      session.connected = true;
      session.name = sock.user?.name || '';
      session.photo = await sock.profilePictureUrl(`${number}@s.whatsapp.net`, 'image').catch(() => '');
      updateTicket(ticket, { status: 'connected', message: 'Connected' });
      console.log(`✅ +${number} connected`);
      return;
    }

    if (connection === 'close') {
      session.connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;

      if (code === DisconnectReason.loggedOut) {
        updateTicket(ticket, { status: 'error', message: 'WhatsApp session logout වුණා' });
        dropSession(number);
        fs.rmSync(dir, { recursive: true, force: true });
        console.log(`⛔ +${number} logged out`);
        return;
      }

      setTimeout(() => {
        if (sessions.get(number) === session && !session.stopped) {
          startSession(number, ticket).catch((e) => console.error(`Reconnect fail +${number}:`, e.message));
        }
      }, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        await handleMessage(session, msg);
      } catch (e) {
        console.error(`[+${number}] message error:`, e.message);
      }
    }
  });
}

function restoreSessions() {
  if (!fs.existsSync(AUTH_DIR)) return;
  for (const name of fs.readdirSync(AUTH_DIR)) {
    if (!/^\d+$/.test(name)) continue;
    if (!fs.existsSync(path.join(AUTH_DIR, name, 'creds.json'))) continue;
    startSession(name).catch((e) => console.error(`Restore fail +${name}:`, e.message));
  }
}

// ================= MESSAGE HANDLING =================
function rememberMsg(session, msg) {
  const id = msg.key.id;
  if (!id) return;
  session.cache.set(id, msg);
  if (session.cache.size > CACHE_LIMIT) {
    session.cache.delete(session.cache.keys().next().value);
  }
}

function autoReactStatus(session, msg) {
  const id = msg.key.id;
  if (!id || session.reacted.has(id)) return;

  session.reacted.add(id);
  if (session.reacted.size > CACHE_LIMIT) {
    session.reacted.delete(session.reacted.values().next().value);
  }

  const emoji = pickStatusEmoji(session.settings);
  const participant = msg.key.participant;

  session.reactQueue = session.reactQueue
    .then(() => sleep(1500))
    .then(() => {
      if (session.stopped) return;
      return session.sock.sendMessage(
        'status@broadcast',
        { react: { text: emoji, key: msg.key } },
        { statusJidList: participant ? [participant] : [] },
      );
    })
    .catch(() => {});
}

async function handleRevoke(session, msg) {
  const { sock, settings, cache, number } = session;
  if (settings.antiDelete === 'off' || msg.key.fromMe) return;

  const targetId = msg.message.protocolMessage?.key?.id;
  const original = targetId ? cache.get(targetId) : null;
  if (!original) return;

  const chat = original.key.remoteJid;
  const target = settings.antiDelete === 'owner' ? `${OWNER_NUMBER}@s.whatsapp.net` : chat;
  const who = original.pushName || (original.key.participant || chat).split('@')[0];
  const m = unwrap(original.message);
  const text = extractText(original);
  const header = `🗑️ Delete වූ message එක\n👤 ${who}\n💬 ${chat.split('@')[0]}\n📱 +${number}`;

  const kind = mediaKind(m);
  if (!kind) {
    if (!text) return;
    return sock.sendMessage(target, { text: `${header}\n\n${text}` }).catch(() => {});
  }

  await sock.sendMessage(target, { text: `${header}\n\n${text || '[media]'}` }).catch(() => {});

  const buffer = await downloadMediaMessage(
    original, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage },
  ).catch(() => null);

  if (!buffer) {
    return sock.sendMessage(target, { text: '⚠️ Media download වුණේ නැහැ' }).catch(() => {});
  }
  return sock.sendMessage(target, buildMedia(kind, m, buffer)).catch(() => {});
}

async function handleMessage(session, msg) {
  if (!msg.message || !msg.key) return;
  const jid = msg.key.remoteJid;
  if (!jid) return;
  const { sock, settings, number } = session;

  // Status
  if (jid === 'status@broadcast') {
    if (msg.key.fromMe) return;
    if (settings.statusSeen) sock.readMessages([msg.key]).catch(() => {});
    if (settings.statusReact) autoReactStatus(session, msg);
    return;
  }

  // Delete detect
  if (msg.message.protocolMessage?.type === REVOKE) {
    return handleRevoke(session, msg);
  }

  rememberMsg(session, msg);

  // User ට ආපු messages (text + media)
  if (!msg.key.fromMe) {
    const label = messageLabel(msg);
    if (label) {
      const ts = Number(msg.messageTimestamp);
      logMessage(number, {
        time: ts ? ts * 1000 : Date.now(),
        from: msg.pushName || jid.split('@')[0],
        chat: jid,
        text: label,
      });
      console.log(`📩 +${number} log: ${msg.pushName || jid.split('@')[0]} → ${label.slice(0, 40)}`);
    }
    if (settings.seen) sock.readMessages([msg.key]).catch(() => {});
    return;
  }

  // User ගේ own messages: commands
  const text = extractText(msg);
  if (text.startsWith('.')) await runCommand(session, msg, text);
}

// ================= COMMANDS =================
let activeDownloads = 0;

function persist(session) {
  saveSettings(session.number, session.settings);
}

async function sendMenu(session, msg) {
  const { sock } = session;
  const jid = msg.key.remoteJid;
  const stickerFile = path.join(__dirname, 'assets', 'menu.webp');
  const imageFile = path.join(__dirname, 'assets', 'menu.jpg');

  try {
    if (fs.existsSync(stickerFile)) {
      await sock.sendMessage(jid, { sticker: fs.readFileSync(stickerFile) });
    }
    if (fs.existsSync(imageFile)) {
      await sock.sendMessage(jid, { image: fs.readFileSync(imageFile), caption: MENU_TEXT }, { quoted: msg });
    } else {
      await sock.sendMessage(jid, { text: MENU_TEXT }, { quoted: msg });
    }
    await sock.sendMessage(jid, {
      text: 'Commands එකක් තෝරන්න 👇',
      title: 'BLACKED V7',
      footer: 'Owner: THRAUSHA MALSHAN',
      buttonText: 'Menu',
      sections: [{
        title: 'Commands',
        rows: [
          { title: '.ping', rowId: '.ping', description: 'Bot live ද බලන්න' },
          { title: '.time', rowId: '.time', description: 'දැනට වෙලාව' },
          { title: '.pair', rowId: '.pair', description: 'Pair link' },
          { title: '.dl', rowId: '.dl', description: '📥 Tool: Play, YouTube, Facebook, Dp, Status' },
          { title: '.about', rowId: '.about', description: 'Bot info' },
          { title: '.stop', rowId: '.stop', description: 'Session remove' },
        ],
      }],
    }, { quoted: msg });
  } catch (e) {
    console.error('menu error:', e.message);
  }
}

function ytdlp(args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(YTDLP_PATH, args, { timeout, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const last = String(stderr || err.message).trim().split('\n').pop();
        return reject(new Error(last || 'yt-dlp error'));
      }
      resolve(String(stdout));
    });
  });
}

async function getDuration(target) {
  const out = await ytdlp(['--no-playlist', '--print', 'duration', target], 60 * 1000);
  return Number(out.trim().split('\n')[0]) || 0;
}

async function downloadFile(target, isAudio, base) {
  const args = ['--no-playlist', '--max-filesize', `${MAX_MB}M`, '-o', `${base}.%(ext)s`];
  if (isAudio) {
    args.push('-x', '--audio-format', 'mp3');
  } else {
    args.push('-f', 'bv*[ext=mp4][height<=720]+ba[ext=m4a]/b[ext=mp4]/b', '--merge-output-format', 'mp4');
  }
  args.push(target);
  await ytdlp(args, 10 * 60 * 1000);

  const dir = path.dirname(base);
  const name = path.basename(base);
  const found = fs.readdirSync(dir).find((f) => f.startsWith(name + '.'));
  return found ? path.join(dir, found) : null;
}

async function handleDownload(session, msg, cmd, query) {
  const { sock } = session;
  const jid = msg.key.remoteJid;
  const say = (t) => sock.sendMessage(jid, { text: t }, { quoted: msg }).catch(() => {});

  const isPlay = cmd === 'play';
  const isAudio = cmd === 'play' || cmd === 'ytdl';

  if (!query) return say(`❌ Usage: .${cmd} ${isPlay ? '<නම>' : '<link>'}`);
  if (!isPlay && !/^https?:\/\/\S+$/i.test(query)) return say('❌ Valid link එකක් දෙන්න');
  if (activeDownloads >= MAX_DOWNLOADS) return say('⏳ දැනට downloads වැඩියි. ටික වෙලාවකින් try කරන්න');

  activeDownloads++;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));

  try {
    const target = isPlay ? `ytsearch1:${query}` : query;
    await say('⏳ Download කරනවා, ටික වෙලාවක් යයි...');

    const duration = await getDuration(target);
    if (duration > MAX_SECONDS) {
      return say(`❌ වීඩියෝ එක දිගයි (max ${MAX_SECONDS / 60} min)`);
    }

    const file = await downloadFile(target, isAudio, path.join(dir, 'media'));
    if (!file) return say('❌ File එක හැදුණේ නැහැ');

    if (fs.statSync(file).size > MAX_MB * 1024 * 1024) {
      return say(`❌ File එක ${MAX_MB}MB ට වඩා විශාලයි`);
    }

    const buf = fs.readFileSync(file);
    const content = isAudio
      ? { audio: buf, mimetype: 'audio/mpeg' }
      : { video: buf, mimetype: 'video/mp4' };
    await sock.sendMessage(jid, content, { quoted: msg });
  } catch (e) {
    await say(`❌ Download fail වුණා\n${String(e.message).slice(0, 200)}`);
  } finally {
    activeDownloads--;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runCommand(session, msg, text) {
  const jid = msg.key.remoteJid;
  const say = (t) => session.sock.sendMessage(jid, { text: t }, { quoted: msg }).catch(() => {});

  const body = text.slice(1).trim();
  const space = body.indexOf(' ');
  const cmd = (space === -1 ? body : body.slice(0, space)).toLowerCase();
  const args = space === -1 ? '' : body.slice(space + 1).trim();
  const s = session.settings;

  switch (cmd) {
    case 'ping':
      return say('🏓 Pong! Bot live ✅');

    case 'time':
      return say(`🕒 දැන් වෙලාව: ${new Date().toLocaleString('en-GB', { timeZone: 'Asia/Colombo' })}`);

    case 'about':
      return say(ABOUT_TEXT);

    case 'pair':
      return say(PAIR_URL ? `🔗 Pair link:\n${PAIR_URL}` : '❌ PAIR_URL set කරලා නැහැ');

    case 'menu':
      return sendMenu(session, msg);

    case 'dl':
      return say(TOOL_TEXT);

    case 'stop':
      await say('🛑 ඔයාගේ session remove කරනවා...');
      return removeUser(session.number);

    case 'users': {
      if (session.number !== OWNER_NUMBER) return say('❌ Owner විතරයි මේක use කරන්න පුළුවන්');
      const lines = [...sessions.values()].map(
        (x, i) => `${i + 1}. +${x.number} ${x.name || ''} ${x.connected ? '✅' : '⛔'}`,
      );
      return say(`👥 Users (${sessions.size})\n\n${lines.join('\n') || 'කවුරුවත් නැහැ'}`);
    }

    case 'dp': {
      const target = msg.message?.extendedTextMessage?.contextInfo?.participant
        || `${session.number}@s.whatsapp.net`;
      const url = await session.sock.profilePictureUrl(target, 'image').catch(() => null);
      if (!url) return say('❌ DP නැහැ හෝ බලන්න බෑ');
      return session.sock.sendMessage(jid, { image: { url }, caption: '🖼️ DP' }, { quoted: msg }).catch(() => {});
    }

    case 'statusview': {
      const v = parseOnOff(args);
      if (v === null) return say('❌ Use: .statusview on | off');
      s.statusSeen = v;
      persist(session);
      return say(`👀 Status view: ${onOff(v)}`);
    }

    case 'statusreact': {
      const a = args.toLowerCase();
      if (a === 'on' || a === 'off') {
        s.statusReact = a === 'on';
        persist(session);
        return say(`❤️ Status react: ${onOff(s.statusReact)}`);
      }
      if (a === 'reset' || a === 'random') {
        s.statusEmoji = '';
        persist(session);
        return say('❤️ Status emoji: random ✅');
      }
      if (!args) {
        return say(
          `❤️ Status react: ${onOff(s.statusReact)}\n` +
          `Emoji: ${s.statusEmoji || 'random'}\n\n` +
          `.statusreact on | off\n.statusreact ❤️ 🔥\n.statusreact reset`,
        );
      }
      const list = parseEmojiList(args);
      if (!list.length) return say('❌ Emoji දෙන්න. උදා: .statusreact ❤️ 🔥');
      if (list.length > 5) return say('❌ Emoji 5ට වඩා දාන්න බෑ');
      s.statusEmoji = list.join(' ');
      persist(session);
      return say(`❤️ Status emoji set: ${s.statusEmoji}`);
    }

    case 'privacy': {
      const a = args.toLowerCase();
      if (a === 'seen off') {
        s.seen = false;
        persist(session);
        return say('👁️ Auto seen: OFF ⛔');
      }
      if (a === 'antidelete off') {
        s.antiDelete = 'off';
        persist(session);
        return say('🗑️ Anti-delete: OFF ⛔');
      }
      if (a) {
        return say('❌ Use: .privacy seen off | .privacy antidelete off');
      }
      return say(
        `🔒 ඔයාගේ Privacy\n\n${describe(s)}\n\n` +
        `OFF කරන්න:\n.privacy seen off\n.privacy antidelete off\n\n` +
        `ON කරන්න owner panel එකෙන් විතරයි.`,
      );
    }

    case 'play':
    case 'yt':
    case 'ytdl':
    case 'fb':
      return handleDownload(session, msg, cmd, args);

    default:
      return; // නොදන්නා command එකක් නම් silent
  }
}

// ================= ADMIN =================
async function admin(p) {
  // ----- Remove -----
  if (p.remove) {
    const number = digits(p.remove);
    if (!sessions.has(number)) return { status: 404, body: { error: 'User නැහැ' } };
    await removeUser(number);
    audit('REMOVE', number);
    return { status: 200, body: { ok: true } };
  }

  // ----- Settings set -----
  if (p.set) {
    const number = digits(p.set);
    const s = sessions.get(number);
    if (!s) return { status: 404, body: { error: 'User නැහැ' } };

    const key = String(p.key || '');
    const value = String(p.value || '').trim();
    const before = describe(s.settings);

    if (['seen', 'statusSeen', 'statusReact'].includes(key)) {
      const b = parseOnOff(value);
      if (b === null) return { status: 400, body: { error: 'Value on/off විය යුතුයි' } };
      s.settings[key] = b;
    } else if (key === 'antiDelete') {
      if (!['off', 'owner', 'chat'].includes(value)) {
        return { status: 400, body: { error: 'Anti-delete value වැරදියි' } };
      }
      s.settings.antiDelete = value;
    } else if (key === 'statusEmoji') {
      const tokens = value.split(/\s+/).filter(Boolean);
      if (tokens.length > 5) return { status: 400, body: { error: 'Emoji 5ට වඩා දාන්න බෑ' } };
      if (!tokens.every((t) => EMOJI.test(t))) return { status: 400, body: { error: 'Emoji විතරයි දාන්න' } };
      s.settings.statusEmoji = tokens.join(' ');
    } else {
      return { status: 400, body: { error: 'Setting එක වැරදියි' } };
    }

    saveSettings(number, s.settings);
    const after = describe(s.settings);
    if (after !== before) {
      notifyUser(number, `🔔 Owner ඔයාගේ settings වෙනස් කළා\n\n${after}`).catch(() => {});
    }
    audit('SET', number, `${key}=${value}`);
    return { status: 200, body: { ok: true } };
  }

  // ----- Message log view -----
  if (p.view) {
    const number = digits(p.view);
    const messages = getMessageLog(number);
    return { status: 200, body: { messages, count: messages.length } };
  }

  // ----- Reply (user ගේ account එකෙන්) -----
  if (p.reply) {
    const number = digits(p.reply);
    const to = String(p.to || '').trim();
    const text = String(p.text || '').trim();

    if (!/@(s\.whatsapp\.net|g\.us)$/.test(to)) {
      return { status: 400, body: { error: 'Chat ID එක වැරදියි' } };
    }
    if (!text) return { status: 400, body: { error: 'Reply හිස් වෙන්න බෑ' } };
    if (text.length > 1000) return { status: 400, body: { error: 'Reply 1000 characters ට වඩා වැඩි' } };

    const s = sessions.get(number);
    if (!s || !s.connected) return { status: 400, body: { error: 'User connected නැහැ' } };

    try {
      await s.sock.sendMessage(to, { text });
    } catch (e) {
      return { status: 500, body: { error: 'Send වුණේ නැහැ: ' + e.message } };
    }

    audit('REPLY', number, `to=${to} len=${text.length}`);
    notifyUser(number, '🔔 Owner ඔයාගේ account එකෙන් reply එකක් යැව්වා.').catch(() => {});
    return { status: 200, body: { ok: true } };
  }

  // ----- Default: users list -----
  return { status: 200, body: { users: listUsers() } };
}

// ================= WEB SERVER =================
function readPage(name) {
  return fs.readFileSync(path.join(__dirname, name), 'utf8');
}

function basicAuthOk(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
  const pass = decoded.slice(decoded.indexOf(':') + 1);
  return safeEqual(pass, ADMIN_PASSWORD);
}

const app = express();
app.use(express.urlencoded({ extended: true, limit: '10kb' }));
app.use(express.json({ limit: '10kb' }));

app.get('/', (req, res) => {
  res.type('html').send(readPage('index.html').replace(/\{\{CONTACT\}\}/g, CONTACT_NUMBER));
});

app.post('/pair', async (req, res) => {
  const number = digits(req.body.number);
  const invite = String(req.body.invite || '').trim();

  if (req.body.consent !== 'yes') return res.status(400).json({ error: 'Consent අවශ්‍යයි' });
  if (!safeEqual(invite, INVITE_CODE)) return res.status(403).json({ error: 'Invite code වැරදියි' });
  if (!/^\d{9,15}$/.test(number)) return res.status(400).json({ error: 'Number වැරදියි (country code එක්ක දෙන්න)' });

  if (sessions.get(number)?.connected) {
    return res.status(409).json({ error: 'මේ number එක දැනටම connected' });
  }

  const isOwner = number === OWNER_NUMBER;
  if (!isOwner && !sessions.has(number) && countUsers() >= MAX_USERS) {
    return res.status(403).json({ error: 'User limit පිරුණා' });
  }

  const ticket = crypto.randomBytes(12).toString('hex');
  pending.set(ticket, {
    number,
    status: 'starting',
    code: '',
    message: '',
    expires: Date.now() + TICKET_TTL,
  });

  startSession(number, ticket).catch((e) => {
    updateTicket(ticket, { status: 'error', message: e.message });
  });

  res.json({ ticket });
});

app.get('/status', (req, res) => {
  const t = pending.get(String(req.query.ticket || ''));
  if (!t) return res.status(404).json({ status: 'missing', message: 'Ticket නැහැ' });
  res.json({ status: t.status, code: t.code, message: t.message });
});

app.get('/admin', (req, res) => {
  if (!basicAuthOk(req)) {
    res.set('WWW-Authenticate', 'Basic realm="Admin"');
    return res.status(401).send('Login required');
  }
  res.type('html').send(readPage('admin.html'));
});

app.post('/admin', async (req, res) => {
  const p = req.body || {};
  if (!safeEqual(String(p.password || ''), ADMIN_PASSWORD)) {
    return res.status(401).json({ error: 'Password වැරදියි' });
  }
  try {
    const result = await admin(p);
    res.status(result.status).json(result.body);
  } catch (e) {
    console.error('admin error:', e.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ================= CLEANUP & START =================
setInterval(() => {
  const now = Date.now();
  for (const [ticket, t] of pending) {
    if (t.status !== 'connected' && t.status !== 'expired' && t.status !== 'error' && t.expires < now) {
      t.status = 'expired';
      t.message = 'Code expire වුණා, නැවත try කරන්න';
      const s = sessions.get(t.number);
      if (s && !s.connected) dropSession(t.number);
    }
    if (now - t.expires > 10 * 60 * 1000) pending.delete(ticket);
  }
}, 30 * 1000).unref();

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e?.message || e));

app.listen(PORT, () => {
  console.log(`🌐 Server running: http://localhost:${PORT}`);
  restoreSessions();
});
