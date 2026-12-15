// ws 客户端(照 01 文档 §2/§5 模式重写):单连接、15s 心跳、2s 重连、
// welcome=新会话(调用方必须清旧空间态,P60 #19)、wss 自动推导。
'use strict';

class Net {
  constructor({ onMsg, onWelcome, onStateChange, onFlaky }) {
    this.onMsg = onMsg;
    this.onWelcome = onWelcome; // welcome 专用回调(调用方在此清 remotes/items)
    this.onStateChange = onStateChange || (() => {});
    this.onFlaky = onFlaky || null;
    this.ws = null;
    this.closedByUser = false;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
  }

  url() {
    // 换塘 override(池塘出口):http(s)→ws(s) 推导
    if (this.overrideUrl) {
      const proto = this.overrideUrl.startsWith('https') ? 'wss' : 'ws';
      return `${proto}://${this.overrideUrl.replace(/^https?:\/\//, '')}`;
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    return `${proto}://${location.host}`;
  }

  // 换塘:断开旧塘(不参与重连决策)→ 连新塘
  switchTo(url) {
    this.overrideUrl = url;
    this.closedByUser = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const old = this.ws;
    this.ws = null; // 先摘除:旧 onclose 的守卫直接 return,不会重连旧塘
    if (old) { try { old.close(); } catch {} }
    this.closedByUser = false; // 新塘允许重连
    setTimeout(() => this._open(), 300);
  }

  connect() {
    this.closedByUser = false;
    this._open();
  }

  _open() {
    try {
      this.ws = new WebSocket(this.url());
    } catch (e) {
      this._scheduleReconnect();
      return;
    }
    const wsRef = this.ws; // 换塘守卫:旧连接的 close 事件不参与重连决策
    this.ws.onopen = () => {
      this.reconnectCount = 0; this._flakyNotified = false; // 连上即清风暴计数
      this.onStateChange('connected');
      // 15s 心跳
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => this.send({ t: 'ping' }), 15000);
    };
    this.ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.t === 'welcome') {
        this.onWelcome(msg); // 调用方先清空间态
      }
      this.onMsg(msg);
    };
    this.ws.onclose = (ev) => {
      if (this.ws !== wsRef) return; // 已换塘/已摘除:旧连接关闭不触发重连
      clearInterval(this.heartbeatTimer);
      const code = ev && ev.code;
      this.onStateChange('disconnected', code);
      if (code === 4003) { this.closedByUser = true; return; } // 账号已转移:不再重连
      if (!this.closedByUser) {
        this.reconnectCount = (this.reconnectCount || 0) + 1;
        // 重连风暴自愈提示(2026-12-15 移动端 smear 事故:长开 tab 坏状态,刷页即愈)
        if (this.reconnectCount === 5 && !this._flakyNotified && this.onFlaky) { this._flakyNotified = true; this.onFlaky(); }
        this._scheduleReconnect();
      }
    };
    this.ws.onerror = () => { /* onclose 紧随其后 */ };
  }

  _scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this._open(), 2000);
  }

  send(obj) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  close() {
    this.closedByUser = true;
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.reconnectTimer);
    if (this.ws) this.ws.close();
  }
}

window.DayuNet = Net;