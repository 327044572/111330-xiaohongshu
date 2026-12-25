/**
 * 用隐藏窗口打开小红书网页，读取页面自己带的数据。
 *
 * 页面由小红书自己的脚本加载和渲染，插件只读取页面里已经有的数据（window.__INITIAL_STATE__ 和笔记卡片），
 * 不计算签名、不改请求、不伪装自动化痕迹；博主主页「加载更多」就是在隐藏窗口里往下滚动。
 * 所有页面共用一个隐藏窗口、按顺序打开，两次打开之间留间隔，避免访问太快。
 */

'use strict';

const path = require('path');
const xhs = require('./xhs');

const PRELOAD = path.join(__dirname, 'capture-preload.js');

function abortError() {
  const err = new Error('已取消');
  err.code = 'ABORTED';
  return err;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const timer = setTimeout(done, Math.max(0, ms));
    function done() {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function codeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** loadURL 的报错转成给用户看的错误；不算失败的返回 null */
function loadError(err) {
  const msg = String((err && err.message) || err);
  // 页面自己跳转（如去登录页）时会报 ERR_ABORTED，继续等新页面就行；宿主调用超时只说明整页还没加载完
  if (/ERR_ABORTED|\(-3\)|宿主调用超时/.test(msg)) return null;
  const code = (msg.match(/ERR_[A-Z_]+/) || [''])[0];
  return codeError('XHS_NETWORK', `打开小红书网页失败${code ? `（${code}）` : ''}，请检查网络后重试`);
}

/* eslint-disable no-undef */
/** 在小红书页面里执行：只读数据，返回 JSON 字符串。不能引用外面的变量。 */
function pageReader(MODE, ID) {
  // 网页数据里可能有循环引用（同一个对象挂在好几个地方），也可能大得离谱；
  // 限制访问次数，读完先返回，别让网页一直卡着不回来
  let budget = 200000;
  const seen = new WeakSet();
  const unwrap = (v) => {
    let x = v;
    for (let i = 0; i < 6 && x && typeof x === 'object'; i++) {
      if ('_value' in x) x = x._value;
      else if (x.__v_isRef && 'value' in x) x = x.value;
      else break;
    }
    return x;
  };
  const plain = (v, depth) => {
    const x = unwrap(v);
    if (x === null) return null;
    if (x === undefined || typeof x === 'function' || typeof x === 'symbol') return undefined;
    if (typeof x !== 'object') return x;
    if (depth <= 0 || budget <= 0) return undefined;
    budget -= 1;
    if (typeof Node !== 'undefined' && x instanceof Node) return undefined;
    if (seen.has(x)) return undefined;
    seen.add(x);
    if (x instanceof Map) {
      const o = {};
      x.forEach((val, key) => { o[String(key)] = plain(val, depth - 1); });
      return o;
    }
    if (x instanceof Set || Array.isArray(x)) return Array.from(x).slice(0, 3000).map((y) => plain(y, depth - 1));
    const o = {};
    for (const k of Object.keys(x)) {
      if (k === 'dep' || k === '__ob__' || k === '__v_raw' || k === '_rawValue' || k === '_raw' || k.indexOf('__v_') === 0) continue;
      const val = plain(x[k], depth - 1);
      if (val !== undefined) o[k] = val;
    }
    return o;
  };
  const S = window.__INITIAL_STATE__;
  const out = { href: location.href, ready: !!S, title: document.title || '' };
  const cap = window.__zcXhsCapture;
  for (let i = cap && cap.length ? cap.length - 1 : -1; i >= 0 && !out.meApi; i--) {
    try {
      const j = JSON.parse(cap[i].text);
      const d = (j && j.data) || {};
      out.meApi = {
        success: j.success === true,
        code: Number(j.code) || 0,
        guest: d.guest === true,
        userId: String(d.user_id || d.userId || ''),
        nickname: String(d.nickname || ''),
        redId: String(d.red_id || d.redId || '')
      };
    } catch (e) { /* 不是 JSON 的跳过 */ }
  }
  const apiLoggedIn = !!(out.meApi && out.meApi.success && !out.meApi.guest);
  if (!S) {
    out.loggedIn = apiLoggedIn;
    return JSON.stringify(out);
  }
  const U = unwrap(S.user) || {};
  out.loggedIn = Boolean(unwrap(U.loggedIn) || apiLoggedIn);
  const info = plain(U.userInfo, 3) || {};
  out.me = { userId: info.userId || '', nickname: info.nickname || '', redId: info.redId || '' };
  if (MODE === 'note') {
    const N = unwrap(S.note) || {};
    const map = unwrap(N.noteDetailMap) || {};
    const pick = (entry) => {
      const e = unwrap(entry);
      const n = e && unwrap(e.note);
      return n && (n.noteId || n.id) ? n : null;
    };
    let note = ID && map[ID] ? pick(map[ID]) : null;
    if (!note) Object.keys(map).forEach((k) => { note = pick(map[k]) || note; });
    out.note = note ? plain(note, 14) : null;
  } else if (MODE === 'profile') {
    out.userPageData = plain(U.userPageData, 8) || null;
    out.notes = plain(U.notes, 9) || [];
    out.noteQueries = plain(U.noteQueries, 3) || [];
    const cards = [];
    document.querySelectorAll('section.note-item').forEach((el) => {
      let id = '';
      let token = '';
      el.querySelectorAll('a[href]').forEach((a) => {
        const href = a.getAttribute('href') || '';
        const m = href.match(/\/(?:(?:zh|en)\/)?(?:explore|discovery\/item)\/([0-9a-zA-Z]{8,40})|\/(?:(?:zh|en)\/)?user\/profile\/[0-9a-zA-Z]+\/([0-9a-zA-Z]{8,40})/);
        if (m && !id) id = m[1] || m[2];
        const t = href.match(/[?&]xsec_token=([^&#]+)/);
        if (t && !token) {
          try { token = decodeURIComponent(t[1]); } catch (e) { token = t[1]; }
        }
      });
      if (!id) return;
      const titleEl = el.querySelector('.title span') || el.querySelector('.title');
      const img = el.querySelector('img');
      const count = el.querySelector('.like-wrapper .count') || el.querySelector('.count');
      cards.push({
        id,
        xsecToken: token,
        noteCard: {
          noteId: id,
          displayTitle: titleEl ? titleEl.textContent.trim() : '',
          cover: { urlDefault: img ? (img.currentSrc || img.src || '') : '' },
          type: el.querySelector('.play-icon') ? 'video' : 'normal',
          interactInfo: { likedCount: count ? count.textContent.trim() : '' }
        }
      });
    });
    out.cards = cards;
  }
  return JSON.stringify(out);
}

/** 滚到页面底部，让小红书自己加载下一页 */
function pageScroller() {
  const el = document.scrollingElement || document.documentElement;
  window.scrollTo(0, el.scrollHeight);
  window.dispatchEvent(new Event('scroll'));
  return el.scrollHeight;
}
/* eslint-enable no-undef */

class PageLoader {
  /**
   * opts: {
   *   electron,                          require('electron')（隔离进程里是客户端提供的代理）
   *   session: async () => ({ key, partition, ua })   当前登录态对应的会话
   *   rewrite(url) / unrewrite(url)      测试时把小红书地址指到本机模拟服务
   *   minGap, jitter, timeout, readTimeout, settle, scrollWait, idleClose（毫秒）
   * }
   */
  constructor(opts) {
    const o = opts || {};
    this.electron = o.electron;
    this.session = o.session;
    this.rewrite = o.rewrite || ((u) => u);
    this.unrewrite = o.unrewrite || ((u) => u);
    this.minGap = o.minGap === undefined ? 1500 : o.minGap;
    this.jitter = o.jitter === undefined ? 800 : o.jitter;
    this.timeout = o.timeout || 25000;
    // 读一次页面数据最多等这么久：网页卡住时 executeJavaScript 可能一直不返回，
    // 这里兜底，别让下载、解析、登录检查一直挂着
    this.readTimeout = o.readTimeout || 12000;
    this.settle = o.settle || 5000;
    this.scrollWait = o.scrollWait || 1800;
    this.idleClose = o.idleClose || 45000;
    this.log = o.log || (() => {});
    this.win = null;
    this.winKey = '';
    this.current = '';
    this.lastLoadAt = 0;
    this.idleTimer = null;
    this.chain = Promise.resolve();
    this.hung = false;
    this.disposed = false;
  }

  /** 所有操作排队执行：一个隐藏窗口同一时间只开一个页面 */
  queue(fn) {
    const run = this.chain.then(() => {
      if (this.disposed) throw codeError('XHS_CLOSED', '插件正在停止');
      clearTimeout(this.idleTimer);
      return fn();
    });
    this.chain = run.catch(() => {}).then(() => this.scheduleIdle());
    return run;
  }

  scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (this.disposed || !this.win) return;
    this.idleTimer = setTimeout(() => this.closeWindow(), this.idleClose);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  closeWindow() {
    clearTimeout(this.idleTimer);
    const win = this.win;
    this.win = null;
    this.winKey = '';
    this.current = '';
    if (win) {
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch (e) { /* ignore */ }
    }
  }

  dispose() {
    this.disposed = true;
    this.closeWindow();
  }

  ensureWindow(sess) {
    if (this.win && !this.win.isDestroyed() && this.winKey === sess.key) return this.win;
    this.closeWindow();
    const { BrowserWindow } = this.electron;
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      webPreferences: {
        partition: sess.partition || undefined,
        preload: PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        offscreen: true,
        spellcheck: false
      }
    });
    try {
      const muted = win.webContents.setAudioMuted(true);
      if (muted && typeof muted.catch === 'function') muted.catch(() => {});
    } catch (e) { /* ignore */ }
    win.on('closed', () => {
      if (this.win === win) {
        this.win = null;
        this.winKey = '';
        this.current = '';
      }
    });
    this.win = win;
    this.winKey = sess.key;
    this.current = '';
    return win;
  }

  async gap(signal) {
    if (!this.lastLoadAt || (!this.minGap && !this.jitter)) return;
    const wait = this.lastLoadAt + this.minGap + Math.round(Math.random() * this.jitter) - Date.now();
    if (wait > 0) await sleep(wait, signal);
  }

  /**
   * 打开网址：新页面的文档能读了（dom-ready）就交给 poll，不等图片、视频这些全部加载完。
   * 整页加载可能拖很久，插件进程里调宿主又有 30 秒上限，等整页只会白白超时。
   * 文档就绪之后才报出来的加载失败记在 this.nav 上，poll 看到就停。
   */
  async navigate(win, url, ua, signal) {
    if (signal && signal.aborted) throw abortError();
    this.current = '';
    this.lastLoadAt = Date.now();
    const nav = { error: null };
    this.nav = nav;
    const wc = win.webContents;
    let finish = null;
    const settled = new Promise((resolve) => { finish = resolve; });
    const onReady = () => finish(null);
    const onAbort = () => finish(abortError());
    // 等不到新页面时不能往下读：窗口里可能还是上一个页面
    const timer = setTimeout(() => finish(codeError('XHS_TIMEOUT', '小红书网页加载超时，请检查网络后重试')), this.timeout);
    wc.once('dom-ready', onReady);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => win.loadURL(this.rewrite(url), ua ? { userAgent: ua } : undefined))
      .then(onReady, (err) => {
        const e = loadError(err);
        if (!e) return;
        nav.error = e;
        finish(e);
      });
    try {
      const err = await settled;
      if (err) throw err;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      wc.removeListener('dom-ready', onReady);
    }
  }

  async read(win, mode, id) {
    let text = '';
    let timer = null;
    let timedOut = false;
    // executeJavaScript 在网页卡住时可能一直不回话；超时当作这次没读到，交给 poll 处理
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(null);
      }, this.readTimeout);
      if (timer.unref) timer.unref();
    });
    try {
      text = await Promise.race([
        win.webContents.executeJavaScript(`(${pageReader.toString()})(${JSON.stringify(mode)}, ${JSON.stringify(id || '')})`, false),
        timeout
      ]);
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
    if (!text) {
      if (timedOut) {
        // 网页的脚本这么久都没回话，多半是渲染进程卡住了：换一个新窗口才能继续
        this.hung = true;
        this.log(`读页面超时或读不到（${mode}），页面没有响应`);
      }
      return null;
    }
    try {
      const r = JSON.parse(String(text || ''));
      r.href = this.unrewrite(r.href);
      const apiLogin = xhs.loginFromApi(r.meApi);
      r.loggedIn = Boolean(r.loggedIn || (apiLogin && apiLogin.loggedIn));
      r.error = xhs.pageError(r.href, r.loggedIn, mode === 'note' ? id : '');
      return r;
    } catch (e) {
      return null;
    }
  }

  /** 等页面数据就绪：笔记 / 博主数据出现，或者被带到登录、验证、404 页 */
  async poll(win, mode, id, signal, settleMs) {
    const started = Date.now();
    const settle = Number(settleMs) > 0 ? Number(settleMs) : this.settle;
    let last = null;
    let readyAt = 0;
    while (Date.now() - started < this.timeout) {
      if (signal && signal.aborted) throw abortError();
      if (this.nav && this.nav.error) throw this.nav.error;
      const r = await this.read(win, mode, id);
      if (this.hung) throw codeError('XHS_STUCK', '小红书网页没有响应，正在重新打开页面重试');
      if (r) {
        last = r;
        if (r.error) return r;
        if (mode === 'note' && r.note) return r;
        if (mode === 'profile' && r.userPageData && r.userPageData.basicInfo
          && (r.userPageData.basicInfo.nickname || r.userPageData.basicInfo.userId)) return r;
        // 网页刚打开时总当自己是访客，要等它查完「当前用户」（或网页数据里已有昵称）再下结论
        if (mode === 'login' && (xhs.loginFromApi(r.meApi) || (r.loggedIn && r.me && r.me.nickname))) return r;
        if (r.ready && !readyAt) readyAt = Date.now();
        if (readyAt && Date.now() - readyAt > settle) return r;
      }
      await sleep(250, signal);
    }
    if (last) return last;
    throw codeError('XHS_TIMEOUT', '小红书网页加载超时，请稍后重试');
  }

  /**
   * 打开页面并读数据。网页脚本一直不回话时（渲染进程卡住），
   * 关掉隐藏窗口换一个新窗口再试一次，免得后面的下载、解析全部跟着卡住。
   */
  async visit(url, mode, id, opts) {
    const o = opts || {};
    const sess = o.session || await this.session();
    await this.gap(o.signal);
    if (o.resetWindow) this.closeWindow();
    let win = this.ensureWindow(sess);
    this.hung = false;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.navigate(win, url, sess.ua, o.signal);
        const r = await this.poll(win, mode, id, o.signal, o.settle);
        return { win, r };
      } catch (err) {
        if (!err || err.code !== 'XHS_STUCK') throw err;
        // 卡住的渲染进程留着也没用：关掉；还能再试一次就换个新窗口
        this.closeWindow();
        if (attempt >= 1) throw err;
        if (o.signal && o.signal.aborted) throw abortError();
        this.log('页面没有响应，重新打开隐藏窗口重试一次');
        win = this.ensureWindow(sess);
        this.hung = false;
        this.lastLoadAt = 0;
      }
    }
  }

  /** 打开一个页面并读数据。opts: { mode: 'note'|'profile'|'login', id, signal, session } */
  open(url, opts) {
    const o = opts || {};
    return this.queue(async () => {
      const { r } = await this.visit(url, o.mode || 'note', o.id, o);
      return r;
    });
  }

  /**
   * 博主主页：先读首屏，再往下滚动直到收集到 target 篇、没有更多或连续几次没有新笔记。
   * opts: { key, target, resume, signal, onProgress }
   * resume=true 时如果隐藏窗口还停在这个主页，就接着滚动，不重新打开。
   * 返回 { r, data }：data 是合并后的网页数据，交给 xhs.normalizeProfile。
   */
  profile(url, opts) {
    const o = opts || {};
    return this.queue(async () => {
      let win = this.win;
      let r = null;
      this.hung = false;
      if (o.resume && !o.resetWindow && !o.session && o.key && this.current === o.key && win && !win.isDestroyed()) {
        r = await this.read(win, 'profile');
        if (this.hung) {
          // 隐藏窗口卡住了：关掉重开，下面会按「重新打开」处理
          this.closeWindow();
          win = null;
          r = null;
          this.hung = false;
        }
      }
      if (!r || r.error) {
        const v = await this.visit(url, 'profile', '', o);
        win = v.win;
        r = v.r;
      }
      if (r.error || !r.userPageData) return { r, data: r };
      // 短链打开时不知道博主 id，按跳转后的地址记住窗口停在哪个主页，「加载更多」才能接着滚动
      const fin = xhs.classifyUrl(r.href);
      this.current = fin && fin.type === 'profile'
        ? (fin.site === 'rednote' ? `profile:rednote:${fin.userId}` : `profile:${fin.userId}`)
        : (o.key || '');
      const data = { userPageData: r.userPageData, notes: [], cards: [], noteQueries: r.noteQueries };
      const seen = new Map();
      const merge = (x) => {
        for (const n of xhs.normalizeCards([x.notes, x.cards])) if (!seen.has(n.id)) seen.set(n.id, n);
        data.noteQueries = x.noteQueries || data.noteQueries;
      };
      const hasMore = () => {
        const q = Array.isArray(data.noteQueries) && data.noteQueries[0];
        return !(q && q.hasMore === false);
      };
      merge(r);
      const target = Math.max(0, Number(o.target) || 0);
      let idle = 0;
      let rounds = 0;
      // 停止时保留已经读到的笔记，窗口也停在原处，下次「加载更多」接着滚动
      while (seen.size < target && hasMore() && idle < 3 && rounds < 400) {
        if (o.signal && o.signal.aborted) {
          data.stopped = true;
          break;
        }
        const before = seen.size;
        try {
          await win.webContents.executeJavaScript(`(${pageScroller.toString()})()`, false);
        } catch (e) {
          break;
        }
        try {
          await sleep(this.scrollWait, o.signal);
        } catch (e) {
          data.stopped = true;
          break;
        }
        const next = await this.read(win, 'profile');
        if (this.hung) {
          // 隐藏窗口卡住了：保留已经读到的笔记，关掉窗口，下次「加载更多」会重新打开
          this.log('翻页时页面没有响应，先停在这里');
          data.stuck = true;
          this.closeWindow();
          break;
        }
        if (!next || next.error) break;
        merge(next);
        idle = seen.size > before ? 0 : idle + 1;
        rounds += 1;
        if (o.onProgress) o.onProgress({ loaded: seen.size });
      }
      data.cards = Array.from(seen.values()).map((n) => ({
        id: n.id,
        xsecToken: n.token,
        noteCard: {
          noteId: n.id,
          displayTitle: n.title,
          cover: { urlDefault: n.cover },
          type: n.type,
          interactInfo: { likedCount: n.likedCount, sticky: n.sticky }
        }
      }));
      data.exhausted = !hasMore() || idle >= 3;
      return { r, data };
    });
  }
}

module.exports = { PageLoader, pageReader, pageScroller, sleep, abortError, codeError };
