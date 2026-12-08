import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSockExtras, createProtoMessageCodec, generateMessageContent, parseChannelCode, parseChannelUrl, ChannelManager, DEFAULT_CHANNEL_QUERY_IDS,
  renderRichHtml, buildRichMessage, htmlToWhatsApp, streamAiResponse, splitForStreaming, AI_BOT_NODE, isAnimatedWebp, prepareAnimatedSticker,
  getMediaType, getMessageType, getContentType, normalizeMessageContent, extractStickerAudio, extractMedia, attachContextInfo,
  type AiStreamDeps, type BinaryNode, type WAMessage, type MessageKey,
} from '../../src/index.ts'
const ok = (n: string) => console.log(n, 'ok')
const codec = createProtoMessageCodec()
const roundTrip = (c: any) => codec.decode(codec.encode(c)) as any

// ------------------------------------------------------------ 1. Rich Message (HTML)
{
  assert.equal(htmlToWhatsApp('<b>Halo</b> <i>dunia</i> <s>coret</s> <code>x = 1</code>'), '*Halo* _dunia_ ~coret~ `x = 1`')
  assert.equal(htmlToWhatsApp('<b> spasi </b>x'), '*spasi* x')                                   // spasi dipindah keluar penanda
  assert.equal(htmlToWhatsApp('<b><strong>dobel</strong></b>'), '*dobel*')                       // penanda sama tidak bersarang
  assert.equal(htmlToWhatsApp('<b>tebal <i>miring</i></b>'), '*tebal _miring_*')
  assert.equal(htmlToWhatsApp('<code><b>x</b></code>'), '`x`')                                   // monospace tanpa penanda lain
  assert.equal(htmlToWhatsApp('A<br>B<br/>C'), 'A\nB\nC')
  assert.equal(htmlToWhatsApp('<p>satu</p><p>dua &amp; &lt;3&gt; &#128512;</p>'), 'satu\n\ndua & <3> 😀')
  assert.equal(htmlToWhatsApp('<ul><li>a</li><li>b<ul><li>c</li></ul></li></ul><ol start="3"><li>x</li><li>y</li></ol>'), '• a\n• b\n  • c\n\n3. x\n4. y')
  assert.equal(htmlToWhatsApp('<pre>function a() {\n  return 1\n}</pre>'), '```\nfunction a() {\n  return 1\n}\n```')
  assert.equal(htmlToWhatsApp('<table><caption>Harga</caption><tr><th>Menu</th><th>Rp</th></tr><tr><td>Kopi <b>susu</b></td><td>18k</td></tr><tr><td>Teh</td><td>8k</td></tr></table>'), '*Harga*\n```\nMenu      | Rp\n----------+----\nKopi susu | 18k\nTeh       | 8k\n```')
  assert.equal(htmlToWhatsApp('a<table><tbody><tr><td>x</td></tr></tbody></table>b'), 'a\n```\nx\n```\nb')
  assert.equal(htmlToWhatsApp('<table></table>ok'), 'ok')
  assert.equal(htmlToWhatsApp('<script>alert(1)</script><style>.a{}</style>aman'), 'aman')
  assert.equal(htmlToWhatsApp('<blockquote>kutip<br>dua</blockquote>'), '> kutip\n> dua')
  const r = renderRichHtml('Lihat <a href="https://example.com/a?b=1&amp;c=2">situs</a>, <a href="https://x.id">https://x.id</a>, <a href="javascript:alert(1)">jahat</a>')
  assert.equal(r.text, 'Lihat situs (https://example.com/a?b=1&c=2), https://x.id, jahat')
  assert.deepEqual(r.links, [{ text: 'situs', url: 'https://example.com/a?b=1&c=2' }, { text: 'https://x.id', url: 'https://x.id' }])   // javascript: tidak pernah jadi tautan
  assert.throws(() => buildRichMessage({ html: '   ' }), /kosong/)
  assert.deepEqual(buildRichMessage({ html: '<b>Hi</b>', mentions: ['6281@s.whatsapp.net'] }), { text: '*Hi*', mentions: ['6281@s.whatsapp.net'] })
  const inter = buildRichMessage({ html: '<b>Promo</b> <a href="https://a.id">Beli</a> <a href="https://b.id">Info</a> <a href="https://c.id">Lagi</a> <a href="https://d.id">Ekstra</a>', linkButtons: true, footer: '<i>Astra</i>', title: '<b>Hai</b>', buttons: [{ type: 'reply', text: 'OK', id: 'ok' }] }) as any
  assert.equal(inter.interactive.footer, '_Astra_'); assert.equal(inter.interactive.header.title, '*Hai*')
  assert.deepEqual(inter.interactive.buttons.map((b: any) => b.text), ['OK', 'Beli', 'Info', 'Lagi'])                   // maks. 3 tombol URL
  assert.match(inter.interactive.body, /Ekstra: https:\/\/d\.id/)                                                         // sisanya tetap terbaca di isi
  const content = roundTrip(generateMessageContent(inter)); assert.equal(content.interactiveMessage.body.text.startsWith('*Promo*'), true)
  assert.equal(JSON.parse(content.interactiveMessage.nativeFlowMessage.buttons[1].buttonParamsJson).url, 'https://a.id')
  ok('1. Rich Message HTML: format, daftar, tautan aman, tombol URL, round-trip protobuf')
}

