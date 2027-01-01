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
  return sock.sendMessage(chat, { sticker 
