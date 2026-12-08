import { X509Certificate, verify as cryptoVerify } from 'node:crypto'

/**
 * Verifikasi tanda tangan respons Meta AI ASLI (WA_BOT_MSG). Hanya untuk MEMERIKSA pesan masuk;
 * library ini tidak membuat atau memalsukan tanda tangan.
 */
export const BOT_SIGNATURE_VERSION = '1'
export const BOT_SIGNATURE_ROOT_VERSION = '2025-10'

export const BOT_SIGNATURE_ROOT_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIC7TCCApOgAwIBAgIUAtu5QuxmVhfGT8LPkjfm40mSl0AwCgYIKoZIzj0EAwIw
dzEgMB4GA1UEAwwXTWV0YSBXQSBGZWF0dXJlIFJvb3QgQ0ExCzAJBgNVBAYTAlVT
MRMwEQYDVQQIDApDYWxpZm9ybmlhMRMwEQYDVQQHDApNZW5sbyBQYXJrMRwwGgYD
VQQKDBNNZXRhIFBsYXRmb3JtcyBJbmMuMCAXDTI1MDkwNDE3MzEyNFoYDzIwNjUw
OTA0MTczMTI0WjB3MSAwHgYDVQQDDBdNZXRhIFdBIEZlYXR1cmUgUm9vdCBDQTEL
MAkGA1UEBhMCVVMxEzARBgNVBAgMCkNhbGlmb3JuaWExEzARBgNVBAcMCk1lbmxv
IFBhcmsxHDAaBgNVBAoME01ldGEgUGxhdGZvcm1zIEluYy4wWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAAT60blw90ebreMkw8+Wpcs0ETAkr1VQjoZoyi7PSSQbsoiP
qYRnzfRrR+xiahaXbYU83qXiTHjVUiOU9wDxI83qo4H6MIH3MA8GA1UdEwEB/wQF
MAMBAf8wHQYDVR0OBBYEFNO7KMTVSYUxkL6VS3LyWJw7m76zMIG0BgNVHSMEgaww
gamAFNO7KMTVSYUxkL6VS3LyWJw7m76zoXukeTB3MSAwHgYDVQQDDBdNZXRhIFdB
IEZlYXR1cmUgUm9vdCBDQTELMAkGA1UEBhMCVVMxEzARBgNVBAgMCkNhbGlmb3Ju
aWExEzARBgNVBAcMCk1lbmxvIFBhcmsxHDAaBgNVBAoME01ldGEgUGxhdGZvcm1z
IEluYy6CFALbuULsZlYXxk/Cz5I35uNJkpdAMA4GA1UdDwEB/wQEAwIBhjAKBggq
hkjOPQQDAgNIADBFAiAINhjk9DbP416vx/WjqdUfexgic08aQsxnpDDsNE5M0gIh
ANorq7KwCQVMtS2or5uKJAQsx1FxCHyDafq2GCk9t0AN
-----END CERTIFICATE-----`

let rootCertificate: X509Certificate | undefined
export const loadBotSignatureRoot = (): X509Certificate => (rootCertificate ??= new X509Certificate(BOT_SIGNATURE_ROOT_CERTIFICATE))

export const constructSignaturePayload = (botFbid: string, messageDigest: Uint8Array, version = BOT_SIGNATURE_VERSION): Buffer =>
  Buffer.concat([Buffer.from(version, 'utf8'), Buffer.from(String(botFbid), 'utf8'), Buffer.from(messageDigest)])

export function isParsableCertificateChain(chain: unknown): boolean {
  if (!Array.isArray(chain) || chain.length === 0) return false
  try {
    for (const entry of chain) new X509Certificate(Buffer.from(entry as Uint8Array))
    return true
  } catch {
    return false
  }
}

export interface BotSignatureProof {
  version?: number | null
  signature?: Uint8Array | null
  certificateChain?: Uint8Array[] | null
}

export type BotSignatureResult = { status: 'passed' } | { status: 'failed'; reason: string }
const failed = (reason: string): BotSignatureResult => ({ status: 'failed', reason })
const validAt = (c: X509Certificate, at: number): boolean => {
  const from = Date.parse(c.validFrom)
  const to = Date.parse(c.validTo)
  return Number.isFinite(from) && Number.isFinite(to) && at >= from && at <= to
}

/** `botJid` (mis. `867051314767696@bot`) ikut dalam payload bertanda tangan. */
export function verifyBotSignature(args: { botJid: string; unifiedResponseBytes: Uint8Array; proof?: BotSignatureProof | null; at?: number; root?: X509Certificate }): BotSignatureResult {
  const { proof, unifiedResponseBytes } = args
  const at = args.at ?? Date.now()
  if (!proof) return failed('no WA_BOT_MSG proof')
  if (Number(proof.version) !== 1) return failed(`unsupported signature version ${proof.version}`)
  if (!proof.signature?.length) return failed('proof carries no signature')
  if (!proof.certificateChain?.length) return failed('empty certificate chain')
  if (!unifiedResponseBytes?.length) return failed('no unified response bytes to verify')
  const botFbid = String(args.botJid ?? '').split('@')[0]
  if (!botFbid) return failed('no bot jid, the fbid is part of the signed payload')
  let chain: X509Certificate[]
  try {
    chain = proof.certificateChain.map((e) => new X509Certificate(Buffer.from(e)))
  } catch (error) {
    return failed(`certificate did not parse: ${(error as Error).message}`)
  }
  const leaf = chain[0]!
  if (!validAt(leaf, at)) return failed('leaf certificate is outside its validity window')
  const full = [...chain, args.root ?? loadBotSignatureRoot()]
  for (let i = 0; i < full.length - 1; i++) {
    const issuer = full[i + 1]!
    if (!validAt(issuer, at)) return failed(`issuer at position ${i + 1} is outside its validity window`)
    try {
      if (!full[i]!.verify(issuer.publicKey)) return failed(`chain broken at position ${i}`)
    } catch (error) {
      return failed(`chain verification threw at position ${i}: ${(error as Error).message}`)
    }
  }
  try {
    return cryptoVerify(null, constructSignaturePayload(botFbid, unifiedResponseBytes), leaf.publicKey, Buffer.from(proof.signature))
      ? { status: 'passed' }
      : failed('signature does not match the unified response bytes')
  } catch (error) {
    return failed(`signature verification threw: ${(error as Error).message}`)
  }
}
