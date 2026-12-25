/**
 * 小红书下载：笔记（图文、视频、实况照片）解析与批量下载，博主主页笔记批量下载，收藏博主。
 *
 * 数据来自小红书网页本身：插件在隐藏窗口里打开官方网页，读取页面自带的数据，不计算接口签名。
 * 小红书网页要登录才能查看笔记，登录态可以用保持器里的小红书账号，也可以在插件里扫码登录；
 * 遇到登录、安全验证时只提示用户去处理，不做任何绕过。
 */

'use strict';

const fs = require('fs');
const crypto = require('crypto');
const electron = require('electron');
const { createApp } = require('./kit/main/app');
const util = require('./kit/main/util');
const { UA } = require('./kit/main/http');
const xhs = require('./lib/xhs');
const { PageLoader, codeError } = require('./lib/page');
const { createDownloader, historyKey, liveCount } = require('./lib/download');

const SETTINGS = {
  site: 'cn',
  rednoteAccountSource: 'none',
  imageFormat: 'png',
  downloadLive: true,
  videoCodec: 'h264',
  saveText: true,
  saveHtml: true,
  saveCover: false,
  folderByAuthor: true,
  skipDownloaded: true,
  concurrency: 2,
  maxProfileNotes: 300,
  watchClipboard: true,
  bloggers: []
};

const COOKIE_URL = 'https://www.xiaohongshu.com/';
const EDITH_COOKIE_URL = 'https://edith.xiaohongshu.com/';
const LOGIN_URL = 'https://www.xiaohongshu.com/explore';
const REDNOTE_COOKIE_URL = 'https://www.rednote.com/';
const REDNOTE_API_COOKIE_URL = 'https://webapi.rednote.com/';
const REDNOTE_LOGIN_URL = 'https://www.rednote.com/zh/login';
const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/;
const API_AUTH_COOKIES = new Set(['web_session', 'a1']);
const MAX_LINKS = 30;
const MAX_BLOGGERS = 200;
const MAX_DOWNLOAD = 1000;
const NOTE_CACHE_MAX = 3000;
const NOTE_CACHE_TTL = 30 * 60 * 1000;
const LOGIN_CACHE_TTL = 10 * 60 * 1000;
const LOGIN_MISS_TTL = 15 * 1000;
const PROFILE_STEP = 30;
/** 实况视频流只在 H5 分享页里；按手机端分享链接的样子取页面 */
const H5_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const HOST_RE = /(^|\.)(xiaohongshu|rednote)\.com$|(^|\.)xhslink\.(com|cn)$|\.(xhscdn|rednotecdn)\.com$/i;

/** 测试用：把小红书网页、短链、图片和视频地址都指到本机模拟服务（只接受本机 http 地址） */
function testWebBase() {
  const raw = String(process.env.ZCODE_XIAOHONGSHU_WEB_BASE || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return u.origin;
  } catch (e) { /* ignore */ }
  return '';
}

function rewrite(url) {
  const base = testWebBase();
  if (!base) return url;
  try {
    const u = new URL(url);
    if (HOST_RE.test(u.hostname)) return `${base}/__host/${u.hostname}${u.pathname}${u.search}`;
  } catch (e) { /* ignore */ }
  return url;
}

function unrewrite(url) {
  const base = testWebBase();
  const s = String(url || '');
  const prefix = `${base}/__host/`;
  return base && s.startsWith(prefix) ? `https://${s.slice(prefix.length)}` : s;
}

function clamp(value, min, max, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function hash(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 16);
}

const state = {
  loader: null,
  downloader: null,
  limiter: null,
  limiterSize: 0,
  notes: new Map(),
  seeded: new Map(),
  logins: new Map(),
  parseAbort: null,
  profileAbort: null,
  rednoteLoginWin: null,
  browser: {
    win: null,
    site: 'cn',
    sessionKey: '',
    partition: '',
    source: '',
    replacing: false,
    timer: null,
    navTimer: null,
    tickTimer: null,
    url: '',
    history: [],
    index: -1,
    nav: null,
    title: '',
    loading: false,
    error: '',
    tip: null,
    collapsed: false,
    parsing: false,
    barSig: '',
    barAt: 0
  }
};

function prefs(app) {
  const s = app.settings.all();
  return Object.assign({}, s, {
    site: xhs.normalizeSite(s.site),
    imageFormat: xhs.IMAGE_FORMATS.includes(s.imageFormat) ? s.imageFormat : 'png',
    videoCodec: s.videoCodec === 'best' ? 'best' : 'h264',
    maxProfileNotes: clamp(s.maxProfileNotes, 10, 3000, 300)
  });
}

function currentSite(app) {
  return xhs.normalizeSite(app && app.settings && app.settings.get('site'));
}

function resolveSite(app, hint) {
  if (hint === 'rednote' || hint === 'cn') return hint;
  const detected = xhs.siteOfUrl(hint);
  return detected || currentSite(app);
}

function accountSourceKey(site) {
  return xhs.normalizeSite(site) === 'rednote' ? 'rednoteAccountSource' : 'accountSource';
}

function accountSourceFor(app, site) {
  return String((app && app.settings && app.settings.get(accountSourceKey(site))) || 'none');
}

function pluginPartitionFor(app, site) {
  const base = (app && app.ctx && app.ctx.partition) || '';
  if (!base) return '';
  return xhs.normalizeSite(site) === 'rednote' ? `${base}_rednote` : base;
}

function guestPartitionFor(site) {
  return xhs.normalizeSite(site) === 'rednote' ? 'zc-rednote-guest' : 'zc-xhs-guest';
}

function accountPartitionFor(site, source) {
  const prefix = xhs.normalizeSite(site) === 'rednote' ? 'zc-rednote-account-' : 'zc-xhs-account-';
  return `${prefix}${hash(source)}`;
}

function limit(app, fn) {
  const size = clamp(app.settings.get('concurrency'), 1, 5, 2);
  if (!state.limiter || state.limiterSize !== size) {
    state.limiter = util.createLimiter(size);
    state.limiterSize = size;
  }
  return state.limiter(fn);
}

// ---------------- 登录态与隐藏窗口 ----------------

function pluginSession(app, site) {
  const s = xhs.normalizeSite(site);
  const partition = pluginPartitionFor(app, s);
  const key = s === 'rednote' ? `plugin:rednote:${partition}` : `plugin:${partition}`;
  return { key, partition, ua: UA.desktop, source: 'plugin', site: s };
}

async function setCookieWithFallback(cookiesApi, url, name, value, allowDomain, cookieDomain) {
  const domain = cookieDomain || '.xiaohongshu.com';
  const candidates = allowDomain
    ? [
        { url, name, value, domain, path: '/', secure: true, sameSite: 'no_restriction' },
        { url, name, value, domain, path: '/', secure: true },
        { url, name, value, path: '/', secure: true },
        { url, name, value, path: '/' }
      ]
    : [
        { url, name, value, path: '/', secure: true },
        { url, name, value, path: '/' }
      ];
  for (const details of candidates) {
    try {
      await cookiesApi.set(details);
      return details;
    } catch (e) { /* 降级尝试下一种写法 */ }
  }
  return null;
}

/** 把保持器账号的 Cookie 放进插件自己的临时会话（只在内存里，不碰保持器里的账号会话，国内版与 Rednote 域名严格隔离） */
async function seedCookies(partition, header, site) {
  const cfg = xhs.siteConfig(site);
  const base = testWebBase();
  const ses = electron.session.fromPartition(partition);
  if (!ses || !ses.cookies || typeof ses.cookies.set !== 'function') return;
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (!name || !COOKIE_NAME_RE.test(name)) continue;
    if (base) {
      try {
        await ses.cookies.set({ url: `${base}/`, name, value, path: '/' });
      } catch (e) { /* 个别写不进去的 Cookie 跳过 */ }
      continue;
    }
    const placed = await setCookieWithFallback(ses.cookies, cfg.cookieUrl, name, value, true, cfg.cookieDomain);
    if (!placed || !placed.domain || API_AUTH_COOKIES.has(name)) {
      await setCookieWithFallback(ses.cookies, cfg.apiCookieUrl, name, value, !!(placed && placed.domain), cfg.cookieDomain);
    }
  }
  if (typeof ses.cookies.flushStore === 'function') {
    await ses.cookies.flushStore().catch(() => {});
  }
}

async function flushPartitionCookies(partition) {
  if (!partition || !electron || !electron.session || typeof electron.session.fromPartition !== 'function') return;
  try {
    const ses = electron.session.fromPartition(partition);
    if (ses && ses.cookies && typeof ses.cookies.flushStore === 'function') {
      await ses.cookies.flushStore().catch(() => {});
    }
  } catch (e) { /* ignore */ }
}

async function pluginHasWebSession(app, site) {
  const s = xhs.normalizeSite(site);
  const partition = pluginPartitionFor(app, s);
  if (!partition) return false;
  if (!electron || !electron.session || typeof electron.session.fromPartition !== 'function') return false;
  const ses = electron.session.fromPartition(partition);
  if (!ses || !ses.cookies || typeof ses.cookies.get !== 'function') return false;
  const urls = [xhs.siteConfig(s).cookieUrl];
  const base = testWebBase();
  if (base) urls.push(`${base}/`);
  for (const url of urls) {
    try {
      const list = await ses.cookies.get({ url, name: 'web_session' });
      if (Array.isArray(list) && list.some((c) => c && String(c.value || '').trim())) return true;
    } catch (e) { /* ignore */ }
  }
  return false;
}

function invalidateAuthState(partition) {
  if (partition) state.seeded.delete(partition);
  state.logins.clear();
}

function hostMatchesDomain(hostname, domain) {
  const h = String(hostname || '').toLowerCase();
  const d = String(domain || '').toLowerCase().replace(/^\.+/, '');
  return !!h && !!d && (h === d || h.endsWith(`.${d}`));
}

function rawAccountMatchesDomain(raw, domain) {
  if (!raw || typeof raw !== 'object') return false;
  const urls = [raw.targetUrl, raw.loginUrl, raw.homepage, raw.url].filter(Boolean);
  if (urls.length) {
    return urls.some((u) => {
      try {
        return hostMatchesDomain(new URL(String(u)).hostname, domain);
      } catch (e) {
        return false;
      }
    });
  }
  const plat = String(raw.platformName || raw.platform || '');
  if (domain === 'rednote.com') return /rednote/i.test(plat);
  return /xiaohongshu|小红书|xhs/i.test(plat) && !/rednote/i.test(plat);
}