// ------------------------------------------------------------ 2. Channel: URL, info, create
{
  for (const [input, code, msg] of [
    ['https://whatsapp.com/channel/0029VaABCdef12', '0029VaABCdef12', undefined],
    ['https://www.whatsapp.com/channel/0029VaABCdef12/123?mode=wwt', '0029VaABCdef12', '123'],
    ['  whatsapp.com/channel/0029VaABCdef12#x ', '0029VaABCdef12', undefined],
    ['cek ini https://whatsapp.com/channel/0029VaABCdef12 ya', '0029VaABCdef12', undefined],
    ['0029VaABCdef12', '0029VaABCdef12', undefined],
  ] as const) { const p = parseChannelUrl(input); assert.equal(p.code, code); assert.equal(p.messageServerId, msg); assert.equal(p.url, `https://whatsapp.com/channel/${code}`); assert.equal(parseChannelCode(input), code) }
  for (const bad of ['', 'https://example.com/channel/abc12345', 'https://chat.whatsapp.com/ABCDEFGHIJ', 'abc']) assert.throws(() => parseChannelUrl(bad), /tidak valid/)

  const sent: BinaryNode[] = []
  const mex = (data: any) => ({ tag: 'iq', attrs: {}, content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data })) }] }) as BinaryNode
  const meta = { id: '120363999@newsletter', state: { type: 'ACTIVE' }, thread_metadata: { name: { text: 'Kanal Astra' }, description: { text: 'Deskripsi' }, invite: '0029VaABCdef12', subscribers_count: '1234', verification: 'VERIFIED', creation_time: '1700000000', picture: { direct_path: '/v/pic.jpg' } }, viewer_metadata: { role: 'GUEST' } }
  let created = false
  const channels = new ChannelManager({ query: async (n) => { sent.push(n); const q = n.content![0] as BinaryNode; return q.attrs.query_id === DEFAULT_CHANNEL_QUERY_IDS.create ? ((created = true), mex({ xwa2_newsletter_create: meta })) : mex(q.attrs.query_id === DEFAULT_CHANNEL_QUERY_IDS.update ? { xwa2_newsletter_update: meta } : { xwa2_newsletter: meta }) }, sendNode: async () => {}, generateTag: () => 'T', codec })
  const info = await channels.info('https://whatsapp.com/channel/0029VaABCdef12/55?x=1')
  assert.deepEqual([info.id, info.name, info.description, info.subscribers, info.verified, info.url, info.pictureUrl], ['120363999@newsletter', 'Kanal Astra', 'Deskripsi', 1234, true, 'https://whatsapp.com/channel/0029VaABCdef12', 'https://pps.whatsapp.net/v/pic.jpg'])
  const q = JSON.parse(Buffer.from((sent[0]!.content![0] as BinaryNode).content as Buffer).toString()); assert.deepEqual(q.variables.input, { key: '0029VaABCdef12', type: 'INVITE', view_role: 'GUEST' })
  assert.equal((sent[0]!.content![0] as BinaryNode).attrs.query_id, DEFAULT_CHANNEL_QUERY_IDS.metadata)
  const own = new ChannelManager({ query: async (n) => { sent.push(n); return mex({ x: meta }) }, sendNode: async () => {}, generateTag: () => 'T', codec, queryIds: { metadata: 'CUSTOM' } })   // ID pengguna menimpa bawaan
  await own.info('0029VaABCdef12'); assert.equal((sent.at(-1)!.content![0] as BinaryNode).attrs.query_id, 'CUSTOM')
  const missing = new ChannelManager({ query: async () => mex({ x: null }), sendNode: async () => {}, generateTag: () => 'T', codec })
  await assert.rejects(missing.info('0029VaABCdef12'), (e: any) => e.code === 'ERR_CHANNEL_NOT_FOUND')

  // createChannel lewat fasad: foto JPEG dipasang lewat operasi update
  let jpeg: Buffer
  try {
    const sharp = (await import('sharp')).default
    jpeg = await sharp({ create: { width: 96, height: 64, channels: 3, background: '#c33' } }).jpeg().toBuffer()
  } catch {
    jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 1)])   // tanpa sharp: byte JPEG dipakai apa adanya
  }
  const core: any = { channels, media: { readSource: async (s: any) => Buffer.from(s.buffer) }, config: { logger: { warn() {} } } }
  const extras = createSockExtras(core, (async () => ({})) as any)
  sent.length = 0
  const made = await extras.createChannel('  Kanal Astra ', { description: 'Deskripsi', picture: jpeg })
  assert.equal(made.id, '120363999@newsletter'); assert.equal(made.pictureUpdated, true); assert.equal(made.url, 'https://whatsapp.com/channel/0029VaABCdef12'); assert.ok(created)
  const createVars = JSON.parse(Buffer.from((sent[0]!.content![0] as BinaryNode).content as Buffer).toString()).variables.input; assert.equal(createVars.name, 'Kanal Astra')
  const upd = JSON.parse(Buffer.from((sent[1]!.content![0] as BinaryNode).content as Buffer).toString()).variables; assert.equal(upd.newsletter_id, '120363999@newsletter'); assert.deepEqual([...Buffer.from(upd.updates.picture, 'base64').subarray(0, 2)], [0xff, 0xd8])   // JPEG (dikecilkan/dipotong sharp bila terpasang)
  await assert.rejects(extras.createChannel('   '), /kosong/)
  // gaya Baileys: newsletterCreate(nama, deskripsi, reaksi, foto) + removePicture
  sent.length = 0
  const viaBaileysStyle: any = await (extras as any).newsletterCreate('Kanal B', 'D', 'ALL', jpeg); assert.equal(viaBaileysStyle.pictureUpdated, true); assert.equal(viaBaileysStyle.id, '120363999@newsletter')
  sent.length = 0; await (extras as any).newsletterRemovePicture('120363999@newsletter'); assert.equal(JSON.parse(Buffer.from((sent[0]!.content![0] as BinaryNode).content as Buffer).toString()).variables.updates.picture, '')
  await assert.rejects(extras.createChannel('X', { picture: Buffer.from('bukan gambar sama sekali') }), (e: any) => e.code === 'ERR_VALIDATION' || e.code === 'ERR_MEDIA_UNSUPPORTED')
  // create: bentuk permintaan baru ditolak (Bad Request) → otomatis jatuh ke bentuk lama
  {
    const seen: string[] = []
    const err = (m: string) => ({ tag: 'iq', attrs: {}, content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ errors: [{ message: m }] })) }] }) as BinaryNode
    const shapeOf = (n: BinaryNode) => Object.keys(JSON.parse(Buffer.from((n.content![0] as BinaryNode).content as Buffer).toString()).variables)[0]!
    const fb = new ChannelManager({ query: async (n) => { const k = shapeOf(n); seen.push(k); return k === 'newsletter_input' && seen.length >= 3 ? mex({ xwa2_newsletter_create: meta }) : err('Bad Request') }, sendNode: async () => {}, generateTag: () => 'T', codec })
    const m = await fb.create('Kanal', 'Desk'); assert.equal(m?.id, '120363999@newsletter'); assert.deepEqual(seen, ['input', 'input', 'newsletter_input'])
    // semua bentuk ditolak → satu error jelas yang menyebut Doc-ID
    const dead = new ChannelManager({ query: async () => err('Bad Request'), sendNode: async () => {}, generateTag: () => 'T', codec })
    await assert.rejects(dead.create('Kanal'), (e: any) => /ditolak server pada 4 bentuk/.test(e.message) && /channelQueryIds\.create/.test(e.message) && e.data.operation === 'create' && e.data.attempts.length === 4)
    // kegagalan koneksi tidak dicoba ulang dengan bentuk lain
    let calls = 0
    const down = new ChannelManager({ query: async () => { calls++; throw new Error('Connection Closed') }, sendNode: async () => {}, generateTag: () => 'T', codec })
    await assert.rejects(down.create('Kanal'), /Connection Closed/); assert.equal(calls, 1)
    // foto: bentuk pertama ditolak, kedua diterima
    let pics = 0
    const pm = new ChannelManager({ query: async () => { pics++; return pics === 1 ? err('Bad Request') : mex({ x: meta }) }, sendNode: async () => {}, generateTag: () => 'T', codec })
    await pm.updatePicture('120363999@newsletter', Buffer.from([0xff, 0xd8, 0xff])); assert.equal(pics, 2)
    // ID bawaan = QueryIds Baileys 7.0.0-rc.9
    assert.deepEqual([DEFAULT_CHANNEL_QUERY_IDS.create, DEFAULT_CHANNEL_QUERY_IDS.metadata, DEFAULT_CHANNEL_QUERY_IDS.mute, DEFAULT_CHANNEL_QUERY_IDS.unmute, DEFAULT_CHANNEL_QUERY_IDS.delete], ['8823471724422422', '6563316087068696', '29766401636284406', '9864994326891137', '30062808666639665'])
  }
  ok('2. channel: variasi URL → kode, info() (ID/nama/deskripsi/pengikut), query-id bawaan + override, createChannel + foto')
}

