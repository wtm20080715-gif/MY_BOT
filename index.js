import http from 'node:http'
import { readFileSync, createWriteStream } from 'node:fs'
import { readdir, readFile, writeFile, mkdir, mkdtemp, rename, rm, stat, chmod } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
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
// Help එකේ පෙන්නන number එක (CONTACT_NUMBER නැත්නම් OWNER_NUMBER)
const CONTACT = toNumber(process.env.CONTACT_NUMBER) || OWNER
if (ADMIN_PASSWORD.length < 8 || INVITE_CODE.length < 6 || !OWNER) {
  console.error('ADMIN_PASSWORD (8+), INVITE_CODE (6+), OWNER_NUMBER set කරන්න.')
  process.exit(1)
}
const sessions = new Map() // number -> session
const dirOf = number => AUTH_DIR + '/' + number
// ---------- Message log (number එකටම බැඳලා, file එකට save කරනවා) ----------
const LOG_LIMIT = 50
const chatLogs = new Map() // number -> [{ time, from, chat, text }]
const chatLogWrites = new Map() // number -> Promise (write queue)
function messageTextForLog(msg) {
  const m = normalizeMessageContent(msg.message) || {}
  const type = getContentType(m)
  const text =
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  if (text) return text
  if (type === 'imageMessage') return '[📷 Image]'
  if (type === 'videoMessage') return '[🎥 Video]'
  if (type === 'audioMessage') return m.audioMessage?.ptt ? '[🎤 Voice]' : '[🎵 Audio]'
  if (type === 'stickerMessage') return '[🏷️ Sticker]'
  if (type === 'documentMessage') return '[📄 Document]'
  if (type === 'locationMessage') return '[📍 Location]'
  if (type === 'contactMessage') return '[👤 Contact]'
  return ''
}
function getChatLog(number) {
  return chatLogs.get(number) || []
}
function persistChatLog(number) {
  const file = join(dirOf(number), 'log.json')
  const prev = chatLogWrites.get(number) || Promise.resolve()
  const next = prev
    .then(async () => {
      await mkdir(dirOf(number), { recursive: true })
      await writeFile(file, JSON.stringify(getChatLog(number)))
    })
    .catch(() => {})
  chatLogWrites.set(number, next)
  return next
}
async function loadChatLog(number) {
  if (chatLogs.has(number)) return getChatLog(number)
  let list = []
  try {
    const arr = JSON.parse(await readFile(join(dirOf(number), 'log.json'), 'utf8'))
    if (Array.isArray(arr)) {
      list = arr
        .filter(x => x && x.text)
        .slice(-LOG_LIMIT)
        .map(x => ({
          time: Number(x.time) || Date.now(),
          from: String(x.from || ''),
          chat: String(x.chat || ''),
          text: String(x.text)
        }))
    }
  } catch {}
  chatLogs.set(number, list)
  return list
}
function logMessage(session, entry) {
  const number = session?.number
  if (!number || !entry?.text) return
  const list = getChatLog(number).slice()
  list.push({
    time: entry.time || Date.now(),
    from: entry.from || '',
    chat: entry.chat || '',
    text: entry.text
  })
  if (list.length > LOG_LIMIT) list.splice(0, list.length - LOG_LIMIT)
  chatLogs.set(number, list)
  session.log = list
  persistChatLog(number)
}
// එකම message එක දෙපාරක් log වෙන එක නවත්වනවා
function markLogged(session, msg) {
  const id = msg.key?.id
  if (!id) return true
  session.loggedIds ??= new Set()
  if (session.loggedIds.has(id)) return false
  session.loggedIds.add(id)
  if (session.loggedIds.size > 1000) session.loggedIds.delete(session.loggedIds.values().next().value)
  return true
}
function logIncoming(session, msg) {
  const text = messageTextForLog(msg)
  if (!text || !markLogged(session, msg)) return
  const ts = Number(msg.messageTimestamp)
  logMessage(session, {
    time: ts ? ts * 1000 : Date.now(),
    from: msg.key.fromMe
      ? 'ඔයාම'
      : (msg.pushName || (msg.key.participant || msg.key.remoteJid).split('@')[0].split(':')[0]),
    chat: msg.key.remoteJid,
    text
  })
  console.log('📩 +' + session.number + ' log: ' + text.slice(0, 50))
}
const MAX_SECONDS = 600 // download කරන video/ගීතයේ උපරිම දිග (මිනිත්තු 10)
const MAX_MB = 60 // උපරිම file size
const MAX_DOWNLOADS = 2 // එකවර කරන downloads ගණන
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp'
const execFileAsync = promisify(execFile)
let downloads = 0
// ---------- Popup menu ----------
// Status commands (.statusreact / .statusview) තියෙන්නේ Tool (.dl) එක ඇතුළේ විතරයි
const menu = {
  list: {
    title: '🤖 BLACKED V7',
    body: 'ආයුබෝවන් 👋 පහල button එක ඔබලා command එකක් තෝරන්න.',
    footer: 'BLACKED V7',
    buttonText: '📋 Menu එක බලන්න',
    sections: [
      {
        title: 'Commands',
        rows: [
          { id: '.ping', title: '🏓 Ping', description: 'Bot වැඩද කියලා බලන්න' },
          { id: '.time', title: '🕒 Time', description: 'ලංකාවේ වේලාව' },
          { id: '.pair', title: '🔗 Pair', description: 'Pair site link එක' },
          { id: '.dl', title: '📥 Tool', description: 'Play, YouTube, Facebook, Dp, Status react, Status view' },
          { id: '.about', title: 'ℹ️ About', description: 'Bot ගැන' },
          { id: '.stop', title: '⛔ Stop', description: 'මගේ number එකෙන් bot එක අයින් කරන්න' }
        ]
      }
    ]
  }
}
// ---------- yt-dlp (server එකේ නැත්නම් auto download කරනවා) ----------
let ytDlpPath = YTDLP
let ytDlpReady = null
async function ytDlpWorks(p) {
  try {
    await execFileAsync(p, ['--version'], { timeout: 15000 })
    return true
  } catch {
    return false
  }
}
async function ensureYtDlp() {
  if (ytDlpReady) return ytDlpReady
  ytDlpReady = (async () => {
    if (await ytDlpWorks(YTDLP)) {
      ytDlpPath = YTDLP
      return ytDlpPath
    }
    const binDir = join(AUTH_DIR, 'bin')
    await mkdir(binDir, { recursive: true })
    const dest = join(binDir, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')
    if (await ytDlpWorks(dest)) {
      ytDlpPath = dest
      return ytDlpPath
    }
    const asset = process.platform === 'win32'
      ? 'yt-dlp.exe'
      : process.arch === 'arm64'
        ? 'yt-dlp_linux_aarch64'
        : 'yt-dlp_linux'
    const url = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/' + asset
    console.log('⬇️ yt-dlp download කරනවා...')
    const res = await fetch(url, { headers: { 'User-Agent': 'BLACKED-V7' } })
    if (!res.ok || !res.body) throw new Error('yt-dlp download fail: HTTP ' + res.status)
    const tmp = dest + '.tmp'
    await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp))
    await chmod(tmp, 0o755)
    await rename(tmp, dest)
    if (!(await ytDlpWorks(dest))) throw new Error('yt-dlp run වෙන්නේ නෑ')
    ytDlpPath = dest
    console.log('✅ yt-dlp ready:', dest)
    return ytDlpPath
  })()
  try {
    return await ytDlpReady
  } catch (err) {
    ytDlpReady = null
    throw err
  }
}
// ---------- Downloader (.yt / .ytdl / .fb / .play) ----------
const YT_HOST = /^((www|m|music)\.)?youtube\.com$|^youtu\.be$|^youtube-nocookie\.com$/
const FB_HOST = /^((www|m|web)\.)?facebook\.com$|^fb\.watch$|^fb\.com$/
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
  '.play': '.play <ගීතයේ නම හෝ youtube link>'
}
// Download වුණු file එක media.mp4 කියලා හිතන්නේ නැතුව folder එකෙන් හොයනවා
async function findDownloadedFile(dir) {
  const files = await readdir(dir).catch(() => [])
  let best = null
  let bestSize = -1
  for (const name of files) {
    if (!name.startsWith('media.') || name.endsWith('.part') || name.endsWith('.ytdl')) continue
    const full = join(dir, name)
    const info = await stat(full).catch(() => null)
    if (info?.isFile() && info.size > bestSize) {
      best = full
      bestSize = info.size
    }
  }
  return best
}
async function cleanDirFiles(dir) {
  const files = await readdir(dir).catch(() => [])
  for (const name of files) await rm(join(dir, name), { force: true }).catch(() => {})
}
async function downloadCommand(sock, chat, msg, command, query) {
  if (!query) throw new Error('මෙහෙම දාන්න: ' + USAGE[command])
  // Link එකක් නම් පළවෙනි කොටස විතරක් ගන්නවා
  let target = command === '.play' ? query : query.trim().split(/\s+/)[0]
  if (command === '.play') {
    if (!isLink(query, YT_HOST)) target = 'ytsearch1:' + query
  } else if (!isLink(query, command === '.fb' ? FB_HOST : YT_HOST)) {
    throw new Error('Link එක වැරදියි. මෙහෙම දාන්න: ' + USAGE[command])
  }
  if (downloads >= MAX_DOWNLOADS) throw new Error('දැන් downloads වැඩියි. ටිකකින් ආයෙ try කරන්න.')
  downloads++
  let dir
  try {
    dir = await mkdtemp(join(tmpdir(), 'dl-'))
    const bin = await ensureYtDlp().catch(err => {
      console.error('yt-dlp setup error:', err.message)
      throw new Error('Server එකේ yt-dlp නෑ, auto download කරන්නත් බැරි වුණා. Logs බලන්න.')
    })
    const audio = command === '.play' || command === '.ytdl'
    const isYouTube = command !== '.fb'
    const baseArgs = [
      '--no-playlist',
      '--no-warnings',
      '--force-ipv4',
      '--socket-timeout', '30',
      '--retries', '3',
      '--extractor-retries', '3',
      '--match-filters', '!is_live & duration<=?' + MAX_SECONDS,
      '--max-filesize', MAX_MB + 'M',
      '-o', join(dir, 'media.%(ext)s'),
      '--no-simulate',
      '--print', 'after_move:title'
    ]
    // 1වෙනි format එක fail වුණොත් ඊළඟ එක try කරනවා.
    // Video: මුලින්ම merge කරන quality එක, ඊළඟට ffmpeg ඕන නැති single file එක (18/22).
    // Audio: මුලින්ම m4a එක කෙලින්ම, ඊළඟට ffmpeg තියෙනවා නම් extract කරන එක.
    const attempts = audio
      ? [
          { f: ['-f', 'ba[ext=m4a]/ba[acodec^=mp4a]/ba/b'], ex: true },
          { f: ['-f', 'ba/b', '-x', '--audio-format', 'm4a'], ex: true },
          { f: ['-f', 'ba/b'], ex: false }
        ]
      : [
          { f: ['-f', 'bv*[ext=mp4][height<=720]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720]', '-S', 'vcodec:h264,res:720,acodec:aac', '--merge-output-format', 'mp4'], ex: true },
          { f: ['-f', '22/18/b[ext=mp4][height<=720]/b[height<=720]/b'], ex: true },
          { f: ['-f', 'b[height<=720]/b'], ex: false }
        ]
    let stdout = ''
    let lastError = ''
    let file = null
    for (const att of attempts) {
      await cleanDirFiles(dir)
      const args = [...baseArgs]
      if (isYouTube && att.ex) {
        args.push('--js-runtimes', 'node', '--extractor-args', 'youtube:player_client=android,web')
      }
      args.push(...att.f, '--', target)
      try {
        ;({ stdout } = await execFileAsync(bin, args, { timeout: 300000, maxBuffer: 10 * 1024 * 1024 }))
      } catch (err) {
        lastError = String(err.stderr || err.message || '')
        console.error('yt-dlp error:', lastError)
        file = await findDownloadedFile(dir)
        if (file) break
        continue
      }
      file = await findDownloadedFile(dir)
      if (file) break
    }
    if (!file) {
      if (/Sign in to confirm|not a bot/i.test(lastError)) throw new Error('YouTube එක server එක block කරලා (bot check). ටික වෙලාවකින් ආයෙ try කරන්න.')
      if (/Video unavailable|Private video/i.test(lastError)) throw new Error('Video එක unavailable / private.')
      if (/does not pass filter/i.test(lastError)) throw new Error('Video එක දිග වැඩියි (උපරිමය විනාඩි ' + (MAX_SECONDS / 60) + ')')
      throw new Error('Video එක ගන්න බැරි වුණා. දිග/size එක වැඩි වෙන්න පුළුවන් (මිනිත්තු 10, ' + MAX_MB + 'MB)')
    }
    const info = await stat(file).catch(() => null)
    if (!info || info.size === 0) throw new Error('Video එක ගන්න බැරි වුණා')
    if (info.size > MAX_MB * 1024 * 1024) throw new Error('File එක ලොකු වැඩියි (' + MAX_MB + 'MB)')
    const title = (stdout.trim().split('\n').pop() || 'download').trim().slice(0, 900)
    const buffer = await readFile(file)
    await sock.sendMessage(chat, audio
      ? { audio: buffer, mimetype: 'audio/mp4', fileName: cleanName(title) + '.m4a' }
      : { video: buffer, mimetype: 'video/mp4', caption: title, fileName: cleanName(title) + '.mp4' }, { quoted: msg })
  } finally {
    downloads--
    if (dir) await rm(dir, { recursive: true, force: true })
  }
}
// ---------- Download Tool ----------
const downloadHelp = [
  '╭───「 📥 *Tool* 」',
  '│',
  '│ 🎵 *ගීතයක්*',
  '│ .play <ගීතයේ නම>',
  '│',
  '│ ▶️ *YouTube video*',
  '│ .yt <url>',
  '│',
  '│ 📘 *Facebook video*',
  '│ .fb <url>',
  '│',
  '│ 🖼️ *වෙන කෙනෙකුගේ dp එක*',
  '│ .dp <number> (නැත්නම් message එකකට reply කරලා .dp)',
  '│',
  '│ 🎭 *Status react (හැම statusesවලටම)*',
  '│ .statusreact on / off',
  '│ .statusreact <emoji> (එකක් හෝ ගොඩක්: .statusreact ❤️ 🔥 😍)',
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
  '.play': '🎵 ගීතයේ නම හෝ YouTube link එක එවන්න',
  '.yt': '▶️ YouTube link එක එවන්න',
  '.ytdl': '▶️ YouTube link එක එවන්න',
  '.fb': '📘 Facebook video link එක එවන්න'
}
const PENDING_MS = 2 * 60 * 1000
const pending = new Map() // number|chat|sender -> { command, promptId, expires }
// ---------- Settings + Seen + Anti-delete ----------
const DEFAULT_SETTINGS = {
  seen: true, // chat messages read කරනවා (blue tick)
  statusSeen: true, // statuses auto view
  statusReact: AUTO_STATUS_REACT, // default ON (env එකේ AUTO_STATUS_REACT=false නම් විතරයි OFF)
  statusEmoji: '', // '' = random, නැත්නම් "❤️ 🔥" වගේ (space එකෙන් වෙන් කරලා)
  antiDelete: 'off' // 'off' | 'owner' | 'chat'
}
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u
const DELETE_LABEL = { off: 'OFF ⛔', owner: 'Owner ට යවනවා ✅', chat: 'ඒ chat එකටම යවනවා ✅' }
const onOff = v => (v ? 'ON ✅' : 'OFF ⛔')
const REVOKE = 0 // proto ProtocolMessage.Type.REVOKE (delete කරපු message)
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
const describe = s =>
  '👁️ Auto seen: ' + onOff(s.seen) +
  '\n👀 Status view: ' + onOff(s.statusSeen) +
  '\n❤️ Status react: ' + onOff(s.statusReact) + (s.statusEmoji ? ' (' + s.statusEmoji + ')' : ' (random)') +
  '\n🗑️ Anti-delete: ' + DELETE_LABEL[s.antiDelete]
