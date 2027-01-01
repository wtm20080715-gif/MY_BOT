Meka full `index.js` eka. Kalin dunna hama wenasakamma ekatu karala thiyenawa:

- Auto seen, Status view, Anti-delete
- Hama statuses walatama react (emoji eka oyata kamathi widihata)
- `.privacy`, `.statusview`, `.statusreact` commands
- Admin panel eke settings, `notifyUser` ekka

Mama eka run karala test karala naha.

```js
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { readdir, readFile, writeFile, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto'
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  getInteractiveResponse,
  downloadMediaMessage,
  getContentType,
  normalizeMessageContent
} from '@whiskeysockets/baileys'
import * as baileys from '@whiskeysockets/baileys'
import pino from 'pino'

const PORT = process.env.PORT || 3000
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ''
const INVITE_CODE = process.env.INVITE_CODE || ''
const PAIR_URL = process.env.PAIR_URL || 'https://2eagf0g9v2xq-production-fsc13ox8.us-central1.suga.run'
const AUTH_DIR = process.env.AUTH_DIR || './auth'
const MAX_USERS = Number(process.env.MAX_USERS) || 3
const AUTO_STATUS_REACT = (process.env.AUTO_STATUS_REACT || 'true') === 'true'
const STATUS_REACT_EMOJIS = (process.env.STATUS_REACT_EMOJIS || '❤️,🔥,😍,👍,😂').split(',').map(e => e.trim()).filter(Boolean)
const toNumber = v => String(v || '').replace(/\D/g, '').replace(/^0(?=\d{9}$)/, '94')
const OWNER = toNumber(process.env.OWNER_NUMBER)
// Help eke pennana number eka (CONTACT_NUMBER nathnam OWNER_NUMBER)
const CONTACT = toNumber(process.env.CONTACT_NUMBER) || OWNER

if (ADMIN_PASSWORD.length < 8 || INVITE_CODE.length < 6 || !OWNER) {
  console.error('ADMIN_PASSWORD (8+), INVITE_CODE (6+), OWNER_NUMBER set karanna.')
  process.exit(1)
}

const sessions = new Map() // number -> session
const LOG_LIMIT = 50

function logMessage(session, from, text) {
  if (!text) return
  session.log ??= []
  session.log.push({ from, text, time: Date.now() })
  if (session.log.length > LOG_LIMIT) session.log.shift()
}

const MAX_SECONDS = 600 // download karana video/gee eke uparima diga (10 min)
const MAX_MB = 60 // uparima file size
const MAX_DOWNLOADS = 2 // ekawara karana downloads gana
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp'
const execFileAsync = promisify(execFile)
let downloads = 0

const dirOf = number => AUTH_DIR + '/' + number

// ---------- Popup menu ----------
// WhatsApp list ekakata rows 10k witharai (dan 6 + 4 = 10)
const menu = {
  list: {
    title: '🤖 BLACKED V7',
    body: 'WELLCOME 👋 Pahala button eka obala command ekak thoranna.',
    footer: 'BLACKED V7',
    buttonText: '📋 Menu eka balanna',
    sections: [
      {
        title: 'Commands',
        rows: [
          { id: '.ping', title: '🏓 Ping', description: 'Bot wada da balanna' },
          { id: '.time', title: '🕒 Time', description: 'Lankawe welawa' },
          { id: '.pair', title: '🔗 Pair', description: 'Pair site link eka' },
          { id: '.dl', title: '📥 Tool', description: 'Play, YouTube, Facebook, Dp, Status react, Status view' },
          { id: '.about', title: 'ℹ️ About', description: 'Bot gana' },
          { id: '.stop', title: '⛔ Stop', description: 'Mage number eken bot eka ain karanna' }
        ]
      },
      {
        title: 'Status',
        rows: [
          { id: '.statusview on', title: '👁️ Status view ON', description: 'Statuses auto view karanna' },
          { id: '.statusview off', title: '🙈 Status view OFF', description: 'Statuses auto view nokaranna' },
          { id: '.statusreact on', title: '🎭 Status react ON', description: 'Hama statuses walatama react karanna' },
          { id: '.statusreact off', title: '🚫 Status react OFF', description: 'Status react nokaranna' }
        ]
      }
    ]
  }
}

// ---------- Downloader (.yt / .fb / .play) ----------
const YT_HOST = /^((www|m|music)\.)?youtube\.com$|^youtu\.be$/
const FB_HOST = /^((www|m|web)\.)?facebook\.com$|^fb\.watch$/

function isLink(value, host) {
  try {
    const url = new URL(value)
    return /^https?:$/.test(url.protocol) && host.test(url.hostname)
  } catch {
    return false
  }
}

function cleanName(s) {
  return String(s || 'audio').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 60) || 'audio'
}

const USAGE = {
  '.yt': '.yt <youtube link>',
  '.ytdl': '.ytdl <youtube link>',
  '.fb': '.fb <facebook video link>',
  '.play': '.play <gee nama ho youtube link>'
}

async function downloadCommand(sock, chat, msg, command, query) {
  if (!query) throw new Error('Mehema danna: ' + USAGE[command])
  let target = query
  if (command === '.play') {
    if (!isLink(query, YT_HOST)) target = 'ytsearch1:' + query
  } else if (!isLink(query, command === '.fb' ? FB_HOST : YT_HOST)) {
    throw new Error('Link eka waradiyi. Mehema danna: ' + USAGE[command])
  }
  if (downloads >= MAX_DOWNLOADS) throw new Error('Dan downloads wadiyi. Tikakin aye try karanna.')
  downloads++
  let dir
  try {
    dir = await mkdtemp(join(tmpdir(), 'dl-'))
    const audio = command === '.play'
    const format = audio
      ? ['-f', 'ba/b', '-x', '--audio-format', 'm4a']
      : ['-f', 'bv*+ba/b', '-S', 'vcodec:h264,res:720,acodec:aac', '--merge-output-format', 'mp4', '--remux-video', 'mp4']
    let stdout
    try {
      ;({ stdout } = await execFileAsync(YTDLP, [
        '--js-runtimes', 'node',
        '--no-playlist',
        '--no-warnings',
        '--match-filters', '!is_live & duration<=?' + MAX_SECONDS,
        '--max-filesize', MAX_MB + 'M',
        ...format,
        '-o', join(dir, 'media.%(ext)s'),
        '--no-simulate',
        '--print', 'after_move:title',
        '--', target
      ], { timeout: 180000 }))
    } catch (err) {
      console.error('yt-dlp error:', err.stderr || err.message)
      if (err.code === 'ENOENT') throw new Error('Server eke yt-dlp install karala naha')
      throw new Error('Download karanna bari una. Video eka public da kiyala balanna.')
    }
    const file = join(dir, audio ? 'media.m4a' : 'media.mp4')
    const info = await stat(file).catch(() => null)
    if (!info) throw new Error('Video eka ganna bari una. Diga/size eka wadi wenna puluwan (minit 10, ' + MAX_MB + 'MB)')
    if (info.size > MAX_MB * 1024 * 1024) throw new Error('File eka loku wadiyi (' + MAX_MB + 'MB)')
    const title = stdout.trim().split('\n').pop() || 'download'
    await sock.sendMessage(chat, audio
      ? { audio: { url: file }, mimetype: 'audio/mp4', fileName: cleanName(title) + '.m4a' }
      : { video: { url: file }, mimetype: 'video/mp4', caption: title }, { quoted: msg })
  } finally {
    downloads--
    if (dir) await rm(dir, { recursive: true, force: true })
  }
}

// ---------- Download Tool ----------
const downloadHelp = [
  '╭───「 📥 *Tool* 」',
  '│',
  '│ 🎵 *Gee ekak*',
  '│ .play <gee nama>',
  '│',
  '│ ▶️ *YouTube video*',
  '│ .yt <url>',
  '│',
  '│ 📘 *Facebook video*',
  '│ .fb <url>',
  '│',
  '│ 🖼️ *Venath kenekuge dp eka*',
  '│ .dp <number> (nathnam message ekakata reply karala .dp)',
  '│',
  '│ 🎭 *Status react (hama statuses walatama)*',
  '│ .statusreact on / off',
  '│ .statusreact <emoji> (ek ho godak: .statusreact ❤️ 🔥 😍)',
  '│ .statusreact reset (random)',
  '│',
  '│ 👁️ *Status view (auto seen)*',
  '│ .statusview on / off',
  '│',
  '│ 🔒 *Privacy*',
  '│ .privacy',
  '╰──────────────'
].join('\n')

const PROMPT = {
  '.play': '🎵 Gee eke nama ho Youtube link eka evanna',
  '.yt': '▶️ Youtube link eka evanna',
  '.ytdl': '▶️ Youtube link eka evanna',
  '.fb': '📘 Facebook video link eka evanna'
}

const PENDING_MS = 2 * 60 * 1000
const pending = new Map() // number|chat|sender -> { command, promptId, expires }

// ---------- Settings + Seen + Anti-delete ----------
const DEFAULT_SETTINGS = {
  seen: true, // chat messages read (blue tick)
  statusSeen: true, // statuses auto view
  statusReact: AUTO_STATUS_REACT, // default ON (env eke AUTO_STATUS_REACT=false nam witharai OFF)
  statusEmoji: '', // '' = random, nathnam "❤️ 🔥" wage (space walin wen karala)
  antiDelete: 'off' // 'off' | 'owner' | 'chat'
}
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u
const DELETE_LABEL = { off: 'OFF', owner: 'Owner ta yawanawa', chat: 'Same chat ekatama' }
const REVOKE = 0 // proto ProtocolMessage.Type.REVOKE (delete karapu message)
const CACHE_LIMIT = 500
const silent = pino({ level: 'silent' })
const MEDIA = {
  imageMessage: 'image',
  videoMessage: 'video',
  audioMessage: 'audio',
  documentMessage: 'document',
  stickerMessage: 'sticker'
}

const cfg = session => (session.settings ??= { ...DEFAULT_SETTINGS })
const describe = s => '👁️ Auto seen: ' + (s.seen ? 'ON ✅' : 'OFF ⛔') + '\n🗑️ Anti-delete: ' + DELETE_LABEL[s.antiDelete]

async function loadSettings(number) {
  try {
    const saved = JSON.parse(await readFile(dirOf(number) + '/settings.json', 'utf8'))
    // Kalin "seen" OFF karapu kenekuge statuses walatath eka ma thiyaganna
    return { ...DEFAULT_SETTINGS, statusSeen: saved.seen ?? DEFAULT_SETTINGS.statusSeen, ...saved }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

async function saveSettings(number, settings) {
  await mkdir(dirOf(number), { recursive: true })
  await writeFile(dirOf(number) + '/settings.json', JSON.stringify(settings))
}

async function notifyUser(number, text) {
  const s = sessions.get(number)
  if (!s?.connected) return
  try {
    await s.sock.sendMessage(number + '@s.whatsapp.net', { text })
  } catch (err) {
    console.error('Notify user error:', err.message)
  }
}

// Messages memory eke save karanawa (anti-delete ekata)
function remember(session, msg) {
  const m = msg.message
  if (!m || m.protocolMessage || m.reactionMessage) return
  session.cache ??= new Map()
  session.cache.set(msg.key.remoteJid + '|' + msg.key.id, { msg, at: Date.now() })
  if (session.cache.size > CACHE_LIMIT) session.cache.delete(session.cache.keys().next().value)
}

async function antiDelete(sock, session, revoke) {
  const mode = cfg(session).antiDelete
  if (mode === 'off') return
  const chat = revoke.key.remoteJid
  const cacheKey = chat + '|' + revoke.message.protocolMessage.key?.id
  const entry = session.cache?.get(cacheKey)
  if (!entry) return
  session.cache.delete(cacheKey)

  const original = entry.msg
  const m = normalizeMessageContent(original.message) || {}
  const type = getContentType(m)
  const num = (original.key.participantAlt || original.key.participant || chat).split('@')[0].split(':')[0]
  const who = original.key.fromMe ? '👤 Oyama' : '👤 ' + (original.pushName || 'Kenek') + ' (+' + num + ')'
  const sentAt = Number(original.messageTimestamp) * 1000 || entry.at
  const header = [
    '🗑️ *Delete karapu message*',
    who,
    chat.endsWith('@g.us') ? '👥 Group eka' : '💬 Chat',
    '🕒 ' + new Date(sentAt).toLocaleString('en-GB', { timeZone: 'Asia/Colombo' })
  ].join('\n')
  const target = mode === 'chat' ? chat : OWNER + '@s.whatsapp.net'
  const text = m.conversation || m.extendedTextMessage?.text
  await sock.sendMessage(target, { text: text ? header + '\n\n' + text : header })

  const media = MEDIA[type]
  if (!media) return
  const info = m[type]
  try {
    const buffer = await downloadMediaMessage({ ...original, message: m }, 'buffer', {}, {
      logger: silent,
      reuploadRequest: sock.updateMediaMessage
    })
    const content = media === 'document'
      ? { document: buffer, mimetype: info.mimetype, fileName: info.fileName, caption: info.caption }
      : media === 'audio'
        ? { audio: buffer, mimetype: info.mimetype, ptt: !!info.ptt }
        : media === 'sticker'
          ? { sticker: buffer }
          : { [media]: buffer, caption: info.caption }
    await sock.sendMessage(target, content)
  } catch (err) {
    console.error('Anti-delete media error:', err.message)
    await sock.sendMessage(target, { text: '⚠️ Media eka ganna bari una (' + media + ')' })
  }
}

// ---------- Auto status react ----------
// Contacts ge hama statuses ekakatama react karanawa. Emoji eka .statusreact <emoji> eken wenas karanna puluwan.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function autoReactStatus(sock, msg, session) {
  const s = cfg(session)
  if (!s.statusReact || !msg.key?.participant) return

  // Eka status ekakata ekparak witharai
  session.reacted ??= new Set()
  if (session.reacted.has(msg.key.id)) return
  session.reacted.add(msg.key.id)
  if (session.reacted.size > 500) session.reacted.delete(session.reacted.values().next().value)

  const pool = s.statusEmoji ? s.statusEmoji.split(/\s+/).filter(Boolean) : STATUS_REACT_EMOJIS
  const emoji = pool[Math.floor(Math.random() * pool.length)]

  // Statuses godak ekapaara awoth ekin eka yawanawa (1.5s gap)
  session.reactQueue = (session.reactQueue || Promise.resolve()).then(async () => {
    try {
      await sock.sendMessage('status@broadcast', { react: { text: emoji, key: msg.key } }, {
        statusJidList: [msg.key.participant, sock.user.id]
      })
    } catch (err) {
      console.error('Status react error:', err.message)
    }
    await sleep(1500)
  })
}

// ---------- Sessions ----------
async function removeSession(number) {
  const session = sessions.get(number)
  sessions.delete(number)
  if (session?.sock) {
    try {
      await session.sock.logout()
    } catch {
      session.sock.end(undefined)
    }
  }
  await rm(dirOf(number), { recursive: true, force: true })
}

async function notifyOwner(text) {
  const owner = sessions.get(OWNER)
  if (!owner?.connected) return
  try {
    await owner.sock.sendMessage(OWNER + '@s.whatsapp.net', { text })
  } catch (err) {
    console.error('Notify error:', err.message)
  }
}

async function connect(number, session) {
  const { state, saveCreds } = await useMultiFileAuthState(dirOf(number))
  if (sessions.get(number) !== session) return
  const sock = makeWASocket({
    auth: state,
    logger: silent,
    browser: Browsers.macOS('Chrome'),
    markOnlineOnConnect: false,
    shouldSyncHistoryMessage: () => false
  })
  session.sock = sock
  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (sessions.get(number) !== session) return
    if (qr) session.onReady?.()
    if (connection === 'open') {
      // Wena number ekakin link karala nam ain karanawa
      if (sock.user.id.split(':')[0].split('@')[0] !== number) return removeSession(number)
      session.connected = true
      console.log('Connected:', number.slice(-4))
      session.profileName = sock.user.name || null
      try {
        session.profilePic = await sock.profilePictureUrl(number + '@s.whatsapp.net', 'image')
      } catch {
        session.profilePic = null
      }
      if (session.isNew) {
        session.isNew = false
        notifyOwner('✅ Aluth user kenek pair una: +' + number)
      }
    }
    if (connection === 'close') {
      session.connected = false
      const code = lastDisconnect?.error?.output?.statusCode
      console.log('Closed:', number.slice(-4), code)
      const unpaired = !state.creds.account && code !== DisconnectReason.restartRequired
      if (unpaired || code === DisconnectReason.loggedOut) {
        sessions.delete(number)
        await rm(dirOf(number), { recursive: true, force: true })
        return
      }
      if (code === DisconnectReason.connectionReplaced) return
      setTimeout(() => run(number, session), code === DisconnectReason.restartRequired ? 500 : 5000)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const msg of messages) {
      try {
        // Statuses: auto view + auto react
        if (msg.key.remoteJid === 'status@broadcast') {
          if (!msg.key.fromMe) {
            if (cfg(session).statusSeen) sock.readMessages([msg.key]).catch(() => {})
            await autoReactStatus(sock, msg, session)
          }
          continue
        }
        // Kawruhari message ekak delete kala
        if (msg.message?.protocolMessage?.type === REVOKE) {
          await antiDelete(sock, session, msg)
          continue
        }
        // Auto seen (chat messages)
        if (!msg.key.fromMe && cfg(session).seen) {
          sock.readMessages([msg.key]).catch(err => console.error('Seen error:', err.message))
        }
        remember(session, msg)
        await handle(number, sock, msg)
      } catch (err) {
        console.error('Message error:', err.message)
      }
    }
  })
}

function run(number, session) {
  if (sessions.get(number) !== session) return
  connect(number, session).catch(err => {
    console.error(err)
    setTimeout(() => run(number, session), 10000)
  })
}

// ---------- Sticker reaction ----------
// Sticker reaction thiyenne Baileys 7.4.0 idan. Parana version eke nam
// .menu message ekata reply ekak widihata sticker eka yawanawa.
async function stickerReact(sock, chat, msg) {
  const sticker = readFileSync(new URL('./menu.webp', import.meta.url))
  if ('getStickerReaction' in baileys) {
    return sock.sendMessage(chat, { stickerReaction: { key: msg.key, sticker } })
  }
  return sock.sendMessage(chat, { sticker }, { quoted: msg })
}

// ---------- Command reactions ----------
const REACTIONS = {
  '.menu': '📋',
  '.ping': '🏓',
  '.time': '🕒',
  '.about': 'ℹ️',
  '.pair': '🔗',
  '.dl': '📥',
  '.statusreact': '🎭',
  '.statusview': '👁️',
  '.privacy': '🔒',
  '.play': '🎵',
  '.yt': '▶️',
  '.ytdl': '▶️',
  '.fb': '📘',
  '.stop': '⛔',
  '.users': '👥'
}

async function react(sock, chat, msg, emoji) {
  try {
    await sock.sendMessage(chat, { react: { text: emoji, key: msg.key } })
  } catch (err) {
    console.error('React error:', err.message)
  }
}

// ---------- Commands ----------
async function handle(number, sock, msg) {
  if (!msg.message) return
  const chat = msg.key.remoteJid
  if (chat === 'status@broadcast') return
  const selected = getInteractiveResponse(msg)?.id
  // Link wala capital/simple akuru wenas karanna bari, e nisa raw eka thiyaganna
  const raw = (selected || msg.message.conversation || msg.message.extendedTextMessage?.text || '').trim()
  const text = raw.toLowerCase()
  const own = msg.key.fromMe
  const session = sessions.get(number)
  if (session && raw) logMessage(session, own ? 'oyama' : (msg.pushName || 'kenek'), raw)
  const reply = t => sock.sendMessage(chat, { text: t }, { quoted: msg })

  // Command ekata galapena reaction eka (.stop / .users ayithikaruta witharai)
  const word = text.split(/\s+/)[0]
  const allowed = word === '.stop' ? own : word === '.users' ? own && number === OWNER : true
  const isDownload = word in PROMPT
  if (Object.hasOwn(REACTIONS, word) && allowed && (isDownload || text === word)) {
    await react(sock, chat, msg, REACTIONS[word])
  }

  if (text === '.ping') return reply('pong 🏓')
  if (text === '.time') return reply('🕒 ' + new Date().toLocaleString('en-GB', { timeZone: 'Asia/Colombo' }))
  if (text === '.about') return reply('🤖 *MY BOT*\nOwner: +' + OWNER + '\nStatus: Online ✅')
  if (text === '.dl') return reply(downloadHelp)

  // .privacy — user ta thamange settings balanna / OFF karanna (account eke ayithikaruta witharai)
  if (word === '.privacy' && own && session) {
    const [, what, value] = text.split(/\s+/)
    const s = cfg(session)
    if (what) {
      if (what === 'seen' && value === 'off') s.seen = false
      else if (what === 'antidelete' && value === 'off') s.antiDelete = 'off'
      else return reply('Mehema danna:\n.privacy seen off\n.privacy antidelete off')
      await saveSettings(number, s)
    }
    return reply('🔒 *Privacy*\n' + describe(s) +
      '\n👁️ Status view: ' + (s.statusSeen ? 'ON ✅' : 'OFF ⛔') + ' (.statusview on / off)' +
      '\n\nOFF karanna:\n.privacy seen off\n.privacy antidelete off\n\nSeen / Anti-delete ON karanna owner ta illanna one.')
  }

  // .dp — vena kenekuge (bot ge account eke nam) profile photo eka
  if (word === '.dp') {
    await react(sock, chat, msg, '🖼️')
    const quotedJid = msg.message?.extendedTextMessage?.contextInfo?.participant
    const spaceIdx = raw.indexOf(' ')
    const arg = spaceIdx === -1 ? '' : raw.slice(spaceIdx + 1).trim()
    let targetJid = quotedJid
    if (!targetJid && arg) {
      const num = toNumber(arg)
      if (!/^[1-9]\d{8,14}$/.test(num)) return reply('❌ Number eka nam hari podi waradiyi. Udahara: .dp 94771234567')
      targetJid = num + '@s.whatsapp.net'
    }
    if (!targetJid && !chat.endsWith('@g.us') && chat !== number + '@s.whatsapp.net') {
      targetJid = chat
    }
    if (!targetJid) return reply('🖼️ Kage dp ekada one? .dp <number> danna, nathnam kenekuge message ekakata reply karala .dp ganna.')
    try {
      const url = await sock.profilePictureUrl(targetJid, 'image')
      await sock.sendMessage(chat, { image: { url }, caption: '📸 +' + targetJid.split('@')[0] }, { quoted: msg })
    } catch {
      await reply('❌ DP eka naha, nathnam balanna bari (privacy settings wenas karala thiyenawa).')
    }
    return
  }

  const key = [number, chat, own ? 'me' : (msg.key.participant || chat)].join('|')
  let waiting = pending.get(key)
  if (waiting && Date.now() > waiting.expires) {
    pending.delete(key)
    waiting = undefined
  }

  // .statusreact — hama statuses walatama react. on / off / <emoji> (ek ho godak) / reset
  if (word === '.statusreact' && own && session) {
    const s = cfg(session)
    const spaceIdx = raw.indexOf(' ')
    const arg = spaceIdx === -1 ? '' : raw.slice(spaceIdx + 1).trim()
    const argLower = arg.toLowerCase()

    if (argLower === 'on' || argLower === 'off') {
      s.statusReact = argLower === 'on'
      await saveSettings(number, s)
      return reply(s.statusReact
        ? '✅ Status react eka dan ON. Hama statuses walatama react karanawa.'
        : '⛔ Status react eka dan OFF.')
    }

    if (argLower === 'reset' || argLower === 'random') {
      s.statusEmoji = ''
      s.statusReact = true
      await saveSettings(number, s)
      return reply('🎲 Dan random emoji walin react karanawa (' + STATUS_REACT_EMOJIS.join(' ') + ').')
    }

    if (arg) {
      const emojis = [...new Intl.Segmenter().segment(arg)]
        .map(x => x.segment.trim())
        .filter(g => EMOJI.test(g))
        .slice(0, 5)
      if (!emojis.length) return reply('❌ Emoji ekak danna.\nUdahara: .statusreact ❤️\nEk wadi nam: .statusreact ❤️ 🔥 😍')
      s.statusEmoji = emojis.join(' ')
      s.statusReact = true
      await saveSettings(number, s)
      return reply('✅ Hama statuses walatama react karanne ' + s.statusEmoji +
        (emojis.length > 1 ? ' (ewa atharin random ekak)' : '') + ' ekenma (ON).')
    }

    const pool = s.statusEmoji || ('random (' + STATUS_REACT_EMOJIS.join(' ') + ')')
    return reply('🎭 *Status React*\nTattuwa: ' + (s.statusReact ? 'ON ✅' : 'OFF ⛔') + '\nEmoji: ' + pool +
      '\n\n.statusreact on / off\n.statusreact <emoji> (ek ho godak)\n.statusreact reset')
  }

  // .statusview — statuses auto view on/off (account eke ayithikaruta witharai)
  if (word === '.statusview' && own && session) {
    const arg = text.split(/\s+/)[1]
    const s = cfg(session)
    if (arg === 'on' || arg === 'off') {
      s.statusSeen = arg === 'on'
      await saveSettings(number, s)
      return reply(s.statusSeen
        ? '✅ Status view eka dan ON. Contacts ge statuses auto view wenawa.'
        : '⛔ Status view eka dan OFF.')
    }
    return reply('👁️ *Status View*\nTattuwa: ' + (s.statusSeen ? 'ON ✅' : 'OFF ⛔') + '\n\n.statusview on / .statusview off')
  }

  const download = raw.match(/^(\.(?:yt|ytdl|fb|play))(?:\s+([\s\S]+))?$/i)
  let command = download?.[1].toLowerCase()
  let query = (download?.[2] || '').trim()

  // Menu eken thoruwama link eka illanawa
  if (command && !query) {
    const sent = await reply(PROMPT[command])
    pending.set(key, { command, promptId: sent?.key?.id, expires: Date.now() + PENDING_MS })
    return
  }

  // Illapu link eka / nama awada
  if (!command && waiting && raw && msg.key.id !== waiting.promptId && !raw.startsWith('.')) {
    if (waiting.command === '.play' || /^https?:\/\/\S+$/i.test(raw)) {
      command = waiting.command
      query = raw
    }
  }

  // Wena command ekak awoth illima cancel
  if (command || raw.startsWith('.')) pending.delete(key)

  if (command) {
    // Link/nama pasuwa ewwoth ekatath react karanawa
    if (!download) await react(sock, chat, msg, REACTIONS[command])
    try {
      await downloadCommand(sock, chat, msg, command, query)
      await react(sock, chat, msg, '✅')
    } catch (err) {
      console.error('Download error:', err.message)
      await react(sock, chat, msg, '❌')
      await reply('❌ ' + err.message)
    }
    return
  }

  if (text === '.pair') return reply('🔗 *BLACKED V7 Pair Site*\n' + PAIR_URL + '\n\nPair karanna invite code ekak ona. Owner gen ganna.')

  // Account eke ayithikaruta vitharai
  if (text === '.stop' && own) {
    await reply('⛔ Bot eka ain karanawa. Ayubowan!')
    await removeSession(number)
    return
  }

  // Owner ta vitharai
  if (text === '.users' && own && number === OWNER) {
    const list = [...sessions].map(([n, s]) => (s.connected ? '🟢 +' : '🔴 +') + n)
    return reply('*Users ' + list.length + '*\n' + list.join('\n'))
  }

  if (text === '.menu') {
    // .menu message ekata sticker reaction ekak
    await stickerReact(sock, chat, msg).catch(err => console.error('Sticker error:', err.message))
    const jid = own
      ? sock.user.id
      : [msg.key.participantAlt, msg.key.participant, msg.key.remoteJidAlt, chat]
          .find(j => j?.endsWith('@s.whatsapp.net'))
    const now = new Date()
    const caption = [
      '╭───「 🤖 *BLACKED V7* 」',
      '│ 👤 Nama: ' + ((own ? sock.user.name : msg.pushName) || 'User'),
      '│ 📱 Number: ' + (jid ? '+' + jid.split(':')[0].split('@')[0] : 'Hoyaganna bari'),
      '│ 📅 Dawasa: ' + now.toLocaleDateString('en-GB', { timeZone: 'Asia/Colombo' }),
      '│ 🕒 Welawa: ' + now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Colombo' }),
      '╰──────────────'
    ].join('\n')
    let photo
    try {
      photo = readFileSync(new URL('./menu.jpg', import.meta.url))
    } catch {
      console.log('menu.jpg naha')
    }
    await sock.sendMessage(chat, photo ? { image: photo, caption } : { text: caption }, { quoted: msg })
    await sock.sendMessage(chat, menu)
  }
}

// ---------- Start ----------
async function loadSessions() {
  await mkdir(AUTH_DIR, { recursive: true })
  // Kalin thibba eka session eka aluth folder ekata ganeema
  try {
    const creds = JSON.parse(await readFile(AUTH_DIR + '/creds.json', 'utf8'))
    const number = creds.me.id.split(':')[0].split('@')[0]
    const files = (await readdir(AUTH_DIR, { withFileTypes: true })).filter(f => f.isFile())
    await mkdir(dirOf(number), { recursive: true })
    for (const f of files) await rename(AUTH_DIR + '/' + f.name, dirOf(number) + '/' + f.name)
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Migrate error:', err.message)
  }

  for (const entry of await readdir(AUTH_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue
    const { state } = await useMultiFileAuthState(dirOf(entry.name))
    if (!state.creds.account) {
      await rm(dirOf(entry.name), { recursive: true, force: true })
      continue
    }
    const session = { settings: await loadSettings(entry.name) }
    sessions.set(entry.name, session)
    run(entry.name, session)
  }
}

// ---------- Web site ----------
const hash = s => createHash('sha256').update(String(s)).digest()
const same = (a, b) => timingSafeEqual(hash(a), hash(b))

function guard(secret) {
  let fails = 0
  let lockedUntil = 0
  return value => {
    if (Date.now() < lockedUntil) return false
    if (same(value, secret)) {
      fails = 0
      return true
    }
    if (++fails >= 10) {
      lockedUntil = Date.now() + 15 * 60 * 1000
      fails = 0
    }
    return false
  }
}

const inviteOk = guard(INVITE_CODE)
const adminOk = guard(ADMIN_PASSWORD)

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

async function pair(form, res) {
  if (!inviteOk(form.get('invite') || '')) return json(res, 401, { error: 'Invite code waradiyi (naththam vinadi 15kin try karanna)' })
  if (form.get('consent') !== 'yes') return json(res, 400, { error: 'Kalin ekanga wenna ona' })
  const number = toNumber(form.get('number'))
  if (!/^[1-9]\d{8,14}$/.test(number)) return json(res, 400, { error: 'Number eka hariyata danna' })
  if (sessions.has(number)) return json(res, 409, { error: 'Me number eka danatamat pair wela, naththam pair wemin thiyenawa' })
  if (number !== OWNER && sessions.size >= MAX_USERS) return json(res, 409, { error: 'Users limit eka piri thiyenawa' })

  const session = { isNew: true, ticket: randomUUID(), settings: { ...DEFAULT_SETTINGS } }
  sessions.set(number, session)
  const ready = new Promise((resolve, reject) => {
    session.onReady = resolve
    setTimeout(() => reject(new Error('timeout')), 30000)
  })
  run(number, session)
  try {
    await ready
    const code = await session.sock.requestPairingCode(number)
    setTimeout(() => {
      if (sessions.get(number) === session && session.isNew) removeSession(number)
    }, 3 * 60 * 1000)
    json(res, 200, { code: code.match(/.{1,4}/g).join('-'), ticket: session.ticket })
  } catch (err) {
    console.error('Pair error:', err.message)
    await removeSession(number)
    json(res, 500, { error: 'Code eka ganna bari una. Aye try karanna.' })
  }
}

async function admin(form, res) {
  if (!adminOk(form.get('password') || '')) return json(res, 401, { error: 'Password waradiyi' })

  const remove = form.get('remove')
  if (remove && sessions.has(remove)) await removeSession(remove)

  // Settings update (seen / antiDelete) — wenas unoth user ta WhatsApp eken danweema
  const set = form.get('set')
  if (set && sessions.has(set)) {
    const target = sessions.get(set)
    const key = form.get('key')
    const value = form.get('value')
    const settings = cfg(target)
    const before = describe(settings)
    if (key === 'seen') settings.seen = value === 'on'
    else if (key === 'antiDelete' && ['off', 'owner', 'chat'].includes(value)) settings.antiDelete = value
    else return json(res, 400, { error: 'Setting eka wenas' })
    await saveSettings(set, settings)
    if (describe(settings) !== before) {
      notifyUser(set, '🔔 *Owner ta settings wenas kala*\n' + describe(settings) + '\n\nWenas karanna: .privacy')
    }
    return json(res, 200, { ok: true })
  }

  const view = form.get('view')
  if (view) {
    const session = sessions.get(view)
    if (!session) return json(res, 404, { error: 'Number eka hoyaganna baha' })
    return json(res, 200, { number: view, log: session.log || [] })
  }

  json(res, 200, {
    max: MAX_USERS,
    users: [...sessions].map(([number, s]) => ({
      number,
      connected: !!s.connected,
      name: s.profileName || null,
      photo: s.profilePic || null,
      settings: cfg(s)
    }))
  })
}

const pages = {
  '/': readFileSync(new URL('./index.html', import.meta.url), 'utf8').replaceAll('{{CONTACT}}', CONTACT),
  '/admin': readFileSync(new URL('./admin.html', import.meta.url))
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')

  if (req.method === 'POST' && (url.pathname === '/pair' || url.pathname === '/admin')) {
    let body = ''
    req.on('data', chunk => {
      body += chunk
      if (body.length > 2000) req.destroy()
    })
    req.on('end', () => {
      const action = url.pathname === '/pair' ? pair : admin
      action(new URLSearchParams(body), res).catch(err => {
        console.error(err)
        json(res, 500, { error: 'Error ekak una' })
      })
    })
    return
  }

  if (url.pathname === '/status') {
    const ticket = url.searchParams.get('ticket')
    const mine = [...sessions.values()].find(s => ticket && s.ticket === ticket)
    return json(res, 200, { connected: !!mine?.connected })
  }

  // Admin page ekata password eka nathuwa yanna bari
  if (url.pathname === '/admin') {
    const [type, value = ''] = (req.headers.authorization || '').split(' ')
    const password = Buffer.from(value, 'base64').toString().replace(/^[^:]*:/, '')
    if (type !== 'Basic' || !adminOk(password)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Owner"', 'Content-Type': 'text/plain' })
      return res.end('Password ona')
    }
  }

  const page = pages[url.pathname]
  res.writeHead(page ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(page || 'Not found')
}).listen(PORT, () => console.log(`Web site: http://localhost:${PORT}`))

