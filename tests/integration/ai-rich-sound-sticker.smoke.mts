import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSockExtras, createProtoMessageCodec, AIRichBuilder, decodeAIRich, readRichMessage, extractInlineEntities, tokenizeCode, verifyBotSignature,
  loadBotSignatureRoot, getContentType, normalizeMessageContent, getMessageType, attachContextInfo, ItemNotFoundError, DuplicateIdError,
  convertVideoToSoundSticker, selectSoundStickerVideo, isStrictAnimatedWebp, SoundStickerError, downloadVideoForSoundSticker,
} from '../../src/index.ts'
const ok = (n: string) => console.log(n, 'ok')
const codec = createProtoMessageCodec()
const roundTrip = (c: any) => codec.decode(codec.encode(c)) as any

// ------------------------------------------------------------ 1. entitas inline + tokenizer
{
  const e = extractInlineEntities('Lihat [docs](https://a.id), [bahaya](!https://b.id), [buka](>app://x) dan [](https://sumber.id) serta [x^2]<https://img/x.png>')
  assert.deepEqual(e.inline_entities.map((x) => x.metadata.__typename), ['GenAIInlineLinkItem', 'GenAIInlineLinkItem', 'GenAIDeeplinkItem', 'GenAISearchCitationItem', 'GenAILatexItem'])
  assert.equal(e.inline_entities[1]!.metadata.is_trusted, false); assert.equal(e.inline_entities[0]!.metadata.is_trusted, true)
  assert.match(e.text, /\{\{CORVUS_HYPERLINK_0\}\}https:\/\/a\.id\{\{\/CORVUS_HYPERLINK_0\}\}/)
  assert.equal(extractInlineEntities('a [b] c \\[d](e)').inline_entities.length, 0)
  const t = tokenizeCode('const x = foo(1) // hi\n"s"', 'ts')
  assert.deepEqual(t.codeBlock.map((b) => b.highlightType).filter((v, i, a) => a.indexOf(v) === i).sort(), [0, 1, 2, 3, 4, 5])
  assert.equal(t.codeBlock.map((b) => b.codeContent).join(''), 'const x = foo(1) // hi\n"s"')                    // lossless
  assert.equal(tokenizeCode('apa saja', 'text').codeBlock[0]!.highlightType, 0)
  ok('1. entitas inline + tokenizer kode (lossless)')
}

// ------------------------------------------------------------ 2. builder + round trip protobuf
const rich = new AIRichBuilder()
  .setTitle('Laporan')
  .addText('**Halo** [docs](https://a.id)', { id: 'intro' })
  .addCode('python', 'print("hai")', { id: 'code' })
  .addTable([['Nama', 'Skor'], ['Ana', '90'], ['Budi']])
  .addMap([{ latitude: -6.2, longitude: 106.8, title: 'Jakarta' }, { latitude: -7.25, longitude: 112.75, title: 'Surabaya' }])
  .addImage('https://img.example/a.png')
  .addReels({ videoUrl: 'https://v.example/1.mp4', thumbnailUrl: 'https://img.example/t.jpg', profileIconUrl: 'https://img.example/p.jpg', username: 'ana' })
  .addSuggest(['Lanjut?', 'Ringkas'])
  .setFooter('catatan kaki')
{
  const content: any = await rich.build()
  assert.ok(content.botForwardedMessage.message.richResponseMessage)
  const msg = content.botForwardedMessage.message.richResponseMessage
  assert.equal(msg.contextInfo.forwardedAiBotMessageInfo.botJid, '867051314767696@bot'); assert.equal(msg.contextInfo.forwardOrigin, 4)
  const unified = JSON.parse(Buffer.from(msg.unifiedResponse.data).toString('utf8'))
  assert.equal(unified.sections.length, 8)                              // 7 blok + footer
  assert.equal(unified.sections[1].view_model.primitive.__typename, 'GenAICodeUXPrimitive')
  assert.deepEqual(unified.sections[2].view_model.primitive.rows[2].cells, ['Budi', ''])   // baris pendek di-pad
  const back = roundTrip(content)
  const rm = back.botForwardedMessage.message.richResponseMessage
  assert.equal(rm.messageType, 1); assert.deepEqual(rm.submessages.map((s: any) => s.messageType), [2, 5, 4, 7, 1, 9, 2])
  assert.match(rm.submessages[6].messageText, /UNSUPPORTED_TYPE - GenAIFollowUpSuggestionPillPrimitive/)   // primitive tanpa padanan submessage
  assert.equal(rm.submessages[1].codeMetadata.codeLanguage, 'python'); assert.equal(rm.submessages[3].mapMetadata.annotations.length, 2)
  assert.equal(rm.submessages[3].mapMetadata.centerLatitude, (-6.2 + -7.25) / 2)
  assert.equal(back.messageContextInfo.botMetadata.messageDisclaimerText, 'Laporan'); assert.ok(back.messageContextInfo.botMetadata.botResponseId)
  assert.equal(rm.contextInfo.botMessageSharingInfo.botEntryPointOrigin, 31)
  assert.equal(getContentType(normalizeMessageContent(back)), 'richResponseMessage'); assert.equal(getMessageType(content), 'text')
  const polos: any = await new AIRichBuilder().addText('x').build({ forwarded: false, forwardWrapper: false, includesSubmessages: false })
  assert.equal(polos.richResponseMessage.contextInfo.forwardedAiBotMessageInfo, undefined); assert.equal(polos.richResponseMessage.submessages.length, 0)
  const quoted: any = attachContextInfo(content, { stanzaId: 'Q1', participant: 'a@s.whatsapp.net' })
  assert.equal(quoted.botForwardedMessage.message.richResponseMessage.contextInfo.stanzaId, 'Q1')
  ok('2. builder: bentuk kawat, round-trip protobuf, quote masuk ke richResponseMessage')
}