async function accountMatchesSite(app, accountId, site) {
  const cfg = xhs.siteConfig(site);
  const host = app && app.ctx && app.ctx.host;
  if (!host || !host.accounts || typeof host.accounts.get !== 'function') return true;
  try {
    const raw = await Promise.resolve(host.accounts.get(String(accountId)));
    if (!raw) return false;
    return rawAccountMatchesDomain(raw, cfg.domain);
  } catch (e) {
    return false;
  }
}

async function filterAccountsForSite(app, accounts, site) {
  const list = Array.isArray(accounts) ? accounts : [];
  const cfg = xhs.siteConfig(site);
  const host = app && app.ctx && app.ctx.host;
  if (!host || !host.accounts || typeof host.accounts.get !== 'function') return list;
  const out = [];
  for (const acc of list) {
    if (!acc || !acc.id) continue;
    try {
      const raw = await Promise.resolve(host.accounts.get(String(acc.id)));
      if (rawAccountMatchesDomain(raw || acc, cfg.domain)) out.push(acc);
    } catch (e) { /* skip unreadable account */ }
  }
  return out;
}

async function pluginCookieHeaderFor(partition, cookieUrl) {
  if (!partition || !electron || !electron.session || typeof electron.session.fromPartition !== 'function') return '';
  try {
    const cookies = await electron.session.fromPartition(partition).cookies.get({ url: String(cookieUrl) });
    return (cookies || []).map((c) => `${c.name}=${c.value}`).join('; ');
  } catch (e) {
    return '';
  }
}

async function sitePluginLoginState(app, site) {
  const s = xhs.normalizeSite(site);
  if (s === 'cn' && typeof app.pluginLoginState === 'function') return app.pluginLoginState();
  const cfg = xhs.siteConfig(s);
  const partition = pluginPartitionFor(app, s);
  const cookie = await pluginCookieHeaderFor(partition, cfg.cookieUrl);
  if (!cookie) return { loggedIn: false, name: '' };
  if (!/(^|;\s*)web_session=/.test(cookie)) return { loggedIn: false, name: '' };
  if (!partition) return { loggedIn: false, name: '' };
  try {
    const r = await checkLogin(app, pluginSession(app, s), `plugin:${s}:${hash(cookie)}`);
    return { loggedIn: !!r.loggedIn, name: String(r.name || '') };
  } catch (e) {
    return { loggedIn: false, name: '', error: e.message };
  }
}

async function siteAccountsState(app, site) {
  const s = xhs.normalizeSite(site || currentSite(app));
  const supported = !!(app.accounts && typeof app.accounts.supported === 'function' && app.accounts.supported());
  const cookies = !!(app.accounts && typeof app.accounts.canReadCookies === 'function' && app.accounts.canReadCookies());
  const rawAccounts = app.accounts && typeof app.accounts.list === 'function' ? await app.accounts.list() : [];
  const accounts = await filterAccountsForSite(app, rawAccounts, s);
  let source = accountSourceFor(app, s);
  if (source !== 'none' && source !== 'plugin' && !accounts.some((a) => a.id === source)) {
    source = 'none';
  }
  const login = await sitePluginLoginState(app, s);
  return {
    supported,
    cookies,
    accounts,
    source,
    site: s,
    login: Object.assign({}, login, { importable: !!(app.spec && app.spec.login && app.spec.login.importCookies) })
  };
}

async function syncAccountToPlugin(app, site) {
  if (!app || app.active === false) return false;
  const s = xhs.normalizeSite(site);
  const key = accountSourceKey(s);
  if (String(app.settings.get(key) || 'none') === 'plugin') return true;
  state.logins.clear();
  if (s === 'cn' && typeof app.applySettings === 'function') {
    await app.applySettings({ accountSource: 'plugin' });
  } else {
    const out = app.settings.patch({ [key]: 'plugin' });
    if (typeof app.emit === 'function') app.emit('settings', out);
  }
  if (typeof app.emit === 'function') {
    try {
      app.emit('accounts', await siteAccountsState(app, currentSite(app)));
    } catch (e) { /* ignore */ }
  }
  return true;
}

/** 插件内浏览窗口会话：未选账号时复用对应站点的插件会话，在网页里登录后无需重新登录 */
async function browserSession(app, site) {
  const s = xhs.normalizeSite(site || currentSite(app));
  const sess = await pageSession(app, s);
  if (sess.source === 'none' && app.ctx && app.ctx.partition) return pluginSession(app, s);
  return sess;
}

/** 当前「登录态来源」在指定站点对应的隐藏窗口会话（国内版与 Rednote 严格隔离，绝不混用 Cookie） */
async function pageSession(app, site) {
  const s = xhs.normalizeSite(site || currentSite(app));
  const cfg = xhs.siteConfig(s);
  const source = accountSourceFor(app, s);
  if (source === 'plugin' && app.ctx && app.ctx.partition) return pluginSession(app, s);
  if (source !== 'none' && source !== 'plugin') {
    const matched = await accountMatchesSite(app, source, s);
    if (matched) {
      let cred = null;
      try {
        cred = app.accounts && typeof app.accounts.credentialsFor === 'function'
          ? await app.accounts.credentialsFor(source, cfg.cookieUrl)
          : await app.credentials(cfg.cookieUrl);
      } catch (e) {
        cred = null;
      }
      const cookie = String((cred && cred.cookie) || '');
      if (cookie) {
        const partition = accountPartitionFor(s, source);
        const sig = hash(`${s}|${cookie}|${testWebBase()}`);
        if (state.seeded.get(partition) !== sig) {
          await seedCookies(partition, cookie, s);
          state.seeded.set(partition, sig);
        }
        return { key: `${partition}:${sig}`, partition, ua: (cred && cred.ua) || UA.desktop, source, site: s };
      }
    }
  }
  return {
    key: s === 'rednote' ? 'guest:rednote' : 'guest',
    partition: guestPartitionFor(s),
    ua: UA.desktop,
    source: 'none',
    site: s
  };
}

function loader(app) {
  if (!state.loader) {
    const test = !!testWebBase();
    state.loader = new PageLoader({
      electron,
      session: () => pageSession(app),
      rewrite,
      unrewrite,
      minGap: test ? 0 : 1500,
      jitter: test ? 0 : 800,
      settle: test ? 1500 : 5000,
      scrollWait: test ? 400 : 1800,
      log: (msg) => app.log(msg)
    });
  }
  return state.loader;
}

/**
 * 打开小红书首页看网页自己认不认这个登录态；认出来的 10 分钟内不重复检查，正在查的直接等同一个结果。
 * 没认出来的只记 15 秒：用户可能正在登录窗口里登录，登好后点「保存登录」要重新查。
 */
function checkLogin(app, sess, cacheKey) {
  const key = cacheKey || sess.key;
  const hit = state.logins.get(key);
  if (hit && hit.pending) return hit.pending;
  if (hit && Date.now() - hit.at < (hit.result.loggedIn ? LOGIN_CACHE_TTL : LOGIN_MISS_TTL)) return Promise.resolve(hit.result);
  const checkUrl = xhs.siteConfig(sess && sess.site).homeUrl;
  const pending = loader(app).open(checkUrl, { mode: 'login', session: sess }).then((r) => {
    const result = xhs.loginFromState(r);
    state.logins.set(key, { at: Date.now(), result });
    if (state.logins.size > 50) state.logins.delete(state.logins.keys().next().value);
    return result;
  }, (err) => {
    state.logins.delete(key);
    throw err;
  });
  state.logins.set(key, { pending });
  return pending;
}

/**
 * 等 promise 最多 ms 毫秒，超时就用 fallback。
 * whoami 要真的打开一次小红书网页才能确认登录态，网络卡的时候可能一直等不到；
 * 页面顶部的徽标不能一直停在「登录状态读取中…」，所以到点先给个结果，后台查完的结果会进缓存，下次直接用。
 */
function withDeadline(promise, ms, fallback) {
  let timer = null;
  const wait = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([Promise.resolve(promise), wait]).then((value) => {
    clearTimeout(timer);
    return value;
  }, (err) => {
    clearTimeout(timer);
    throw err;
  });
}

const WHOAMI_MAX_WAIT = 40 * 1000;

async function whoami(app, siteOverride) {
  const site = xhs.normalizeSite(siteOverride || currentSite(app));
  const source = accountSourceFor(app, site);
  try {
    if (source === 'none') return { site, source, loggedIn: false, name: '' };
    if (source === 'plugin') {
      const st = await withDeadline(sitePluginLoginState(app, site), WHOAMI_MAX_WAIT, { loggedIn: false, name: '', error: '读取登录状态超时' });
      return { site, source, loggedIn: !!st.loggedIn, name: st.name || '', error: st.error || '' };
    }
    const st = await app.accountState();
    const accounts = await filterAccountsForSite(app, st.accounts, site);
    const acc = accounts.find((a) => a.id === source);
    if (!acc) return { site, source: 'none', loggedIn: false, name: '' };
    const label = String(acc.name || acc.nickname || acc.username || '保持器账号');
    const sess = await pageSession(app, site);
    if (sess.source === 'none') return { site, source, loggedIn: false, name: label, error: '读不到这个账号的登录信息' };
    const r = await withDeadline(checkLogin(app, sess), WHOAMI_MAX_WAIT, null);
    if (!r) return { site, source, loggedIn: false, name: label, error: '读取登录状态超时' };
    return { site, source, loggedIn: r.loggedIn, name: r.loggedIn ? (r.name || label) : label, account: label };
  } catch (err) {
    return { site, source, loggedIn: false, name: '', error: (err && err.message) || String(err) };
  }
}

// ---------------- 笔记 ----------------

function remember(detail) {
  detail.fetchedAt = Date.now();
  state.notes.delete(detail.id);
  state.notes.set(detail.id, detail);
  while (state.notes.size > NOTE_CACHE_MAX) state.notes.delete(state.notes.keys().next().value);
  return detail;
}

function cachedNote(id) {
  const d = state.notes.get(id);
  return d && Date.now() - d.fetchedAt < NOTE_CACHE_TTL ? d : null;
}

