// 大鱼成长 · 客户端主逻辑(渲染/输入/状态机)。红线 R1:一切判定在服务器,客户端只发输入。
'use strict';
// 调试错误陷阱:未捕获异常显示到页面(开发期)
window.addEventListener('error', (e) => {
  let d = document.getElementById('debugErr');
  if (!d) { d = document.createElement('div'); d.id = 'debugErr'; d.style.cssText = 'position:fixed;top:40px;left:8px;right:8px;z-index:99;background:#7f1d1d;color:#fff;padding:8px;font:12px monospace;word-break:break-all;'; document.body.appendChild(d); }
  d.textContent += 'ERR: ' + e.message + ' @' + (e.filename || '').split('/').pop() + ':' + e.lineno + '\n';
});
window.addEventListener('unhandledrejection', (e) => {
  let d = document.getElementById('debugErr');
  if (!d) { d = document.createElement('div'); d.id = 'debugErr'; d.style.cssText = 'position:fixed;top:40px;left:8px;right:8px;z-index:99;background:#7f1d1d;color:#fff;padding:8px;font:12px monospace;word-break:break-all;'; document.body.appendChild(d); }
  d.textContent += 'REJECT: ' + (e.reason && e.reason.message ? e.reason.message : String(e.reason)) + '\n';
});
(() => {
  const $ = (id) => document.getElementById(id);
  const canvas = $('game');
  const ctx = canvas.getContext('2d');

  const S = {
    addr: null, x: 2000, y: 2000, value: 100, r: 10, form: 0, transferred: false,
    titles: [], questState: null,
    viewRoom: null, specTarget: null, party: null,
    friends: [], friendPendingFrom: null,
    skins: { owned: {}, equipped: null, score: 0 }, skinTiers: null,
    orgs: new Map(), eco: null,
    ob: { moved: 0, items: 0, pred: 0, deaths: 0, equip: 0, party: false, lb: false },
    obDone: new Set(),
    world: { width: 4000, height: 4000 }, // welcome 前的占位(输入被 S.config&&S.addr 门控,无交互窗口);welcome 到达即替换为 cfg.world
    config: null,
    remotes: new Map(), // addr -> {x,y,tx,ty,value,r}
    items: new Map(),   // id -> {x,y,shape,color,value}
    npcs: new Map(),    // id -> {x,y,value} 野鱼群
    identity: null,
    net: null,
    emitToday: 0,
    roomId: -1,
    toasts: [],
    joy: null,          // {ox,oy,dx,dy} 虚拟摇杆
    mouse: null,        // {x,y} 世界坐标
    lastMoveSend: 0,
    lastItemSend: 0,
    lastFrame: performance.now(),
    statsOnline: null,
  };

  // ---------- 画布 ----------
  // 移动端(粗指针/小屏)降载:dpr 1.5 + 焦散跳过 + 小地图 10Hz(2026-12-15 移动掉帧反馈)
  const LOW_POWER = (window.matchMedia && matchMedia('(pointer: coarse)').matches)
    || Math.min(innerWidth, innerHeight) < 500;
  let renderDpr = 1;
  function resize() {
    const dpr = LOW_POWER ? 1.5 : Math.min(2, window.devicePixelRatio || 1);
    renderDpr = dpr;
    const w = Math.floor(innerWidth * dpr), h = Math.floor(innerHeight * dpr);
    // 尺寸护栏:异常 buffer(0/NaN/超大)跳过本次,防 GPU 合成异常 smear
    if (!(w > 0 && h > 0 && w <= 8192 && h <= 8192)) { console.warn('[resize] 异常尺寸跳过', w, h); return; }
    // 幂等:尺寸没变绝不动缓冲——重赋 canvas.width/height 会清空画布,
    // resize 风暴(visualViewport/URL 栏微调用)下就是闪屏根源(2026-12-15 移动反馈)
    if (canvas.width === w && canvas.height === h
      && canvas.style.width === innerWidth + 'px' && canvas.style.height === innerHeight + 'px') return;
    canvas.width = w;
    canvas.height = h;
    canvas.style.width = innerWidth + 'px';
    canvas.style.height = innerHeight + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  addEventListener('resize', resize);
  addEventListener('orientationchange', resize);
  if (window.visualViewport) visualViewport.addEventListener('resize', resize);
  // 移动端首屏布局稳定晚于脚本执行:resize() 可能测到陈旧 innerWidth 且后续无 resize 事件
  // (2026-12-15 手机实测:画布卡在 180px 宽,内容半尺寸+边界错位)→ 多时点重测 + 轮询兜底
  setTimeout(resize, 100); setTimeout(resize, 500); setTimeout(resize, 1000);
  setInterval(resize, 500);
  resize();
  // 鱼缸出口面板:自身+peer 塘,点击自由连接(2026-12-15 用户需求)
  $('hudTanks').onclick = async () => {
    const p = $('tankPanel');
    const show = p.style.display !== 'block';
    p.style.display = show ? 'block' : 'none';
    if (!show) return;
    try {
      const j = await fetch('/tanks/list').then((r) => r.json());
      const rows = [`<div class="row"><span>▶ ${j.self.id}(自身)· 在线 ${j.self.online}</span><span></span></div>`];
      for (const t of j.peers || []) {
        const on = t.online;
        rows.push(`<div class="row"><span>${t.id || t.url} · 在线 ${on === null || on === undefined ? '离线' : on}</span><span>${t.publicUrl ? `<button data-tank="${t.publicUrl}">连接</button>` : '<span class="small">无公网地址</span>'}</span></div>`);
      }
      $('tankList').innerHTML = rows.join('');
      $('tankList').querySelectorAll('button[data-tank]').forEach((b) => {
        b.onclick = () => { toast(`切换 ${b.dataset.tank}…`, 2500); S.net.switchTo(b.dataset.tank); p.style.display = 'none'; };
      });
    } catch (e) { $('tankList').innerHTML = '<div class="small">拉取失败(peer 状态未就绪)</div>'; }
  };
  $('tankClose').onclick = () => { $('tankPanel').style.display = 'none'; };

  // 气泡/心情上头绘制(2026-12-15)
  function drawBubble(x, y, text) {
    ctx.font = '11px system-ui';
    ctx.textAlign = 'center';
    const w = Math.min(180, ctx.measureText(text).width + 12);
    ctx.fillStyle = 'rgba(0,10,20,0.72)';
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x - w / 2, y - 16, w, 18, 6); else ctx.rect(x - w / 2, y - 16, w, 18);
    ctx.fill();
    ctx.fillStyle = '#e0f7fa';
    ctx.fillText(text, x, y - 4);
  }
  function drawMoodBubble(x, y, r, mood, bubble) {
    if (mood) { ctx.font = '11px system-ui'; ctx.textAlign = 'center'; ctx.fillStyle = 'rgba(255,255,255,0.75)'; ctx.fillText(mood, x, y - r - 8); }
    if (bubble && Date.now() < bubble.until) drawBubble(x, y - r - 20, bubble.text);
  }

  // 构建版本号角标(诊断:端上跑的是哪份 bundle;移动端 smear 类问题先对版本)
  (function () {
    const el = document.getElementById('buildTag');
    if (el) el.textContent = `build 2026-12-15f · dpr≤${LOW_POWER ? 1.5 : 2} · ${LOW_POWER ? 'lowpower' : 'desktop'}`;
  })();

  // ---------- 数值工具 ----------
  function radiusOf(value) {
    const f = S.config || { birthValue: 100, radiusBase: 8, radiusGrowth: 7, radiusMax: 60 };
    return Math.min(f.radiusMax, f.radiusBase + f.radiusGrowth * Math.log10(value / f.birthValue + 1));
  }
  const TITLE_NAMES = { 'first-evolve': '先驱', 'hunt-10': '猎手', 'items-100': '美食家', 'pred-5': '凶猛', 'survive-7d': '老鱼' };

  function renderQuests() {
    const qs = S.questState;
    if (!qs) return;
    $('qsDay').textContent = qs.day;
    const list = $('qsList');
    list.innerHTML = '';
    for (const q of qs.quests || []) {
      const done = q.prog >= q.target;
      const div = document.createElement('div');
      div.className = 'qsItem' + (q.claimed ? ' done' : '');
      div.innerHTML = `<div class="prog">${q.label} ${q.prog}/${q.target} · 奖 ${q.reward}
        <div class="bar"><i style="width:${Math.min(100, (q.prog / q.target) * 100)}%"></i></div></div>`;
      const btn = document.createElement('button');
      btn.textContent = q.claimed ? '已领' : done ? '领取' : '未完成';
      btn.disabled = q.claimed || !done;
      btn.onclick = () => { S.net.send({ t: 'questClaim', id: q.id }); };
      div.appendChild(btn);
      list.appendChild(div);
    }
  }

  // 价值显示:代币数额带小数尾(unit.decimals),直观展示价值
  function fmtValue(v) {
    const d = (S.config && S.config.unit && S.config.unit.decimals) || 0;
    if (!d) return String(Math.floor(v));
    return v.toFixed(d).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  }

  function fishTier(value) {
    if (value < 150) return { color: '#9e9e9e', name: '幼苗' };
    if (value < 1000) return { color: '#f5f5f5', name: '小鱼' };
    if (value < 10000) return { color: '#4caf50', name: '大鱼' };
    if (value < 100000) return { color: '#2196f3', name: '猛鱼' };
    return { color: '#ab47bc', name: '鱼王' };
  }
  // 形态(D18):颜色+形状由 form 决定;缺配置时退化为圆+灰
  function formOf(form) {
    const ev = S.config && S.config.evolution;
    if (ev && ev.forms && ev.forms[form]) return ev.forms[form];
    return { color: '#9e9e9e', shape: 'circle', name: '' };
  }
  function addrHash(a) {
    let h = 2166126061;
    for (let i = 0; i < a.length; i++) { h ^= a.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0) / 4294967296;
  }
  // 程序化花纹:绿档起条纹、蓝档起斑点(相位按地址哈希,每鱼不同)
  function drawPattern(sx, sy, r, addr, value) {
    const ph = addrHash(addr || '?') * Math.PI;
    ctx.save();
    ctx.beginPath();
    ctx.arc(sx, sy, r * 0.98, 0, Math.PI * 2);
    ctx.clip();
    ctx.strokeStyle = 'rgba(0,0,0,0.25)';
    ctx.lineWidth = Math.max(1, r * 0.12);
    if (value >= 1000) {
      for (let i = -1; i <= 1; i++) {
        const off = i * r * 0.5 + Math.sin(ph) * r * 0.15;
        ctx.beginPath();
        ctx.moveTo(sx + off, sy - r);
        ctx.quadraticCurveTo(sx + off + r * 0.2, sy, sx + off, sy + r);
        ctx.stroke();
      }
    }
    if (value >= 10000) {
      ctx.fillStyle = 'rgba(255,255,255,0.35)';
      for (let i = 0; i < 5; i++) {
        const a = ph + i * 1.256;
        ctx.beginPath();
        ctx.arc(sx + Math.cos(a) * r * 0.5, sy + Math.sin(a) * r * 0.5, r * 0.14, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  // 皮肤图案叠加(pattern 研究自游戏界稀有度视觉惯例:plain/spotted/striped/metal/flame/prism)
  function drawSkinPattern(x, y, r, pattern, color) {
    if (!pattern || pattern === 'plain') return;
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.clip();
    if (pattern === 'spotted') {
      ctx.fillStyle = 'rgba(255,255,255,0.5)';
      for (let i = 0; i < 5; i++) {
        const a = i * 1.256 + 0.4;
        ctx.beginPath(); ctx.arc(x + Math.cos(a) * r * 0.5, y + Math.sin(a) * r * 0.5, r * 0.16, 0, Math.PI * 2); ctx.fill();
      }
    } else if (pattern === 'striped') {
      ctx.strokeStyle = 'rgba(0,0,0,0.3)';
      ctx.lineWidth = Math.max(1, r * 0.14);
      for (let i = -1; i <= 1; i++) {
        ctx.beginPath(); ctx.moveTo(x + i * r * 0.45, y - r); ctx.lineTo(x + i * r * 0.45 + r * 0.15, y + r); ctx.stroke();
      }
    } else if (pattern === 'metal') {
      ctx.strokeStyle = 'rgba(255,255,255,0.65)';
      ctx.lineWidth = Math.max(1, r * 0.1);
      for (let i = -1; i <= 1; i++) {
        ctx.beginPath(); ctx.moveTo(x - r, y + i * r * 0.4); ctx.lineTo(x + r, y + i * r * 0.4 - r * 0.3); ctx.stroke();
      }
    } else if (pattern === 'flame') {
      ctx.strokeStyle = 'rgba(255,120,0,0.7)';
      ctx.lineWidth = Math.max(1.5, r * 0.16);
      ctx.beginPath(); ctx.arc(x - r * 0.4, y, r * 0.7, -0.9, 0.9); ctx.stroke();
    } else if (pattern === 'prism') {
      const hues = [0, 60, 120, 180, 240, 300];
      for (let i = 0; i < hues.length; i++) {
        ctx.fillStyle = `hsla(${hues[i]},90%,60%,0.55)`;
        const a = i * 1.047 + 0.3;
        ctx.beginPath(); ctx.arc(x + Math.cos(a) * r * 0.55, y + Math.sin(a) * r * 0.55, r * 0.18, 0, Math.PI * 2); ctx.fill();
      }
    }
    ctx.restore();
  }

  // ---------- 精灵缓存(2026-12-15:质感 pass + 每帧成本优化) ----------
  // 渐变/发光烘进离屏 canvas,每帧只 drawImage——弱设备刷新/渲染不再被路径开销卡住
  const SPRITES = new Map();
  function bakeSprite(key, w, h, draw) {
    let cv = SPRITES.get(key);
    if (!cv) {
      cv = document.createElement('canvas');
      cv.width = Math.max(2, Math.ceil(w)); cv.height = Math.max(2, Math.ceil(h));
      draw(cv.getContext('2d'), cv.width, cv.height);
      SPRITES.set(key, cv);
    }
    return cv;
  }
  // hex 调色:k>0 提亮趋白,k<0 压暗趋黑
  function shade(hex, k) {
    const n = parseInt(hex.slice(1), 16);
    let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    const t = k > 0 ? 255 : 0, a = Math.abs(k);
    r = Math.round(r + (t - r) * a); g = Math.round(g + (t - g) * a); b = Math.round(b + (t - b) * a);
    return `rgb(${r},${g},${b})`;
  }
  const FISH_U = 32; // 鱼身精灵单位半径,drawImage 按 r/FISH_U 缩放
  // 鱼身精灵(2026-12-15 美化:尖吻贝塞尔+背鳍/胸鳍+鳃裂+轮廓;尾鳍移出,由 drawFishEnt 每帧摆动)
  // 头朝 +x,身体中心=画布中心(旋转/缩放锚点)
  function fishSprite(shape, color) {
    return bakeSprite(`fish|${shape}|${color}`, FISH_U * 4.0, FISH_U * 3.4, (c, w, h) => {
      const r = FISH_U;
      const dragon = shape === 'dragon';
      const cx = w / 2, cy = h / 2;
      const rx = dragon ? r * 1.3 : r * 1.15, ry = dragon ? r * 0.9 : r * 0.75;
      const body = () => {
        c.beginPath();
        c.moveTo(cx + rx * 1.18, cy);
        c.quadraticCurveTo(cx + rx * 0.55, cy - ry * 1.02, cx - rx * 0.15, cy - ry * 0.95);
        c.quadraticCurveTo(cx - rx * 0.85, cy - ry * 0.75, cx - rx * 0.95, cy);
        c.quadraticCurveTo(cx - rx * 0.85, cy + ry * 0.75, cx - rx * 0.15, cy + ry * 0.95);
        c.quadraticCurveTo(cx + rx * 0.55, cy + ry * 1.02, cx + rx * 1.18, cy);
        c.closePath();
      };
      // 背鳍(先画,身体压住鳍根)
      c.fillStyle = shade(color, -0.15);
      c.beginPath();
      c.moveTo(cx - rx * 0.35, cy - ry * 0.7);
      c.quadraticCurveTo(cx + rx * 0.05, cy - ry * (dragon ? 1.95 : 1.6), cx + rx * 0.45, cy - ry * 0.65);
      c.closePath(); c.fill();
      // 身体(径向渐变:高光→本色→暗缘)
      const g = c.createRadialGradient(cx - rx * 0.3, cy - ry * 0.6, r * 0.2, cx, cy, rx * 1.4);
      g.addColorStop(0, shade(color, 0.5)); g.addColorStop(0.55, color); g.addColorStop(1, shade(color, -0.4));
      c.fillStyle = g;
      body(); c.fill();
      // 胸鳍
      c.fillStyle = shade(color, -0.2);
      c.beginPath();
      c.moveTo(cx + rx * 0.25, cy + ry * 0.3);
      c.quadraticCurveTo(cx - rx * 0.1, cy + ry * 1.15, cx - rx * 0.4, cy + ry * 0.5);
      c.closePath(); c.fill();
      // 腹部高光 + 鳃裂 + 轮廓
      c.fillStyle = 'rgba(255,255,255,0.20)';
      c.beginPath(); c.ellipse(cx + rx * 0.1, cy + ry * 0.32, rx * 0.62, ry * 0.34, 0, 0, Math.PI * 2); c.fill();
      c.strokeStyle = shade(color, -0.35); c.lineWidth = 1;
      c.beginPath(); c.arc(cx + rx * 0.42, cy, ry * 0.62, -1.1, 1.1); c.stroke();
      c.strokeStyle = shade(color, -0.5);
      body(); c.stroke();
      // 眼
      c.fillStyle = 'rgba(255,255,255,0.92)';
      c.beginPath(); c.arc(cx + rx * 0.68, cy - ry * 0.22, r * 0.15, 0, Math.PI * 2); c.fill();
      c.fillStyle = '#10202c';
      c.beginPath(); c.arc(cx + rx * 0.71, cy - ry * 0.22, r * 0.075, 0, Math.PI * 2); c.fill();
    });
  }
  // 鱼实体渲染:身体精灵旋转到朝向 + 尾鳍每帧路径(摆动幅度∝速度,相位按个体错开)
  function drawFishEnt(x, y, r, shape, color, ang, swing) {
    const dragon = shape === 'dragon';
    const s = r / FISH_U;
    const cv = fishSprite(dragon ? 'dragon' : 'fish', color);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(ang || 0);
    // 尾鳍:躯干尾柄(-x)处,缺刻扇形,随 swing 摆
    const jx = -(dragon ? r * 1.3 : r * 1.15) * 0.9;
    const td = Math.PI + (swing || 0);
    ctx.fillStyle = shade(color, -0.2);
    ctx.beginPath();
    ctx.moveTo(jx, 0);
    ctx.lineTo(jx + Math.cos(td - 0.5) * r * 0.95, Math.sin(td - 0.5) * r * 0.95);
    ctx.lineTo(jx + Math.cos(td - 0.22) * r * 0.5, Math.sin(td - 0.22) * r * 0.5);
    ctx.lineTo(jx + Math.cos(td + 0.22) * r * 0.5, Math.sin(td + 0.22) * r * 0.5);
    ctx.lineTo(jx + Math.cos(td + 0.5) * r * 0.95, Math.sin(td + 0.5) * r * 0.95);
    ctx.closePath(); ctx.fill();
    ctx.drawImage(cv, -cv.width / 2 * s, -cv.height / 2 * s, cv.width * s, cv.height * s);
    ctx.restore();
  }
  // 摆尾相位:~9Hz,幅度随速度归一值(0 待机微漂 → 1 全摆)
  function fishSwing(t, ph, speedNorm) {
    return Math.sin(t / 110 + ph) * (0.1 + 0.45 * Math.min(1, speedNorm || 0));
  }
  // ---------- org 皮肤(2026-12-15:每物种程序化外观,替代旧「色点+形状」渲染) ----------
  function orgPhase(id) { let h = 0; for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 997; return h * 0.0063; }
  // sp=物种配置 sx/sy=屏幕坐标 r=基准半径 t=时间(ms) ph=个体相位(游动/摆动用)
  function drawOrgSpecies(sp, sx, sy, r, t, ph) {
    const c = sp.color;
    const sway = Math.sin(t / 650 + ph);
    ctx.save();
    ctx.translate(sx, sy);
    ctx.fillStyle = c; ctx.strokeStyle = c; ctx.lineWidth = 1.4; ctx.lineCap = 'round';
    const fishBody = (w, h) => { // 椭圆身+三角尾(头朝右)
      ctx.beginPath(); ctx.ellipse(0, 0, w, h, sway * 0.06, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.moveTo(-w * 0.9, 0); ctx.lineTo(-w * 1.7, -h * 0.9); ctx.lineTo(-w * 1.7, h * 0.9); ctx.closePath(); ctx.fill();
    };
    switch (sp.id) {
      case 'cryptorare': { // 加密稀有专属视觉(13 文档 §6.3):脉冲光晕+旋转符文环+符文字身+环绕火花
        const pulse = 0.75 + 0.25 * Math.sin(t / 260 + ph);
        const rot = t / 900 + ph;
        ctx.save();
        ctx.globalAlpha = 0.28 * pulse; // 光晕
        ctx.fillStyle = '#00e5ff';
        ctx.beginPath(); ctx.arc(0, 0, r * 1.9, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
        ctx.strokeStyle = '#00e5ff'; ctx.lineWidth = 1.2; // 符文环:6 旋转刻线
        for (let i = 0; i < 6; i++) {
          const a = rot + i * 1.047;
          const px = Math.cos(a) * r * 1.45, py = Math.sin(a) * r * 1.45;
          ctx.beginPath(); ctx.moveTo(px * 0.82, py * 0.82); ctx.lineTo(px * 1.12, py * 1.12); ctx.stroke();
        }
        fishBody(r * 0.95, r * 0.42); // 符文字身
        ctx.fillStyle = 'rgba(255,255,255,0.55)'; // 背高光
        ctx.beginPath(); ctx.ellipse(r * 0.25, -r * 0.12, r * 0.3, r * 0.14, 0, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#00303a'; // 眼
        ctx.beginPath(); ctx.arc(r * 0.62, -r * 0.1, r * 0.1, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,0.8)'; // 环绕火花
        for (let i = 0; i < 3; i++) {
          const a = -rot * 1.6 + i * 2.09;
          ctx.beginPath(); ctx.arc(Math.cos(a) * r * 1.15, Math.sin(a) * r * 1.15, r * 0.12 * pulse, 0, Math.PI * 2); ctx.fill();
        }
        break;
      }
      case 'phyto': // 浮游植物:群落小圆簇+核点
        for (let i = 0; i < 4; i++) { const a = i * 1.57 + ph; ctx.beginPath(); ctx.arc(Math.cos(a) * r * 0.45, Math.sin(a) * r * 0.45, r * 0.34, 0, Math.PI * 2); ctx.fill(); }
        ctx.fillStyle = 'rgba(255,255,255,0.35)';
        for (let i = 0; i < 4; i++) { const a = i * 1.57 + ph; ctx.beginPath(); ctx.arc(Math.cos(a) * r * 0.45 - r * 0.1, Math.sin(a) * r * 0.45 - r * 0.1, r * 0.1, 0, Math.PI * 2); ctx.fill(); }
        ctx.fillStyle = c;
        break;
      case 'diatom': // 硅藻:六角壳面(旋转微摆)
        ctx.rotate(sway * 0.2);
        ctx.beginPath();
        for (let i = 0; i < 6; i++) { const a = i * 1.047; const px = Math.cos(a) * r, py = Math.sin(a) * r; i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); }
        ctx.closePath(); ctx.stroke();
        for (let i = 0; i < 6; i++) { const a = i * 1.047; ctx.beginPath(); ctx.moveTo(Math.cos(a) * r * 0.35, Math.sin(a) * r * 0.35); ctx.lineTo(Math.cos(a) * r * 0.85, Math.sin(a) * r * 0.85); ctx.stroke(); }
        ctx.beginPath(); ctx.arc(0, 0, r * 0.35, 0, Math.PI * 2); ctx.fill();
        break;
      case 'algae': case 'seagrass': case 'kelp': { // 丝状藻:摆动藻丝(海带更粗更高)
        const n = sp.id === 'kelp' ? 1 : sp.id === 'seagrass' ? 3 : 2;
        const len = sp.id === 'kelp' ? r * 2.4 : r * 1.7;
        ctx.lineWidth = sp.id === 'kelp' ? r * 0.45 : 1.6;
        for (let i = 0; i < n; i++) {
          const ox = (i - (n - 1) / 2) * r * 0.7;
          ctx.beginPath(); ctx.moveTo(ox, len * 0.5);
          ctx.quadraticCurveTo(ox + sway * r * 0.6, 0, ox + sway * r * 0.9, -len * 0.5);
          ctx.stroke();
        }
        break;
      }
      case 'coralline': // 珊瑚藻:壳状钙化团块+斑纹
        for (let i = 0; i < 3; i++) { const a = i * 2.1 + ph; ctx.beginPath(); ctx.arc(Math.cos(a) * r * 0.4, Math.sin(a) * r * 0.35, r * 0.5, 0, Math.PI * 2); ctx.fill(); }
        ctx.fillStyle = 'rgba(255,255,255,0.4)';
        for (let i = 0; i < 5; i++) { const a = i * 1.3 + ph; ctx.beginPath(); ctx.arc(Math.cos(a) * r * 0.5, Math.sin(a) * r * 0.4, r * 0.09, 0, Math.PI * 2); ctx.fill(); }
        ctx.fillStyle = c;
        break;
      case 'copepod': // 挠足类:泪滴身+触角
        ctx.beginPath(); ctx.ellipse(0, 0, r * 0.55, r * 0.9, sway * 0.15, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.moveTo(0, -r * 0.8); ctx.lineTo(-r * 0.5, -r * 1.5); ctx.moveTo(0, -r * 0.8); ctx.lineTo(r * 0.5, -r * 1.5); ctx.stroke();
        break;
      case 'krill': case 'cleaner': { // 虾类:弯身+尾扇(清洁虾带白纹)
        ctx.lineWidth = r * 0.4;
        ctx.beginPath(); ctx.arc(0, 0, r * 0.75, 0.7, Math.PI * 1.5); ctx.stroke();
        ctx.lineWidth = 1.2;
        const ta = Math.PI * 1.5;
        const tx = Math.cos(ta) * r * 0.75, ty = Math.sin(ta) * r * 0.75;
        ctx.beginPath(); ctx.moveTo(tx, ty); ctx.lineTo(tx - r * 0.5, ty - r * 0.35); ctx.moveTo(tx, ty); ctx.lineTo(tx - r * 0.55, ty + r * 0.2); ctx.stroke();
        if (sp.id === 'cleaner') { ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(0, 0, r * 0.75, 0.9, Math.PI * 1.3); ctx.stroke(); }
        break;
      }
      case 'urchin': // 海胆:棘球
        ctx.beginPath(); ctx.arc(0, 0, r * 0.6, 0, Math.PI * 2); ctx.fill();
        ctx.lineWidth = 1.2;
        for (let i = 0; i < 8; i++) { const a = i * 0.785 + sway * 0.1; ctx.beginPath(); ctx.moveTo(Math.cos(a) * r * 0.6, Math.sin(a) * r * 0.6); ctx.lineTo(Math.cos(a) * r * 1.15, Math.sin(a) * r * 1.15); ctx.stroke(); }
        break;
      case 'amphipod': // 端足类:逗号弯身+短足
        ctx.lineWidth = r * 0.45;
        ctx.beginPath(); ctx.arc(0, -r * 0.2, r * 0.6, 0.4, Math.PI * 1.2); ctx.stroke();
        ctx.lineWidth = 1;
        for (let i = 0; i < 3; i++) { const a = 0.8 + i * 0.5; ctx.beginPath(); ctx.moveTo(Math.cos(a) * r * 0.6, Math.sin(a) * r * 0.6 - r * 0.2); ctx.lineTo(Math.cos(a) * r * 0.95, Math.sin(a) * r * 0.95 + r * 0.35); ctx.stroke(); }
        break;
      case 'snail': // 海螺:螺壳+腹足+眼柄
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        for (let a = 0; a <= Math.PI * 4.2; a += 0.25) { const rr = r * 0.16 + a * r * 0.07; const px = Math.cos(a) * rr, py = Math.sin(a) * rr - r * 0.25; a ? ctx.lineTo(px, py) : ctx.moveTo(px, py); }
        ctx.stroke();
        ctx.beginPath(); ctx.ellipse(0, r * 0.55, r * 0.7, r * 0.24, 0, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.moveTo(r * 0.5, r * 0.45); ctx.lineTo(r * 0.75, r * 0.05); ctx.moveTo(r * 0.32, r * 0.45); ctx.lineTo(r * 0.48, r * 0.1); ctx.stroke();
        break;
      case 'oyster': // 牡蛎:扇形壳+放射肋
        ctx.beginPath(); ctx.moveTo(0, r * 0.7);
        ctx.arc(0, r * 0.7, r * 1.2, -Math.PI * 0.85, -Math.PI * 0.15);
        ctx.closePath(); ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.3)'; ctx.lineWidth = 1;
        for (let i = 1; i < 4; i++) { const a = -Math.PI * 0.85 + i * (Math.PI * 0.7 / 4); ctx.beginPath(); ctx.moveTo(0, r * 0.7); ctx.lineTo(Math.cos(a) * r * 1.2, r * 0.7 + Math.sin(a) * r * 1.2); ctx.stroke(); }
        break;
      case 'cuttlefish': // 乌贼: mantle+侧鳍+触腕
        ctx.beginPath(); ctx.moveTo(0, -r); ctx.quadraticCurveTo(r * 0.8, 0, 0, r * 0.8); ctx.quadraticCurveTo(-r * 0.8, 0, 0, -r); ctx.fill();
        ctx.beginPath(); ctx.ellipse(-r * 0.75, 0, r * 0.5, r * 0.32, 0.6, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.ellipse(r * 0.75, 0, r * 0.5, r * 0.32, -0.6, 0, Math.PI * 2); ctx.fill();
        ctx.lineWidth = 1;
        for (let i = -1; i <= 1; i++) { ctx.beginPath(); ctx.moveTo(0, r * 0.8); ctx.quadraticCurveTo(i * r * 0.3, r * 1.3, i * r * 0.5 + sway * 2, r * 1.6); ctx.stroke(); }
        break;
      case 'reefshark': // 礁鲨:纺锤身+背鳍+歪尾
        ctx.beginPath(); ctx.ellipse(0, 0, r * 1.2, r * 0.45, sway * 0.08, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.moveTo(-r * 0.2, -r * 0.4); ctx.lineTo(0, -r); ctx.lineTo(r * 0.3, -r * 0.4); ctx.closePath(); ctx.fill();
        ctx.beginPath(); ctx.moveTo(-r * 1.1, 0); ctx.lineTo(-r * 1.7, -r * 0.55); ctx.lineTo(-r * 1.45, 0); ctx.lineTo(-r * 1.7, r * 0.45); ctx.closePath(); ctx.fill();
        break;
      case 'grouper': // 石斑:粗壮身+斑纹
        fishBody(r * 0.9, r * 0.62);
        ctx.fillStyle = 'rgba(0,0,0,0.25)';
        for (let i = 0; i < 3; i++) { ctx.beginPath(); ctx.arc((i - 1) * r * 0.35, (i % 2 ? 0.15 : -0.15) * r, r * 0.12, 0, Math.PI * 2); ctx.fill(); }
        break;
      case 'fry': fishBody(r * 0.8, r * 0.38); break; // 仔稚鱼:小身叉尾
      case 'rabbitfish': fishBody(r * 0.95, r * 0.42); break;
      case 'lanternfish': // 灯笼鱼:鱼身+发光器
        fishBody(r * 0.95, r * 0.42);
        ctx.fillStyle = '#fff59d'; ctx.beginPath(); ctx.arc(r * 0.55, r * 0.35, r * 0.16, 0, Math.PI * 2); ctx.fill();
        break;
      case 'parrot': // 鹦嘴鱼:鱼身+喙
        fishBody(r * 0.95, r * 0.45);
        ctx.beginPath(); ctx.moveTo(r * 0.9, 0); ctx.lineTo(r * 1.4, -r * 0.12); ctx.lineTo(r * 1.4, r * 0.12); ctx.closePath(); ctx.fill();
        break;
      case 'tunajuv': // 金枪鱼幼鱼:流线身+背脂鳍
        fishBody(r * 1.05, r * 0.38);
        ctx.beginPath(); ctx.moveTo(0, -r * 0.36); ctx.lineTo(r * 0.25, -r * 0.7); ctx.lineTo(r * 0.45, -r * 0.36); ctx.closePath(); ctx.fill();
        break;
      default: { // 未知物种回退:旧形状开关
        ctx.fillStyle = c;
        if (sp.shape === 'dot') { ctx.beginPath(); ctx.arc(0, 0, r * 0.7, 0, Math.PI * 2); ctx.fill(); }
        else if (sp.shape === 'frond') { ctx.beginPath(); ctx.moveTo(0, -r); ctx.quadraticCurveTo(r, 0, 0, r); ctx.quadraticCurveTo(-r, 0, 0, -r); ctx.stroke(); }
        else if (sp.shape === 'spike') { ctx.beginPath(); ctx.arc(0, 0, r * 0.6, 0, Math.PI * 2); ctx.fill(); for (let i = 0; i < 6; i++) { const a = i * 1.047; ctx.beginPath(); ctx.moveTo(Math.cos(a) * r * 0.6, Math.sin(a) * r * 0.6); ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r); ctx.stroke(); } }
        else if (sp.shape === 'shell') { ctx.lineWidth = 1.5; ctx.beginPath(); for (let a = 0; a <= Math.PI * 4.2; a += 0.25) { const rr = r * 0.18 + a * r * 0.075; const px = Math.cos(a) * rr, py = Math.sin(a) * rr; a ? ctx.lineTo(px, py) : ctx.moveTo(px, py); } ctx.stroke(); }
        else fishBody(r * 0.95, r * 0.42);
      }
    }
    ctx.restore();
  }
  function toast(text, ms) {
    S.toasts.push({ text, until: performance.now() + (ms || 2500) });
    if (S.toasts.length > 4) S.toasts.shift();
  }

  // ---------- 输入 ----------
  function screenToWorld(sx, sy) {
    const cam = camera();
    return { x: sx + cam.x, y: sy + cam.y };
  }
  function camera() {
    const vw = innerWidth, vh = innerHeight;
    const focus = (S.viewRoom !== null && S.specTarget && S.remotes.has(S.specTarget)) ? S.remotes.get(S.specTarget) : { x: S.x, y: S.y };
    let cx = focus.x - vw / 2, cy = focus.y - vh / 2;
    cx = Math.max(0, Math.min(S.world.width - vw, cx));
    cy = Math.max(0, Math.min(S.world.height - vh, cy));
    if (S.world.width < vw) cx = (S.world.width - vw) / 2;
    if (S.world.height < vh) cy = (S.world.height - vh) / 2;
    return { x: cx, y: cy };
  }

  // 可捕食目标:比自己小 + 距离在撕咬范围内
  function predationTargets() {
    const out = [];
    for (const [addr, o] of S.remotes) {
      if (o.value >= S.value) continue;
      const d = Math.hypot(o.x - S.x, o.y - S.y);
      if (d <= S.r + o.r + 6) out.push({ addr, d });
    }
    out.sort((a, b) => a.d - b.d);
    return out;
  }
  function tryEatNpcAt(wx, wy) {
    const reach = S.r + 10 + ((S.config && S.config.eatReachBonus) || 24);
    let best = null;
    for (const [id, npc] of S.npcs) {
      if (S.value <= npc.value) continue;
      const e = estPos(npc);
      if (Math.hypot(e.x - S.x, e.y - S.y) > reach) continue;
      const d = Math.hypot(e.x - wx, e.y - wy);
      if (d < 40 && (!best || d < best.d)) best = { id, npc, d };
    }
    if (best) { S.net.send({ t: 'npcEat', id: best.id }); return true; }
    return false;
  }
  // 点击吃物品:鱼在服务器 reach 内才发请求(服务器同距校验,超距不发)
  function tryEatItemAt(wx, wy) {
    const reach = S.r + 10 + ((S.config && S.config.eatReachBonus) || 24);
    let best = null;
    for (const [id, it] of S.items) {
      if (Math.hypot(it.x - S.x, it.y - S.y) > reach) continue;
      const d = Math.hypot(it.x - wx, it.y - wy);
      if (d < 30 && (!best || d < best.d)) best = { id, d };
    }
    if (!best) return false;
    S.net.send({ t: 'eatItem', id: best.id });
    return true;
  }

  function dietCap() {
    if (!S.eco) return 9;
    const d = S.eco.dietByForm || [9];
    return d[Math.min(S.form, d.length - 1)];
  }
  function orgById(id) { return S.eco ? (S.eco.species.find((x) => x.id === id) || null) : null; }
  // 估算真位置 = 上次广播目标位 + 速度×已过时间(吃判定对齐服务器真位置;插值位置滞后)
  function estPos(o) {
    if (!o || !o.lastMoveAt) return o;
    const dt = (Date.now() - o.lastMoveAt) / 1000;
    if (dt <= 0) return o;
    return { x: o.tx + (o.vx || 0) * dt, y: o.ty + (o.vy || 0) * dt };
  }
  function tryEatOrgAt(wx, wy) {
    if (!S.eco) return false;
    const reach = S.r + 20;
    let best = null;
    for (const [id, o] of S.orgs) {
      const sp = orgById(o.species);
      if (!sp) continue;
      const e = estPos(o);
      if (Math.hypot(e.x - S.x, e.y - S.y) > reach + 14) continue;
      const d = Math.hypot(e.x - wx, e.y - wy);
      if (d < 26 && (!best || d < best.d)) best = { id, sp, d };
    }
    if (!best) return false;
    if (best.sp.trophic > dietCap()) { toast('食谱限制:超出当前形态可食营养级', 1800); return true; }
    S.net.send({ t: 'eatOrg', id: best.id });
    return true;
  }
  function tryEatNearestOrg() {
    if (!S.eco) return false;
    const reach = S.r + 20;
    let best = null;
    for (const [id, o] of S.orgs) {
      const sp = orgById(o.species);
      if (!sp || sp.trophic > dietCap()) continue;
      const d = Math.hypot(o.x - S.x, o.y - S.y);
      if (d <= reach && (!best || d < best.d)) best = { id, d };
    }
    if (!best) return false;
    S.net.send({ t: 'eatOrg', id: best.id });
    return true;
  }

  function tryEatAt(wx, wy) {
    if (tryEatOrgAt(wx, wy)) return true;
    if (tryEatNpcAt(wx, wy)) return true;
    if (tryEatItemAt(wx, wy)) return true; // 点击吃物品(鱼在 reach 内才发)
    // 点谁吃谁:找光标附近最近的可捕食玩家
    let best = null;
    for (const t of predationTargets()) {
      const o = S.remotes.get(t.addr);
      const d = Math.hypot(o.x - wx, o.y - wy);
      if (d <= o.r + 30 && (!best || d < best.d)) best = { addr: t.addr, d };
    }
    if (best) {
      S.net.send({ t: 'eat', target: best.addr });
      return true;
    }
    return false;
  }
  function tryEatNearest() {
    if (tryEatNearestOrg()) return true;
    const reach = S.r + 10 + ((S.config && S.config.eatReachBonus) || 24);
    let bestNpc = null;
    for (const [id, npc] of S.npcs) {
      if (S.value <= npc.value) continue;
      const d = Math.hypot(npc.x - S.x, npc.y - S.y);
      if (d <= reach && (!bestNpc || d < bestNpc.d)) bestNpc = { id, d };
    }
    if (bestNpc) { S.net.send({ t: 'npcEat', id: bestNpc.id }); return true; }
    const ts = predationTargets();
    if (ts.length) { S.net.send({ t: 'eat', target: ts[0].addr }); return true; }
    return false;
  }

  // 方向键控制(2026-12-15 需求:鼠标只负责点击/窗口):方向键 + WASD,松开即停
  // 稀有度标识(2026-12-15):normal→rare 分档 + 稀有全屏提示
  const RARITY_CN = { common: '普通', fine: '优质', rare: '稀有', epic: '史诗', legendary: '传说' };
  const RARE_SET = new Set(['rare', 'epic', 'legendary']);
  const RARITY_COLOR = { rare: '#4fc3f7', epic: '#b388ff', legendary: '#ffd54f' };
  function rareBanner(text, color) {
    const el = document.getElementById('rareBanner');
    if (!el) return;
    el.textContent = text;
    el.style.color = color || '#fff';
    el.style.borderColor = color || '#fff';
    el.classList.remove('show');
    void el.offsetWidth; // 重启 CSS 动画
    el.classList.add('show');
  }
  const KEYS = new Set();
  // e.code 与布局/输入法无关:e.key 会被中文 IME/布局切换吃掉(2026-12-15 反馈「不太灵」)
  const KEYMAP = {
    ArrowLeft: 'L', KeyA: 'L', ArrowRight: 'R', KeyD: 'R',
    ArrowUp: 'U', KeyW: 'U', ArrowDown: 'D', KeyS: 'D',
  };
  function requestSprint() {
    if (S.addr && S.net) S.net.send({ t: 'sprint' });
  }
  // 移动端加速按钮(触屏设备显示;桌面用 Shift 键)——同一请求路径
  const COARSE = !!(window.matchMedia && matchMedia('(pointer: coarse)').matches);
  const sprintBtn = document.getElementById('sprintBtn');
  if (sprintBtn) {
    if (COARSE) sprintBtn.style.display = 'block';
    sprintBtn.addEventListener('touchstart', (e) => { e.preventDefault(); requestSprint(); }, { passive: false });
    sprintBtn.addEventListener('click', (e) => { e.preventDefault(); requestSprint(); });
  }
  addEventListener('keydown', (e) => {
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) e.preventDefault();
    const k = KEYMAP[e.code];
    if (k) { KEYS.add(k); keyDebug(); }
    // 加速键:Shift 触发,服务器管冷却(20s)
    if (!e.repeat && (e.code === 'ShiftLeft' || e.code === 'ShiftRight')) requestSprint();
  });
  addEventListener('keyup', (e) => { const k = KEYMAP[e.code]; if (k) { KEYS.delete(k); keyDebug(); } });
  addEventListener('blur', () => { KEYS.clear(); keyDebug(); });
  function keyVec() {
    let x = 0, y = 0;
    if (KEYS.has('L')) x -= 1;
    if (KEYS.has('R')) x += 1;
    if (KEYS.has('U')) y -= 1;
    if (KEYS.has('D')) y += 1;
    return { x, y };
  }
  // 按键状态指示:玩家自查键是否被识别(输入法/布局问题一眼可见)
  function keyDebug() {
    const el = document.getElementById('keyDebug');
    if (!el) return;
    const lbl = { L: '←', R: '→', U: '↑', D: '↓' };
    const on = ['U', 'L', 'D', 'R'].filter((k) => KEYS.has(k)).map((k) => lbl[k]).join('');
    el.textContent = on ? `按键:${on}` : '';
    el.style.opacity = on ? '1' : '0';
  }
  canvas.addEventListener('mousemove', (e) => { S.mouse = screenToWorld(e.clientX, e.clientY); });
  canvas.addEventListener('mousedown', (e) => {
    const w = screenToWorld(e.clientX, e.clientY);
    S.mouse = w;
    if (!tryEatAt(w.x, w.y)) { /* 无目标:鱼继续游向光标 */ }
  });
  addEventListener('keydown', (e) => {
    if (e.code === 'Space') { e.preventDefault(); tryEatNearest(); }
  });

  // 触屏:左半屏摇杆,右半屏点按捕食
  canvas.addEventListener('touchstart', (e) => {
    for (const t of e.changedTouches) {
      if (t.clientX < innerWidth / 2 && !S.joy) {
        S.joy = { id: t.identifier, ox: t.clientX, oy: t.clientY, dx: 0, dy: 0 };
      } else {
        const w = screenToWorld(t.clientX, t.clientY);
        if (!tryEatAt(w.x, w.y)) S.mouse = w;
      }
    }
    e.preventDefault();
  }, { passive: false });
  canvas.addEventListener('touchmove', (e) => {
    for (const t of e.changedTouches) {
      if (S.joy && t.identifier === S.joy.id) {
        const dx = t.clientX - S.joy.ox, dy = t.clientY - S.joy.oy;
        const len = Math.hypot(dx, dy) || 1;
        const cl = Math.min(len, 60);
        S.joy.dx = (dx / len) * cl; S.joy.dy = (dy / len) * cl;
      }
    }
    e.preventDefault();
  }, { passive: false });
  const endTouch = (e) => {
    for (const t of e.changedTouches) {
      if (S.joy && t.identifier === S.joy.id) S.joy = null;
    }
  };
  canvas.addEventListener('touchend', endTouch);
  canvas.addEventListener('touchcancel', endTouch);

  // ---------- 消息处理 ----------
  function onWelcome(msg) {
    // P60 #19:welcome=新会话,先清全部空间态再重建
    S.remotes.clear();
    S.items.clear();
    S.npcs.clear();
    S.addr = msg.addr;
    S.x = msg.x; S.y = msg.y;
    S.value = msg.value;
    S.form = msg.form || 0;
    S.emitToday = msg.emitToday || 0;
    S.titles = msg.titles || [];
    S.world = msg.world;
    S.skinTiers = (msg.config && msg.config.skins && msg.config.skins.tiers) || null;
    S.eco = (msg.config && msg.config.eco) || null;
    S.orgs.clear();
    // 捐赠面板默认隐藏(panelEnabled),游戏成熟需公示时配置开回
    $('hudDon').style.display = (msg.config && msg.config.donation && msg.config.donation.panelEnabled) ? '' : 'none';
    obLoad();
    S.config = msg.config;
    S.roomId = msg.roomId;
    S.r = radiusOf(S.value);
    $('hud').style.display = 'block';
    toast(msg.birth ? '新生命诞生!去吃浮游生物长大吧' : '连接恢复', 3000);
  }

  const ROOM_TYPES = ['join', 'pos', 'posGone', 'itemSpawn', 'itemGone', 'npcSpawn', 'npcMove', 'npcGone', 'died', 'chat'];
  function onMsg(msg) {
    // 观战视图过滤:只看被观战房间的消息
    if (S.viewRoom !== null && ROOM_TYPES.includes(msg.t) && msg.room !== undefined && msg.room !== S.viewRoom) return;
    switch (msg.t) {
      case 'specResult':
        if (msg.ok) {
          S.viewRoom = msg.spectating ? msg.spectating.roomId : null;
          S.specTarget = msg.spectating ? msg.spectating.addr : null;
          S.remotes.clear(); S.items.clear(); S.npcs.clear();
          toast(msg.spectating ? `观战:${msg.spectating.addr.slice(0, 10)}…(房间 ${msg.spectating.roomId})` : '退出观战', 3000);
        } else toast('观战失败:' + (msg.reason || ''), 2000);
        break;
      case 'partyUpdate':
        S.party = msg;
        S.ob.party = true;
        renderParty();
        break;
      case 'partyInvite':
        S.pendingInvite = msg.from;
        toast(`组队邀请:${msg.from.slice(0, 10)}…(点「组队」接受)`, 5000);
        break;
      case 'partyResult':
        if (!msg.ok) {
          const rs = { bad_to: '地址格式错', to_offline: '对方不在线', bad_invite: '邀请无效或过期', full: '队伍已满', bad_op: '未知操作' };
          toast(rs[msg.reason] || msg.reason, 2000);
        }
        break;
      case 'equipResult':
        if (msg.ok) { S.ob.equip++; S.myEquip = Object.assign({}, S.myEquip, { [msg.slot]: msg.tier }); toast(`${msg.slot} 升到 ${msg.tier} 阶`, 2000); }
        else {
          const rs = { bad_slot: '未知槽位', maxed: '已满阶', insufficient: '价值不足', chain_offline: '链离线', chain_fail: '链失败' };
          toast(rs[msg.reason] || msg.reason, 2000);
        }
        break;
      case 'join':
        S.remotes.set(msg.addr, { x: msg.x, y: msg.y, tx: msg.x, ty: msg.y, value: msg.value, r: msg.r, form: msg.form || 0, mood: msg.mood || '' });
        break;
      case 'leave':
        S.remotes.delete(msg.addr);
        break;
      case 'pos': {
        let o = S.remotes.get(msg.addr);
        if (!o) { o = { x: msg.x, y: msg.y, tx: msg.x, ty: msg.y, value: msg.value, r: msg.r, form: msg.form || 0 }; S.remotes.set(msg.addr, o); }
        o.tx = msg.x; o.ty = msg.y; o.value = msg.value; o.r = msg.r; o.form = msg.form || 0;
        break;
      }
      case 'itemSpawn':
        S.items.set(msg.id, { x: msg.x, y: msg.y, shape: msg.shape, color: msg.color, value: msg.value, name: msg.name });
        if (msg.value >= 125) rareBanner('稀有物资出现:宝石(125)', '#ffd54f');
        break;
      case 'itemGone':
        S.items.delete(msg.id);
        break;
      case 'posGone':
        S.remotes.delete(msg.addr);
        break;
      case 'value':
        S.value = msg.value;
        if (msg.emitToday !== undefined) S.emitToday = msg.emitToday;
        S.r = radiusOf(S.value);
        break;
      case 'npcSpawn':
        S.npcs.set(msg.id, { x: msg.x, y: msg.y, tx: msg.x, ty: msg.y, value: msg.value });
        break;
      case 'npcMove': {
        const o = S.npcs.get(msg.id);
        if (o) {
          const dx = msg.x - o.x, dy = msg.y - o.y;
          const dl = Math.hypot(dx, dy);
          if (dl > 0.5) { o.dirx = dx / dl; o.diry = dy / dl; o.mv = 1; }
          const nowMs = Date.now();
          if (o.lastMoveAt && nowMs - o.lastMoveAt > 50) {
            const dtm = (nowMs - o.lastMoveAt) / 1000;
            o.vx = (msg.x - o.tx) / dtm; o.vy = (msg.y - o.ty) / dtm;
          }
          o.tx = msg.x; o.ty = msg.y; o.lastMoveAt = nowMs; // 目标位;帧循环插值
        }
        break;
      }
      case 'npcGone':
        S.npcs.delete(msg.id);
        break;
      case 'npcEatResult':
        if (msg.ok) toast(`捕到野鱼 +${msg.gained}`, 1500);
        else {
          const rs = { cap: '今日额度已满', too_far: '太远了', not_bigger: '野鱼比你大', bad_target: '目标失效', chain_queue: '链忙,稍后再试', chain_offline: '链离线,稍后再试', chain_fail: '链失败,稍后再试' };
          toast(rs[msg.reason] || msg.reason, 2000);
        }
        break;
      case 'chat': {
        S.chatLog.push(msg);
        if (S.chatLog.length > 100) S.chatLog.shift();
        renderChat();
        // 聊天气泡上头(游戏内聊天可见;2026-12-15)
        const bub = { text: msg.text, until: Date.now() + 4000 };
        if (msg.addr === S.addr) S.bubble = bub;
        else { const o = S.remotes.get(msg.addr); if (o) o.bubble = bub; }
        break;
      }
      case 'moodUpd':
        if (msg.addr === S.addr) S.mood = msg.mood;
        else { const o = S.remotes.get(msg.addr); if (o) o.mood = msg.mood; }
        break;
      case 'moodResult':
        if (msg.ok) toast('心情已更新', 1500);
        else toast(`心情更新失败:${msg.reason || ''}`, 1800);
        break;
      case 'tradeOfferIn':
        S.offerMode = 'trade'; S.offerFrom = msg.from; S.tradeOfferFrom = msg.from;
        $('tradeOfferTxt').textContent = `${msg.from.slice(0, 12)}… 想与你交易账号(完全继承彼此)`;
        $('tradeOfferPop').style.display = 'block';
        break;
      case 'giftOfferIn':
        S.offerMode = 'gift'; S.offerFrom = msg.from;
        $('tradeOfferTxt').textContent = `${msg.from.slice(0, 12)}… 想割肉 ${msg.pct}% 给你(接受/拒绝)`;
        $('tradeOfferPop').style.display = 'block';
        break;
      case 'giftResult':
        if (msg.ok && msg.reason === 'done') toast('割肉完成', 3000);
        else if (msg.reason === 'offered') toast('割肉邀约已发出,等待对方接受', 2500);
        else if (!msg.ok) toast(`割肉不可用:${msg.reason || ''}`, 2500);
        break;
      case 'tradeResult':
        if (msg.ok && msg.reason === 'done') { toast('账号交易完成:完全继承彼此', 4000); $('tradeOfferPop').style.display = 'none'; }
        else if (msg.reason === 'offered') toast('交易邀约已发出,等待对方接受', 2500);
        else if (!msg.ok) toast(`交易不可用:${msg.reason || ''}`, 2500);
        break;
      case 'roomPlayers':
        S.roomPlayers = msg.list;
        renderTradeList();
        break;
      case 'chatResult':
        if (!msg.ok && msg.reason === 'rate') toast('聊天太频繁(3s 一条)', 1500);
        break;
      case 'lbResult':
        S.lb = msg;
        S.ob.lb = true;
        renderLb();
        break;
      case 'fedMsg':
        toast(`[${msg.from}] ${msg.text}`, 4000);
        break;
      case 'fedResult':
        if (!msg.ok && msg.reason === 'rate') toast('公告太频繁(5s 一条)', 2000);
        break;
      case 'questState':
        S.questState = msg;
        if ($('questsModal').style.display !== 'none') renderQuests();
        break;
      case 'titleUpd': {
        const prev = S.titles.length;
        S.titles = msg.titles || [];
        for (const t of S.titles.slice(prev)) toast(`成就解锁:${TITLE_NAMES[t] || t}`, 4000);
        break;
      }
      case 'questClaimResult':
        if (msg.ok) {
          toast(`任务奖励 +${msg.reward}`, 2000);
          S.net.send({ t: 'quests' }); // 刷新面板(claimed 状态)
        } else {
          const rs = { not_complete: '任务还没完成', claimed: '已领取', cap: '今日额度已满', bad_id: '任务不存在', chain_queue: '链忙,稍后再试', chain_offline: '链离线,稍后再试' };
          toast(rs[msg.reason] || msg.reason, 2000);
        }
        break;
      case 'sprintResult':
        if (msg.ok) { S.sprintUntil = msg.until; S.sprintCdUntil = msg.cooldownUntil; }
        else toast(`加速冷却中 ${msg.cooldownLeft}s`, 1200);
        break;
      case 'selfpos': {
        // 权威位置只做修正、不直接覆盖:移动 RTT 大时 10Hz 回显总落后手指,
        // 硬覆盖 = 画面被回显往回拽(2026-12-15 移动反馈「像被拉扯」)。
        // 小漂移软收敛、脱同步过大才 snap(防穿墙/反作弊兜底)
        const sx = msg.x - S.x, sy = msg.y - S.y;
        const sd = Math.hypot(sx, sy);
        if (sd > 120) { S.x = msg.x; S.y = msg.y; }
        else if (sd > 30) { S.x += sx * 0.12; S.y += sy * 0.12; }
        break;
      }
      case 'orgSpawn': {
        const osp = S.eco ? (S.eco.species.find((x) => x.id === msg.species) || null) : null;
        const rar = osp ? osp.rarity : null;
        S.orgs.set(msg.id, { x: msg.x, y: msg.y, tx: msg.x, ty: msg.y, species: msg.species, rarity: rar });
        if (rar && RARE_SET.has(rar)) {
          // 小地图出现 ping:spawn 瞬间扩散光环 3s(用户需求:看到稀有生物出现的位置)
          S.mmPing = { x: msg.x, y: msg.y, t0: Date.now(), color: msg.species === 'cryptorare' ? '#00e5ff' : (RARITY_COLOR[rar] || '#fff') };
          rareBanner(`稀有生物出现:${osp.name}(${RARITY_CN[rar]})`, RARITY_COLOR[rar]);
        }
        break;
      }
      case 'orgMove': {
        const o = S.orgs.get(msg.id);
        if (o) {
          // 记录广播速度:吃判定用估算真位置(插值位置滞后,伸手即 too_far)
          const nowMs = Date.now();
          if (o.lastMoveAt && nowMs - o.lastMoveAt > 50) {
            const dtm = (nowMs - o.lastMoveAt) / 1000;
            o.vx = (msg.x - o.tx) / dtm; o.vy = (msg.y - o.ty) / dtm;
          }
          o.tx = msg.x; o.ty = msg.y; o.lastMoveAt = nowMs;
        }
        break;
      }
      case 'orgGone':
        S.orgs.delete(msg.id);
        break;
      case 'orgEatResult':
        if (msg.ok) toast(`+${msg.gained}`, 1200);
        else {
          const rs = { diet: '食谱限制:超出当前形态可食营养级', cap: '今日额度已满', too_far: '距离太远', chain_fail: '链失败,稍后再试' };
          toast(rs[msg.reason] || msg.reason, 2000);
        }
        break;
      case 'skinUpdate':
        S.skins = { owned: msg.owned || {}, equipped: msg.equipped || null, score: msg.score || 0 };
        if ($('skinPanel').style.display !== 'none') renderSkins();
        break;
      case 'skinDrop': {
        const tier = (S.skinTiers || []).find((t) => t.id === msg.tier);
        const name = tier ? tier.name : msg.tier;
        const mutName = msg.mut ? ((S.config && S.config.skins && S.config.skins.mutations || []).find((m) => m.id === msg.mut) || {}).name : null;
        if (msg.dup) {
          const comp = (S.config && S.config.skins && S.config.skins.dupComp && S.config.skins.dupComp[msg.tier]) || 0;
          toast(`重复皮肤[${mutName ? name + '·' + mutName : name}] → +${comp} 价值补偿`, 3000);
        } else {
          toast(`🎉 皮肤掉落[${mutName ? name + '·' + mutName : name}]${tier && tier.stars ? ' ' + '★'.repeat(tier.stars) : ''}`, 4000);
        }
        break;
      }
      case 'skinResult':
        if (!msg.ok) toast(msg.reason === 'not_owned' ? '尚未拥有该皮肤' : '操作失败', 2000);
        break;
      case 'friendUpdate':
        S.friends = msg.friends || [];
        renderFriends();
        break;
      case 'friendRequest':
        S.friendPendingFrom = msg.from;
        toast(`好友请求:${msg.from.slice(0, 10)}…(好友面板接受)`, 5000);
        renderFriends();
        break;
      case 'friendResult':
        if (!msg.ok) {
          const rs = { bad_to: '地址格式错', already: '已是好友', to_offline: '对方不在线', bad_request: '请求无效或过期', bad_op: '未知操作' };
          toast(rs[msg.reason] || msg.reason, 2000);
        }
        break;
      case 'evolved':
        if (msg.addr === S.addr) {
          S.form = msg.form;
          S.value = msg.newValue;
          S.r = radiusOf(S.value);
          toast(`进化成功:${msg.name}!体型重置,价值 ${msg.newValue}`, 4000);
        } else {
          const o = S.remotes.get(msg.addr);
          if (o) { o.form = msg.form; o.value = msg.newValue; o.r = 8 + 7 * Math.log10(msg.newValue / 100 + 1); }
        }
        break;
      case 'evolveResult':
        if (!msg.ok) {
          const rs = { not_ready: '价值未到进化阈值', chain_queue: '链忙,稍后再试', chain_offline: '链离线,稍后再试', chain_fail: '链失败,稍后再试', cap: '额度已满' };
          toast(rs[msg.reason] || msg.reason, 2500);
        }
        break;
      case 'transferInfo':
        if (msg.ok) {
          $('tfStatus').textContent = ' nonce 已取,正在签名…';
          const payload = `dayu-transfer-v1:${S.addr}:${($('tfTo').value || '').trim()}:${msg.nonce}:${msg.deadline}`;
          window.DayuIdentity.signText(payload, S.identity.privateKey).then((sig) => {
            S.net.send({ t: 'transferReq', to: ($('tfTo').value || '').trim(), nonce: msg.nonce, deadline: msg.deadline, sig });
          });
        } else {
          $('tfStatus').textContent = '取 nonce 失败:' + msg.reason;
        }
        break;
      case 'transferResult':
        if (msg.ok) {
          $('tfStatus').textContent = `转移成功:角色归 ${msg.to.slice(0, 12)}… 并继承 99.9% 价值(0.1% 烧毁);本会话即将结束`;
          setTimeout(() => { $('transferModal').style.display = 'none'; }, 2500);
        } else {
          const rs = { bad_to: '接收方地址格式错误', bad_nonce: 'nonce 过期,请重试', expired: '签名已过期,请重试', to_exists: '接收方已有角色(必须是新地址)', self_missing: '你的角色不存在', chain_offline: '链离线,稍后再试', bad_signature: '签名校验失败', chain_queue: '链忙,稍后再试', chain_offline: '链离线,稍后再试' };
          $('tfStatus').textContent = '转移失败:' + (rs[msg.reason] || msg.reason);
        }
        break;
      case 'died':
        if (msg.addr === S.addr) {
          S.ob.deaths++;
          S.x = msg.x; S.y = msg.y; S.value = msg.newValue; S.r = radiusOf(S.value);
          toast(msg.newValue <= (S.config ? S.config.birthValue : 100) ? '被吃了!保底重生' : '被吃了!损失 20%,随机重生', 4000);
        } else {
          const o = S.remotes.get(msg.addr);
          if (o) { o.x = msg.x; o.y = msg.y; o.tx = msg.x; o.ty = msg.y; o.value = msg.newValue; o.r = radiusOf(msg.newValue); }
        }
        break;
      case 'eatResult':
        if (msg.ok) {
          if (msg.kind === 'item') S.ob.items++; else S.ob.pred++;
          toast(msg.kind === 'item' ? `+${msg.gained}` : `捕食成功 +${msg.gained}`, 1500);
        } else {
          const reasons = { cap: '今日食物额度已用完(日帽)', cooldown: '这条鱼最近已被吃过(24h)', too_far: '距离太远', not_bigger: '对方比你大', bad_target: '目标无效' };
          toast(reasons[msg.reason] || msg.reason, 2000);
        }
        break;
      case 'challenge':
        // 无状态握手:每次连接(含重连)服务器都下发新 nonce
        window.DayuIdentity.signNonce(msg.nonce, S.identity.privateKey).then((sig) => {
          S.net.send({ t: 'auth', sig });
        });
        break;
      case 'error':
        toast('服务器: ' + msg.reason, 3000);
        break;
      default: break;
    }
  }

  // ---------- 主循环 ----------
  function frame(now) {
    const dt = Math.min(0.1, (now - S.lastFrame) / 1000);
    S.lastFrame = now;

    // 本地移动(服务器会钳制,这里只为手感)
    if (S.config && S.addr) {
      let vx = 0, vy = 0;
      const speed = S.config.maxSpeed;
      if (S.joy && (S.joy.dx || S.joy.dy)) {
        const len = Math.hypot(S.joy.dx, S.joy.dy);
        vx = (S.joy.dx / len) * speed * Math.min(1, len / 40);
        vy = (S.joy.dy / len) * speed * Math.min(1, len / 40);
      } else {
        const kv = keyVec();
        if (kv.x || kv.y) {
          const kl = Math.hypot(kv.x, kv.y);
          vx = (kv.x / kl) * speed; vy = (kv.y / kl) * speed;
        }
      }
      if (vx || vy) {
        const vl = Math.hypot(vx, vy);
        S.faceX = vx / vl; S.faceY = vy / vl; // 朝向:头向=速度向,尾鳍反方向摆
        S.speedNorm = vl / speed;
        if ((S.sprintUntil || 0) > Date.now() && S.config.sprint) { vx *= S.config.sprint.mult; vy *= S.config.sprint.mult; }
        S.x = Math.max(S.r, Math.min(S.world.width - S.r, S.x + vx * dt));
        S.y = Math.max(S.r, Math.min(S.world.height - S.r, S.y + vy * dt));
        S.ob.moved += Math.hypot(vx, vy) * dt;
      }
      // 10Hz 上报
      if (now - S.lastMoveSend > 100) {
        S.lastMoveSend = now;
        S.net.send({ t: 'move', x: Math.round(S.x), y: Math.round(S.y) });
      }
      // 自动吃物品(200ms 节流)
      if (now - S.lastItemSend > 200) {
        let best = null;
        const reach = S.r + 10 + ((S.config && S.config.eatReachBonus) || 24);
        for (const [id, it] of S.items) {
          const d = Math.hypot(it.x - S.x, it.y - S.y);
          if (d <= reach && (!best || d < best.d)) best = { id, d };
        }
        if (best) { S.lastItemSend = now; S.net.send({ t: 'eatItem', id: best.id }); }
      }
    }

    // 帧率自适应:EMA dt > 25ms 判低帧 → 关焦散等重效果保流畅
    S.dtEma = (S.dtEma || 16) * 0.95 + dt * 1000 * 0.05;
    S.lowPerf = S.dtEma > 25;

    // org/NPC 位置插值(700ms 广播步进的平滑消除;与远程鱼同机制)
    for (const o of S.orgs.values()) {
      if (o.tx !== undefined) { o.x += (o.tx - o.x) * Math.min(1, dt * 5); o.y += (o.ty - o.y) * Math.min(1, dt * 5); }
    }
    for (const o of S.npcs.values()) {
      if (o.tx !== undefined) { o.x += (o.tx - o.x) * Math.min(1, dt * 5); o.y += (o.ty - o.y) * Math.min(1, dt * 5); }
    }

    // 远程插值
    for (const o of S.remotes.values()) {
      {
        const dx = o.tx - o.x, dy = o.ty - o.y;
        const dl = Math.hypot(dx, dy);
        if (dl > 0.5) { o.dirx = dx / dl; o.diry = dy / dl; o.mv = 1; } else o.mv = 0;
      }
      o.x += (o.tx - o.x) * Math.min(1, dt * 8);
      o.y += (o.ty - o.y) * Math.min(1, dt * 8);
    }

    obTick();
    render(now);
    requestAnimationFrame(frame);
  }

  function render(now) {
    const vw = innerWidth, vh = innerHeight;
    // 每帧强制重置绘制状态:任何路径 save/restore 失衡或 globalAlpha 泄漏都会让
    // 背景填充变半透明 → 旧帧累积成残影(2026-12-15 移动反馈),重置成本≈0
    ctx.setTransform(renderDpr, 0, 0, renderDpr, 0, 0);
    ctx.globalAlpha = 1;
    const cam = camera();
    // 水背景(渐变按视口高缓存;焦散 tile 缓慢漂移增加水感)
    let bg = SPRITES.get(`bg|${vh}`);
    if (!bg) {
      bg = document.createElement('canvas');
      bg.width = 2; bg.height = vh;
      const bc = bg.getContext('2d');
      const bgg = bc.createLinearGradient(0, 0, 0, vh);
      bgg.addColorStop(0, '#062a4a'); bgg.addColorStop(1, '#02121f');
      bc.fillStyle = bgg; bc.fillRect(0, 0, 2, vh);
      SPRITES.set(`bg|${vh}`, bg);
    }
    ctx.drawImage(bg, 0, 0, vw, vh);
    if (!LOW_POWER && !S.lowPerf) {
      const caus = bakeSprite('caustics', 512, 512, (c, w, h) => {
        for (let i = 0; i < 7; i++) {
          const x = (i * 173) % w, y = (i * 291) % h, rr = 60 + ((i * 37) % 90);
          const g = c.createRadialGradient(x, y, 0, x, y, rr);
          g.addColorStop(0, 'rgba(120,200,255,0.10)'); g.addColorStop(1, 'rgba(120,200,255,0)');
          c.fillStyle = g; c.beginPath(); c.arc(x, y, rr, 0, Math.PI * 2); c.fill();
        }
      });
      // 单次 pattern fill 替代 12 次 512² alpha blit(移动端 GPU 友好)
      let causPat = S._causPat;
      if (!causPat) { causPat = S._causPat = ctx.createPattern(caus, 'repeat'); }
      ctx.save();
      ctx.globalAlpha = 0.5;
      ctx.translate(-(now * 0.008) % 512, -(now * 0.005) % 512);
      ctx.fillStyle = causPat;
      ctx.fillRect(0, 0, vw + 512, vh + 512);
      ctx.restore();
    }
    // 网格
    ctx.strokeStyle = 'rgba(255,255,255,0.04)';
    ctx.lineWidth = 1;
    const grid = 200;
    for (let gx = Math.floor(cam.x / grid) * grid; gx < cam.x + vw; gx += grid) {
      ctx.beginPath(); ctx.moveTo(gx - cam.x, 0); ctx.lineTo(gx - cam.x, vh); ctx.stroke();
    }
    for (let gy = Math.floor(cam.y / grid) * grid; gy < cam.y + vh; gy += grid) {
      ctx.beginPath(); ctx.moveTo(0, gy - cam.y); ctx.lineTo(vw, gy - cam.y); ctx.stroke();
    }
    // 世界边界提示
    ctx.strokeStyle = 'rgba(255,80,80,0.35)';
    ctx.lineWidth = 3;
    ctx.strokeRect(-cam.x, -cam.y, S.world.width, S.world.height);

    // 物品
    for (const it of S.items.values()) {
      const sx = it.x - cam.x, sy = it.y - cam.y;
      if (sx < -30 || sy < -30 || sx > vw + 30 || sy > vh + 30) continue;
      const sz = (it.value >= 125 ? 9 : it.value >= 25 ? 7 : it.value >= 5 ? 5.5 : 4) * 2.1; // 2026-12-15 再放大一档(×1.4)
      const cv = bakeSprite(`it|${it.name}|${it.color}|${sz}`, sz * 3.2, sz * 3.2, (c, w, h) => {
        const cx = w / 2, cy = h / 2;
        const glow = (b) => { c.shadowColor = it.color; c.shadowBlur = sz * (b || 0.8); };
        if (it.name === 'plankton') {
          // 浮游生物:多叶团块+核点(有机质感,非单圆)
          glow();
          for (let i = 0; i < 4; i++) {
            const a = i * 1.7 + 0.4;
            const bx = cx + Math.cos(a) * sz * 0.42, by = cy + Math.sin(a) * sz * 0.42;
            const g = c.createRadialGradient(bx - sz * 0.15, by - sz * 0.15, sz * 0.05, bx, by, sz * 0.55);
            g.addColorStop(0, shade(it.color, 0.45)); g.addColorStop(1, shade(it.color, -0.3));
            c.fillStyle = g; c.beginPath(); c.arc(bx, by, sz * 0.5, 0, Math.PI * 2); c.fill();
          }
          c.shadowBlur = 0;
          c.fillStyle = 'rgba(255,255,255,0.5)';
          for (let i = 0; i < 4; i++) { const a = i * 1.7 + 0.4; c.beginPath(); c.arc(cx + Math.cos(a) * sz * 0.42 - sz * 0.12, cy + Math.sin(a) * sz * 0.42 - sz * 0.12, sz * 0.12, 0, Math.PI * 2); c.fill(); }
        } else if (it.name === 'shrimp') {
          // 饵虾:弯身+足刺+尾扇+发光
          glow(0.6);
          c.strokeStyle = it.color; c.lineWidth = sz * 0.5; c.lineCap = 'round';
          c.beginPath(); c.arc(cx, cy, sz * 0.62, 0.6, Math.PI * 1.5); c.stroke();
          c.shadowBlur = 0;
          c.strokeStyle = shade(it.color, -0.35); c.lineWidth = sz * 0.16;
          for (let i = 0; i < 3; i++) { const a = 0.8 + i * 0.45; c.beginPath(); c.moveTo(cx + Math.cos(a) * sz * 0.62, cy + Math.sin(a) * sz * 0.62); c.lineTo(cx + Math.cos(a) * sz * 0.95, cy + Math.sin(a) * sz * 0.95); c.stroke(); }
          const ta = Math.PI * 1.5;
          c.fillStyle = shade(it.color, -0.2);
          c.beginPath();
          c.moveTo(cx + Math.cos(ta) * sz * 0.62, cy + Math.sin(ta) * sz * 0.62);
          c.lineTo(cx - sz * 0.35, cy - sz * 1.25); c.lineTo(cx + sz * 0.35, cy - sz * 1.25);
          c.closePath(); c.fill();
        } else if (it.name === 'minnow') {
          // 小鱼:流线身+尾鳍+眼+鳃线(档位语义=鱼,不再是方块)
          glow();
          const g = c.createRadialGradient(cx - sz * 0.3, cy - sz * 0.3, sz * 0.1, cx, cy, sz * 1.3);
          g.addColorStop(0, shade(it.color, 0.5)); g.addColorStop(0.6, it.color); g.addColorStop(1, shade(it.color, -0.4));
          c.fillStyle = g;
          c.beginPath(); c.ellipse(cx, cy, sz * 0.95, sz * 0.42, 0, 0, Math.PI * 2); c.fill();
          c.beginPath(); c.moveTo(cx - sz * 0.85, cy); c.lineTo(cx - sz * 1.45, cy - sz * 0.4); c.lineTo(cx - sz * 1.45, cy + sz * 0.4); c.closePath(); c.fill();
          c.shadowBlur = 0;
          c.strokeStyle = 'rgba(255,255,255,0.35)'; c.lineWidth = 1;
          c.beginPath(); c.arc(cx + sz * 0.15, cy, sz * 0.3, -1, 1); c.stroke();
          c.fillStyle = '#fff'; c.beginPath(); c.arc(cx + sz * 0.5, cy - sz * 0.1, sz * 0.13, 0, Math.PI * 2); c.fill();
          c.fillStyle = '#10202c'; c.beginPath(); c.arc(cx + sz * 0.53, cy - sz * 0.1, sz * 0.07, 0, Math.PI * 2); c.fill();
        } else if (it.name === 'treasure') {
          // 宝石:切面+刻面线+星芒
          glow();
          const g = c.createLinearGradient(cx - sz, cy - sz, cx + sz, cy + sz);
          g.addColorStop(0, shade(it.color, 0.55)); g.addColorStop(0.5, it.color); g.addColorStop(1, shade(it.color, -0.45));
          c.fillStyle = g;
          c.beginPath();
          c.moveTo(cx, cy - sz * 1.15); c.lineTo(cx + sz * 0.85, cy - sz * 0.2); c.lineTo(cx, cy + sz * 1.15); c.lineTo(cx - sz * 0.85, cy - sz * 0.2);
          c.closePath(); c.fill();
          c.shadowBlur = 0;
          c.strokeStyle = 'rgba(255,255,255,0.5)'; c.lineWidth = 1;
          c.beginPath();
          c.moveTo(cx - sz * 0.85, cy - sz * 0.2); c.lineTo(cx + sz * 0.85, cy - sz * 0.2);
          c.moveTo(cx, cy - sz * 1.15); c.lineTo(cx - sz * 0.3, cy - sz * 0.2); c.lineTo(cx, cy + sz * 1.15);
          c.moveTo(cx, cy - sz * 1.15); c.lineTo(cx + sz * 0.3, cy - sz * 0.2);
          c.stroke();
          c.strokeStyle = 'rgba(255,255,255,0.9)'; c.lineWidth = 1.2;
          c.beginPath(); c.moveTo(cx + sz * 0.45, cy - sz * 0.75); c.lineTo(cx + sz * 0.75, cy - sz * 0.75); c.moveTo(cx + sz * 0.6, cy - sz * 0.9); c.lineTo(cx + sz * 0.6, cy - sz * 0.6); c.stroke();
        } else {
          // 未知档位回退:旧形状+渐变+高光
          const g = c.createRadialGradient(cx - sz * 0.3, cy - sz * 0.35, sz * 0.15, cx, cy, sz * 1.15);
          g.addColorStop(0, shade(it.color, 0.55)); g.addColorStop(0.6, it.color); g.addColorStop(1, shade(it.color, -0.4));
          glow();
          c.fillStyle = g;
          c.beginPath();
          if (it.shape === 'circle') c.arc(cx, cy, sz, 0, Math.PI * 2);
          else if (it.shape === 'triangle') { c.moveTo(cx, cy - sz); c.lineTo(cx + sz, cy + sz); c.lineTo(cx - sz, cy + sz); }
          else if (it.shape === 'square') c.rect(cx - sz, cy - sz, sz * 2, sz * 2);
          else { c.moveTo(cx, cy - sz * 1.2); c.lineTo(cx + sz, cy); c.lineTo(cx, cy + sz * 1.2); c.lineTo(cx - sz, cy); }
          c.closePath(); c.fill();
          c.shadowBlur = 0;
          c.strokeStyle = shade(it.color, -0.45); c.lineWidth = 1;
          c.fillStyle = 'rgba(255,255,255,0.55)';
          c.beginPath(); c.arc(cx - sz * 0.35, cy - sz * 0.4, sz * 0.18, 0, Math.PI * 2); c.fill();
        }
      });
      ctx.drawImage(cv, sx - cv.width / 2, sy - cv.height / 2);
      // 稀有物资光环:宝石档脉冲金环
      if (it.value >= 125) {
        ctx.strokeStyle = '#ffd54f';
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(sx, sy, sz + 4 + Math.sin(now / 300) * 1.5, 0, Math.PI * 2); ctx.stroke();
      }
    }

    // 海洋生态 orgs:per-species 皮肤(2026-12-15),尺寸 4+trophic*1.8(旧色点太小看不清物种)
    if (S.eco) {
      const spById = Object.fromEntries(S.eco.species.map((x) => [x.id, x]));
      for (const [oid, o] of S.orgs.entries()) {
        const sx = o.x - cam.x, sy = o.y - cam.y;
        if (sx < -40 || sy < -40 || sx > vw + 40 || sy > vh + 40) continue;
        const sp = spById[o.species];
        if (!sp) continue;
        drawOrgSpecies(sp, sx, sy, 5 + sp.trophic * 2.4, now, orgPhase(oid));
        // 稀有光环:rare+ 生物脉冲环(2026-12-15 稀有标识)
        if (o.rarity && RARE_SET.has(o.rarity)) {
          ctx.strokeStyle = RARITY_COLOR[o.rarity];
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(sx, sy, 5 + sp.trophic * 2.4 + 5 + Math.sin(now / 300) * 1.5, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }

    // 野鱼群(NPC):半透明鱼形+价值标注
    for (const [nid, npc] of S.npcs.entries()) {
      const sx = npc.x - cam.x, sy = npc.y - cam.y;
      if (sx < -40 || sy < -40 || sx > vw + 40 || sy > vh + 40) continue;
      const nr = 8 + Math.log10(npc.value + 1) * 3.5;
      ctx.globalAlpha = 0.75;
      drawFishEnt(sx, sy, nr, 'fish', fishTier(npc.value).color, Math.atan2(npc.diry || 0, npc.dirx || 1), fishSwing(now, orgPhase(nid), 0.7));
      ctx.globalAlpha = 1;
      ctx.font = '10px system-ui';
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(255,255,255,0.5)';
      ctx.fillText(String(npc.value), sx, sy - nr - 6);
    }

    // 远程鱼
    const eatTargets = new Set(predationTargets().map((t) => t.addr));
    for (const [addr, o] of S.remotes) {
      const sx = o.x - cam.x, sy = o.y - cam.y;
      if (sx < -80 || sy < -80 || sx > vw + 80 || sy > vh + 80) continue;
      const tier = fishTier(o.value);
      const fo = formOf(o.form);
      ctx.globalAlpha = 0.9;
      drawFishEnt(sx, sy, o.r, fo.shape, fo.color, Math.atan2(o.diry || 0, o.dirx || 1), fishSwing(now, orgPhase(addr), o.mv ? 0.8 : 0.15));
      drawMoodBubble(sx, sy, o.r, o.mood, o.bubble);
      drawPattern(sx, sy, o.r, addr, o.value);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = eatTargets.has(addr) ? '#ff5252' : 'rgba(0,0,0,0.4)';
      ctx.lineWidth = eatTargets.has(addr) ? 3 : 1.5;
      ctx.beginPath();
      ctx.arc(sx, sy, o.r, 0, Math.PI * 2);
      ctx.stroke();
      // 头顶:价值+色号档
      ctx.textAlign = 'center';
      const rTitle = (o.titles && o.titles.length) ? (TITLE_NAMES[o.titles[o.titles.length - 1]] || '') : '';
      if (rTitle) {
        ctx.font = '10px system-ui';
        ctx.fillStyle = 'rgba(255,255,255,0.55)';
        ctx.fillText(rTitle, sx, sy - o.r - 26);
      }
      ctx.font = 'bold 12px system-ui';
      ctx.fillStyle = fo.color;
      ctx.fillText(fmtValue(o.value), sx, sy - o.r - 14);
      ctx.font = '10px system-ui';
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      ctx.fillText(addr.slice(0, 8), sx, sy - o.r - 4);
    }

    // 自己(观战时隐藏)
    if (S.addr && S.viewRoom === null) {
      const sx = S.x - cam.x, sy = S.y - cam.y;
      const tier = fishTier(S.value);
      const fo = formOf(S.form);
      const pAng = Math.atan2(S.faceY || 0, S.faceX || 1);
      const pSwing = fishSwing(now, 0, S.speedNorm || 0);
      drawFishEnt(sx, sy, S.r, fo.shape, fo.color, pAng, pSwing);
      drawPattern(sx, sy, S.r, S.addr, S.value);
      const [eqBase, eqMut] = String(S.skins.equipped || '').split(':');
      const eqTier = (S.skinTiers || []).find((t) => t.id === eqBase);
      const mutCfg = eqMut ? ((S.config && S.config.skins && S.config.skins.mutations || []).find((m) => m.id === eqMut)) : null;
      const glow = (eqTier ? eqTier.glow : 0) + (mutCfg ? mutCfg.glowAdd : 0);
      if (glow) { ctx.shadowBlur = glow; ctx.shadowColor = eqTier ? eqTier.color : '#fff'; }
      const bodyColor = mutCfg ? mutCfg.tint : (eqTier ? eqTier.color : fishTier(S.value).color);
      if (mutCfg && mutCfg.alpha) ctx.globalAlpha = mutCfg.alpha;
      drawFishEnt(sx, sy, S.r, eqTier ? (eqTier.shape || 'fish') : 'fish', bodyColor, pAng, pSwing);
      drawMoodBubble(sx, sy, S.r, S.mood, S.bubble);
      if (eqTier) drawSkinPattern(sx, sy, S.r, eqTier.pattern, bodyColor);
      ctx.globalAlpha = 1;
      ctx.shadowBlur = 0;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(sx, sy, S.r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.font = 'bold 14px system-ui';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#ffffff';
      ctx.fillText(fmtValue(S.value), sx, sy - S.r - 16);
      ctx.font = '10px system-ui';
      ctx.fillStyle = 'rgba(255,255,255,0.7)';
      const myTitle = S.titles.length ? TITLE_NAMES[S.titles[S.titles.length - 1]] || '' : '';
      ctx.fillText((fo.name || tier.name) + (myTitle ? '·' + myTitle : '') + ' · ' + (S.addr ? S.addr.slice(0, 8) : ''), sx, sy - S.r - 5);
    }

    // 进化按钮(D18:阈值到达才可用)
    {
      const ev = S.config && S.config.evolution;
      const btn = $('hudEvolve');
      if (ev && ev.enabled && S.addr && !S.transferred && S.form < ev.thresholds.length) {
        btn.style.display = '';
        const can = S.value >= ev.thresholds[S.form];
        btn.textContent = can
          ? `进化→${ev.forms[S.form + 1].name}(-${Math.floor(S.value * (1 - ev.keepRatio))})`
          : `进化(需${ev.thresholds[S.form]})`;
        btn.disabled = !can;
      } else {
        btn.style.display = 'none';
      }
    }

    // 摇杆
    if (S.joy) {
      ctx.beginPath(); ctx.arc(S.joy.ox, S.joy.oy, 60, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255,255,255,0.25)'; ctx.lineWidth = 2; ctx.stroke();
      ctx.beginPath(); ctx.arc(S.joy.ox + S.joy.dx, S.joy.oy + S.joy.dy, 24, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.35)'; ctx.fill();
    }

    // HUD 数值
    const tier = fishTier(S.value);
    $('hudValue').textContent = fmtValue(S.value);
    $('hudValue').style.color = tier.color;
    $('hudTier').textContent = tier.name;
    const cap = S.config ? S.config.emitCap : 2000;
    // 9e15 哨兵=不限额(2026-12-15 用户决策:每日食物额度不设限)
    $('hudEmit').textContent = cap >= 1e15 ? `${S.emitToday}/∞` : `${S.emitToday}/${cap}`;
    $('hudRoom').textContent = '房间 ' + S.roomId;
    $('hudOnline').textContent = S.statsOnline === null ? '在线 -' : '在线 ' + S.statsOnline;
    const chip = $('sprintChip');
    if (chip) {
      const nowMs = Date.now();
      if ((S.sprintUntil || 0) > nowMs) { chip.textContent = `加速 ${Math.ceil((S.sprintUntil - nowMs) / 1000)}s`; chip.style.color = '#7cfc00'; chip.style.opacity = '1'; }
      else if ((S.sprintCdUntil || 0) > nowMs) { chip.textContent = `加速CD ${Math.ceil((S.sprintCdUntil - nowMs) / 1000)}s`; chip.style.color = '#ffd54f'; chip.style.opacity = '1'; }
      else { chip.textContent = COARSE ? '加速就绪(按钮)' : '加速就绪(Shift)'; chip.style.color = '#fff'; chip.style.opacity = '.55'; }
    }
    if (sprintBtn) { // 按钮状态:加速中绿 / 冷却灰+秒数 / 就绪青
      if ((S.sprintUntil || 0) > Date.now()) { sprintBtn.className = 'on'; sprintBtn.textContent = '加速'; }
      else if ((S.sprintCdUntil || 0) > Date.now()) { sprintBtn.className = 'cd'; sprintBtn.textContent = `加速${Math.ceil((S.sprintCdUntil - Date.now()) / 1000)}s`; }
      else { sprintBtn.className = ''; sprintBtn.textContent = '加速'; }
    }
    if (S.chainInfo) {
      const q = S.chainInfo.queueDepth || 0;
      $('hudChain').textContent = (S.chainInfo.online ? '链 ●' : '链 ○离线') + (q ? `(队列${q})` : '');
      $('hudChain').style.color = S.chainInfo.online ? '#4caf50' : '#ff9800';
    }

    // 小地图(150×150,右下角)
    {
      const mm = $('minimap');
      // 10Hz 重绘(每帧重绘百来个 rect 在移动端是纯浪费)
      if (mm && S.addr && S.world && now - (S._mmAt || 0) >= 100) {
        S._mmAt = now;
        const mctx = mm.getContext('2d');
        const W = mm.width, H = mm.height;
        mctx.clearRect(0, 0, W, H);
        mctx.fillStyle = 'rgba(0,10,20,0.65)';
        mctx.fillRect(0, 0, W, H);
        const kx = W / S.world.width, ky = H / S.world.height;
        for (const it of S.items.values()) { mctx.fillStyle = 'rgba(255,255,255,0.22)'; mctx.fillRect(it.x * kx - 1, it.y * ky - 1, 2, 2); }
        for (const npc of S.npcs.values()) { mctx.fillStyle = 'rgba(160,160,160,0.35)'; mctx.fillRect(npc.x * kx - 1, npc.y * ky - 1, 2, 2); }
        for (const [addr, o] of S.remotes) {
          let col = 'rgba(255,255,255,0.5)';
          if (S.party && S.party.members.includes(addr)) col = '#4caf50';
          else if (S.friends.some((f) => f.addr === addr)) col = '#00bcd4';
          mctx.fillStyle = col;
          mctx.fillRect(o.x * kx - 1, o.y * ky - 1, 2, 2);
        }
        // 稀有标记(用户需求:小地图显位):rare+ org 脉冲环+发光点;宝石档金圈
        const RARITY_MM = { rare: '#4fc3f7', epic: '#b388ff', legendary: '#ffd54f' };
        const mpulse = 1 + 0.5 * Math.sin(now / 220);
        for (const o of S.orgs.values()) {
          const col = o.species === 'cryptorare' ? '#00e5ff' : RARITY_MM[o.rarity];
          if (!col) continue;
          mctx.save();
          mctx.shadowColor = col; mctx.shadowBlur = 6; // 发光,小地图上不可错过
          mctx.fillStyle = col;
          mctx.beginPath(); mctx.arc(o.x * kx, o.y * ky, 2.5 + mpulse, 0, Math.PI * 2); mctx.fill();
          mctx.strokeStyle = col; mctx.lineWidth = 1.5;
          mctx.beginPath(); mctx.arc(o.x * kx, o.y * ky, 5 + mpulse * 1.5, 0, Math.PI * 2); mctx.stroke();
          mctx.restore();
        }
        // 出现 ping:扩散+淡出 3s(spawn 瞬间的位置闪显)
        if (S.mmPing) {
          const p = (Date.now() - S.mmPing.t0) / 3000;
          if (p >= 1) S.mmPing = null;
          else {
            mctx.save();
            mctx.globalAlpha = 1 - p;
            mctx.strokeStyle = S.mmPing.color; mctx.lineWidth = 2;
            mctx.beginPath(); mctx.arc(S.mmPing.x * kx, S.mmPing.y * ky, 3 + p * 14, 0, Math.PI * 2); mctx.stroke();
            mctx.restore();
          }
        }
        for (const it of S.items.values()) {
          if (it.value < 125) continue; // 宝石档金圈
          mctx.strokeStyle = '#ffd54f'; mctx.lineWidth = 1;
          mctx.beginPath(); mctx.arc(it.x * kx, it.y * ky, 2.5 + mpulse, 0, Math.PI * 2); mctx.stroke();
        }
        if (S.specTarget && S.remotes.has(S.specTarget)) {
          const t = S.remotes.get(S.specTarget);
          mctx.strokeStyle = '#ff5252';
          mctx.strokeRect(t.x * kx - 3, t.y * ky - 3, 6, 6);
        }
        mctx.fillStyle = '#ffd54f';
        mctx.beginPath(); mctx.arc(S.x * kx, S.y * ky, 3, 0, Math.PI * 2); mctx.fill();
      }
    }

    // toast
    S.toasts = S.toasts.filter((t) => t.until > now);
    ctx.font = 'bold 15px system-ui';
    ctx.textAlign = 'center';
    S.toasts.forEach((t, i) => {
      const y = vh - 120 - i * 28;
      const alpha = Math.min(1, (t.until - now) / 500);
      ctx.fillStyle = `rgba(0,0,0,${0.55 * alpha})`;
      const w = ctx.measureText(t.text).width + 24;
      ctx.fillRect(vw / 2 - w / 2, y - 18, w, 26);
      ctx.fillStyle = `rgba(255,255,255,${alpha})`;
      ctx.fillText(t.text, vw / 2, y);
    });
  }

  // ---------- 启动 ----------
  async function boot() {
    S.identity = await window.DayuIdentity.getOrCreateIdentity();
    if (S.identity.isNew) {
      showBackupModal();
    } else {
      startGame();
    }
  }

  function showBackupModal() {
    $('backupModal').style.display = 'flex';
    $('keyText').value = JSON.stringify({ skB64: S.identity.skB64, pkB64: S.identity.pkB64 }, null, 1);
    $('confirmSave').onchange = () => { $('startBtn').disabled = !$('confirmSave').checked; };
    $('copyKeyBtn').onclick = async () => {
      await navigator.clipboard.writeText($('keyText').value);
      $('copyKeyBtn').textContent = '已复制 ✓';
      setTimeout(() => ($('copyKeyBtn').textContent = '复制'), 1500);
    };
    $('startBtn').onclick = () => {
      $('backupModal').style.display = 'none';
      startGame();
    };
  }

  function startGame() {
    S.net = new window.DayuNet({
      onMsg,
      onWelcome,
      onFlaky: () => toast('网络不稳(连续重连 5 次);画面异常请刷新页面', 6000),
      onStateChange: (st, code) => {
        if (code === 4003) {
          S.transferred = true;
          $('hudConn').textContent = '○ 账号已转移';
          $('hudConn').style.color = '#ff5252';
          $('hudEvolve').style.display = 'none';
          $('hudAccount').disabled = true;
          toast('账号已转移:接收方继承 99.9% 价值(0.1% 烧毁)', 6000);
          return;
        }
        $('hudConn').textContent = st === 'connected' ? '● 已连接' : '○ 重连中…';
        $('hudConn').style.color = st === 'connected' ? '#4caf50' : '#ff9800';
        if (st === 'connected') S.net.send({ t: 'hello', pk: S.identity.pkB64 });
      },
    });
    S.net.connect();
  }

  // 聊天/排行榜
  S.chatLog = [];
  function renderChat() {
    const log = $('chatLog');
    log.innerHTML = S.chatLog.map((m) => {
      const cls = m.addr === 'system' ? (m.sysRare ? 'sysRare' : 'sys') : m.addr === S.addr ? 'me' : 'other';
      const who = m.addr === 'system' ? '系统' : m.addr === S.addr ? '我' : m.addr.slice(0, 8);
      return `<div class="${cls}"><span style="opacity:.6">${who}</span> ${String(m.text).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</div>`;
    }).join('');
    log.scrollTop = log.scrollHeight;
  }
  // 全局榜(12 文档 §9.3):链上余额聚合,服务端 60s 缓存; toggle 拉取渲染
  $('lbGlobalBtn').onclick = async () => {
    const el = $('lbGlobal');
    if (el.style.display !== 'none') { el.style.display = 'none'; return; }
    try {
      const j = await fetch('/lb/global').then((r) => r.json());
      el.style.display = 'block';
      el.innerHTML = `<div class="small">全局榜(链上余额聚合${j.stale ? ' · 陈旧缓存' : ''} · 更新于 ${new Date(j.at).toLocaleTimeString()})</div>`
        + ((j.top || []).map((e, i) => `<div class="row${e.addr === S.addr ? ' me' : ''}"><span>${i + 1}. ${e.addr.slice(0, 10)}</span><span>${e.value}</span></div>`).join('') || '<div class="small">暂无数据</div>');
    } catch (e) { toast('全局榜拉取失败', 1500); }
  };

  function renderLb() {
    if (!S.lb) return;
    $('lbTotal').textContent = `(共 ${S.lb.total} 条鱼)`;
    $('lbList').innerHTML = S.lb.list.map((e, i) =>
      `<div class="row${e.addr === S.addr ? ' me' : ''}"><span>${i + 1}. ${e.addr.slice(0, 10)}</span><span>${e.value}${e.addr === S.addr ? '' : ` <button data-spec="${e.addr}" style="padding:1px 6px;font-size:11px">观战</button>`}</span></div>`).join('');
    $('lbList').querySelectorAll('button[data-spec]').forEach((b) => {
      b.onclick = () => { if (S.net) S.net.send({ t: 'spec', addr: b.dataset.spec }); toast('观战:' + b.dataset.spec.slice(0, 10) + '…', 2000); };
    });
    $('lbSelf').textContent = `我的排名: 第 ${S.lb.self.rank} 名 · 价值 ${S.lb.self.value}`;
  }
  $('hudChat').onclick = () => {
    const p = $('chatPanel');
    p.style.display = p.style.display === 'none' ? 'block' : 'none';
    if (p.style.display === 'block') $('chatInput').focus();
  };
  $('chatSend').onclick = () => {
    const text = ($('chatInput').value || '').trim();
    if (!text || !S.net) return;
    S.net.send({ t: 'chat', text });
    $('chatInput').value = '';
  };
  $('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('chatSend').click(); });
  $('hudLb').onclick = () => {
    const p = $('lbPanel');
    const show = p.style.display === 'none';
    p.style.display = show ? 'block' : 'none';
    if (show && S.net) S.net.send({ t: 'lb' });
  };
  $('lbClose').onclick = () => { $('lbPanel').style.display = 'none'; };

  // ---- 新手引导 ----
  const OB_STAGES = [
    { id: 'move', hint: '移动:桌面鼠标跟随,手机左半屏摇杆', check: () => S.ob.moved > 200 },
    { id: 'item', hint: '靠近飘动物品自动吃,涨价值', check: () => S.ob.items >= 1 },
    { id: 'pred', hint: '点击或空格捕食比你小的鱼;被吃损失 20%(15% 给吃者 5% 烧毁),重生保留 80% 有保底', check: () => S.ob.pred >= 1 || S.ob.deaths >= 1 },
    { id: 'equip', hint: '装备面板:花价值买永久加成(burn sink)', check: () => S.ob.equip >= 1 },
    { id: 'party', hint: '组队:600px 内护航加成 +20% 捕食收益', check: () => S.ob.party },
    { id: 'lb', hint: '排行榜看前列,观战看别人', check: () => S.ob.lb },
  ];
  function obLoad() {
    if (!S.addr) return;
    try {
      const raw = localStorage.getItem('dayu.onboard.' + S.addr);
      if (raw) S.obDone = new Set(JSON.parse(raw));
    } catch {}
    renderGuide();
    const next = OB_STAGES.find((st) => !S.obDone.has(st.id));
    if (next) toast('引导:' + next.hint, 5000);
  }
  function obSave() {
    if (!S.addr) return;
    try { localStorage.setItem('dayu.onboard.' + S.addr, JSON.stringify([...S.obDone])); } catch {}
  }
  function obTick() {
    if (!S.addr || S.transferred) return;
    const next = OB_STAGES.find((st) => !S.obDone.has(st.id));
    if (!next) return;
    if (next.check()) {
      S.obDone.add(next.id);
      obSave();
      const after = OB_STAGES.find((st) => !S.obDone.has(st.id));
      toast(after ? '引导完成 ✓ 下一步:' + after.hint : '引导全部完成 ✓', 4500);
      renderGuide();
    }
  }
  function renderGuide() {
    $('guideList').innerHTML = OB_STAGES.map((st) =>
      `<div class="qsItem"><div class="prog">${S.obDone.has(st.id) ? '✓ ' : '○ '}${st.hint}</div></div>`).join('') +
      `<div class="small">进度按地址保存在本机</div>`;
  }
  $('hudGuide').onclick = () => { const p = $('guidePanel'); p.style.display = p.style.display === 'none' ? 'block' : 'none'; renderGuide(); };

  // 进化按钮
  $('hudEvolve').onclick = () => { if (S.net) S.net.send({ t: 'evolve' }); };

  // ---- 皮肤面板 ----
  function renderSkins() {
    const tiers = S.skinTiers || [];
    const muts = (S.config && S.config.skins && S.config.skins.mutations) || [];
    const mutOf = (id) => muts.find((m) => m.id === id);
    const rows = tiers.filter((t) => !t.hidden || (S.skins.owned && S.skins.owned[t.id])).map((t) => {
      const owned = (S.skins.owned && S.skins.owned[t.id]) || 0;
      const equipped = S.skins.equipped === t.id;
      let html = `<div class="qsItem"><div class="prog"><span style="color:${t.color}">●</span> <b>${t.name}</b> ${'★'.repeat(t.stars)} · 分值${t.points} · 拥有${owned}</div>` +
        `<button data-sk="${t.id}" ${owned ? '' : 'disabled'}>${equipped ? '卸下' : '装备'}</button></div>`;
      // 变异行(owned key 形如 base:mut)
      for (const [key, n] of Object.entries(S.skins.owned || {})) {
        const [base, mid] = key.split(':');
        if (base !== t.id || !mid) continue;
        const mc = mutOf(mid);
        if (!mc) continue;
        const eq = S.skins.equipped === key;
        html += `<div class="qsItem"><div class="prog"><span style="color:${mc.tint}">◆</span> <b>${t.name}·${mc.name}</b> 分值${t.points * mc.pointsMult} · 拥有${n}</div>` +
          `<button data-sk="${key}" ${eq ? '' : ''} ${eq ? '' : ''}>${eq ? '卸下' : '装备'}</button></div>`;
      }
      return html;
    }).join('');
    $('skinList').innerHTML = rows + `<div class="small">掉落率 ${(S.config.skins.dropChance * 100).toFixed(0)}%/次捕猎 · 收藏分 ${S.skins.score}</div>`;
    $('skinList').querySelectorAll('button[data-sk]').forEach((b) => {
      b.onclick = () => {
        const id = b.dataset.sk;
        if (!S.net) return;
        if (S.skins.equipped === id) S.net.send({ t: 'skin', op: 'equip', id: '' });
        else S.net.send({ t: 'skin', op: 'equip', id });
      };
    });
  }
  $('hudSkin').onclick = async () => {
    const p = $('skinPanel');
    p.style.display = p.style.display === 'none' ? 'block' : 'none';
    if (p.style.display === 'block') { if (S.net) S.net.send({ t: 'skin', op: 'list' }); renderSkins(); }
  };

  // ---- 捐赠面板(善意捐赠:90% 公益/其余服务·开发者,公开台账)----
  async function refreshDon() {
    try {
      const r = await fetch('/donations');
      const j = await r.json();
      const share = Math.round((S.config && S.config.donation && S.config.donation.charityShare || 0.9) * 100);
      $('donTotals').innerHTML = `捐赠总额 <b>${j.total}</b> · 公益 ${share}%(<b>${j.charityTotal}</b>) · 服务/开发(<b>${j.servicesTotal}</b>) · ${j.count} 笔<br>公益地址:${j.charityAddress}`;
      $('donList').innerHTML = j.recent.map((d) =>
        `<div class="qsItem"><div class="prog">${d.addr.slice(0, 10)}… <b>${d.amount}</b> · ${new Date(d.ts).toLocaleString()}</div></div>`).join('') || '<div class="small">暂无捐赠</div>';
    } catch (e) { $('donTotals').textContent = '台账读取失败'; }
  }
  $('hudDon').onclick = async () => {
    const p = $('donPanel');
    p.style.display = p.style.display === 'none' ? 'block' : 'none';
    if (p.style.display === 'block') await refreshDon();
  };
  $('donBtn').onclick = async () => {
    if (!S.net || !S.addr) return;
    const amt = Number(($('donAmt').value || '').trim());
    if (!(amt > 0)) { toast('填写捐赠数额', 1500); return; }
    const ts = Date.now();
    const payload = `dayu-donate-v1:${S.addr}:${amt}:${ts}`;
    const sig = await window.DayuIdentity.signText(payload, S.identity.privateKey);
    const r = await fetch('/donate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ addr: S.addr, amount: amt, ts, sig, pk: S.identity.pkB64 }) });
    const j = await r.json();
    if (j.ok) {
      const share = Math.round((S.config && S.config.donation && S.config.donation.charityShare || 0.9) * 100);
      toast(`捐赠 ${amt} 已入账:${share}% 公益 / 其余服务·开发`, 3500);
      $('donAmt').value = '';
      await refreshDon();
    } else toast('捐赠失败:' + j.reason, 2000);
  };

  // ---- 好友面板 ----
  function renderFriends() {
    const rows = (S.friends || []).map((f) => {
      const dot = f.online ? '●' : '○';
      const col = f.online ? '#4caf50' : 'rgba(255,255,255,0.35)';
      return `<div class="qsItem"><div class="prog"><span style="color:${col}">${dot}</span> ${f.addr.slice(0, 12)}…</div>` +
        `<button data-fa="${f.addr}" data-fo="spec">观战</button> ` +
        `<button data-fa="${f.addr}" data-fo="party">邀队</button> ` +
        `<button data-fa="${f.addr}" data-fo="remove">删</button></div>`;
    }).join('');
    const pend = S.friendPendingFrom
      ? `<div class="qsItem"><div class="prog">收到 ${S.friendPendingFrom.slice(0, 12)}… 的请求</div><button id="frAccept">接受</button></div>`
      : '';
    $('friendList').innerHTML = (pend + rows) || '<div class="small">暂无好友</div>';
    $('friendList').querySelectorAll('button[data-fa]').forEach((b) => {
      b.onclick = () => {
        const addr = b.dataset.fa, fo = b.dataset.fo;
        if (!S.net) return;
        if (fo === 'spec') S.net.send({ t: 'spec', addr });
        else if (fo === 'party') S.net.send({ t: 'party', op: 'invite', to: addr });
        else S.net.send({ t: 'friend', op: 'remove', addr });
      };
    });
    const acc = $('frAccept');
    if (acc) acc.onclick = () => {
      S.net.send({ t: 'friend', op: 'accept', from: S.friendPendingFrom });
      S.friendPendingFrom = null;
    };
  }
  $('hudFriend').onclick = () => { const p = $('friendPanel'); p.style.display = p.style.display === 'none' ? 'block' : 'none'; renderFriends(); };
  $('friendAdd').onclick = () => {
    const to = ($('friendTo').value || '').trim();
    if (!S.net) return;
    S.net.send({ t: 'friend', op: 'request', to });
    $('friendTo').value = '';
  };

  // ---- 成就面板 ----
  const ACH_LIST = [
    { id: 'first-evolve', title: '先驱', label: '首次进化', prog: (st) => [Math.min(st.evolves, 1), 1] },
    { id: 'hunt-10', title: '猎手', label: '捕猎野鱼 ×10', prog: (st) => [Math.min(st.npc, 10), 10] },
    { id: 'items-100', title: '美食家', label: '吃物品 ×100', prog: (st) => [Math.min(st.items, 100), 100] },
    { id: 'pred-5', title: '凶猛', label: '捕食玩家 ×5', prog: (st) => [Math.min(st.pred, 5), 5] },
    { id: 'survive-7d', title: '老鱼', label: '存活 7 天', prog: (st) => [Math.min(st.days, 7), 7] },
  ];
  function renderAch() {
    const st = (S.questState && S.questState.stats) || { evolves: 0, npc: 0, items: 0, pred: 0, days: 1 };
    const titles = S.titles || [];
    $('achList').innerHTML = ACH_LIST.map((a) => {
      const [cur, max] = a.prog(st);
      const got = titles.includes(a.id);
      return `<div class="qsItem"><div class="prog">${got ? '✓' : '○'} <b>${a.title}</b> · ${a.label}(${cur}/${max})</div></div>`;
    }).join('') + '<div class="small">解锁后头衔显示在鱼名旁</div>';
  }
  $('hudAch').onclick = () => { const p = $('achPanel'); p.style.display = p.style.display === 'none' ? 'block' : 'none'; renderAch(); };

  // ---- 装备面板 ----
  function renderEquip() {
    const eq = S.config && S.config.equip;
    if (!eq) return;
    const mine = S.myEquip || { fin: 0, scale: 0, shell: 0 };
    $('equipList').innerHTML = Object.entries(eq).map(([slot, cfg]) => {
      const tier = mine[slot] || 0;
      const maxed = tier >= cfg.costs.length;
      const cost = maxed ? null : cfg.costs[tier];
      return `<div class="qsItem"><div class="prog">${cfg.name} ${tier}/${cfg.costs.length} 阶${maxed ? '' : ` · 下一阶 ${cost}`}</div>` +
        `<button data-slot="${slot}" ${maxed ? 'disabled' : ''}>${maxed ? '满阶' : '升级'}</button></div>`;
    }).join('');
    $('equipList').querySelectorAll('button[data-slot]').forEach((b) => {
      b.onclick = () => S.net.send({ t: 'equip', slot: b.dataset.slot });
    });
  }
  $('hudEquip').onclick = () => { const p = $('equipPanel'); p.style.display = p.style.display === 'none' ? 'block' : 'none'; renderEquip(); };

  // ---- 组队面板 ----
  function renderParty() {
    const p = S.party;
    $('partyList').innerHTML = p ? p.members.map((m) => `<div class="qsItem"><div class="prog">${m === S.addr ? '我' : m.slice(0, 12)}…</div></div>`).join('') : '<div class="small">未组队</div>';
    $('partyAccept').style.display = S.pendingInvite ? 'block' : 'none';
  }
  $('hudParty').onclick = () => { const p = $('partyPanel'); p.style.display = p.style.display === 'none' ? 'block' : 'none'; renderParty(); };
  $('partyInviteBtn').onclick = () => {
    const to = ($('partyTo').value || '').trim();
    S.net.send({ t: 'party', op: 'invite', to });
    $('partyTo').value = '';
  };
  $('partyAccept').onclick = () => {
    if (S.pendingInvite) { S.net.send({ t: 'party', op: 'accept', from: S.pendingInvite }); S.pendingInvite = null; }
  };
  $('partyLeave').onclick = () => S.net.send({ t: 'party', op: 'leave' });

  // ---- 观战面板 ----
  $('hudSpec').onclick = () => { const p = $('specPanel'); p.style.display = p.style.display === 'none' ? 'block' : 'none'; };
  $('specGo').onclick = () => {
    const addr = ($('specTo').value || '').trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) { toast('观战地址格式错', 1500); return; }
    S.net.send({ t: 'spec', addr });
  };
  $('specStop').onclick = () => S.net.send({ t: 'spec', addr: null });
  // 任务面板
  $('hudQuests').onclick = () => {
    $('questsModal').style.display = 'flex';
    S.net.send({ t: 'quests' });
  };
  $('qsClose').onclick = () => { $('questsModal').style.display = 'none'; };
  // 鱼缸公告
  const sendFed = () => {
    const text = ($('fedInput').value || '').trim();
    if (!text || !S.net) return;
    S.net.send({ t: 'fedSay', text });
    $('fedInput').value = '';
  };
  $('fedSend').onclick = sendFed;
  $('fedInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendFed(); });
  // 转移弹窗
  $('hudAccount').onclick = () => {
    $('tfAddr').textContent = S.addr || '-';
    $('tfTo').value = '';
    $('tfStatus').textContent = '';
    $('transferModal').style.display = 'flex';
    S.net.send({ t: 'roomPlayersReq' });
    renderTradeList();
  };
  // 心情 chip + 交易列表(2026-12-15)
  const MOJI = ['😀', '😂', '😍', '😡', '👍', '🔥', '💀', '👑', '❤️', '😎'];
  function renderMoodChips() {
    $('moodChips').innerHTML = MOJI.map((e) => `<button data-emoji="${e}" style="padding:2px 6px">${e}</button>`).join('');
    $('moodChips').querySelectorAll('button').forEach((b) => { b.onclick = () => { $('moodInput').value += b.dataset.emoji; }; });
  }
  function renderTradeList() {
    const list = (S.roomPlayers || []).filter((p) => p.addr !== S.addr);
    $('tradeList').innerHTML = list.length
      ? list.map((p) => `<div class="row"><span>${p.addr.slice(0, 10)}… · 价值 ${p.value}${p.mood ? ` · ${p.mood}` : ''}</span><span><button data-trade="${p.addr}">交易</button></span></div>`).join('')
      : '<div class="small">塘内暂无可交易玩家</div>';
    $('tradeList').querySelectorAll('button[data-trade]').forEach((b) => {
      b.onclick = () => S.net.send({ t: 'tradeOffer', to: b.dataset.trade });
    });
    const sel = $('giftTarget'); // 割肉目标下拉同源
    if (sel) sel.innerHTML = list.map((p) => `<option value="${p.addr}">${p.addr.slice(0, 10)}… 价值 ${p.value}</option>`).join('');
  }
  $('moodSave').onclick = () => {
    const text = $('moodInput').value;
    if (Array.from(text).length > 10) { toast('心情超 10 字', 1800); return; }
    S.net.send({ t: 'setMood', text });
  };
  $('tradeAccept').onclick = () => {
    if (S.offerMode === 'gift') S.net.send({ t: 'giftAccept', from: S.offerFrom });
    else if (S.tradeOfferFrom) S.net.send({ t: 'tradeAccept', from: S.tradeOfferFrom });
    $('tradeOfferPop').style.display = 'none';
  };
  $('giftSend').onclick = () => {
    const to = $('giftTarget').value;
    const pct = Number($('giftPct').value);
    if (!to) { toast('无可赠送对象', 1500); return; }
    if (!(pct >= 1 && pct <= 100)) { toast('百分比 1-100', 1500); return; }
    S.net.send({ t: 'giftOffer', to, pct });
  };
  $('tradeDecline').onclick = () => { $('tradeOfferPop').style.display = 'none'; };
  renderMoodChips();
  $('tfCancel').onclick = () => { $('transferModal').style.display = 'none'; };
  $('tfStart').onclick = () => {
    const to = ($('tfTo').value || '').trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(to)) { $('tfStatus').textContent = '接收方地址格式错误(0x + 40 位 hex)'; return; }
    $('tfStatus').textContent = '取 nonce…';
    S.net.send({ t: 'transferInfo' });
  };

  // HUD 按钮:查看/导入密钥
  $('showKeyBtn').onclick = () => {
    $('backupModal').style.display = 'flex';
    $('keyText').value = JSON.stringify({ skB64: S.identity.skB64, pkB64: S.identity.pkB64 }, null, 1);
    $('confirmSave').checked = true;
    $('startBtn').disabled = false;
    $('startBtn').onclick = () => { $('backupModal').style.display = 'none'; };
    $('importBtn').style.display = 'inline-block';
  };
  $('importBtn').onclick = async () => {
    try {
      const obj = JSON.parse($('keyText').value);
      await window.DayuIdentity.importKey(obj.skB64, obj.pkB64);
      location.reload();
    } catch (e) {
      alert('导入失败: ' + e.message);
    }
  };

  // 在线人数轮询(低敏,10s)
  setInterval(async () => {
    try {
      const r = await fetch('/stats');
      const j = await r.json();
      S.statsOnline = j.world ? j.world.totalOnline : 0;
      S.chainInfo = j.chain || null;
    } catch {}
  }, 10000);

  requestAnimationFrame(frame);
  boot().catch((e) => {
    const msg = String((e && e.message) || e);
    if (/WebCrypto/.test(msg)) {
      document.body.insertAdjacentHTML('beforeend',
        '<div style="position:fixed;inset:0;z-index:50;background:#02121f;color:#fff;display:flex;align-items:center;justify-content:center;text-align:center;padding:24px;font:15px system-ui;line-height:1.9">' +
        'Web 身份需要安全上下文<br><span style="color:#8ab">当前入口为明文 HTTP(非 localhost)。<br>请改用 HTTPS 入口,或经 localhost/局域网访问。</span></div>');
    } else {
      throw e;
    }
  });
})();