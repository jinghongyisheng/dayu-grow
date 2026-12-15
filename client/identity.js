// 身份层(客户端):ECDSA P-256 + SHA-256(WebCrypto 原生;实测本环境 Chromium 不支持
// RSA-PKCS1-v1_5 的 generateKey,RSA-OAEP/ECDSA/Ed25519 均正常)。
// 私钥 pkcs8 可导出 → 满足 D4 纯自管+备份。Phase 2 迁移 secp256k1 链账户时重写。
'use strict';

const LS_KEY = 'dayu.identity.v1';
const AUTH_PREFIX = 'dayu-auth-v1:'; // 与 server/identity.js 必须一致
const EC_PARAMS = { name: 'ECDSA', namedCurve: 'P-256' };

const b64ToBuf = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const bufToB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));

async function getOrCreateIdentity() {
  // WebCrypto 仅安全上下文(HTTPS/localhost)可用;明文 http 公网入口下给出明确错误
  if (!crypto.subtle) {
    throw new Error('WebCrypto 不可用:当前上下文非安全(需 HTTPS 或 localhost),请改用 HTTPS 入口');
  }
  const raw = localStorage.getItem(LS_KEY);
  if (raw) {
    try {
      const { skB64, pkB64 } = JSON.parse(raw);
      const privateKey = await crypto.subtle.importKey('pkcs8', b64ToBuf(skB64), EC_PARAMS, false, ['sign']);
      const publicKey = await crypto.subtle.importKey('spki', b64ToBuf(pkB64), EC_PARAMS, true, ['verify']);
      return { privateKey, publicKey, pkB64, skB64, isNew: false };
    } catch (e) {
      console.warn('[identity] 本地密钥导入失败,重新生成:', e.message);
    }
  }
  const kp = await crypto.subtle.generateKey(EC_PARAMS, true, ['sign', 'verify']);
  const skB64 = bufToB64(await crypto.subtle.exportKey('pkcs8', kp.privateKey));
  const pkB64 = bufToB64(await crypto.subtle.exportKey('spki', kp.publicKey));
  localStorage.setItem(LS_KEY, JSON.stringify({ skB64, pkB64, createdAt: new Date().toISOString(), alg: 'ecdsa-p256' }));
  return { privateKey: kp.privateKey, publicKey: kp.publicKey, pkB64, skB64, isNew: true };
}

// 返回 P1363 r||s 64 字节(base64);服务器端转 DER 验签
async function signNonce(nonce, privateKey) {
  const data = new TextEncoder().encode(AUTH_PREFIX + nonce);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, data);
  return bufToB64(sig);
}

// 任意文本签名(转移 payload 用);与服务器 verifyPayload 对应
async function signText(text, privateKey) {
  const data = new TextEncoder().encode(text);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, data);
  return bufToB64(sig);
}

// 备份导出/导入(用户主动操作)
async function exportKey() { return localStorage.getItem(LS_KEY); }
async function importKey(skB64, pkB64) {
  // 校验可导入后再覆盖
  await crypto.subtle.importKey('pkcs8', b64ToBuf(skB64), EC_PARAMS, false, ['sign']);
  localStorage.setItem(LS_KEY, JSON.stringify({ skB64, pkB64, createdAt: new Date().toISOString(), imported: true, alg: 'ecdsa-p256' }));
}

window.DayuIdentity = { getOrCreateIdentity, signNonce, signText, exportKey, importKey, AUTH_PREFIX };