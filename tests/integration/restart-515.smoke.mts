import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import {
  makeSocket, createMemoryAuthState, createNodeCodec, NoiseHandler, ProtoWriter, readProto, protoBytes, sharedKey, generateKeyPair,
  authJsonReplacer, authJsonReviver, createLogger, hmacSha256, getChild, getDisconnectCode, DisconnectReason, isRestartRequired,
  type MessageCodec, type BinaryNode,
} from '../../src/index.ts'
import { WA_ADV_ACCOUNT_SIG_PREFIX } from '../../src/auth/pairing-handshake.ts'
import { decode, encode } from '../../proto/index.ts'
import { sign } from '../../src/crypto/key-utils.ts'
const { WebSocketServer } = createRequire(import.meta.url)('ws')
const ok = (n: string) => console.log(n, 'ok')
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(pred: () => boolean, ms = 3000, what = 'kondisi') { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) throw new Error(`timeout menunggu ${what}`); await wait(10) } }
const codec: MessageCodec = { encode: (c) => Buffer.from(JSON.stringify(c, authJsonReplacer)), decode: (b) => JSON.parse(Buffer.from(b).toString(), authJsonReviver) }
const nodeCodec = createNodeCodec()

// Regresi Error 515 (Stream Errored / Restart Required) tepat setelah pairing.
interface Conn { id: number; ws: any; got: BinaryNode[]; send(n: BinaryNode): void; payload?: Buffer; clientStatic?: Buffer }
function startServer(onNode: (node: BinaryNode, c: Conn) => void | Promise<void>, opts: { autoSuccess?: boolean } = {}) {
  const wss = new WebSocketServer({ port: 0 }); const conns: Conn[] = []
  const serverStatic = generateKeyPair(); const frame = (p: Uint8Array) => { const h = Buffer.alloc(3); h.writeUIntBE(p.length, 0, 3); return Buffer.concat([h, p]) }
  wss.on('connection', (ws: any) => {
    let buf = Buffer.alloc(0), intro = false, step = 0, noise: NoiseHandler
    const conn: Conn = { id: conns.length + 1, ws, got: [], send: (n) => ws.send(frame(noise.encrypt(nodeCodec.encode(n)))) }; conns.push(conn)
    ws.on('message', (d: Buffer) => {
      buf = Buffer.concat([buf, d]); if (!intro) { if (buf.length < 4) return; buf = buf.subarray(4); intro = true }
      while (buf.length >= 3) {
        const len = buf.readUIntBE(0, 3); if (buf.length < 3 + len) return
        const payload = buf.subarray(3, 3 + len); buf = buf.subarray(3 + len)
        if (step === 0) {
          const eph = generateKeyPair(); const hello = protoBytes(readProto(protoBytes(readProto(payload), 2)!), 1)!
          noise = new NoiseHandler(eph, { role: 'responder', remoteEphemeral: hello }); noise.authenticate(eph.public); noise.mixIntoKey(sharedKey(eph.private, hello))
          const encStatic = noise.encrypt(serverStatic.public); noise.mixIntoKey(sharedKey(serverStatic.private, hello)); const cert = noise.encrypt(Buffer.from('cert'))
          ws.send(frame(new ProtoWriter().bytes(3, new ProtoWriter().bytes(1, eph.public).bytes(2, encStatic).bytes(3, cert).toBuffer()).toBuffer())); (conn as any).eph = eph; step = 1
        } else if (step === 1) {
          const fin = readProto(protoBytes(readProto(payload), 4)!); conn.clientStatic = noise.decrypt(protoBytes(fin, 1)!)
          noise.mixIntoKey(sharedKey((conn as any).eph.private, conn.clientStatic)); conn.payload = noise.decrypt(protoBytes(fin, 2)!); noise.finishInit(); step = 2
          if (opts.autoSuccess !== false) conn.send({ tag: 'success', attrs: { t: '1700000000' } })
        } else { const node = nodeCodec.decode(noise.decrypt(payload)); conn.got.push(node); void onNode(node, conn) }
      }
    })
  })
  return new Promise<{ url: string; conns: Conn[]; close(): void }>((r) => wss.on('listening', () => r({ url: `ws://127.0.0.1:${wss.address().port}`, conns, close: () => wss.close() })))
}