async function loadSettings(number) {
  try {
    const saved = JSON.parse(await readFile(dirOf(number) + '/settings.json', 'utf8'))
    // කලින් "seen" OFF කරපු කෙනෙකුගේ statuses වලටත් ඒක ඒ විදිහටම තියාගන්නවා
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
// Messages memory එකේ save කරනවා (anti-delete එකට)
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
  const who = original.key.fromMe ? '👤 ඔයාම' : '👤 ' + (original.pushName || 'කවුරුහරි') + ' (+' + num + ')'
  const sentAt = Number(original.messageTimestamp) * 1000 || entry.at
  const header = [
    '🗑️ *Delete කරපු message එක*',
    who,
    chat.endsWith('@g.us') ? '👥 Group එක' : '💬 Chat එක',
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
    await sock.sendMessage(target, { text: '⚠️ Media එක ගන්න බැරි වුණා (' + media + ')' })
  }
}
// ---------- Auto status react ----------
// Contacts ගේ හැම status එකකටම react කරනවා. Emoji එක .statusreact <emoji> එකෙන් වෙනස් කරන්න පුළුවන්.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function autoReactStatus(sock, msg, session) {
  const s = cfg(session)
  if (!s.statusReact || !msg.key?.participant) return
  // එක status එකකට එක පාරයි
  session.reacted ??= new Set()
  if (session.reacted.has(msg.key.id)) return
  session.reacted.add(msg.key.id)
  if (session.reacted.size > 500) session.reacted.delete(session.reacted.values().next().value)
  const pool = s.statusEmoji ? s.statusEmoji.split(/\s+/).filter(Boolean) : STATUS_REACT_EMOJIS
  const emoji = pool[Math.floor(Math.random() * pool.length)]
  // Statuses ගොඩක් එකපාර ආවොත් එකින් එක යවනවා (තත්පර 1.5ක ඉඩක් එක්ක)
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
  chatLogs.delete(number)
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
  session.number = number
  session.log = await loadChatLog(number)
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
      // වෙන number එකකින් link කරලා නම් අයින් කරනවා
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
        notifyOwner('✅ අලුත් user කෙනෙක් pair වුණා: +' + number)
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
    for (const msg of messages) {
      try {
        if (!msg.message || !msg.key?.remoteJid) continue
        // Sync/append messages: log විතරක් කරනවා (commands run කරන්නේ නෑ)
        if (type !== 'notify') {
          if (msg.key.remoteJid !== 'status@broadcast' && !msg.message.protocolMessage) {
            logIncoming(session, msg)
          }
          continue
        }
        // Statuses: auto view + auto react
        if (msg.key.remoteJid === 'status@broadcast') {
          if (!msg.key.fromMe) {
            if (cfg(session).statusSeen) sock.readMessages([msg.key]).catch(() => {})
            autoReactStatus(sock, msg, session)
          }
          continue
        }
        // කවුරුහරි message එකක් delete කළා
        if (msg.message?.protocolMessage?.type === REVOKE) {
          await antiDelete(sock, session, msg)
          continue
        }
        // Auto seen (chat messages)
        if (!msg.key.fromMe && cfg(session).seen) {
          sock.readMessages([msg.key]).catch(err => console.error('Seen error:', err.message))
        }
        remember(session, msg)
        // Admin panel එකට log කරනවා (text නැති media වලටත් label එකක් එක්ක)
        logIncoming(session, msg)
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
// Sticker reaction තියෙන්නේ Baileys 7.4.0 ඉඳන්. පරණ version එකේ නම්
// .menu message එකට reply එකක් විදිහට sticker එක යවනවා.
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
  // Link වල capital/simple අකුරු වෙනස් කරන්න බැහැ, ඒ නිසා raw එක තියාගන්නවා
  const raw = (selected || msg.message.conversation || msg.message.extendedTextMessage?.text || '').trim()
  const text = raw.toLowerCase()
  const own = msg.key.fromMe
  const session = sessions.get(number)
  const reply = t => sock.sendMessage(chat, { text: t }, { quoted: msg })
  // Command එකට ගැලපෙන reaction එක (.stop / .users අයිතිකාරයාට විතරයි)
  const word = text.split(/\s+/)[0]
  const allowed = word === '.stop' ? own : word === '.users' ? own && number === OWNER : true
  const isDownload = word in PROMPT
  if (Object.hasOwn(REACTIONS, word) && allowed && (isDownload || text === word)) {
    await react(sock, chat, msg, REACTIONS[word])
  }
  if (text === '.ping') return reply('pong 🏓')
  if (text === '.time') return reply('🕒 ' + new Date().toLocaleString('en-GB', { timeZone: 'Asia/Colombo' }))
  if (text === '.about') return reply('🤖 *MY BOT*\nOwner: +' + OWNER + '\nතත්වය: Online ✅')
  if (text === '.dl') return reply(downloadHelp)
  // .privacy — user ට තමන්ගේ settings බලන්න / OFF කරන්න (account එකේ අයිතිකාරයාට විතරයි)
  if (word === '.privacy' && own && session) {
    const [, what, value] = text.split(/\s+/)
    const s = cfg(session)
    if (what) {
      if (what === 'seen' && value === 'off') s.seen = false
      else if (what === 'antidelete' && value === 'off') s.antiDelete = 'off'
      else return reply('මෙහෙම දාන්න:\n.privacy seen off\n.privacy antidelete off')
      await saveSettings(number, s)
    }
    return reply([
      '🔒 *Privacy*',
      describe(s),
      '',
      'OFF කරන්න:',
      '.privacy seen off',
      '.privacy antidelete off',
      '',
      'Seen / Anti-delete ON කරන්න owner ගෙන් ඉල්ලන්න ඕනේ.'
    ].join('\n'))
  }
  // .dp — වෙන කෙනෙකුගේ profile photo එක
  if (word === '.dp') {
    await react(sock, chat, msg, '🖼️')
    const quotedJid = msg.message?.extendedTextMessage?.contextInfo?.participant
    const spaceIdx = raw.indexOf(' ')
    const arg = spaceIdx === -1 ? '' : raw.slice(spaceIdx + 1).trim()
    let targetJid = quotedJid
    if (!targetJid && arg) {
      const num = toNumber(arg)
      if (!/^[1-9]\d{8,14}$/.test(num)) return reply('❌ Number එක හරි නෑ. උදාහරණය: .dp 94771234567')
      targetJid = num + '@s.whatsapp.net'
    }
    if (!targetJid && !chat.endsWith('@g.us') && chat !== number + '@s.whatsapp.net') {
      targetJid = chat
    }
    if (!targetJid) return reply('🖼️ කාගේ dp එකද ඕනේ? .dp <number> දාන්න, නැත්නම් කෙනෙකුගේ message එකකට reply කරලා .dp දාන්න.')
    try {
      const url = await sock.profilePictureUrl(targetJid, 'image')
      await sock.sendMessage(chat, { image: { url }, caption: '📸 +' + targetJid.split('@')[0] }, { quoted: msg })
    } catch {
      await reply('❌ DP එක නෑ, නැත්නම් ගන්න බැහැ (privacy settings නිසා වෙන්න පුළුවන්).')
    }
    return
  }
  const key = [number, chat, own ? 'me' : (msg.key.participant || chat)].join('|')
  let waiting = pending.get(key)
  if (waiting && Date.now() > waiting.expires) {
    pending.delete(key)
    waiting = undefined
  }
  // .statusreact — හැම statusesවලටම react. on / off / <emoji> (එකක් හෝ ගොඩක්) / reset
  if (word === '.statusreact' && own && session) {
    const s = cfg(session)
    const spaceIdx = raw.indexOf(' ')
    const arg = spaceIdx === -1 ? '' : raw.slice(spaceIdx + 1).trim()
    const argLower = arg.toLowerCase()
    if (argLower === 'on' || argLower === 'off') {
      s.statusReact = argLower === 'on'
      await saveSettings(number, s)
      return reply(s.statusReact
        ? '✅ Status react දැන් ON. හැම status එකකටම react කරනවා.'
        : '⛔ Status react දැන් OFF.')
    }
    if (argLower === 'reset' || argLower === 'random') {
      s.statusEmoji = ''
      s.statusReact = true
      await saveSettings(number, s)
      return reply('🎲 දැන් random emoji වලින් react කරනවා (' + STATUS_REACT_EMOJIS.join(' ') + ').')
    }
    if (arg) {
      const emojis = [...new Intl.Segmenter().segment(arg)]
        .map(x => x.segment.trim())
        .filter(g => EMOJI.test(g))
        .slice(0, 5)
      if (!emojis.length) return reply('❌ Emoji එකක් දාන්න.\nඋදාහරණය: .statusreact ❤️\nගොඩක් නම්: .statusreact ❤️ 🔥 😍')
      s.statusEmoji = emojis.join(' ')
      s.statusReact = true
      await saveSettings(number, s)
      return reply('✅ හැම status එකකටම react කරන්නේ ' + s.statusEmoji +
        (emojis.length > 1 ? ' (ඒවා අතරින් random එකක්)' : '') + ' එකෙන්ම (ON).')
    }
    const pool = s.statusEmoji || ('random (' + STATUS_REACT_EMOJIS.join(' ') + ')')
    return reply('🎭 *Status React*\nතත්වය: ' + onOff(s.statusReact) + '\nEmoji: ' + pool +
      '\n\n.statusreact on / off\n.statusreact <emoji> (එකක් හෝ ගොඩක්)\n.statusreact reset')
  }
  // .statusview — statuses auto view on/off (account එකේ අයිතිකාරයාට විතරයි)
  if (word === '.statusview' && own && session) {
    const arg = text.split(/\s+/)[1]
    const s = cfg(session)
    if (arg === 'on' || arg === 'off') {
      s.statusSeen = arg === 'on'
      await saveSettings(number, s)
      return reply(s.statusSeen
        ? '✅ Status view දැන් ON. Contacts ගේ statuses auto view වෙනවා.'
        : '⛔ Status view දැන් OFF.')
    }
    return reply('👁️ *Status View*\nතත්වය: ' + onOff(s.statusSeen) + '\n\n.statusview on / .statusview off')
  }
  const download = raw.match(/^(\.(?:yt|ytdl|fb|play))(?:\s+([\s\S]+))?$/i)
  let command = download?.[1].toLowerCase()
  let query = (download?.[2] || '').trim()
  // Menu එකෙන් තෝරපු ගමන් link එක ඉල්ලනවා
  if (command && !query) {
    const sent = await reply(PROMPT[command])
    pending.set(key, { command, promptId: sent?.key?.id, expires: Date.now() + PENDING_MS })
    return
  }
  // ඉල්ලපු link එක / නම ආවද බලනවා
  if (!command && waiting && raw && msg.key.id !== waiting.promptId && !raw.startsWith('.')) {
    if (waiting.command === '.play' || /^https?:\/\/\S+$/i.test(raw)) {
      command = waiting.command
      query = raw
    }
  }
  // වෙන command එකක් ආවොත් ඉල්ලීම cancel
  if (command || raw.startsWith('.')) pending.delete(key)
  if (command) {
    // Link/නම පස්සේ එව්වොත් ඒකටත් react කරනවා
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
  if (text === '.pair') return reply('🔗 *BLACKED V7 Pair Site*\n' + PAIR_URL + '\n\nPair කරන්න invite code එකක් ඕනේ. Owner ගෙන් ගන්න.')
  // Account එකේ අයිතිකාරයාට විතරයි
  if (text === '.stop' && own) {
    await reply('⛔ Bot එක අයින් කරනවා. ආයුබෝවන්!')
    await removeSession(number)
    return
  }
  // Owner ට විතරයි
  if (text === '.users' && own && number === OWNER) {
    const list = [...sessions].map(([n, s]) => (s.connected ? '🟢 +' : '🔴 +') + n)
    return reply('*Users ' + list.length + '*\n' + list.join('\n'))
  }
  if (text === '.menu') {
    // .menu message එකට sticker reaction එකක්
    await stickerReact(sock, chat, msg).catch(err => console.error('Sticker error:', err.message))
    const jid = own
      ? sock.user.id
      : [msg.key.participantAlt, msg.key.participant, msg.key.remoteJidAlt, chat]
          .find(j => j?.endsWith('@s.whatsapp.net'))
    const now = new Date()
    const caption = [
      '╭───「 🤖 *BLACKED V7* 」',
      '│ 👤 නම: ' + ((own ? sock.user.name : msg.pushName) || 'User'),
      '│ 📱 Number: ' + (jid ? '+' + jid.split(':')[0].split('@')[0] : 'හොයාගන්න බැරි වුණා'),
      '│ 📅 දිනය: ' + now.toLocaleDateString('en-GB', { timeZone: 'Asia/Colombo' }),
      '│ 🕒 වේලාව: ' + now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Colombo' }),
      '╰──────────────'
    ].join('\n')
    let photo
    try {
      photo = readFileSync(new URL('./menu.jpg', import.meta.url))
    } catch {
      console.log('menu.jpg නෑ')
    }
    await sock.sendMessage(chat, photo ? { image: photo, caption } : { text: caption }, { quoted: msg })
    await sock.sendMessage(chat, menu)
  }
}
// ---------- Start ----------
async function loadSessions() {
  await mkdir(AUTH_DIR, { recursive: true })
  // කලින් තිබුණු එක session එක අලුත් folder එකට ගෙනියනවා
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
    const session = {
      number: entry.name,
      settings: await loadSettings(entry.name),
      log: await loadChatLog(entry.name)
    }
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
  if (!inviteOk(form.get('invite') || '')) return json(res, 401, { error: 'Invite code එක වැරදියි (නැත්නම් මිනිත්තු 15කින් ආයෙ try කරන්න)' })
  if (form.get('consent') !== 'yes') return json(res, 400, { error: 'කලින් එකඟ වෙන්න ඕනේ' })
  const number = toNumber(form.get('number'))
  if (!/^[1-9]\d{8,14}$/.test(number)) return json(res, 400, { error: 'Number එක හරියට දාන්න' })
  if (sessions.has(number)) return json(res, 409, { error: 'මේ number එක දැනටමත් pair වෙලා, නැත්නම් pair වෙමින් තියෙනවා' })
  if (number !== OWNER && sessions.size >= MAX_USERS) return json(res, 409, { error: 'Users limit එක පිරිලා' })
  const session = {
    isNew: true,
    ticket: randomUUID(),
    number,
    settings: { ...DEFAULT_SETTINGS },
    log: await loadChatLog(number)
  }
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
    json(res, 500, { error: 'Code එක ගන්න බැරි වුණා. ආයෙ try කරන්න.' })
  }
}
async function admin(form, res) {
  if (!adminOk(form.get('password') || '')) return json(res, 401, { error: 'Password එක වැරදියි' })
  const remove = form.get('remove')
  if (remove && sessions.has(toNumber(remove))) await removeSession(toNumber(remove))
  // Settings update — වෙනස් වුණොත් user ට WhatsApp එකෙන් දැනුම් දෙනවා
  const set = form.get('set')
  if (set && sessions.has(toNumber(set))) {
    const setNumber = toNumber(set)
    const target = sessions.get(setNumber)
    const key = form.get('key')
    const value = String(form.get('value') || '').trim()
    const settings = cfg(target)
    const before = describe(settings)
    if (key === 'seen') settings.seen = value === 'on'
    else if (key === 'statusSeen') settings.statusSeen = value === 'on'
    else if (key === 'statusReact') settings.statusReact = value === 'on'
    else if (key === 'statusEmoji') {
      const tokens = value.split(/\s+/).filter(Boolean)
      if (tokens.length > 5) return json(res, 400, { error: 'Emoji 5ට වඩා දාන්න බෑ' })
      if (!tokens.every(t => EMOJI.test(t))) return json(res, 400, { error: 'Emoji විතරයි දාන්න' })
      settings.statusEmoji = tokens.join(' ')
    } else if (key === 'antiDelete' && ['off', 'owner', 'chat'].includes(value)) settings.antiDelete = value
    else return json(res, 400, { error: 'Setting එක වැරදියි' })
    await saveSettings(setNumber, settings)
    if (describe(settings) !== before) {
      notifyUser(setNumber, '🔔 *Owner ඔයාගේ settings වෙනස් කළා*\n' + describe(settings) + '\n\nවෙනස් කරන්න: .privacy')
    }
    return json(res, 200, { ok: true })
  }
  // Reply (user ගේ account එකෙන්)
  const replyNumber = form.get('reply')
  if (replyNumber) {
    const number = toNumber(replyNumber)
    const to = String(form.get('to') || '').trim()
    const text = String(form.get('text') || '').trim()
    if (!/@(s\.whatsapp\.net|g\.us|lid)$/.test(to)) return json(res, 400, { error: 'Chat ID එක වැරදියි' })
    if (!text) return json(res, 400, { error: 'Reply හිස් වෙන්න බෑ' })
    if (text.length > 1000) return json(res, 400, { error: 'Reply 1000 characters ට වඩා වැඩි' })
    const target = sessions.get(number)
    if (!target?.connected || !target.sock) return json(res, 400, { error: 'User connected නැහැ' })
    try {
      await target.sock.sendMessage(to, { text })
    } catch (err) {
      return json(res, 500, { error: 'Send වුණේ නැහැ: ' + err.message })
    }
    console.log('✉️ Admin reply: +' + number + ' -> ' + to)
    notifyUser(number, '🔔 Owner ඔයාගේ account එකෙන් reply එකක් යැව්වා.')
    return json(res, 200, { ok: true })
  }
  // Message log view — number එකට බැඳුණු store එකෙන්ම ගන්නවා
  const view = form.get('view')
  if (view) {
    const viewNumber = toNumber(view)
    if (!chatLogs.has(viewNumber)) await loadChatLog(viewNumber)
    const messages = [...getChatLog(viewNumber)].reverse()
    console.log('👁️ Admin Msg view: +' + viewNumber + ' -> ' + messages.length + ' messages')
    return json(res, 200, { number: viewNumber, messages, log: messages, count: messages.length })
  }
  json(res, 200, {
    max: MAX_USERS,
    users: [...sessions].map(([number, s]) => ({
      number,
      connected: !!s.connected,
      name: s.profileName || null,
      photo: s.profilePic || null,
      settings: cfg(s),
      logCount: getChatLog(number).length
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
      if (body.length > 32768) req.destroy()
    })
    req.on('end', () => {
      const action = url.pathname === '/pair' ? pair : admin
      action(new URLSearchParams(body), res).catch(err => {
        console.error(err)
        json(res, 500, { error: 'Error එකක් වුණා' })
      })
    })
    return
  }
  if (url.pathname === '/status') {
    const ticket = url.searchParams.get('ticket')
    const mine = [...sessions.values()].find(s => ticket && s.ticket === ticket)
    return json(res, 200, { connected: !!mine?.connected })
  }
  // Admin page එකට password එක නැතුව යන්න බැහැ
  if (url.pathname === '/admin') {
    const [type, value = ''] = (req.headers.authorization || '').split(' ')
    const password = Buffer.from(value, 'base64').toString().replace(/^[^:]*:/, '')
    if (type !== 'Basic' || !adminOk(password)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Owner"', 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end('Password ඕනේ')
    }
  }
  const page = pages[url.pathname]
  res.writeHead(page ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(page || 'Not found')
}).listen(PORT, () => console.log(`Web site: http://localhost:${PORT}`))
await loadSessions()