// ------------------------------------------------------------ 3. manajemen id
{
  const b = new AIRichBuilder().addText('a', { id: 'a' }).addText('c', { id: 'c' }).addText('b', { id: 'b', insertAt: 'a' })
  assert.deepEqual(b.getIds(), ['a', 'b', 'c']); b.addText('sebelum', { id: 'z', insertAt: ['a', -1] }); assert.equal(b.getIds()[0], 'z')
  b.addCode('js', 'x', { replace: 'b' }); assert.equal(b.peek('b')!.submessage!.messageType, 5)               // id lama dipertahankan
  b.delete('z'); assert.equal(b.hasId('z'), false); assert.equal(b.length, 3)
  assert.throws(() => b.addText('x', { id: 'a' }), DuplicateIdError); assert.throws(() => b.delete('nope'), ItemNotFoundError)
  assert.throws(() => b.addText('x', { replace: 'a', insertAt: 'c' }), /bersamaan/)
  assert.throws(() => b.addImage('x.png'), /resolveMedia/ as any, 'path lokal butuh resolver')
  ok('3. replace / insertAt / delete / id duplikat')
}

{
  const b = new AIRichBuilder().addLatex('E=mc^2', [{ latexExpression: 'E=mc^2', url: 'https://img/e.png', width: 80, height: 20 }]).addDynamic({ url: 'https://g.example/a.gif', loopCount: 2 }).addInlineImage({ url: 'https://img/i.png', text: 'cap', alignment: 'center' })
  const rm = roundTrip(await b.build()).botForwardedMessage.message.richResponseMessage
  assert.deepEqual(rm.submessages.map((s: any) => s.messageType), [8, 6, 3]); assert.equal(rm.submessages[0].latexMetadata.expressions[0].width, 80)
  assert.equal(rm.submessages[1].dynamicMetadata.type, 2); assert.equal(rm.submessages[1].dynamicMetadata.loopCount, 2); assert.equal(rm.submessages[2].imageMetadata.alignment, 2)
  assert.throws(() => b.addDynamic({ url: 'file:///x' }), /http/)
  ok('3b. latex / dynamic / inline image (submessage)')
}

// ------------------------------------------------------------ 4. loadFrom, decode, tanda tangan
{
  const content: any = await rich.build()
  const decoded = decodeAIRich(content)!
  assert.equal(decoded.sections.length, 8); assert.equal(decoded.signature.status, 'unsigned'); assert.match(decoded.text, /print\("hai"\)/); assert.match(decoded.text, /\| Nama \| Skor \|/)
  const loaded = new AIRichBuilder({ dynamic: false }).loadFrom(roundTrip(content)); assert.equal(loaded.length, 8)
  // tanda tangan yang dibawa tetap dipakai selama isi tidak diubah, dan hilang saat diubah
  const fake = new AIRichBuilder({ dynamic: false }).loadFrom({
    botForwardedMessage: { message: { richResponseMessage: { submessages: [], unifiedResponse: { data: Buffer.from('{"sections":[]}') }, contextInfo: {} } } },
    messageContextInfo: { botMetadata: { verificationMetadata: { proofs: [{ version: 1, signature: Buffer.alloc(64), certificateChain: [] }] } } },
  } as any)
  assert.equal(fake.isSignaturePreserved, false)                        // rantai kosong tidak dianggap bukti
  assert.equal(verifyBotSignature({ botJid: '1@bot', unifiedResponseBytes: Buffer.from('x'), proof: { version: 1, signature: Buffer.alloc(64), certificateChain: [Buffer.from('bukan cert')] } }).status, 'failed')
  assert.ok(loadBotSignatureRoot().subject)                              // sertifikat akar valid
  assert.equal(readRichMessage(content)!.kind, 'ai-rich')
  const inter = readRichMessage(roundTrip({ interactiveMessage: { body: { text: 'Isi' }, nativeFlowMessage: { buttons: [{ name: 'quick_reply', buttonParamsJson: '{"id":"a","display_text":"OK"}' }] } } }))!
  assert.equal(inter.kind, 'interactive'); assert.deepEqual(inter.buttons[0], { name: 'quick_reply', params: { id: 'a', display_text: 'OK' }, id: 'a', text: 'OK' })
  ok('4. loadFrom, decodeAIRich, readRichMessage, verifikasi tanda tangan menolak bukti palsu')
}