function downloadedMap(app) {
  const map = new Map();
  for (const h of app.history.list({ limit: 100000 })) {
    if (!h.key || !String(h.key).startsWith('xhs:') || map.has(h.key)) continue;
    if (h.path && fs.existsSync(h.path)) map.set(h.key, h);
  }
  return map;
}

/** 这篇笔记上次下载时存了几个实况视频（数文件夹里实际的文件） */
function liveInDir(record) {
  return record && record.path ? liveCount(record.path) : 0;
}

/** 给页面看的笔记信息（不带视频流等大字段） */
function noteView(detail, done) {
  const rec = done ? done.get(historyKey(detail.id)) : null;
  return {
    id: detail.id,
    site: detail.site || 'cn',
    token: detail.token,
    url: detail.url,
    title: detail.title,
    desc: detail.desc.length > 300 ? `${detail.desc.slice(0, 300)}…` : detail.desc,
    type: detail.type,
    typeLabel: detail.typeLabel,
    author: { id: detail.author.id, name: detail.author.name, avatar: detail.author.avatar, url: detail.author.url },
    cover: detail.cover,
    thumb: detail.thumb,
    publishTime: detail.publishTime,
    time: detail.time,
    ipLocation: detail.ipLocation,
    stats: detail.stats,
    tags: detail.tags.slice(0, 10),
    images: detail.images.length,
    lives: detail.lives,
    liveMarks: detail.liveMarks,
    duration: detail.duration,
    downloaded: !!rec,
    savedLives: rec ? liveInDir(rec) : 0
  };
}

/**
 * 桌面网页的笔记数据里没有实况视频流，用同一个会话按手机分享链接再取一次 H5 页面，
 * 只发一个页面请求、不打开窗口。取不到就返回空数组，不影响正常下载。
 */
async function h5Lives(app, id, token, site) {
  const s = xhs.normalizeSite(site);
  const url = xhs.h5NoteUrl(id, token, s);
  if (!url) return [];
  try {
    const cfg = xhs.siteConfig(s);
    const sess = await pageSession(app, s);
    const ses = electron.session.fromPartition(sess.partition);
    const res = await ses.fetch(rewrite(url), {
      method: 'GET',
      headers: { 'User-Agent': H5_UA, Referer: cfg.referer, Accept: 'text/html,application/xhtml+xml' },
      redirect: 'follow'
    });
    // 取不到要说清楚原因，别让人以为实况照片「本来就没有」
    if (!res || !res.ok) {
      console.log(`实况照片：${id} 的 H5 分享页没取到（HTTP ${res ? res.status : '无响应'}），这次补不上实况视频流`);
      return [];
    }
    const note = xhs.h5Note(await res.text());
    if (!note) {
      console.log(`实况照片：${id} 的 H5 分享页里没有笔记数据（可能被限制或页面改了），这次补不上实况视频流`);
      return [];
    }
    const lives = xhs.h5Lives(note);
    if (!lives.length) console.log(`实况照片：${id} 的 H5 分享页里也没有实况视频流`);
    return lives;
  } catch (err) {
    console.log(`实况照片：H5 分享页没取到（${(err && err.message) || String(err)}）`);
    return [];
  }
}

/** 图片笔记里还没拿到实况流的，用 H5 分享页补一次 */
async function fillLives(app, detail, t) {
  if (!detail.images.length || detail.type === 'video') return detail;
  if (detail.lives >= detail.images.length) return detail;
  const token = detail.token || (t && t.token) || '';
  if (!token) {
    console.log(`实况照片：${detail.id} 没有 xsec_token，取不到实况视频流`);
    return detail;
  }
  const lives = await h5Lives(app, detail.id, token, detail.site || (t && t.site));
  const merged = xhs.mergeLives(detail, lives);
  const marks = Number(detail.liveMarks) || 0;
  if (merged.lives > detail.lives) console.log(`实况照片：${detail.id} 用 H5 分享页补到 ${merged.lives} 个视频流`);
  if (marks && !merged.lives) console.log(`实况照片：${detail.id} 页面标记有 ${marks} 个实况，但这次没取到视频流，只能下到图片`);
  else if (marks && merged.lives < marks) console.log(`实况照片：${detail.id} 页面标记 ${marks} 个实况，这次只取到 ${merged.lives} 个视频流`);
  return merged;
}

function retrySettleMs(ld) {
  const base = Number(ld && ld.settle) || 5000;
  return Math.round(base * 1.6);
}

function isLoginResult(r, hasData) {
  if (!r) return false;
  if (r.error) return r.error.code === 'XHS_LOGIN';
  return !hasData && !r.loggedIn;
}

async function runAttemptSafe(runAttempt, opts) {
  try {
    return { ok: true, value: await runAttempt(opts), err: null };
  } catch (err) {
    if (err && err.code === 'XHS_LOGIN') return { ok: false, value: null, err };
    throw err;
  }
}

/**
 * 读取笔记或博主主页遇到 XHS_LOGIN 时：
 * - 已选账号（保持器或插件）：清掉 Cookie 同步缓存和登录缓存，重新同步并延长等待时间重试一次；
 * - 未选账号或保持器账号失效时，如果插件会话里有可用 web_session，则回退用插件会话再试一次并同步账号来源。
 */
async function withLoginRetry(app, runAttempt, isHit, signal, site) {
  const s = xhs.normalizeSite(site || currentSite(app));
  const ld = loader(app);
  const source = accountSourceFor(app, s);
  const needsRetry = (attempt) => !attempt.ok || isHit(attempt.value);
  const initialOpts = s !== currentSite(app) ? { session: await pageSession(app, s) } : {};

  let attempt = await runAttemptSafe(runAttempt, initialOpts);
  if (!needsRetry(attempt) || (signal && signal.aborted)) {
    if (!attempt.ok) throw attempt.err;
    return attempt.value;
  }

  const retryOpts = { resetWindow: true, settle: retrySettleMs(ld) };
  if (source !== 'none') {
    const partition = source === 'plugin'
      ? pluginPartitionFor(app, s)
      : accountPartitionFor(s, source);
    invalidateAuthState(partition);
    if (source === 'plugin') await flushPartitionCookies(partition);
    const freshSess = await pageSession(app, s);
    if (signal && signal.aborted) {
      if (!attempt.ok) throw attempt.err;
      return attempt.value;
    }
    if (freshSess.source !== 'none') {
      attempt = await runAttemptSafe(runAttempt, Object.assign({}, retryOpts, { session: freshSess }));
      if (!needsRetry(attempt) || (signal && signal.aborted)) {
        if (!attempt.ok) throw attempt.err;
        return attempt.value;
      }
    }
  }

  if (source !== 'plugin' && pluginPartitionFor(app, s) && await pluginHasWebSession(app, s)) {
    if (signal && signal.aborted) {
      if (!attempt.ok) throw attempt.err;
      return attempt.value;
    }
    await flushPartitionCookies(pluginPartitionFor(app, s));
    const fallback = await runAttemptSafe(runAttempt, Object.assign({}, retryOpts, { session: pluginSession(app, s) }));
    if (!needsRetry(fallback)) {
      await syncAccountToPlugin(app, s);
      return fallback.value;
    }
  }

  if (!attempt.ok) throw attempt.err;
  return attempt.value;
}

const SHORT_REDIRECT_HOPS = 3;
const SHORT_REDIRECT_TIMEOUT = 6000;

/**
 * 解析 xhslink 分享短链（如 xhslink.com/o/...）：只读取官方 3xx Location 跳转头，
 * 不带用户 Cookie、不做任何登录或验证绕过，用来在打开网页前拿到真实站点（cn / rednote）、
 * 笔记或博主 ID 与 xsec_token，避免跨站点会话误判和丢失 noteId 校验。
 */
async function resolveShortLink(rawUrl, opts) {
  const o = opts || {};
  const fetchFn = o.fetchFn || (typeof fetch === 'function' ? fetch : null);
  if (!fetchFn) return null;
  let current = String(rawUrl || '').trim();
  const initial = xhs.classifyUrl(current);
  if (!initial || initial.type !== 'short') return null;

  for (let i = 0; i < SHORT_REDIRECT_HOPS; i++) {
    if (o.signal && o.signal.aborted) return null;
    const reqUrl = rewrite(current);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), o.timeout || SHORT_REDIRECT_TIMEOUT);
    if (timer.unref) timer.unref();
    const onParentAbort = () => ac.abort();
    if (o.signal && typeof o.signal.addEventListener === 'function') {
      o.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    try {
      const res = await fetchFn(reqUrl, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        headers: {
          'User-Agent': UA.desktop,
          Accept: 'text/html,application/xhtml+xml'
        },
        signal: ac.signal
      });
      if (res && res.body && typeof res.body.cancel === 'function') {
        res.body.cancel().catch(() => {});
      }
      if (!res || res.status < 300 || res.status >= 400) return null;
      const loc = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('location')
        : (res.headers && res.headers.location);
      if (!loc) return null;
      const next = unrewrite(new URL(String(loc), reqUrl).href);
      const u = new URL(next);
      if (!/^https?:$/i.test(u.protocol) || !HOST_RE.test(u.hostname)) return null;
      const cls = xhs.classifyUrl(next);
      if (cls && (cls.type === 'note' || cls.type === 'profile')) return cls;
      if (cls && cls.type === 'short' && cls.url !== current) {
        current = cls.url;
        continue;
      }
      return null;
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
      if (o.signal && typeof o.signal.removeEventListener === 'function') {
        o.signal.removeEventListener('abort', onParentAbort);
      }
    }
  }
  return null;
}

