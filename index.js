import http from 'node:http'
import { readFileSync } from 'node:fs'
import { readdir, readFile, mkdir, rename, rm } from 'node:fs/promises'
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto'
import makeWASocket, { useMultiFileAuthState, DisconnectReason, Browsers, getInteractiveResponse } from '@whiskeysockets/baileys'
import * as baileys from '@whiskeysockets/baileys'
import pino from 'pino'

const PORT = process.env.PORT || 3000
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ''
const INVITE_CODE = process.env.INVITE_CODE || ''
const PAIR_URL = process.env.PAIR_URL || 'https://2eagf0g9v2xq-production-fsc13ox8.us-central1.suga.run'
const AUTH_DIR = process.env.AUTH_DIR || './auth'
const MAX_USERS = Number(process.env.MAX_USERS) || 3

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
const dirOf = number => AUTH_DIR + '/' + number

// ---------- Popup menu ----------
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
          { id: '.about', title: 'ℹ️ About', description: 'Bot gana' },
          { id: '.stop', title: '⛔ Stop', description: 'Mage number eken bot eka ain karanna' }
        ]
      }
    ]
  }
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
    logger: pino({ level: 'silent' }),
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

// ---------- Commands ----------
async function handle(number, sock, msg) {
  if (!msg.message) return
  const chat = msg.key.remoteJid
  if (chat === 'status@broadcast') return

  const selected = getInteractiveResponse(msg)?.id
  const text = (selected || msg.message.conversation || msg.message.extendedTextMessage?.text || '')
    .trim()
    .toLowerCase()

  const own = msg.key.fromMe
  const session = sessions.get(number)
  if (session && (msg.message.conversation || msg.message.extendedTextMessage?.text)) {
    logMessage(session, own ? 'oyama' : (msg.pushName || 'kenek'), text || '(message)')
  }
  const reply = t => sock.sendMessage(chat, { text: t }, { quoted: msg })

  if (text === '.ping') return reply('pong 🏓')
  if (text === '.time') return reply('🕒 ' + new Date().toLocaleString('en-GB', { timeZone: 'Asia/Colombo' }))
  if (text === '.about') return reply('🤖 *MY BOT*\nOwner: +' + OWNER + '\nStatus: Online ✅')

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
    const session = {}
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

  const session = { isNew: true, ticket: randomUUID() }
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
      photo: s.profilePic || null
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