const JID = '6281234567890:5@s.whatsapp.net'

/** pair-success sah: HMAC ADV + tanda tangan akun (sama seperti server WhatsApp). */
function pairSuccessFor(creds: any): BinaryNode {
  const accountKey = generateKeyPair()
  const deviceDetails = Buffer.from(encode('ADVDeviceIdentity', { rawId: 1, timestamp: 1700000000, keyIndex: 3 }))
  const accountSignature = sign(accountKey.private, Buffer.concat([WA_ADV_ACCOUNT_SIG_PREFIX, deviceDetails, creds.signedIdentityKey.public]))
  const details = Buffer.from(encode('ADVSignedDeviceIdentity', { details: deviceDetails, accountSignatureKey: accountKey.public, accountSignature }))
  const identity = Buffer.from(encode('ADVSignedDeviceIdentityHMAC', { details, hmac: hmacSha256(Buffer.from(creds.advSecretKey, 'base64'), details) }))
  return { tag: 'iq', attrs: { id: 'PS1', type: 'set' }, content: [{ tag: 'pair-success', attrs: {}, content: [
    { tag: 'device-identity', attrs: {}, content: identity }, { tag: 'platform', attrs: { name: 'smba' } },
    { tag: 'device', attrs: { jid: JID, lid: '99887766@lid' } }, { tag: 'biz', attrs: { name: 'AstraBot' } }] }] } as BinaryNode
}

// 1. pairing sukses -> 515 -> kredensial TERSIMPAN dulu -> restart bersih memakai payload LOGIN
{
  const order: string[] = []
  const auth = createMemoryAuthState()
  const origSave = auth.saveCreds
  let savedSnapshot: any
  auth.saveCreds = async () => { savedSnapshot = { registered: auth.state.creds.registered, me: auth.state.creds.me?.id }; order.push('save'); return origSave() }
  const srv = await startServer((n, c) => {
    if (n.tag === 'iq' && n.attrs.id === 'PS1') { order.push('reply'); c.send({ tag: 'stream:error', attrs: { code: '515' }, content: [{ tag: 'xml-not-well-formed', attrs: {} }] } as BinaryNode); return }
  }, { autoSuccess: false })
  const cl = makeSocket({ url: srv.url, auth, codec, markOnlineOnConnect: false, store: false, postLogin: false, keepAliveIntervalMs: 60_000, reconnect: { restartDelayMs: 20, initialDelayMs: 20, jitter: 0 } })
  const closes: Array<number | undefined> = []; cl.ev.on('connection.update', (u) => { if (u.connection === 'close') closes.push(getDisconnectCode(u.lastDisconnect?.error)) })
  const qrs: string[] = []; cl.ev.on('connection.update', (u) => { if (u.qr) qrs.push(u.qr) })
  await cl.connect(); await until(() => srv.conns[0]?.payload !== undefined, 3000, 'handshake')
  assert.equal(decode('ClientPayload', srv.conns[0]!.payload!).passive, false) // registrasi
  srv.conns[0]!.send({ tag: 'iq', attrs: { id: 'P1', type: 'set', from: 's.whatsapp.net' }, content: [{ tag: 'pair-device', attrs: {}, content: [{ tag: 'ref', attrs: {}, content: Buffer.from('REF-AAA') }] }] })
  await until(() => qrs.length >= 1, 3000, 'qr')
  srv.conns[0]!.send(pairSuccessFor(auth.state.creds))
  await until(() => srv.conns.length === 2 && srv.conns[1]!.payload !== undefined, 4000, 'restart setelah 515')
  assert.ok(order.indexOf('save') >= 0 && order.indexOf('save') < order.indexOf('reply'), `kredensial harus tersimpan sebelum balasan: ${order.join(',')}`)
  assert.deepEqual(savedSnapshot, { registered: true, me: JID })
  const login = decode('ClientPayload', srv.conns[1]!.payload!); assert.equal(login.passive, true); assert.equal(Number(login.username), 6281234567890); assert.equal(login.device, 5)
  srv.conns[1]!.send({ tag: 'success', attrs: { t: '1700000000' } })
  await until(() => cl.state.status === 'open', 3000, 'open lagi'); assert.deepEqual(closes, [DisconnectReason.restartRequired]); assert.equal(srv.conns.length, 2)
  await wait(150); assert.equal(srv.conns.length, 2, 'tidak boleh ada loop restart')
  assert.equal(isRestartRequired(new (await import('../../src/index.ts')).ConnectionError('x', { statusCode: 515 })), true)
  await cl.end(); cl.dispose(); srv.close(); ok('1. pair-success -> 515: creds tersimpan sebelum balasan, restart sekali dengan payload login')
}