// ------------------------------------------------------------ 3. Streaming gaya Meta AI
{
  const log: string[] = []; const key: MessageKey = { remoteJid: 'a@s.whatsapp.net', fromMe: true, id: 'M1' }
  const deps = (over: Partial<AiStreamDeps> = {}): AiStreamDeps => ({
    send: async (_j, text, o) => { log.push(`send:${text}${o.additionalNodes ? '+bot' : ''}`); return { key } as WAMessage },
    edit: async (_j, _k, text) => { log.push(`edit:${text}`) },
    presence: async (s) => { log.push(`presence:${s}`) }, ...over,
  })
  assert.deepEqual(splitForStreaming('satu dua tiga empat lima', 8), ['satu dua ', 'tiga empat ', 'lima'])
  assert.deepEqual(splitForStreaming('😀😀😀😀', 1).join(''), '😀😀😀😀')
  let r = await streamAiResponse(deps(), 'a@s.whatsapp.net', 'satu dua tiga empat lima enam tujuh', { chunkSize: 9, intervalMs: 0, aiLabel: true })
  assert.equal(r.text, 'satu dua tiga empat lima enam tujuh'); assert.equal(log[0], 'presence:composing'); assert.equal(log[1], 'send:…+bot'); assert.equal(log.at(-2), 'edit:satu dua tiga empat lima enam tujuh'); assert.equal(log.at(-1), 'presence:paused')
  assert.ok(log.some((l) => l.endsWith(' ▍'))); assert.ok(!log.at(-2)!.includes('▍')); assert.equal(r.fellBack, false)
  // stream eksternal (delta) dengan jeda → hasil akhir lengkap
  log.length = 0
  async function* tokens() { for (const t of ['Ha', 'lo ', 'dun', 'ia']) { await new Promise((x) => setTimeout(x, 5)); yield t } }
  r = await streamAiResponse(deps(), 'a@s.whatsapp.net', tokens(), { thinkingText: '', intervalMs: 0 }); assert.equal(r.text, 'Halo dunia'); assert.equal(log.find((l) => l.startsWith('send:')), 'send:Ha ▍')
  // mode snapshot
  r = await streamAiResponse(deps(), 'a@s.whatsapp.net', (async function* () { yield 'A'; yield 'AB'; yield 'ABC' })(), { mode: 'snapshot', intervalMs: 0 }); assert.equal(r.text, 'ABC')
  // edit sementara gagal → dilewati; edit akhir gagal → pesan baru
  log.length = 0; let n = 0
  r = await streamAiResponse(deps({ edit: async (_j, _k, t) => { n++; if (n <= 2) throw new Error('rate limited'); log.push(`edit:${t}`) } }), 'a@s.whatsapp.net', 'aa bb cc dd', { chunkSize: 3, intervalMs: 0 })
  assert.ok(r.failedEdits >= 1); assert.equal(r.text, 'aa bb cc dd')
  log.length = 0
  r = await streamAiResponse(deps({ edit: async () => { throw new Error('edit window closed') } }), 'a@s.whatsapp.net', 'halo', { intervalMs: 0 })
  assert.equal(r.fellBack, true); assert.equal(log.filter((l) => l === 'send:halo').length, 1)
  // abort: teks yang terkumpul tetap difinalkan
  const ac = new AbortController(); log.length = 0
  r = await streamAiResponse(deps(), 'a@s.whatsapp.net', (async function* () { yield 'bagian-1 '; ac.abort(); yield 'bagian-2' })(), { signal: ac.signal, intervalMs: 0 })
  assert.equal(r.aborted, true); assert.ok(r.text.startsWith('bagian-1'))
  await assert.rejects(streamAiResponse(deps(), 'a@s.whatsapp.net', '   '), /kosong/); await assert.rejects(streamAiResponse(deps(), 'a@s.whatsapp.net', (async function* () { /* kosong */ })()), /tidak menghasilkan teks/)
  assert.deepEqual(AI_BOT_NODE, { tag: 'bot', attrs: { biz_bot: '1' } })
  ok('3. sendAiResponse: edit bertahap, kursor, snapshot/delta, kegagalan edit, abort, pesan baru sebagai cadangan')
}