await loadSessions()
```

## Me file eke thiyena dewal

| Feature | Command / Thana |
|---|---|
| Auto seen (chat messages) | Admin panel checkbox, `.privacy seen off` |
| Anti-delete | Admin panel dropdown, `.privacy antidelete off` |
| Status view | `.statusview on / off`, menu popup |
| Status react (hama statuses) | `.statusreact on / off / <emoji> / reset`, menu popup |
| Settings save | `auth/<number>/settings.json`, restart unath thiyenawa |
| Owner settings wenas kaloth user ta danweema | `notifyUser()` |

## Wenas karapu deval

- `makeWASocket` eke logger eka dan `silent` use karanawa, pino inline nemei.
- `.privacy` reply eke Status view tattuwath penenawa.
- `REACTIONS` ekata `.privacy` (🔒) ekathu kara.
- Menu popup eke Status section eke rows 4k thiyenawa, eka Commands 6 ekka 10 (WhatsApp limit eka) wenawa. Thawa row ekak ekathu karanna epa.

## Start karanna kalin balanna

- `admin.html` saha `index.html` files `index.js` ekama folder eke thiyenna one (`readFileSync` eken ewa load wenawa).
- Bot eka restart karanna. Kalin thibba users walata `settings.json` naththam default settings wadinawa (Auto seen ON, Status view ON, Status react ON, Anti-delete OFF).
- Env `AUTO_STATUS_REACT=false` thibboth aluth users walata status react default OFF wenawa.

Error ekak awoth terminal eke log eka mata yawanna, mama balala hadala denna.
