'use strict';
// 持久化防护壳(照 03 文档 §3 模式重写实现,闭源路线不拷 AGPL 代码):
// 原子写 + sha256 旁车校验 + 5 代备份轮转 + 损坏主文件跳过轮转 + 回退修复。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

class Store {
  constructor(dir, name = 'world') {
    this.dir = dir;
    this.bakDir = path.join(dir, 'backups');
    this.main = path.join(dir, `${name}.json`);
    this.mainSha = this.main + '.sha256';
    this.name = name;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.mkdirSync(this.bakDir, { recursive: true });
  }
  _bakFiles() {
    return fs.readdirSync(this.bakDir)
      .filter((f) => f.startsWith(`${this.name}.`) && f.endsWith('.json'))
      .map((f) => {
        const m = f.match(new RegExp(`^${this.name}\\.(\\d+)\\.json$`));
        return m ? { gen: Number(m[1]), json: path.join(this.bakDir, f), sha: path.join(this.bakDir, f + '.sha256') } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.gen - a.gen); // 新→旧
  }
  _valid(jsonPath, shaPath) {
    try {
      if (!fs.existsSync(jsonPath) || !fs.existsSync(shaPath)) return false;
      const buf = fs.readFileSync(jsonPath);
      return sha(buf) === fs.readFileSync(shaPath, 'utf8').trim();
    } catch { return false; }
  }
  save(obj) {
    const data = JSON.stringify(obj);
    const digest = sha(Buffer.from(data));
    const tmp = this.main + '.tmp';
    const tmpSha = this.mainSha + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.writeFileSync(tmpSha, digest);
    // 轮转备份(校验主文件后才轮转,03 §3-1;审计 P1-3:无备份时 bootstrap gen=1,修剪删旧留新)
    if (this._valid(this.main, this.mainSha)) {
      const olds = this._bakFiles();
      const nextGen = olds.length ? olds[0].gen + 1 : 1;
      try {
        fs.copyFileSync(this.main, path.join(this.bakDir, `${this.name}.${nextGen}.json`));
        fs.writeFileSync(path.join(this.bakDir, `${this.name}.${nextGen}.json.sha256`), sha(fs.readFileSync(this.main)));
        for (const b of this._bakFiles()) {
          if (b.gen < nextGen - 4) { try { fs.unlinkSync(b.json); fs.unlinkSync(b.sha); } catch {} } // 保留最近 5 代
        }
      } catch (e) { console.error('[store] 备份轮转失败(不影响主写):', e.message); }
    } else if (fs.existsSync(this.main)) {
      console.error('[store] 主文件校验失败 → 跳过轮转(保护备份链)');
    }
    // sha 旁车先于主文件落地(P3-12:崩溃窗口内主文件与 sha 始终配对)
    fs.renameSync(tmp, this.main);
    fs.renameSync(tmpSha, this.mainSha);
  }
  load() {
    if (this._valid(this.main, this.mainSha)) {
      return JSON.parse(fs.readFileSync(this.main, 'utf8'));
    }
    if (fs.existsSync(this.main)) console.error('[store] 主文件损坏 → 尝试回退备份');
    for (const b of this._bakFiles()) {
      if (this._valid(b.json, b.sha)) {
        console.error(`[store] 回退到备份 gen=${b.gen}`);
        const data = fs.readFileSync(b.json, 'utf8');
        fs.copyFileSync(b.json, this.main); // 回退成功即重写主文件修复(03 §3-3)
        fs.writeFileSync(this.mainSha, sha(Buffer.from(data)));
        return JSON.parse(data);
      }
    }
    return null;
  }
}

module.exports = { Store };