// ------------------------------------------------------------ 4. Stiker bersuara (pasangan stiker + audio)
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0
if (!hasFfmpeg) console.log('4. dilewati: ffmpeg tidak terpasang')
else {
  const dir = mkdtempSync(join(tmpdir(), 'corvus-sa-'))
  const run = (args: string[]) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args]); assert.equal(r.status, 0, String(r.stderr)) }
  run(['-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10', '-pix_fmt', 'yuv420p', join(dir, 't.mp4')]); run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'libopus', join(dir, 'a.ogg')])
  run(['-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=2', '-shortest', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(dir, 'sound.mp4')])
  const stk0Seconds = (m: any[]) => m[0].input.raw.audioStickerMessage.message.stickerMessage.audioMessage.seconds
  const sentMsgs: Array<{ jid: string; input: any; options: any }> = []
  const core: any = {
    config: { logger: { debug() {}, warn() {} } },
    media: {
      downloadToBuffer: async (c: any) => (c.audioMessage.fileSha256 ? Buffer.from('rusak') : Buffer.from('ok')),
      readSource: async (s: any) => ('path' in s ? readFileSync(s.path) : Buffer.from(s.buffer)),
      prepare: async (kind: string, src: any, o: any) => ({ [kind === 'sticker' ? 'stickerMessage' : 'audioMessage']: { kind, bytes: src.buffer.length, animated: kind === 'sticker' ? isAnimatedWebp(src.buffer) : undefined, meta: o?.sticker, ptt: kind === 'ptt', waveform: kind === 'ptt' ? Buffer.alloc(4) : undefined } }),
    },
    messages: { send: async (jid: string, input: any, options: any) => { sentMsgs.push({ jid, input, options }); return { message: { key: { remoteJid: jid, fromMe: true, id: `ID${sentMsgs.length}` }, message: input.raw } } } },
  }
  const { sendStickerAudio } = createSockExtras(core, (async () => ({})) as any)
  const res = await sendStickerAudio('62812@s.whatsapp.net', { sticker: join(dir, 't.mp4'), audio: join(dir, 'a.ogg'), packName: 'Astra', publisher: 'Devl' })
  assert.equal(res.animated, true); assert.equal(res.converted, true); assert.equal(res.native, true); assert.equal(res.audioVerified, true); assert.ok(stk0Seconds(sentMsgs) >= 1); assert.equal(sentMsgs.length, 1)            // SATU pesan
  const raw = sentMsgs[0]!.input.raw; const stk = raw.audioStickerMessage.message.stickerMessage
  assert.equal(stk.premium, undefined); assert.equal(stk.animated, true); assert.deepEqual(stk.meta, { packName: 'Astra', publisher: 'Devl' })
  assert.equal(stk.audioMessage.ptt, undefined); assert.equal(stk.audioMessage.waveform, undefined)                                            // sound sticker asli: tanpa ptt/waveform
  // round-trip protobuf nyata: 134 > 1 > 26(sticker) > 26(audio), field 24 = 0, dan konten tetap terbaca sebagai stiker
  const wire = { audioStickerMessage: { message: { stickerMessage: { url: 'https://x/s', mediaKey: Buffer.alloc(32, 1), mimetype: 'image/webp', isAnimated: true, premium: 0, audioMessage: { url: 'https://x/a', mimetype: 'audio/ogg; codecs=opus', mediaKey: Buffer.alloc(32, 2), fileSha256: Buffer.alloc(32, 3), fileEncSha256: Buffer.alloc(32, 4), directPath: '/v/a', fileLength: 1234, seconds: 2, mediaKeyTimestamp: 1700000000 } } } } }
  const bytes = Buffer.from(codec.encode(wire as any)); assert.equal(bytes.subarray(0, 2).toString('hex'), 'b208'); assert.ok(bytes.includes(Buffer.from([0xc0, 0x01, 0x00])), 'field 24 = 0 ikut terkirim')   // (134<<3)|2 = 1074 -> b2 08
  const back = roundTrip(wire); assert.equal(back.audioStickerMessage.message.stickerMessage.audioMessage.seconds, 2); assert.equal(back.audioStickerMessage.message.stickerMessage.premium, 0)
  assert.equal(getMediaType(wire as any), 'sticker'); assert.equal(getMessageType(wire as any), 'media')                                       // stanza <enc mediatype="sticker">
  assert.equal(getContentType(normalizeMessageContent(back)), 'stickerMessage')
  assert.equal(extractStickerAudio(back)!.directPath, '/v/a'); assert.equal(extractMedia(back)!.type, 'sticker')
  const quoted = attachContextInfo(wire as any, { stanzaId: 'Q1', participant: 'a@s.whatsapp.net' }) as any
  assert.equal(quoted.audioStickerMessage.message.stickerMessage.contextInfo.stanzaId, 'Q1')                                                    // quote masuk ke dalam stiker
  // variant strict: field 24 = 0 ikut terkirim
  sentMsgs.length = 0
  await sendStickerAudio('62812@s.whatsapp.net', { sticker: join(dir, 't.mp4'), audio: join(dir, 'a.ogg'), variant: 'strict' }); assert.equal(sentMsgs[0]!.input.raw.audioStickerMessage.message.stickerMessage.premium, 0)
  // verifikasi unggahan: hash hasil unduh tidak cocok → tidak ada yang terkirim
  sentMsgs.length = 0
  const origPrepare = core.media.prepare
  core.media.prepare = async (k: string, s: any, o: any) => { const r = await origPrepare(k, s, o); if (k === 'ptt') r.audioMessage.fileSha256 = Buffer.alloc(32, 9); return r }
  await assert.rejects(sendStickerAudio('62812@s.whatsapp.net', { sticker: join(dir, 't.mp4'), audio: join(dir, 'a.ogg') }), /hash hasil unduhan tidak cocok/); assert.equal(sentMsgs.length, 0)
  const ok2 = await sendStickerAudio('62812@s.whatsapp.net', { sticker: join(dir, 't.mp4'), audio: join(dir, 'a.ogg'), verify: false }); assert.equal(ok2.audioVerified, undefined)
  core.media.prepare = origPrepare
  // mode lama: dua pesan, audio mengutip stiker
  sentMsgs.length = 0
  const sep = await sendStickerAudio('62812@s.whatsapp.net', { sticker: join(dir, 't.mp4'), audio: join(dir, 'a.ogg'), separate: true, gapMs: 0 })
  assert.equal(sep.native, false); assert.equal(sentMsgs.length, 2); assert.equal(sentMsgs[1]!.input.raw.audioMessage.ptt, true); assert.equal(sentMsgs[1]!.options.quoted.key.id, 'ID1')
  // satu video bersuara dipakai untuk stiker DAN audio (kasus perintah .sa)
  sentMsgs.length = 0
  const vid = readFileSync(join(dir, 'sound.mp4'))
  const same = await sendStickerAudio('62812@s.whatsapp.net', { sticker: vid, audio: vid }); assert.equal(same.animated, true); assert.equal(sentMsgs.length, 1)
  // video tanpa suara → error jelas, tidak ada yang terkirim
  sentMsgs.length = 0
  await assert.rejects(sendStickerAudio('62812@s.whatsapp.net', { sticker: join(dir, 't.mp4'), audio: join(dir, 't.mp4') }), /tidak memiliki suara/); assert.equal(sentMsgs.length, 0)
  // gagal cepat: tidak ada yang terkirim bila salah satu input tidak valid
  sentMsgs.length = 0
  await assert.rejects(sendStickerAudio('62812@s.whatsapp.net', { sticker: join(dir, 't.mp4'), audio: Buffer.from('bukan audio sama sekali ya') }), /audio/i)
  const staticWebp = Buffer.from(spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=512x512:duration=1:rate=1', '-frames:v', '1', '-f', 'webp', '-']).stdout)
  await assert.rejects(sendStickerAudio('62812@s.whatsapp.net', { sticker: staticWebp, audio: join(dir, 'a.ogg') }), /statis/)
  await assert.rejects(sendStickerAudio('120363@newsletter', { sticker: join(dir, 't.mp4'), audio: join(dir, 'a.ogg') }), /newsletter/)
  assert.equal(sentMsgs.length, 0)
  const staticOk = await sendStickerAudio('62812@s.whatsapp.net', { sticker: staticWebp, audio: join(dir, 'a.ogg'), requireAnimated: false }); assert.equal(staticOk.animated, false); assert.equal(staticOk.native, true)
  await assert.rejects(prepareAnimatedSticker(Buffer.from('bukan stiker sama sekali, jelas bukan')), /tidak dikenali/)
  ok('4. sendStickerAudio: SATU pesan sound sticker (134>1>26>26), round-trip protobuf, mediatype, quote, mode separate')
}