// ------------------------------------------------------------ 5. sock: sendAIRich + edit
{
  const sent: any[] = []
  const core: any = { config: { logger: { debug() {}, warn() {} } }, media: { prepare: async () => ({ imageMessage: { url: 'https://cdn/x.png' } }) }, messages: { send: async (jid: string, input: any, options: any) => { sent.push({ jid, input, options }); return { message: { key: { remoteJid: jid, fromMe: true, id: `ID${sent.length}` }, message: input.raw } } } } }
  const x = createSockExtras(core, (async () => ({})) as any)
  const b = x.createAIRich().addText('hai').addImage(Buffer.from('png'))                       // Buffer diunggah lewat media.prepare
  const res = await x.sendAIRich('62812@s.whatsapp.net', b, {}, { quoted: { key: { id: 'Q' } } as any })
  assert.equal(res.key.id, 'ID1'); assert.equal(sent.length, 2)                                // kirim + edit bypassDownload
  const edit = sent[1].input.raw.botForwardedMessage.message.protocolMessage
  assert.equal(edit.type, 14); assert.equal(edit.key.id, 'ID1'); assert.ok(edit.editedMessage.botForwardedMessage)
  assert.equal(JSON.parse(Buffer.from(sent[0].input.raw.botForwardedMessage.message.richResponseMessage.unifiedResponse.data).toString()).sections[1].view_model.primitive.media.url, 'https://cdn/x.png')
  sent.length = 0; await x.sendAIRich('62812@s.whatsapp.net', b, { bypassDownload: false }); assert.equal(sent.length, 1)
  await assert.rejects(x.sendAIRich('', b), /wajib/); await assert.rejects(x.sendAIRich('1@newsletter', b), /newsletter/)
  ok('5. sock.createAIRich / sendAIRich / editAIRich: upload gambar, edit, validasi jid')
}

// ------------------------------------------------------------ 6. proto sticker + sound sticker (murni)
{
  const back = roundTrip({ stickerMessage: { isAiSticker: true, isLottie: false, accessibilityLabel: 'kucing', emojis: '🐱' } })
  assert.equal(back.stickerMessage.isAiSticker, true); assert.equal(back.stickerMessage.accessibilityLabel, 'kucing'); assert.equal(back.stickerMessage.emojis, '🐱')
  assert.ok(roundTrip({ lottieStickerMessage: { message: { stickerMessage: { isLottie: true } } } }).lottieStickerMessage)
  assert.equal(getContentType(normalizeMessageContent(roundTrip({ lottieStickerMessage: { message: { stickerMessage: { isLottie: true } } } }))), 'stickerMessage')
  const mk = (extra: any) => ({ directPath: '/v/x', mediaKey: Buffer.alloc(32, 1), fileSha256: Buffer.alloc(32, 2), mimetype: 'video/mp4', ...extra })
  const key = { remoteJid: 'g@g.us', id: 'M1' }
  assert.equal(selectSoundStickerVideo({ key, message: { videoMessage: mk({}) } } as any).key.id, 'M1')
  const q = selectSoundStickerVideo({ key, message: { extendedTextMessage: { text: '.sa', contextInfo: { stanzaId: 'V1', participant: 'a@s.whatsapp.net', quotedMessage: { videoMessage: mk({ url: 'https://evil.example/x' }) } } } } } as any)
  assert.equal(q.key.id, 'V1'); assert.equal(q.video.url, undefined)                           // URL dari pengirim dibuang
  const code = (f: () => unknown) => { try { f() } catch (e: any) { return e.soundStickerCode } }
  assert.equal(code(() => selectSoundStickerVideo({ key, message: { conversation: 'x' } } as any)), 'VIDEO_NOT_FOUND')
  assert.equal(code(() => selectSoundStickerVideo({ key, message: { videoMessage: mk({ viewOnce: true }) } } as any)), 'VIEW_ONCE_REJECTED')
  assert.equal(code(() => selectSoundStickerVideo({ key, message: { videoMessage: mk({ mimetype: 'video/webm' }) } } as any)), 'UNSUPPORTED_VIDEO')
  assert.equal(code(() => selectSoundStickerVideo({ key, message: { videoMessage: mk({ fileSha256: undefined }) } } as any)), 'VIDEO_METADATA_MISSING')
  assert.equal(code(() => selectSoundStickerVideo({ key, message: { extendedTextMessage: { contextInfo: { stanzaId: 'V', remoteJid: 'lain@g.us', quotedMessage: { videoMessage: mk({}) } } } } } as any)), 'VIDEO_NOT_FOUND')
  await assert.rejects(downloadVideoForSoundSticker({ key, message: { videoMessage: mk({}) } } as any, { mediaHost: 'evil.example.com' }), (e: any) => e.soundStickerCode === 'BAD_OPTIONS')
  await assert.rejects(convertVideoToSoundSticker(new Uint8Array(0)), (e: any) => e instanceof SoundStickerError && e.soundStickerCode === 'INVALID_VIDEO')
  await assert.rejects(convertVideoToSoundSticker(Buffer.from('x'), { maxAudioSeconds: 601 }), (e: any) => e.soundStickerCode === 'BAD_OPTIONS')
  assert.equal(isStrictAnimatedWebp(Buffer.from('RIFF....WEBPVP8 ')), false)
  ok('6. proto sticker baru + validasi sumber sound sticker (view-once, lintas chat, metadata, host)')
}

