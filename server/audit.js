'use strict';
// 审计哈希链(02 文档 §4):append-only,hash = sha256(prev + JSON(payload))
// 篡改/截断可检测;单写者(本进程独占写)。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class AuditChain {
  constructor(file) {
    this.file = file;
    this.prevHash = 'GENESIS';
    this.count = 0;
    this.lastLine = null;
    this._recover();
  }
  _recover() {
    if (!fs.existsSync(this.file)) return;
    const lines = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
    for (const ln of lines) {
      try {
        const e = JSON.parse(ln);
        this.prevHash = e.hash;
        this.count = e.seq + 1;
        this.lastLine = e;
      } catch { /* 尾部损坏行:截断修复 */ 
        fs.truncateSync(this.file, Buffer.byteLength(lines.slice(0, lines.indexOf(ln)).join('\n') + (lines.indexOf(ln) > 0 ? '\n' : '')));
        break;
      }
    }
  }
  append(kind, addr, delta, valueAfter, room, note) {
    const payload = {
      seq: this.count++,
      ts: new Date().toISOString(),
      kind, addr, delta, valueAfter, room, note: note || '',
      prev: this.prevHash,
    };
    const hash = crypto.createHash('sha256').update(this.prevHash + JSON.stringify(payload)).digest('hex');
    const entry = { ...payload, hash };
    fs.appendFileSync(this.file, JSON.stringify(entry) + '\n');
    this.prevHash = hash;
    this.lastLine = entry;
    return entry;
  }
  static verify(file) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    let prev = 'GENESIS';
    for (let i = 0; i < lines.length; i++) {
      let e;
      try { e = JSON.parse(lines[i]); } catch { return { ok: false, brokenAt: i, reason: 'JSON 解析失败' }; }
      if (e.prev !== prev) return { ok: false, brokenAt: i, reason: `prev 不衔接(期望 ${prev.slice(0, 12)}…, 实际 ${String(e.prev).slice(0, 12)}…)` };
      const { hash, ...rest } = e;
      const calc = crypto.createHash('sha256').update(prev + JSON.stringify(rest)).digest('hex');
      if (calc !== hash) return { ok: false, brokenAt: i, reason: 'hash 不匹配(内容被篡改?)' };
      prev = hash;
    }
    return { ok: true, entries: lines.length };
  }
}

module.exports = { AuditChain };