// ------------------------------------------------------------ 5. Poll / event / CTA
{
  const calls: any[] = []
  const send: any = async (jid: string, content: any, options: any) => (calls.push({ jid, content, options }), { key: { id: 'X' } })
  const core: any = { channels: {}, media: {}, messages: {}, config: { logger: { warn() {} } } }
  const x = createSockExtras(core, send)
  await x.sendPoll('a@s.whatsapp.net', 'Pilih?', ['A', 'B'], { selectableCount: 1 }); assert.deepEqual(calls[0].content, { poll: { name: 'Pilih?', values: ['A', 'B'], selectableCount: 1 } })
  await assert.rejects(x.sendPoll('a@s.whatsapp.net', 'Pilih?', ['A']), /minimal 2/); await assert.rejects(x.sendPoll('a@s.whatsapp.net', 'Pilih?', ['A', 'A']), /ganda/)
  await x.sendCtaUrl('a@s.whatsapp.net', { body: 'Halo', buttonText: 'Buka', url: 'https://astra.id', footer: 'f' }); const cta = roundTrip(generateMessageContent({ interactive: { body: 'Halo', footer: 'f', buttons: calls[1].content.interactive.buttons } }))
  assert.equal(JSON.parse(cta.interactiveMessage.nativeFlowMessage.buttons[0].buttonParamsJson).url, 'https://astra.id')
  await assert.rejects(x.sendCtaUrl('a@s.whatsapp.net', { body: 'x', buttonText: 'y', url: 'javascript:alert(1)' }), /http/)
  const poll = roundTrip(generateMessageContent({ poll: { name: 'Pilih?', values: ['A', 'B'], selectableCount: 1 } })); assert.ok(poll.pollCreationMessage || poll.pollCreationMessageV3 || poll.pollCreationMessageV2)
  ok('5. sendPoll / sendCtaUrl: validasi + round-trip protobuf')
}
console.log('ALL OK')