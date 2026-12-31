import http from 'node:http'
import { rm } from 'node:fs/promises'
import { createHash, timingSafeEqual } from 'node:crypto'
import makeWASocket, { useMultiFileAuthState, DisconnectReason, Browsers } from '@whiskeysockets/baileys'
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
      if (!msg.message || msg.key.fromMe) continue

      const chat = msg.key.remoteJid
      if (chat === 'status@broadcast') continue

      const text = (msg.message.conversation || msg.message.extendedTextMessage?.text || '')
        .trim()
        .toLowerCase()

      // ---- Oyage commands methanata ekathu karanna ----
      let reply
      if (text === '.ping') reply = 'pong 🏓'
      else if (text === '.menu') reply = '*MY BOT*\n.ping\n.time\n.menu'
      else if (text === '.time') reply = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Colombo' })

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

const page = (message = '') => `<!doctype html>
<html lang="si">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MY BOT Pairing</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0d1117; color: #e6edf3; display: flex; justify-content: center; padding: 40px 16px; margin: 0; }
  main { width: 100%; max-width: 360px; }
  input, button { width: 100%; box-sizing: border-box; padding: 12px; margin: 6px 0; border-radius: 8px; border: 1px solid #30363d; font-size: 16px; }
  input { background: #161b22; color: #e6edf3; }
  button { background: #25d366; color: #04210f; font-weight: bold; border: 0; cursor: pointer; }
  .msg { font-size: 22px; text-align: center; margin: 16px 0; }
  a { color: #58a6ff; }
</style>
</head>
<body>
<main>
  <h1>MY BOT</h1>
  <p>Status: <b>${status}</b> · <a href="/">Refresh</a></p>
  <p class="msg">${message}</p>
  <form method="post" action="/pair">
    <input type="password" name="password" placeholder="Admin password" required>
    <input type="tel" name="number" placeholder="94771234567" required>
    <button>Pairing code ganna</button>
  </form>
  <p>WhatsApp → Linked devices → Link a device → Link with phone number instead</p>
</main>
</body>
</html>`

function send(res, code, message) {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(page(message))
}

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

  const number = (form.get('number') || '').replace(/\D/g, '')
  if (!/^[1-9]\d{8,14}$/.test(number)) return send(res, 400, 'Country code ekka number eka danna (94...)')
  if (!readyToPair) return send(res, 409, 'Thama ready nae, naththam dan connect wela. Status eka balanna.')

  try {
    const code = await sock.requestPairingCode(number)
    send(res, 200, `Code: <b>${code.match(/.{1,4}/g).join('-')}</b>`)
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
  send(res, 200)
}).listen(PORT, () => console.log(`Web site: http://localhost:${PORT}`))

run()