// ------------------------------------------------------------ 7. konversi nyata (butuh ffmpeg)
{
  const has = spawnSync('ffmpeg', ['-hide_banner', '-encoders']).stdout?.toString() ?? ''
  if (!/libwebp_anim/.test(has) || !/libopus/.test(has)) console.log('7. dilewati: ffmpeg tanpa libwebp_anim/libopus')
  else {
    const dir = mkdtempSync(join(tmpdir(), 'corvus-t-'))
    const run = (args: string[]) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args]); assert.equal(r.status, 0, String(r.stderr)) }
    run(['-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=7', '-shortest', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(dir, 'ok.mp4')])
    run(['-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-shortest', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(dir, 'silent.mp4')])
    run(['-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10', '-pix_fmt', 'yuv420p', join(dir, 'novideo-audio.mp4')])
    const out = await convertVideoToSoundSticker(readFileSync(join(dir, 'ok.mp4')), { packName: 'T', publisher: 'U', maxAudioSeconds: 5 })
    assert.equal(isStrictAnimatedWebp(out.sticker), true); assert.ok(out.sticker.length <= 500 * 1024); assert.equal(out.audio.subarray(0, 4).toString(), 'OggS')
    assert.ok(out.seconds >= 1 && out.seconds <= 5); assert.ok(out.peakDb > -70)
    await assert.rejects(convertVideoToSoundSticker(readFileSync(join(dir, 'silent.mp4'))), (e: any) => e.soundStickerCode === 'SILENT_AUDIO')
    await assert.rejects(convertVideoToSoundSticker(readFileSync(join(dir, 'novideo-audio.mp4'))), (e: any) => e.soundStickerCode === 'NO_AUDIO')
    // kirim lewat sock: SATU pesan audioStickerMessage dengan seconds eksplisit
    const sent: any[] = []
    const core: any = { config: { logger: { debug() {}, warn() {} } }, media: { downloadToBuffer: async () => Buffer.from('ok'), prepare: async (k: string, s: any) => ({ [k === 'sticker' ? 'stickerMessage' : 'audioMessage']: { bytes: s.buffer.length, ptt: k === 'ptt', waveform: Buffer.alloc(2), seconds: 1 } }) }, messages: { send: async (jid: string, input: any) => (sent.push(input), { message: { key: { remoteJid: jid, id: 'S1' }, message: input.raw } }) } }
    const x = createSockExtras(core, (async () => ({})) as any)
    const r = await x.sendVideoAsSoundSticker('62812@s.whatsapp.net', readFileSync(join(dir, 'ok.mp4')), { verify: false, maxAudioSeconds: 5 })
    assert.equal(sent.length, 1); const st = sent[0].raw.audioStickerMessage.message.stickerMessage
    assert.equal(st.audioMessage.seconds, r.seconds); assert.equal(st.audioMessage.ptt, undefined)
    ok('7. konversi video -> WebP animasi + OGG/Opus, tolak hening/tanpa audio, kirim satu pesan')
  }
}
console.log('ALL OK')
