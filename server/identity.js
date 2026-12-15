'use strict';
// 身份层(红线 R2:签名绑定第一天就上)。
// Phase 1 用 RSA-OAEP-SHA256(WebCrypto 全平台支持、私钥可导出备份,满足 D4);
// Phase 2 上链时迁移 secp256k1(地址=链账户),迁移脚本另写。
const crypto = require('crypto');

const AUTH_PREFIX = 'dayu-auth-v1:';

function pubkeyFromB64(b64) {
  return crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
}

// 地址 = sha256(spki der) 前 20 字节(与链账户无冲突,Phase 2 时重映射)
function addrFromPubkeyB64(b64) {
  const der = Buffer.from(b64, 'base64');
  return '0x' + crypto.createHash('sha256').update(der).digest('hex').slice(0, 40);
}

function makeNonce() {
  return crypto.randomBytes(16).toString('hex');
}

function signPayload(nonce) {
  return AUTH_PREFIX + nonce;
}

// 浏览器 WebCrypto ECDSA 签名是 P1363 r||s(64B);Node/探针是 DER。双格式兼容:
function toDerIfP1363(sig) {
  if (sig.length !== 64 || (sig[0] === 0x30 && sig[1] === sig.length - 2)) return sig;
  const strip = (b) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    return b.subarray(i);
  };
  const intDer = (b) => {
    let out = strip(b);
    if (out[0] & 0x80) out = Buffer.concat([Buffer.from([0]), out]);
    return Buffer.concat([Buffer.from([0x02, out.length]), out]);
  };
  const body = Buffer.concat([intDer(sig.subarray(0, 32)), intDer(sig.subarray(32, 64))]);
  const len = body.length;
  const lenBuf = len < 128 ? Buffer.from([len]) : Buffer.from([0x81, len]);
  return Buffer.concat([Buffer.from([0x30]), lenBuf, body]);
}

// 通用验签:P-256 + SHA-256,签名 P1363(浏览器)或 DER(Node)均可
function verifyPayload(pubkeyB64, payloadStr, sigB64) {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(pubkeyB64, 'base64'), format: 'der', type: 'spki' });
    const sig = toDerIfP1363(Buffer.from(sigB64, 'base64'));
    return crypto.verify('sha256', Buffer.from(payloadStr, 'utf8'), key, sig);
  } catch {
    return false;
  }
}

function verifyAuth(pubkeyB64, nonce, sigB64) {
  return verifyPayload(pubkeyB64, signPayload(nonce), sigB64);
}

module.exports = { makeNonce, signPayload, verifyAuth, verifyPayload, addrFromPubkeyB64 };