// 2. 515 beruntun tanpa pernah open -> dibatasi (backoff), tidak berputar tanpa henti
{
  const srv = await startServer((_n, _c) => {}, { autoSuccess: false })
  const cl = makeSocket({ url: srv.url, auth: createMemoryAuthState(), codec, markOnlineOnConnect: false, store: false, postLogin: false, reconnect: { restartDelayMs: 5, maxRestartAttempts: 3, initialDelayMs: 150, factor: 1, jitter: 0, maxAttempts: 2 } })
  const sched: Array<{ attempt: number; delayMs: number }> = []; cl.reconnect!.events.on('reconnect.scheduled', (e) => sched.push({ attempt: e.attempt, delayMs: e.delayMs }))
  let giveUp = false; cl.reconnect!.events.on('reconnect.giveup', () => { giveUp = true })
  srv.close = srv.close; let n = 0
  const origConns = srv.conns
  const timer = setInterval(() => { while (n < origConns.length) { const c = origConns[n++]!; setTimeout(() => { try { c.send({ tag: 'stream:error', attrs: { code: '515' } } as BinaryNode) } catch {} }, 30) } }, 5)
  await cl.connect().catch(() => undefined)
  await until(() => giveUp, 6000, 'giveup')
  clearInterval(timer)
  const fast = sched.filter((s) => s.delayMs <= 5).length; assert.equal(fast, 3, `maks 3 restart cepat, dapat ${fast}`)
  assert.ok(sched.some((s) => s.delayMs === 150 && s.attempt >= 1), 'restart ke-4 dst memakai backoff')
  await cl.end(); cl.dispose(); srv.close(); ok('2. 515 beruntun dibatasi: restart cepat maks N kali lalu backoff + giveup')
}

// 3. stream:error tanpa code bukan 515 (tidak memicu restart instan tanpa hitungan)
{
  const srv = await startServer(() => {}, { autoSuccess: true })
  const cl = makeSocket({ url: srv.url, auth: createMemoryAuthState(), codec, markOnlineOnConnect: false, store: false, postLogin: false, reconnect: { initialDelayMs: 100, jitter: 0, restartDelayMs: 1 } })
  const codes: Array<number | undefined> = []; cl.ev.on('connection.update', (u) => { if (u.connection === 'close') codes.push(getDisconnectCode(u.lastDisconnect?.error)) })
  await cl.connect(); await cl.waitForOpen(3000)
  srv.conns[0]!.send({ tag: 'stream:error', attrs: {}, content: [{ tag: 'ack', attrs: {} }] } as BinaryNode)
  await until(() => codes.length === 1, 3000, 'close'); assert.equal(codes[0], DisconnectReason.connectionClosed)
  await until(() => srv.conns.length === 2 && cl.state.status === 'open', 4000, 'reconnect dengan backoff')
  await cl.end(); cl.dispose(); srv.close(); ok('3. stream:error tanpa code -> connectionClosed (backoff), bukan restartRequired')
}
console.log('ALL OK')
process.exit(0)
