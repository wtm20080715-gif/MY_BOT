import http from 'node:http'
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createHash, timingSafeEqual } from 'node:crypto'
import makeWASocket, { useMultiFileAuthState, DisconnectReason, Browsers, getInteractiveResponse } from '@whiskeysockets/baileys'
import pino from 'pino'

const PORT = process.env.PORT || 3000
const PASSWORD = process.env.ADMIN_PASSWORD
const AUTH_DIR = process.env.AUTH_DIR || './auth'

if (!PASSWORD || PASSWORD.length < 8) {
  console.error('ADMIN_PASSWORD eka set karanna (akuru 8kata wada).')
  process.exit(1)
}

let sock
let status = 'Patan gannawa...'
let readyToPair = false
let fails = 0
let lockedUntil = 0

const clearAuth = () => rm(AUTH_DIR, { recursive: true, force: true })

// ---------- Popup menu ----------
const menu = {
  list: {
    title: '🤖 BLACKED V7',
    body: 'WELCOME 👋 Pahala button eka obala command ekak thoranna.',
    footer: 'BLACKED V7',
    buttonText: '📋 Menu eka balanna',
    sections: [
      {
        title: 'Commands',
        rows: [
          { id: '.ping', title: '🏓 Ping', description: 'Bot wada da balanna' },
          { id: '.time', title: '🕒 Time', description: 'Lankawe welawa' },
          { id: '.about', title: 'ℹ️ About', description: 'Bot gana' }
        ]
      }
    ]
  }
}

// ---------- WhatsApp ----------
async function startBot() {
  let { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)

  // Kalin pairing ekak bage nawathila nam, aluthen patan gannawa
  if (!state.creds.account && state.creds.me) {
    await clearAuth()
    ;({ state, saveCreds } = await useMultiFileAuthState(AUTH_DIR))
  }

  sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.macOS('Chrome'),
    markOnlineOnConnect: false
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      readyToPair = true
      status = 'Pair karanna ready'
    }

    if (connection === 'open') {
      readyToPair = false
      status = 'Connected ✅'
      console.log('Bot connected')

      // Aluthen pair unama admin ta message ekak (eka parak vitharai)
      try {
        const { writeFile } = await import('node:fs/promises')
        await writeFile(AUTH_DIR + '/notified', '1', { flag: 'wx' })
        const me = sock.user.id.split(':')[0].split('@')[0]
        const admin = process.env.ADMIN_NUMBER || me
        await sock.sendMessage(admin + '@s.whatsapp.net', { text: '✅ MY BOT pair una!\nNumber: ' + me })
      } catch (err) {
        if (err.code !== 'EEXIST') console.error('Notify error:', err.message)
      }
    }

    if (connection === 'close') {
      readyToPair = false
      const code = lastDisconnect?.error?.output?.statusCode
      console.log('Connection closed:', code)

      if (code === DisconnectReason.connectionReplaced) {
        status = 'Wena thanaka me session eka open wela. Bot eka restart karanna.'
        return
      }
      if (code === DisconnectReason.loggedOut) await clearAuth()

      status = 'Aye connect wenawa...'
      const wait = code === DisconnectReason.restartRequired ? 0 : 5000
      setTimeout(run, wait)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return

    for (const msg of messages) {
      if (!msg.message) continue

      const chat = msg.key.remoteJid
      if (chat === 'status@broadcast') continue

      // Popup menu eken select karana eka, naththam type karana command eka
      const selected = getInteractiveResponse(msg)?.id
      const text = (selected || msg.message.conversation || msg.message.extendedTextMessage?.text || '')
        .trim()
        .toLowerCase()

      if (text === '.menu') {
        try {
          // User ge visthara
          const own = msg.key.fromMe
          const jid = own
            ? sock.user.id
            : [msg.key.participantAlt, msg.key.participant, msg.key.remoteJidAlt, chat]
                .find(j => j?.endsWith('@s.whatsapp.net'))
          const number = jid ? '+' + jid.split(':')[0].split('@')[0] : 'Hoyaganna bari'
          const name = (own ? sock.user.name : msg.pushName) || 'User'
          const now = new Date()
          const caption = [
            '╭───「 🤖 *BLACKED V7* 」',
            '│ 👤 Nama: ' + name,
            '│ 📱 Number: ' + number,
            '│ 📅 Dawasa: ' + now.toLocaleDateString('en-GB', { timeZone: 'Asia/Colombo' }),
            '│ 🕒 Welawa: ' + now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Colombo' }),
            '╰──────────────'
          ].join('\n')

          let photo
          try {
            photo = readFileSync(new URL('./menu.jpg', import.meta.url))
          } catch {
            console.log('menu.jpg naha, text eka vitharak yawanawa')
          }
          await sock.sendMessage(chat, photo ? { image: photo, caption } : { text: caption }, { quoted: msg })
          await sock.sendMessage(chat, menu)
        } catch (err) {
          console.error('Menu error:', err.message)
        }
        continue
      }

      // ---- Oyage commands methanata ekathu karanna ----
      let reply
      if (text === '.ping') reply = 'pong 🏓'
      else if (text === '.time') reply = '🕒 ' + new Date().toLocaleString('en-GB', { timeZone: 'Asia/Colombo' })
      else if (text === '.about') reply = '🤖 *MY BOT*\nStatus: Online ✅'

      if (reply) {
        try {
          await sock.sendMessage(chat, { text: reply }, { quoted: msg })
        } catch (err) {
          console.error('Send error:', err.message)
        }
      }
    }
  })
}

function run() {
  startBot().catch(err => {
    console.error(err)
    setTimeout(run, 10000)
  })
}

// ---------- Web site ----------
const hash = s => createHash('sha256').update(s).digest()
const passwordOk = p => timingSafeEqual(hash(p), hash(PASSWORD))

const page = readFileSync(new URL('./index.html', import.meta.url))

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

const send = (res, code, error) => json(res, code, { error })

async function pair(form, res) {
  if (Date.now() < lockedUntil) return send(res, 429, 'Waradi password wadi. Vinadi 15kin try karanna.')

  if (!passwordOk(form.get('password') || '')) {
    if (++fails >= 5) {
      lockedUntil = Date.now() + 15 * 60 * 1000
      fails = 0
    }
    return send(res, 401, 'Password waradiyi')
  }
  fails = 0

  const number = (form.get('number') || '').replace(/\D/g, '').replace(/^0(?=\d{9}$)/, '94')
  if (!/^[1-9]\d{8,14}$/.test(number)) return send(res, 400, 'Country code ekka number eka danna (94...)')
  if (!readyToPair) return send(res, 409, 'Thama ready nae, naththam dan connect wela. Status eka balanna.')

  try {
    const code = await sock.requestPairingCode(number)
    json(res, 200, { code: code.match(/.{1,4}/g).join('-') })
  } catch (err) {
    console.error(err)
    send(res, 500, 'Code eka ganna bari una. Aye try karanna.')
  }
}

http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/pair') {
    let body = ''
    req.on('data', chunk => {
      body += chunk
      if (body.length > 2000) req.destroy()
    })
    req.on('end', () => pair(new URLSearchParams(body), res))
    return
  }
  if (req.url === '/status') return json(res, 200, { status, connected: status.startsWith('Connected') })
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  res.end(page)
}).listen(PORT, () => console.log(`Web site: http://localhost:${PORT}`))

run()