async function fetchNote(app, t, signal) {
  let target = t;
  if (target && target.type === 'short' && target.url) {
    const resolved = await resolveShortLink(target.url, { signal });
    if (resolved) {
      if (resolved.type === 'profile') {
        throw codeError('XHS_PROFILE', '这是博主主页链接，请到「博主」页读取笔记');
      }
      target = Object.assign({}, resolved, { input: target.input || target.url });
    }
  }
  const site = resolveSite(app, target.site || target.url);
  const targetUrl = target.url || xhs.noteUrl(target.id, target.token, target.source, site);
  const label = xhs.siteConfig(site).name;
  const r = await withLoginRetry(
    app,
    (extra) => loader(app).open(targetUrl, Object.assign({ mode: 'note', id: target.id, signal }, extra)),
    (res) => isLoginResult(res, !!(res && res.note)),
    signal,
    site
  );
  if (r.error) {
    if ((r.error.code === 'XHS_LOGIN' || r.error.code === 'XHS_VERIFY') && app && typeof app.log === 'function') {
      const safeHref = String(r.href || '').split(/[?#]/)[0];
      app.log(`[xiaohongshu] ${r.error.code} id=${target.id || ''} site=${site} source=${accountSourceFor(app, site)} loggedIn=${!!r.loggedIn} errorCode=${r.error.errorCode || ''} href=${safeHref}`);
    }
    throw codeError(r.error.code, r.error.message);
  }
  if (!r.note) {
    if (!r.loggedIn) throw codeError('XHS_LOGIN', `没有读到笔记内容：${label}网页要登录后才能查看笔记`);
    throw codeError('XHS_UNAVAILABLE', '页面里没有找到笔记内容，链接可能已失效，请重新复制分享链接');
  }
  const final = xhs.classifyUrl(r.href) || {};
  const detail = xhs.normalizeNote(r.note, {
    site: final.site || site,
    id: target.id || final.id,
    token: target.token || final.token,
    source: target.source || final.source
  });
  if (!detail) throw codeError('XHS_UNAVAILABLE', '笔记数据不完整，请稍后重试');
  return remember(await fillLives(app, detail, target));
}

function failureText(t, err) {
  const msg = (err && err.message) || String(err);
  if (err && err.code === 'XHS_UNAVAILABLE' && t.type === 'note' && !t.token) {
    return `${msg}（这个链接里没有 xsec_token，请在小红书 App 或网页用「分享 → 复制链接」重新复制）`;
  }
  return msg;
}

async function parse(app, payload) {
  const text = String((payload && payload.text) || '');
  const rawTargets = xhs.extractLinks(text);
  if (!rawTargets.length) {
    throw util.userError('没有识别到小红书或 Rednote 链接，请粘贴笔记链接或 xhslink 分享短链（可以直接粘贴分享文案）');
  }
  const fallbackSite = resolveSite(app, payload && payload.site);
  if (state.parseAbort) state.parseAbort.abort();
  const ac = new AbortController();
  state.parseAbort = ac;
  const notes = [];
  const errors = [];
  const done = downloadedMap(app);
  try {
    const resolvedTargets = [];
    const seenKeys = new Set();
    for (const raw of rawTargets) {
      let t = raw;
      if (t.type === 'short') {
        const resolved = await resolveShortLink(t.url, { signal: ac.signal });
        if (ac.signal.aborted) {
          errors.push({ input: '', message: '已停止解析' });
          return { notes, errors };
        }
        if (resolved) t = Object.assign({}, resolved, { input: t.input });
      }
      if (!t.site) t.site = fallbackSite;
      if (t.key && seenKeys.has(t.key)) continue;
      if (t.key) seenKeys.add(t.key);
      resolvedTargets.push(t);
    }
    for (const t of resolvedTargets.filter((x) => x.type === 'profile')) {
      errors.push({ input: t.input, code: 'XHS_PROFILE', message: '这是博主主页链接，请到「博主」页读取笔记', url: t.url });
    }
    const list = resolvedTargets.filter((x) => x.type !== 'profile');
    if (list.length > MAX_LINKS) {
      errors.push({ input: '', message: `一次最多解析 ${MAX_LINKS} 个链接，多出的 ${list.length - MAX_LINKS} 个已忽略` });
    }
    const todo = list.slice(0, MAX_LINKS);
    for (let i = 0; i < todo.length; i++) {
      const t = todo[i];
      app.emit('parse-progress', { index: i + 1, total: todo.length });
      try {
        const detail = await fetchNote(app, t, ac.signal);
        if (!notes.some((n) => n.id === detail.id)) notes.push(noteView(detail, done));
      } catch (err) {
        if (err && err.code === 'ABORTED') {
          errors.push({ input: '', message: `已停止解析，剩下的 ${todo.length - i} 个链接没有解析` });
          break;
        }
        errors.push({ input: t.input, message: failureText(t, err), code: (err && err.code) || '', url: t.url });
        if (err && (err.code === 'XHS_LOGIN' || err.code === 'XHS_VERIFY')) {
          const rest = todo.length - i - 1;
          if (rest) errors.push({ input: '', message: `小红书需要${err.code === 'XHS_LOGIN' ? '登录' : '验证'}，剩下的 ${rest} 个链接没有继续解析` });
          break;
        }
      }
    }
  } finally {
    if (state.parseAbort === ac) state.parseAbort = null;
  }
  return { notes, errors };
}

// ---------------- 下载 ----------------

function downloadItem(x, fallbackSite) {
  if (!x || !xhs.validId(x.id)) return null;
  const token = String(x.token || '').slice(0, 400);
  const source = /^[a-z_]{2,20}$/.test(String(x.source || '')) ? String(x.source) : 'pc_user';
  const site = x.site === 'rednote' || x.site === 'cn' ? x.site : (xhs.siteOfUrl(x.url) || xhs.normalizeSite(fallbackSite));
  return {
    id: String(x.id),
    site,
    token,
    source,
    title: String(x.title || '').slice(0, 200) || String(x.id),
    cover: /^https?:\/\//.test(String(x.cover || '')) ? String(x.cover) : '',
    type: x.type === 'video' ? 'video' : 'normal',
    author: String((x.author && typeof x.author === 'object' ? x.author.name : x.author) || '').slice(0, 80)
  };
}

function startDownloads(app, payload) {
  const p = payload || {};
  const fallbackSite = currentSite(app);
  const items = (Array.isArray(p.notes) ? p.notes.slice(0, MAX_DOWNLOAD) : []).map((x) => downloadItem(x, fallbackSite)).filter(Boolean);
  if (!items.length) throw util.userError('没有可以下载的笔记');
  const options = prefs(app);
  const all = downloadedMap(app);
  // 补下模式：已经在的文件夹里只补缺的（主要是实况视频），已经下过的不再拦
  const topUp = !!p.topUp;
  const done = !topUp && options.skipDownloaded && !p.force ? all : new Map();
  const skipped = [];
  const batch = { consecutiveLogin: 0, halted: null, notifiedAccounts: false };
  let started = 0;
  for (const it of items) {
    const prev = all.get(historyKey(it.id));
    if (done.has(historyKey(it.id))) {
      skipped.push({ title: it.title, path: prev.path, note: it, lives: liveInDir(prev) });
      continue;
    }
    const known = state.notes.get(it.id);
    const site = (known && known.site) || it.site;
    const url = known ? known.url : xhs.noteUrl(it.id, it.token, it.source, site);
    const dir = topUp && prev ? prev.path : '';
    app.jobs.start({
      title: (known && known.title) || it.title,
      kind: ((known && known.type) || it.type) === 'video' ? 'video' : 'image',
      source: url,
      cover: (known && (known.thumb || known.cover)) || it.cover,
      meta: { key: historyKey(it.id), url, site, author: (known && known.author.name) || it.author },
      retry: { name: 'download', payload: topUp ? { notes: [it], force: true, topUp: true } : { notes: [it], force: true } }
    }, (job) => limit(app, async () => {
      if (batch.halted) throw codeError(batch.halted.code, batch.halted.message);
      let detail = cachedNote(it.id);
      if (!detail || (it.site && detail.site && detail.site !== it.site)) {
        job.update({ text: '读取笔记内容' });
        try {
          detail = await fetchNote(app, { type: 'note', site: it.site, id: it.id, token: it.token, source: it.source, url: xhs.noteUrl(it.id, it.token, it.source, it.site) }, job.signal);
          batch.consecutiveLogin = 0;
        } catch (err) {
          if (err && err.code === 'XHS_VERIFY') {
            if (!batch.halted) {
              batch.halted = {
                code: 'XHS_VERIFY',
                message: `${err.message}（已自动暂停本批其余任务，请处理验证并调低并发后重试）`
              };
            }
          } else if (err && err.code === 'XHS_LOGIN') {
            batch.consecutiveLogin += 1;
            if (batch.consecutiveLogin >= 2 && !batch.halted) {
              batch.halted = {
                code: 'XHS_LOGIN',
                message: `${err.message}（已自动暂停本批其余任务，避免反复触发风控；请重新登录后再试）`
              };
              state.logins.clear();
              if (!batch.notifiedAccounts && typeof app.emit === 'function') {
                batch.notifiedAccounts = true;
                siteAccountsState(app, it.site).then((st) => app.emit('accounts', st)).catch(() => {});
              }
            }
          }
          throw err;
        }
      }
      return state.downloader.runNote(job, detail, prefs(app), dir ? { dir } : undefined);
    }));
    started += 1;
  }
  return { started, skipped, topUp };
}

// ---------------- 博主 ----------------

function bloggers(app) {
  const list = app.settings.get('bloggers');
  return Array.isArray(list) ? list.filter((b) => b && xhs.validId(b.userId)) : [];
}

function saveBloggers(app, list) {
  app.settings.patch({ bloggers: list.slice(0, MAX_BLOGGERS) });
  const out = bloggers(app);
  app.emit('bloggers', out);
  return out;
}

function bloggerFrom(user, token, prev, site) {
  const p = prev || {};
  return {
    userId: String(user.id),
    site: xhs.normalizeSite(site || (user && user.site) || p.site || 'cn'),
    token: String(token || p.token || '').slice(0, 400),
    name: String(user.name || p.name || user.id).slice(0, 80),
    avatar: /^https?:\/\//.test(String(user.avatar || '')) ? String(user.avatar) : (p.avatar || ''),
    redId: String(user.redId || p.redId || '').slice(0, 40),
    fans: String(user.fans || p.fans || '').slice(0, 20),
    desc: String(user.desc || p.desc || '').slice(0, 200),
    addedAt: p.addedAt || Date.now(),
    updatedAt: Date.now()
  };
}

/** 读到博主主页时顺便更新收藏列表里的头像、昵称、粉丝数 */
function touchBlogger(app, user, token) {
  const list = bloggers(app);
  const i = list.findIndex((b) => b.userId === user.id);
  if (i < 0) return;
  list[i] = bloggerFrom(user, token, list[i], user.site);
  saveBloggers(app, list);
}

function profileTarget(input, app) {
  const text = String(input || '').trim();
  if (!text) throw util.userError('请输入博主主页链接');
  const fallbackSite = currentSite(app);
  if (/^[0-9a-f]{24}$/i.test(text)) return { userId: text, site: fallbackSite, url: xhs.profileUrl(text, '', fallbackSite), token: '' };
  const t = xhs.extractLinks(text)[0];
  if (!t) throw util.userError('没有识别到小红书或 Rednote 博主主页链接，请在博主主页用「分享 → 复制链接」');
  if (t.type === 'note') throw util.userError('这是笔记链接，请到「链接下载」页下载');
  if (t.type === 'short') return { userId: '', site: fallbackSite, url: t.url, token: '' };
  return { userId: t.userId, site: t.site || fallbackSite, url: t.url, token: t.token };
}

async function profile(app, payload) {
  const p = payload || {};
  const max = prefs(app).maxProfileNotes;
  let t;
  if (p.userId && xhs.validId(p.userId)) {
    const saved = bloggers(app).find((b) => b.userId === p.userId);
    const site = resolveSite(app, p.site || (saved && saved.site));
    const token = String(p.token || (saved && saved.token) || '');
    t = { userId: String(p.userId), site, url: xhs.profileUrl(p.userId, token, site), token };
  } else {
    t = profileTarget(p.input, app);
  }
  const site = xhs.normalizeSite(t.site || currentSite(app));
  const label = xhs.siteConfig(site).name;
  const profileKey = t.userId ? (site === 'rednote' ? `profile:rednote:${t.userId}` : `profile:${t.userId}`) : '';
  const more = !!p.more;
  const have = clamp(p.have, 0, 100000, 0);
  if (more && have >= max) throw util.userError(`已经读取了 ${have} 篇，达到设置里的上限（${max} 篇）`);
  const target = more ? Math.min(max, have + (p.all ? max : PROFILE_STEP)) : 0;
  if (state.profileAbort) state.profileAbort.abort();
  const ac = new AbortController();
  state.profileAbort = ac;
  try {
    if (!t.userId && t.url) {
      const cls = xhs.classifyUrl(t.url);
      if (cls && cls.type === 'short') {
        const resolved = await resolveShortLink(t.url, { signal: ac.signal });
        if (resolved) {
          if (resolved.type === 'note') throw util.userError('这是笔记链接，请到「链接下载」页下载');
          if (resolved.type === 'profile') {
            t = { userId: resolved.userId, site: resolved.site || site, url: resolved.url, token: resolved.token };
          }
        }
      }
    }
    const targetSite = xhs.normalizeSite(t.site || site);
    const targetLabel = xhs.siteConfig(targetSite).name;
    const targetProfileKey = t.userId ? (targetSite === 'rednote' ? `profile:rednote:${t.userId}` : `profile:${t.userId}`) : profileKey;
    const { r, data } = await withLoginRetry(
      app,
      (extra) => loader(app).profile(t.url, Object.assign({
        key: targetProfileKey,
        target,
        resume: more,
        signal: ac.signal,
        onProgress: (x) => app.emit('profile-progress', Object.assign({ userId: t.userId }, x))
      }, extra)),
      (res) => isLoginResult(res && res.r, !!(res && res.r && res.r.userPageData)),
      ac.signal,
      targetSite
    );
    if (r.error) throw codeError(r.error.code, r.error.message);
    if (!r.userPageData) {
      if (!r.loggedIn) throw codeError('XHS_LOGIN', `没有读到博主主页：${targetLabel}网页要登录后才能查看`);
      throw codeError('XHS_UNAVAILABLE', '没有读到博主主页，链接可能有误或博主已注销');
    }
    const final = xhs.classifyUrl(r.href) || {};
    const finalSite = final.site || targetSite;
    const prof = xhs.normalizeProfile(data, { userId: t.userId || final.userId, site: finalSite });
    if (!xhs.validId(prof.user.id)) throw codeError('XHS_UNAVAILABLE', '没有读到博主信息');
    const done = downloadedMap(app);
    const notes = prof.notes.slice(0, max).map((n) => {
      const rec = done.get(historyKey(n.id));
      return Object.assign(n, { downloaded: !!rec, savedLives: rec ? liveInDir(rec) : 0 });
    });
    const hasMore = (more ? !data.exhausted : prof.hasMore) && notes.length < max;
    const token = t.token || (final.type === 'profile' ? final.token : '');
    touchBlogger(app, prof.user, token);
    return { user: prof.user, site: finalSite, token, notes, hasMore, max, loggedIn: !!r.loggedIn, stopped: !!data.stopped };
  } finally {
    if (state.profileAbort === ac) state.profileAbort = null;
  }
}

async function addBlogger(app, payload) {
  const p = payload || {};
  let user = p.user && xhs.validId(p.user.id) ? p.user : null;
  let token = String(p.token || '');
  let loaded = null;
  if (!user) {
    loaded = await profile(app, { input: p.input });
    user = loaded.user;
    token = loaded.token;
  }
  const list = bloggers(app);
  const i = list.findIndex((b) => b.userId === user.id);
  if (i >= 0) {
    list[i] = bloggerFrom(user, token, list[i]);
  } else {
    if (list.length >= MAX_BLOGGERS) throw util.userError(`最多收藏 ${MAX_BLOGGERS} 个博主`);
    list.unshift(bloggerFrom(user, token, null));
  }
  return { bloggers: saveBloggers(app, list), profile: loaded, existed: i >= 0 };
}

// ---------------- 插件内浏览窗口（顶部浮地址栏） ----------------
//
// 宿主没给插件开放 <webview>，也没有 BrowserView，所以「用登录账号打开小红书网页」是插件
// 自己的一个 BrowserWindow：和后台读笔记的隐藏窗口用同一个会话（pageSession），登录态通用。
// 地址栏浮在网页顶部，整段注进网页里跑：点击只记一条命令，主进程每 400ms 轮询取走，
// 和登录窗口的「保存登录」浮条是同一套做法（插件进程收不到网页的点击和按键）。

const BROWSER_BAR_ID = 'zc-xhs-web-bar';
const BROWSER_POLL_MS = 400;
const BROWSER_NAV_MS = 30 * 1000;

const BROWSER_BAR_CSS = [
  '.wrap{pointer-events:none;}',
  '.bar{pointer-events:auto;display:flex;align-items:center;gap:6px;padding:6px 10px;',
  'background:rgba(255,255,255,.98);border-bottom:1px solid #dbe1ea;box-shadow:0 2px 12px rgba(15,23,42,.10);',
  'font:13px/1.4 "Microsoft YaHei","PingFang SC",system-ui,sans-serif;color:#334155;}',
  '.nav,.act{all:initial;flex:none;cursor:pointer;border-radius:8px;padding:7px 11px;',
  'font:600 14px/1 "Microsoft YaHei","PingFang SC",system-ui,sans-serif;color:#475569;background:#f1f5f9;}',
  '.nav{min-width:34px;text-align:center;}',
  '.nav:hover,.act:hover{filter:brightness(.96);}',
  '.nav:disabled{opacity:.35;cursor:default;filter:none;}',
  '.act.go{background:#4f46e5;color:#fff;box-shadow:0 2px 8px rgba(79,70,229,.3);}',
  '.act.parse{background:#fff;color:#e11d48;border:1px solid #fecdd3;}',
  '.act.fold{all:initial;color:#64748b;background:transparent;padding:7px 6px;}',
  '.url{all:initial;flex:1;min-width:120px;padding:7px 10px;border:1px solid #cbd5e1;border-radius:8px;',
  'font:13px/1.4 "Microsoft YaHei","PingFang SC",system-ui,sans-serif;color:#0f172a;background:#fff;}',
  '.url:focus{outline:none;border-color:#6366f1;}',
  '.pill{pointer-events:auto;display:none;margin:6px;padding:7px 12px;border-radius:22px;background:rgba(255,255,255,.97);',
  'border:1px solid #c7d2fe;box-shadow:0 6px 20px rgba(15,23,42,.2);',
  'font:600 13px/1 "Microsoft YaHei","PingFang SC",system-ui,sans-serif;color:#4f46e5;}',
  '.wrap.collapsed .bar{display:none;}',
  '.wrap.collapsed .pill{display:inline-block;}',
  '.tip{pointer-events:none;position:absolute;left:12px;top:52px;max-width:70vw;padding:6px 10px;border-radius:8px;',
  'background:rgba(15,23,42,.86);color:#fff;font:12px/1.5 "Microsoft YaHei","PingFang SC",system-ui,sans-serif;}',
  '.tip[data-tone="ok"]{background:rgba(21,128,61,.92);}',
  '.tip[data-tone="warn"]{background:rgba(180,83,9,.94);}'
].join('');

/**
 * 地址栏脚本：把当前状态（网址、能否前进后退、提示）传进去，返回页面上点过的命令。
 * 样式写在 Shadow DOM 里，不受网页样式和 CSP 影响；Ctrl+L 聚焦地址栏。
 */
function browserBarJs(st) {
  return `((st) => {
  const ID = ${JSON.stringify(BROWSER_BAR_ID)};
  const root = document.body || document.documentElement;
  if (!root) return { fresh: false, cmd: null };
  let host = document.getElementById(ID);
  const fresh = !host;
  if (!host) {
    host = document.createElement('div');
    host.id = ID;
    host.style.cssText = 'all:initial;position:fixed;top:0;left:0;right:0;z-index:2147483647;pointer-events:none;';
    const shadow = host.attachShadow({ mode: 'open' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(${JSON.stringify(BROWSER_BAR_CSS)});
    shadow.adoptedStyleSheets = [sheet];

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    const bar = document.createElement('div');
    bar.className = 'bar';
    const mk = (cls, text, title) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cls;
      b.textContent = text;
      if (title) b.title = title;
      return b;
    };
    const back = mk('nav back', '‹', '后退');
    const fwd = mk('nav fwd', '›', '前进');
    const reload = mk('nav reload', '⟳', '刷新');
    const url = document.createElement('input');
    url.className = 'url';
    url.type = 'text';
    url.placeholder = '输入网址、小红书或 Rednote 链接，回车打开';
    url.spellcheck = false;
    const go = mk('act go', '打开', '打开地址栏里的网址');
    const doParse = mk('act parse', '解析当前', '把这篇笔记送回插件窗口的解析预览');
    const fold = mk('act fold', '▴', '收起地址栏，方便看网页顶部');
    const pill = mk('pill', '🌐 地址栏', '展开地址栏');
    const tip = document.createElement('div');
    tip.className = 'tip';
    tip.hidden = true;

    const send = (cmd) => { window.__zcXhsBarCmd = cmd; };
    back.addEventListener('click', () => send({ type: 'back' }));
    fwd.addEventListener('click', () => send({ type: 'forward' }));
    reload.addEventListener('click', () => send({ type: 'reload' }));
    const submit = () => {
      const value = url.value.trim();
      url.blur();
      if (value) send({ type: 'go', url: value });
    };
    go.addEventListener('click', submit);
    url.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
    });
    doParse.addEventListener('click', () => send({ type: 'parse' }));
    fold.addEventListener('click', () => send({ type: 'collapse', collapsed: true }));
    pill.addEventListener('click', () => send({ type: 'collapse', collapsed: false }));

    bar.append(back, fwd, reload, url, go, doParse, fold);
    wrap.append(bar, pill, tip);
    shadow.append(wrap);
    root.appendChild(host);

    if (!window.__zcXhsBarKeys) {
      window.__zcXhsBarKeys = true;
      window.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === 'l') {
          e.preventDefault();
          const el = document.getElementById(ID);
          const sh = el && el.shadowRoot;
          if (!sh) return;
          const box = sh.querySelector('.wrap');
          if (box) box.classList.remove('collapsed');
          const input = sh.querySelector('.url');
          if (input) { input.focus(); input.select(); }
        }
      }, true);
    }
  }
  const shadow = host.shadowRoot;
  const wrap = shadow && shadow.querySelector('.wrap');
  if (!wrap) {
    try { host.remove(); } catch (e) { /* ignore */ }
    return { fresh: true, cmd: null };
  }
  const back = shadow.querySelector('.back');
  const fwd = shadow.querySelector('.fwd');
  const input = shadow.querySelector('.url');
  const tipEl = shadow.querySelector('.tip');
  const state = st || {};
  wrap.classList.toggle('collapsed', !!state.collapsed);
  back.disabled = !state.canBack;
  fwd.disabled = !state.canForward;
  // 用户正在地址栏里打字时不要用当前网址覆盖
  if (shadow.activeElement !== input && state.url && input.value !== state.url) input.value = state.url;
  const text = state.tip || '';
  if (tipEl.textContent !== text) tipEl.textContent = text;
  tipEl.hidden = !text;
  if (text) tipEl.dataset.tone = state.tipTone || 'info';
  const cmd = window.__zcXhsBarCmd || null;
  window.__zcXhsBarCmd = null;
  return { fresh, cmd };
})(${JSON.stringify(st)})`;
}

/**
 * 地址栏里输入的地址：完整网址照用，站内路径 / 笔记 ID / 博主主页补全域名，
 * 只输一串文字就按小红书搜索打开。
 */
function browserTarget(raw, site) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/\s+/g, '');
  if (/^https?:\/\//i.test(s)) return s;
  if (/^(www\.)?(xiaohongshu|rednote|xhslink)\.(com|cn|com\.cn)/i.test(s)) return `https://${s}`;
  const cfg = xhs.siteConfig(site);
  if (s.charAt(0) === '/') return `${cfg.web}${s}`;
  if (/^(explore|user\/profile|search_result|discovery|notes)/i.test(s)) {
    const prefix = cfg.id === 'rednote' ? '/zh/' : '/';
    return `${cfg.web}${prefix}${s}`;
  }
  if (/^[0-9a-f]{16,}$/i.test(s)) return `${cfg.web}${cfg.notePath(s)}`;
  if (/^[^\s/]+\.[^\s/]+/.test(s)) return `https://${s}`;
  return cfg.searchUrl(s);
}

/** 校验地址栏里的地址，不是 http/https 就当没输 */
function safeBrowserTarget(raw, site) {
  const target = browserTarget(raw, site);
  if (!target) return '';
  try {
    const u = new URL(target);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : '';
  } catch (e) {
    return '';
  }
}

function browserNavState() {
  const b = state.browser;
  return { canBack: b.index > 0, canForward: b.index >= 0 && b.index < b.history.length - 1 };
}

function browserState() {
  const b = state.browser;
  const nav = browserNavState();
  const tip = b.tip && Date.now() - b.tip.at < b.tip.ttl ? b.tip : null;
  return {
    url: b.url,
    canBack: nav.canBack,
    canForward: nav.canForward,
    collapsed: !!b.collapsed,
    tip: tip ? tip.text : '',
    tipTone: tip ? tip.tone : 'info'
  };
}

/** 插件进程里的 webContents.getURL() 拿不到真实地址（事件参数里带的是事件对象），
 *  浏览窗口的地址由 did-navigate / did-navigate-in-page 记在 state 里 */
function browserPushHistory(url) {
  const b = state.browser;
  if (b.index >= 0 && b.history[b.index] === url) return;
  b.history = b.history.slice(0, b.index + 1);
  b.history.push(url);
  b.index = b.history.length - 1;
  if (b.history.length > 100) {
    b.history.shift();
    b.index = Math.max(0, b.index - 1);
  }
}

function browserResetHistory() {
  const b = state.browser;
  b.history = [];
  b.index = -1;
  b.nav = null;
}

function browserTip(app, win, text, tone, ttl) {
  state.browser.tip = text ? { text: String(text), tone: tone || 'info', at: Date.now(), ttl: ttl || 8000 } : null;
  browserTickSoon(app, win);
}

/**
 * 轻量轮询：只取页面上点过的命令，地址栏状态没变时不用每 400 毫秒重绘一遍。
 * 交回 missing=true 时说明浮条被网页清掉了，下一轮重新注入。
 */
function browserBarPollJs() {
  return `(() => {
  const ID = ${JSON.stringify(BROWSER_BAR_ID)};
  const host = document.getElementById(ID);
  if (!host || !host.shadowRoot) return { missing: true, cmd: null };
  const cmd = window.__zcXhsBarCmd || null;
  window.__zcXhsBarCmd = null;
  return { missing: false, cmd };
})()`;
}

function browserBarSignature(st) {
  return [st.url, st.canBack, st.canForward, st.collapsed, st.tip, st.tipTone].join('\u0000');
}

function browserTick(app, win, force) {
  if (!win || win.isDestroyed()) return Promise.resolve();
  const b = state.browser;
  const st = browserState();
  const sig = browserBarSignature(st);
  // 网址、按钮状态、提示变了才整条重绘；另外每 2 秒重绘一次，网页改坏浮条也能自己修回来
  const full = !!force || b.barSig !== sig || Date.now() - (b.barAt || 0) > 2000;
  return Promise.resolve(win.webContents.executeJavaScript(full ? browserBarJs(st) : browserBarPollJs(), false))
    .then((r) => {
      if (!r || win.isDestroyed()) return null;
      if (r.missing) {
        b.barSig = '';
        return browserTick(app, win, true);
      }
      if (full) {
        b.barSig = sig;
        b.barAt = Date.now();
      }
      if (r.cmd) return browserCommand(app, win, r.cmd);
      return null;
    })
    // 页面正在跳转、脚本没跑完都会报错，下一轮再补上浮条
    .catch(() => {});
}

function browserTickSoon(app, win) {
  clearTimeout(state.browser.tickTimer);
  state.browser.tickTimer = setTimeout(() => browserTick(app, win, true), 120);
}

function browserWindowTitle(win) {
  const b = state.browser;
  const siteName = xhs.siteConfig(b.site).name;
  return `${b.title || siteName} · 小红书下载`;
}

function browserErrorText(err) {
  const raw = String((err && err.message) || err || '');
  const code = (String(raw).match(/ERR_[A-Z_]+/i) || [''])[0].toUpperCase();
  if (code) return `网页没打开（${code}）`;
  const text = raw.replace(/^Error:\s*/i, '').slice(0, 120);
  return `网页没打开${text ? `：${text}` : ''}`;
}

function browserFail(app, win, message) {
  if (!win || win.isDestroyed()) return;
  const b = state.browser;
  const nav = b.nav;
  b.nav = null;
  b.loading = false;
  clearTimeout(b.navTimer);
  // 后退 / 前进失败时把位置退回去，否则地址栏显示的和页面实际位置对不上
  if (nav && nav.fromHistory && b.index !== nav.prevIndex) b.index = nav.prevIndex;
  b.error = String(message || '网页没打开');
  browserTip(app, win, `${b.error}，检查网络或代理后点「⟳」刷新再试`, 'warn', 12000);
}

function browserNavigate(app, win, raw) {
  if (!win || win.isDestroyed()) throw util.userError('浏览窗口已经关掉了，请重新打开');
  const b = state.browser;
  const target = safeBrowserTarget(raw, b.site);
  if (!target) throw util.userError(`请输入完整的网址，例如 ${xhs.siteConfig(b.site).web}/…`);
  b.url = target;
  b.error = '';
  b.loading = true;
  b.tip = null;
  b.nav = { fromHistory: false };
  browserTickSoon(app, win);
  clearTimeout(b.navTimer);
  // 小红书首页会一直有请求，等 did-finish-load 可能永远不回来；到点先把「加载中」收掉
  b.navTimer = setTimeout(() => {
    b.loading = false;
    browserTickSoon(app, win);
  }, BROWSER_NAV_MS);
  Promise.resolve(win.loadURL(rewrite(target))).catch((err) => {
    // 网页自己跳转、或者窗口被关掉时会报 ERR_ABORTED，不算打不开
    const text = String((err && err.message) || err || '');
    if (/ERR_ABORTED/i.test(text)) return;
    browserFail(app, win, browserErrorText(err));
  });
  return target;
}

/** 后退 / 前进：按插件自己记的历史重新打开地址，不依赖宿主转发的 webContents 历史 */
function browserGoHistory(app, win, delta) {
  const b = state.browser;
  const next = b.index + delta;
  if (!win || win.isDestroyed() || next < 0 || next >= b.history.length) {
    browserTickSoon(app, win);
    return;
  }
  const prevIndex = b.index;
  const target = b.history[next];
  b.index = next;
  b.url = target;
  b.error = '';
  b.loading = true;
  b.tip = null;
  b.nav = { fromHistory: true, prevIndex };
  browserTickSoon(app, win);
  clearTimeout(b.navTimer);
  b.navTimer = setTimeout(() => {
    b.loading = false;
    browserTickSoon(app, win);
  }, BROWSER_NAV_MS);
  Promise.resolve(win.loadURL(rewrite(target))).catch((err) => {
    const text = String((err && err.message) || err || '');
    if (/ERR_ABORTED/i.test(text)) return;
    browserFail(app, win, browserErrorText(err));
  });
}

function maybeSyncBrowserPluginLogin(app, win, site) {
  const s = xhs.normalizeSite(site || state.browser.site);
  const key = accountSourceKey(s);
  const partition = pluginPartitionFor(app, s);
  if (!app || app.active === false || !win || win.isDestroyed()) return;
  if (String(app.settings.get(key) || 'none') !== 'none') return;
  if (!partition || state.browser.partition !== partition) return;
  Promise.resolve(win.webContents.executeJavaScript(`(() => {
    try {
      const S = window.__INITIAL_STATE__;
      const u = S && S.user;
      const v = u && (u.loggedIn && typeof u.loggedIn === 'object' && '_value' in u.loggedIn ? u.loggedIn._value : u.loggedIn);
      return !!v;
    } catch (e) { return false; }
  })()`, false))
    .then(async (logged) => {
      if (!logged || !app || app.active === false) return;
      if (String(app.settings.get(key) || 'none') !== 'none') return;
      if (await pluginHasWebSession(app, s)) await syncAccountToPlugin(app, s);
    })
    .catch(() => {});
}

async function onBrowserClosed(app, closedPartition, closedSource, closedSite) {
  const s = xhs.normalizeSite(closedSite);
  const key = accountSourceKey(s);
  const expectedPartition = pluginPartitionFor(app, s);
  try {
    await flushPartitionCookies(closedPartition);
    if (!app || app.active === false) return;
    const curSource = String(app.settings.get(key) || 'none');
    if (curSource === 'none' && expectedPartition && closedPartition === expectedPartition) {
      if (await pluginHasWebSession(app, s)) {
        const st = await withDeadline(sitePluginLoginState(app, s), WHOAMI_MAX_WAIT, null);
        if (st && st.loggedIn && app.active !== false && String(app.settings.get(key) || 'none') === 'none') {
          await syncAccountToPlugin(app, s);
          return;
        }
      }
    }
    if (closedSource && closedSource !== 'none' && typeof app.accountState === 'function' && typeof app.emit === 'function') {
      app.emit('accounts', await siteAccountsState(app, currentSite(app)));
    }
  } catch (e) { /* ignore */ }
}

/** 页面真的到了新地址：更新地址栏，按是不是自己点的后退/前进决定记新记录还是改当前那格 */
function browserVisited(app, win, rawUrl) {
  const url = unrewrite(String(rawUrl || ''));
  if (!/^https?:\/\//i.test(url)) return;
  const b = state.browser;
  const nav = b.nav;
  b.nav = null;
  b.loading = false;
  b.error = '';
  clearTimeout(b.navTimer);
  b.url = url;
  if (nav && nav.fromHistory) {
    if (b.index >= 0 && b.index < b.history.length) b.history[b.index] = url;
    else {
      b.history = [url];
      b.index = 0;
    }
  } else {
    browserPushHistory(url);
  }
  try {
    const site = xhs.siteOfUrl(url);
    if (site === b.site) {
      state.logins.clear();
      flushPartitionCookies(b.partition);
      maybeSyncBrowserPluginLogin(app, win, site);
    }
  } catch (e) { /* ignore */ }
  browserTickSoon(app, win);
}

function browserCurrentUrl() {
  return state.browser.url || '';
}

function browserCommand(app, win, cmd) {
  const type = String((cmd && cmd.type) || '');
  const b = state.browser;
  if (!win || win.isDestroyed()) return Promise.resolve();
  if (type === 'collapse') {
    b.collapsed = !!cmd.collapsed;
    browserTickSoon(app, win);
    return Promise.resolve();
  }
  if (type === 'back' || type === 'forward') {
    browserGoHistory(app, win, type === 'back' ? -1 : 1);
    return Promise.resolve();
  }
  if (type === 'reload') {
    b.loading = true;
    b.tip = null;
    browserTickSoon(app, win);
    try {
      win.webContents.reload();
    } catch (e) {
      b.loading = false;
    }
    return Promise.resolve();
  }
  if (type === 'go') {
    try {
      browserNavigate(app, win, cmd.url);
    } catch (err) {
      browserTip(app, win, (err && err.message) || '网址不对', 'warn', 6000);
    }
    return Promise.resolve();
  }
  if (type === 'parse') return browserParse(app, win);
  return Promise.resolve();
}

/** 「解析当前」：后台按当前网页地址解析，结果直接铺进插件窗口（窗口关着就只提示一句） */
async function browserParse(app, win) {
  const b = state.browser;
  if (b.parsing) {
    browserTip(app, win, '正在解析，稍等一下…', 'info', 4000);
    return { started: false };
  }
  const url = browserCurrentUrl();
  if (!/^https?:\/\//i.test(url)) {
    browserTip(app, win, '网页还没打开，等页面出来再点「解析当前」', 'warn', 6000);
    return { started: false };
  }
  b.parsing = true;
  browserTip(app, win, '正在解析这篇笔记…', 'info', 60 * 1000);
  app.emit('browser-parse', { state: 'start', url });
  try {
    const r = await parse(app, { text: url });
    const notes = (r && r.notes) || [];
    const errors = (r && r.errors) || [];
    browserTip(app, win, notes.length ? `解析到 ${notes.length} 篇笔记，结果在插件窗口里` : '没有解析到笔记，看插件窗口里的原因', notes.length ? 'ok' : 'warn', 8000);
    app.emit('browser-parse', { state: 'done', url, notes, errors });
    return { started: true, notes: notes.length };
  } catch (err) {
    const message = (err && err.message) || String(err);
    browserTip(app, win, message, 'warn', 10000);
    app.emit('browser-parse', { state: 'error', url, message });
    return { started: false, error: message };
  } finally {
    b.parsing = false;
    browserTickSoon(app, win);
  }
}

function attachBrowserEvents(app, win) {
  const wc = win.webContents;
  const b = state.browser;
  wc.on('dom-ready', () => browserTick(app, win, true));
  wc.on('did-start-loading', () => { b.loading = true; });
  wc.on('did-stop-loading', () => {
    b.loading = false;
    clearTimeout(b.navTimer);
    browserTickSoon(app, win);
  });
  wc.on('did-navigate', (event, url) => browserVisited(app, win, url));
  wc.on('did-navigate-in-page', (event, url, isMain) => {
    if (isMain === false) return;
    browserVisited(app, win, url);
  });
  wc.on('did-fail-load', (event, code, desc, url, isMain) => {
    if (isMain === false) return;
    if (Number(code) === -3) return;
    const text = String(desc || '');
    if (/ERR_ABORTED/i.test(text)) return;
    browserFail(app, win, `网页没打开（${/^ERR_/.test(text) ? text : `ERR_${code}`}）`);
  });
  wc.on('page-title-updated', (event, title) => {
    b.title = String(title || '');
    try { win.setTitle(browserWindowTitle(win)); } catch (e) { /* ignore */ }
  });
  if (typeof wc.setWindowOpenHandler === 'function') {
    // 站内弹窗（分享、登录之外的 window.open）也留在同一个窗口里，别开出一堆新窗口
    wc.setWindowOpenHandler(({ url }) => {
      const target = String(url || '');
      if (/^https?:\/\//i.test(target) && !win.isDestroyed()) {
        setTimeout(() => {
          try { browserNavigate(app, win, target); } catch (e) { /* ignore */ }
        }, 0);
      }
      return { action: 'deny' };
    });
  }
  win.on('closed', () => {
    clearTimeout(b.timer);
    clearTimeout(b.navTimer);
    clearTimeout(b.tickTimer);
    b.timer = null;
    b.navTimer = null;
    b.tickTimer = null;
    const closedPartition = b.partition;
    const closedSource = b.source;
    const closedSite = b.site;
    const replacing = b.replacing;
    if (b.win === win) {
      b.win = null;
      b.site = 'cn';
      b.sessionKey = '';
      b.partition = '';
      b.source = '';
      b.url = '';
      b.title = '';
      b.loading = false;
      b.error = '';
      b.tip = null;
      b.parsing = false;
      b.barSig = '';
      b.barAt = 0;
    }
    state.logins.clear();
    if (!replacing && app && app.active !== false) {
      onBrowserClosed(app, closedPartition, closedSource, closedSite);
    }
  });
}

function startBrowserLoop(app, win) {
  const b = state.browser;
  clearTimeout(b.timer);
  const loop = async () => {
    b.timer = null;
    // 最小化时没人能点浮条，先不跑脚本，恢复窗口后的轮询会重新绘出来
    if (!win || win.isDestroyed() || (typeof win.isMinimized === 'function' && win.isMinimized())) {
      if (!win || win.isDestroyed()) return;
      b.timer = setTimeout(loop, BROWSER_POLL_MS);
      return;
    }
    await browserTick(app, win);
    if (!win || win.isDestroyed()) return;
    b.timer = setTimeout(loop, BROWSER_POLL_MS);
  };
  b.timer = setTimeout(loop, BROWSER_POLL_MS);
}

function createBrowserWindow(app, sess) {
  const { BrowserWindow } = electron;
  const b = state.browser;
  const site = xhs.normalizeSite(sess && sess.site);
  const siteName = xhs.siteConfig(site).name;
  const win = new BrowserWindow({
    width: 1200,
    height: 860,
    minWidth: 720,
    minHeight: 520,
    title: `${siteName} · 小红书下载`,
    show: true,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      partition: sess.partition || pluginPartitionFor(app, site) || undefined,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  b.win = win;
  b.site = site;
  b.sessionKey = sess.key || '';
  b.partition = sess.partition || pluginPartitionFor(app, site) || '';
  b.source = sess.source || 'none';
  b.url = '';
  b.title = '';
  b.loading = false;
  b.error = '';
  b.tip = null;
  b.collapsed = false;
  b.parsing = false;
  b.barSig = '';
  b.barAt = 0;
  browserResetHistory();
  // 站点按 UA 给不同页面；和解析、下载用同一个桌面 Chrome UA
  try { win.webContents.setUserAgent(sess.ua || UA.desktop); } catch (e) { /* ignore */ }
  attachBrowserEvents(app, win);
  startBrowserLoop(app, win);
  return win;
}

/**
 * 打开（或切到）插件内浏览窗口。没给地址就开当前站点首页；
 * 换了站点或登录账号时旧窗口里还是旧账号，关掉重开。
 */
async function browserOpen(app, payload) {
  const raw = payload && (payload.url || payload.text);
  const site = resolveSite(app, (payload && payload.site) || raw);
  const target = safeBrowserTarget(raw, site);
  const sess = await browserSession(app, site);
  let win = state.browser.win && !state.browser.win.isDestroyed() ? state.browser.win : null;
  if (win && (state.browser.sessionKey !== sess.key || state.browser.site !== site)) {
    state.browser.replacing = true;
    try {
      win.destroy();
    } finally {
      state.browser.replacing = false;
    }
    win = null;
  }
  const created = !win;
  if (!win) win = createBrowserWindow(app, sess);
  try { win.show(); win.focus(); } catch (e) { /* ignore */ }
  if (target) browserNavigate(app, win, target);
  else if (!state.browser.url) browserNavigate(app, win, xhs.siteConfig(site).homeUrl);
  else browserTickSoon(app, win);
  // 第一次打开时说明一句：这里和解析、下载共用对应站点的登录态，地址栏可以直接粘链接
  if (created) {
    browserTip(app, win, `这里和${xhs.siteConfig(site).name}解析、下载用同一个登录态；顶部地址栏可以直接粘贴笔记或博主链接。`, 'info', 15000);
  }
  return { opened: true, url: state.browser.url, source: sess.source, site };
}

/** 打开 Rednote 海外版独立登录窗口（与国内版 partition/cookie 完全隔离） */
function openRednoteLogin(app) {
  const partition = pluginPartitionFor(app, 'rednote');
  if (!partition) throw util.userError('当前环境不支持插件内登录');
  if (state.rednoteLoginWin && !state.rednoteLoginWin.isDestroyed()) {
    state.rednoteLoginWin.focus();
    return { opened: true, site: 'rednote' };
  }
  const { BrowserWindow } = electron;
  const win = new BrowserWindow({
    width: 1100,
    height: 780,
    title: 'Rednote 海外版 · 登录（登录完成后关闭窗口即可）',
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      userAgent: UA.desktop
    }
  });
  state.rednoteLoginWin = win;
  const wc = win.webContents;
  try { wc.setUserAgent(UA.desktop); } catch (e) { /* ignore */ }
  win.on('closed', async () => {
    if (state.rednoteLoginWin === win) state.rednoteLoginWin = null;
    await flushPartitionCookies(partition);
    if (!app || app.active === false) return;
    if (await pluginHasWebSession(app, 'rednote')) {
      const st = await withDeadline(sitePluginLoginState(app, 'rednote'), WHOAMI_MAX_WAIT, null);
      if (st && st.loggedIn && app.active !== false) {
        await syncAccountToPlugin(app, 'rednote');
        return;
      }
    }
    try {
      app.emit('accounts', await siteAccountsState(app, currentSite(app)));
    } catch (e) { /* ignore */ }
  });
  Promise.resolve(win.loadURL(REDNOTE_LOGIN_URL, { userAgent: UA.desktop })).catch(() => {});
  return { opened: true, site: 'rednote' };
}

async function clearSitePluginLogin(app, site) {
  const s = xhs.normalizeSite(site || currentSite(app));
  const partition = pluginPartitionFor(app, s);
  if (partition && electron && electron.session && typeof electron.session.fromPartition === 'function') {
    await electron.session.fromPartition(partition).clearStorageData({ storages: ['cookies', 'localstorage'] });
  }
  state.logins.clear();
  return siteAccountsState(app, s);
}

// ---------------- 入口 ----------------

module.exports = createApp({
  title: '小红书下载',
  hosts: ['xiaohongshu.com', 'rednote.com'],
  tools: [],
  historyMax: 3000,
  settings: SETTINGS,
  login: {
    url: LOGIN_URL,
    cookieUrl: COOKIE_URL,
    width: 1100,
    height: 780,
    async check(app, cookie) {
      // 未登录的访客也会拿到 web_session，所以要看网页自己认不认
      if (!/(^|;\s*)web_session=/.test(String(cookie || ''))) return { loggedIn: false, name: '' };
      if (!app.ctx || !app.ctx.partition) return { loggedIn: false, name: '' };
      const r = await checkLogin(app, pluginSession(app, 'cn'), `plugin:cn:${hash(cookie)}`);
      return { loggedIn: r.loggedIn, name: r.name };
    }
  },
  setup(app) {
    state.downloader = createDownloader({
      app,
      util,
      ua: UA.desktop,
      rewrite,
      sessionFor: (site) => {
        if (!electron || !electron.session || typeof electron.session.fromPartition !== 'function') return null;
        const partition = pluginPartitionFor(app, site);
        return partition ? electron.session.fromPartition(partition) : null;
      }
    });

    app.handle('kit:settings.set', async (patch) => {
      const p = Object.assign({}, patch && typeof patch === 'object' ? patch : {});
      const prevSite = currentSite(app);
      if ('site' in p) p.site = xhs.normalizeSite(p.site);
      // 在 Rednote 视图下切账号下拉框（kit.js 固定发 accountSource）时，写进 rednoteAccountSource，不覆盖国内版账号
      if (prevSite === 'rednote' && !('site' in p) && 'accountSource' in p && !('rednoteAccountSource' in p)) {
        p.rednoteAccountSource = p.accountSource;
        delete p.accountSource;
      }
      const out = app.settings.patch(p);
      app.emit('settings', out);
      if ('site' in p && p.site !== prevSite) {
        try {
          app.emit('accounts', await siteAccountsState(app, p.site));
        } catch (e) { /* ignore */ }
      }
      return out;
    });
    app.handle('kit:accounts.state', () => siteAccountsState(app, currentSite(app)));
    app.handle('kit:login.open', (p) => {
      const targetSite = p && (p.site === 'cn' || p.site === 'rednote') ? p.site : currentSite(app);
      return targetSite === 'rednote' ? openRednoteLogin(app) : app.openLogin();
    });
    app.handle('kit:login.clear', () => clearSitePluginLogin(app, currentSite(app)));

    app.handle('whoami', (p) => whoami(app, p && p.site));
    app.handle('parse', (p) => parse(app, p));
    app.handle('browser.open', (p) => browserOpen(app, p));
    app.handle('parse.stop', () => {
      if (state.parseAbort) state.parseAbort.abort();
      return { stopped: true };
    });
    app.handle('download', (p) => startDownloads(app, p));
    // 重试：任务参数留在后台的任务记录里，页面只传任务 id。
    // 页面把任务快照里的 retry.payload 原样传回来时，经过插件桥字段会变成空值，
    // 后台会当成「没有可以下载的笔记」，所以重试不要走页面那一条参数。
    app.handle('jobs.retry', (p) => {
      const job = app.jobs.get(String((p && p.id) || ''));
      if (!job) throw util.userError('任务已经不在了');
      if (!job.retry || job.retry.name !== 'download') throw util.userError('这个任务不能重试');
      const payload = job.retry.payload || {};
      app.jobs.remove(job.id);
      return startDownloads(app, payload);
    });
    app.handle('downloaded', (p) => {
      const ids = Array.isArray(p && p.ids) ? p.ids.slice(0, 5000) : [];
      const done = downloadedMap(app);
      const out = [];
      const lives = {};
      for (const id of ids) {
        const key = String(id);
        const rec = xhs.validId(key) ? done.get(historyKey(key)) : null;
        if (!rec) continue;
        out.push(key);
        lives[key] = liveInDir(rec);
      }
      return { ids: out, lives };
    });
    app.handle('profile', (p) => profile(app, p));
    app.handle('profile.stop', () => {
      if (state.profileAbort) state.profileAbort.abort();
      return { stopped: true };
    });
    app.handle('bloggers.list', () => bloggers(app));
    app.handle('bloggers.add', (p) => addBlogger(app, p));
    app.handle('bloggers.remove', (p) => {
      const userId = String((p && p.userId) || '');
      return saveBloggers(app, bloggers(app).filter((b) => b.userId !== userId));
    });
  },
  teardown() {
    if (state.parseAbort) state.parseAbort.abort();
    if (state.profileAbort) state.profileAbort.abort();
    const browser = state.browser;
    clearTimeout(browser.timer);
    clearTimeout(browser.navTimer);
    clearTimeout(browser.tickTimer);
    browser.timer = null;
    browser.navTimer = null;
    browser.tickTimer = null;
    if (browser.win && !browser.win.isDestroyed()) {
      browser.replacing = true;
      try {
        browser.win.destroy();
      } finally {
        browser.replacing = false;
      }
    }
    browser.win = null;
    browser.sessionKey = '';
    browser.partition = '';
    browser.source = '';
    browser.parsing = false;
    if (state.rednoteLoginWin && !state.rednoteLoginWin.isDestroyed()) {
      try { state.rednoteLoginWin.destroy(); } catch (e) { /* ignore */ }
    }
    state.rednoteLoginWin = null;
    if (state.loader) state.loader.dispose();
    state.loader = null;
    state.downloader = null;
    state.limiter = null;
    state.limiterSize = 0;
    state.notes.clear();
    state.seeded.clear();
    state.logins.clear();
    state.parseAbort = null;
    state.profileAbort = null;
  }
});

module.exports._internals = {
  state,
  seedCookies,
  setCookieWithFallback,
  pageSession,
  browserSession,
  pluginHasWebSession,
  fetchNote,
  parse,
  resolveShortLink,
  startDownloads,
  profile,
  browserOpen,
  onBrowserClosed,
  syncAccountToPlugin,
  resolveSite,
  accountSourceKey,
  pluginPartitionFor,
  siteAccountsState,
  accountMatchesSite,
  browserTarget,
  COOKIE_URL,
  EDITH_COOKIE_URL,
  REDNOTE_COOKIE_URL,
  REDNOTE_API_COOKIE_URL,
  REDNOTE_LOGIN_URL
};
