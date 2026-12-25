/**
 * 小红书：链接识别、网页数据整理、文案与离线网页。
 *
 * 只处理小红书网页自己带的数据（window.__INITIAL_STATE__），不计算任何接口签名。
 * 这里都是纯函数，不碰网络和文件。
 */

'use strict';

const SITES = {
  cn: {
    id: 'cn',
    name: '小红书',
    label: '小红书国内版',
    host: 'www.xiaohongshu.com',
    domain: 'xiaohongshu.com',
    cookieDomain: '.xiaohongshu.com',
    web: 'https://www.xiaohongshu.com',
    cookieUrl: 'https://www.xiaohongshu.com/',
    apiCookieUrl: 'https://edith.xiaohongshu.com/',
    loginUrl: 'https://www.xiaohongshu.com/explore',
    homeUrl: 'https://www.xiaohongshu.com/explore',
    referer: 'https://www.xiaohongshu.com/',
    origin: 'https://www.xiaohongshu.com',
    imageHosts: ['sns-img-bd.xhscdn.com', 'sns-img-qc.xhscdn.com', 'sns-img-hw.xhscdn.com', 'sns-img-al.xhscdn.com'],
    videoHosts: ['sns-video-bd.xhscdn.com', 'sns-video-al.xhscdn.com', 'sns-video-hw.xhscdn.com', 'sns-video-qc.xhscdn.com'],
    notePath: (id) => `/explore/${encodeURIComponent(id)}`,
    profilePath: (uid) => `/user/profile/${encodeURIComponent(uid)}`,
    h5Path: (id) => `/discovery/item/${encodeURIComponent(id)}`,
    searchUrl: (kw) => `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(kw)}&source=web_explore_feed`
  },
  rednote: {
    id: 'rednote',
    name: 'Rednote',
    label: 'Rednote 海外版',
    host: 'www.rednote.com',
    domain: 'rednote.com',
    cookieDomain: '.rednote.com',
    web: 'https://www.rednote.com',
    cookieUrl: 'https://www.rednote.com/',
    apiCookieUrl: 'https://webapi.rednote.com/',
    loginUrl: 'https://www.rednote.com/zh/login',
    homeUrl: 'https://www.rednote.com/zh',
    referer: 'https://www.rednote.com/',
    origin: 'https://www.rednote.com',
    imageHosts: ['sns-i8.rednotecdn.com', 'sns-img-bd.xhscdn.com', 'sns-img-qc.xhscdn.com', 'sns-img-hw.xhscdn.com', 'sns-img-al.xhscdn.com'],
    videoHosts: ['sns-v8.rednotecdn.com', 'sns-video-bd.xhscdn.com', 'sns-video-al.xhscdn.com', 'sns-video-hw.xhscdn.com', 'sns-video-qc.xhscdn.com'],
    notePath: (id) => `/zh/discovery/item/${encodeURIComponent(id)}`,
    profilePath: (uid) => `/zh/user/profile/${encodeURIComponent(uid)}`,
    h5Path: (id) => `/zh/discovery/item/${encodeURIComponent(id)}`,
    searchUrl: (kw) => `https://www.rednote.com/zh/search_result?keyword=${encodeURIComponent(kw)}&source=web_explore_feed`
  }
};
const WEB = SITES.cn.web;
const ID_RE = /^[0-9a-zA-Z]{8,40}$/;
const STOP = '\\s"\'<>^`{|}\\\\，。；！？、【】《》（）()\\[\\]';
const LINK_RE = new RegExp(
  `(?:https?:\\/\\/)?(?:www\\.)?(?:xhslink\\.(?:com|cn)\\/[^${STOP}]+|(?:xiaohongshu|rednote)\\.com\\/(?:(?:zh|en)\\/)?(?:explore|discovery\\/item|user\\/profile)\\/[^${STOP}]+)`,
  'gi'
);
const VIDEO_HOSTS = SITES.cn.videoHosts;
const IMAGE_HOSTS = SITES.cn.imageHosts;
const IMAGE_BUCKETS = /^(?:notes_pre_post|spectrum|notes_uhdr|pre_post)$/i;
const IMAGE_FORMATS = ['png', 'jpg', 'webp', 'auto'];
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function normalizeSite(site) {
  return String(site || '').toLowerCase() === 'rednote' ? 'rednote' : 'cn';
}

function siteConfig(site) {
  return SITES[normalizeSite(site)];
}

function siteOfUrl(raw) {
  const s = str(raw).trim();
  if (!s) return '';
  let host = '';
  try {
    host = new URL(/^https?:\/\//i.test(s) ? s : (s.startsWith('//') ? `https:${s}` : `https://${s}`)).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
  if (host === 'rednote.com' || host.endsWith('.rednote.com') || host === 'rednotecdn.com' || host.endsWith('.rednotecdn.com')) return 'rednote';
  if (host === 'xiaohongshu.com' || host.endsWith('.xiaohongshu.com') || host === 'xhscdn.com' || host.endsWith('.xhscdn.com')) return 'cn';
  return '';
}

function validId(id) {
  return ID_RE.test(String(id || ''));
}

function str(v) {
  return v === undefined || v === null ? '' : String(v);
}

function pad(n) {
  return String(n).padStart(2, '0');
}

// ---------------- 链接 ----------------

function toUrl(raw) {
  let s = str(raw).trim().replace(/[.,;:!?，。]+$/, '');
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    return new URL(s);
  } catch (e) {
    return null;
  }
}

/** 直接从地址文本里取参数：URLSearchParams 会把 xsec_token 里的 + 变成空格 */
function rawParam(url, name) {
  const m = str(url).match(new RegExp(`[?&]${name}=([^&#]*)`));
  if (!m) return '';
  try {
    return decodeURIComponent(m[1]);
  } catch (e) {
    return m[1];
  }
}

/** 识别一个链接：note（笔记）、profile（博主主页）、short（xhslink 短链）；不认识返回 null */
function classifyUrl(raw) {
  const u = toUrl(raw);
  if (!u) return null;
  const host = u.hostname.toLowerCase();
  if (host === 'xhslink.com' || host === 'xhslink.cn' || host.endsWith('.xhslink.com') || host.endsWith('.xhslink.cn')) {
    if (u.pathname.length < 2) return null;
    return { type: 'short', site: '', url: u.toString(), key: `short:${u.host}${u.pathname}` };
  }
  let site = '';
  if (host === 'xiaohongshu.com' || host === 'www.xiaohongshu.com') site = 'cn';
  else if (host === 'rednote.com' || host === 'www.rednote.com') site = 'rednote';
  else return null;
  const token = rawParam(u.search, 'xsec_token');
  const source = rawParam(u.search, 'xsec_source');
  const rawParts = u.pathname.split('/').filter(Boolean);
  const parts = rawParts.length && /^(?:zh|en)$/i.test(rawParts[0]) ? rawParts.slice(1) : rawParts;
  if ((parts[0] === 'explore' && validId(parts[1])) || (parts[0] === 'discovery' && parts[1] === 'item' && validId(parts[2]))) {
    const id = parts[0] === 'explore' ? parts[1] : parts[2];
    return { type: 'note', site, id, token, source, url: u.toString(), key: `note:${id}` };
  }
  if (parts[0] === 'user' && parts[1] === 'profile' && validId(parts[2])) {
    if (validId(parts[3])) {
      return { type: 'note', site, id: parts[3], token, source, url: u.toString(), key: `note:${parts[3]}` };
    }
    return { type: 'profile', site, userId: parts[2], token, source, url: u.toString(), key: `profile:${parts[2]}` };
  }
  return null;
}

/** 从一段文字（可以是 App 里复制的分享文案）里找出全部小红书链接，按出现顺序去重 */
function extractLinks(text) {
  const targets = [];
  const seen = new Set();
  const source = str(text);
  for (const m of source.matchAll(LINK_RE)) {
    const t = classifyUrl(m[0]);
    if (!t || seen.has(t.key)) continue;
    seen.add(t.key);
    t.input = m[0];
    targets.push(t);
  }
  return targets;
}

function noteUrl(id, token, source, site) {
  const cfg = siteConfig(site);
  const u = new URL(`${cfg.web}${cfg.notePath(id)}`);
  if (token) {
    u.searchParams.set('xsec_token', token);
    u.searchParams.set('xsec_source', source || 'pc_share');
  }
  return u.toString();
}

function profileUrl(userId, token, site) {
  const cfg = siteConfig(site);
  const u = new URL(`${cfg.web}${cfg.profilePath(userId)}`);
  if (token) {
    u.searchParams.set('xsec_token', token);
    u.searchParams.set('xsec_source', 'pc_note');
  }
  return u.toString();
}

/**
 * 根据页面最终地址判断小红书 / Rednote 是不是拒绝了这次访问。
 * 未登录时小红书 / Rednote 对所有笔记都回「当前笔记暂时无法浏览」或跳登录页，所以未登录一律当作需要登录。
 * 传了 noteId 时，停在站内但已经不是这篇笔记（比如被带回发现页）也算打不开。
 */
function pageError(href, loggedIn, noteId) {
  let u;
  try {
    u = new URL(str(href));
  } catch (e) {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const isRednote = host === 'rednote.com' || host.endsWith('.rednote.com');
  const label = isRednote ? 'Rednote' : '小红书';
  const rawPath = u.pathname.toLowerCase();
  const p = rawPath.replace(/^\/(?:zh|en)(?=\/|$)/, '') || '/';
  if (/captcha|\/verify/.test(rawPath)) {
    return { code: 'XHS_VERIFY', message: `${label}要求安全验证` };
  }
  if (p === '/login' || p.startsWith('/login/') || p.startsWith('/website-login')) {
    const errorCode = str(u.searchParams.get('error_code') || u.searchParams.get('code')).trim();
    const errorMsg = str(u.searchParams.get('error_msg') || u.searchParams.get('msg')).trim();
    const isRisk = /^(300011|300012|300013|300015|300017|461|471)$/.test(errorCode)
      || /频繁|风控|安全|限制|异常|验证|risk|captcha|verify/i.test(errorMsg);
    if (isRisk) {
      return {
        code: 'XHS_VERIFY',
        errorCode,
        message: `${label}触发安全验证或访问频率限制${errorCode ? `（${errorCode}）` : ''}${errorMsg ? `：${errorMsg}` : ''}，请稍后重试或调低并发数`
      };
    }
    return {
      code: 'XHS_LOGIN',
      errorCode,
      message: loggedIn
        ? `${label}要求登录后才能查看（当前登录态可能已在其他设备失效或触发访问限制，请重新登录并调低并发后重试）`
        : `${label}要求登录后才能查看`
    };
  }
  if (p === '/404' || p.startsWith('/404/')) {
    return noteGone(u.searchParams.get('error_msg') || '笔记不存在或暂时无法浏览', u.searchParams.get('error_code') || '', loggedIn, label);
  }
  if (noteId && /(^|\.)(xiaohongshu|rednote)\.com$/i.test(host) && !rawPath.includes(str(noteId).toLowerCase())) {
    return noteGone('笔记不存在或暂时无法浏览', '', loggedIn, label);
  }
  return null;
}

function noteGone(msg, errorCode, loggedIn, label) {
  const name = label || '小红书';
  if (!loggedIn) {
    return { code: 'XHS_LOGIN', errorCode, message: `${msg}（${name}网页要登录后才能查看笔记）` };
  }
  return {
    code: 'XHS_UNAVAILABLE',
    errorCode,
    message: `${msg}：笔记可能已删除或仅作者可见，也可能是链接里的 xsec_token 已过期，请重新复制分享链接`
  };
}

// ---------------- 数字与时间 ----------------

/** 「1.2万」「10w+」「3k」「1,234」 → 数字；读不出来返回 0 */
function toNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  let t = str(v).trim().toLowerCase().replace(/[,+\s]/g, '');
  if (!t) return 0;
  let mult = 1;
  if (t.endsWith('亿')) { mult = 1e8; t = t.slice(0, -1); }
  else if (t.endsWith('万') || t.endsWith('w')) { mult = 1e4; t = t.slice(0, -1); }
  else if (t.endsWith('k')) { mult = 1e3; t = t.slice(0, -1); }
  const n = parseFloat(t);
  return Number.isFinite(n) ? Math.round(n * mult) : 0;
}

/** 和原版一致的显示格式：万 / 亿 保留一位小数 */
function formatCount(v) {
  const n = toNumber(v);
  const one = (x) => x.toFixed(1).replace(/\.0$/, '');
  if (n >= 1e8) return `${one(n / 1e8)}亿`;
  if (n >= 1e4) return `${one(n / 1e4)}万`;
  return String(n);
}

function formatTime(ms) {
  const n = Number(ms) || 0;
  if (!n) return '';
  const d = new Date(n);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// ---------------- 图片与视频 ----------------

/**
 * 网页图片地址 → 图片文件标识。
 * 网页地址形如 https://sns-webpic-qc.xhscdn.com/<时间戳>/<签名>/<标识>!nd_dft_wlteh_webp_3，
 * 也可能直接是 https://sns-img-qc.xhscdn.com/<标识>。
 */
function imageToken(raw) {
  const s = str(raw).trim();
  if (!s) return '';
  let u;
  try {
    u = new URL(s.startsWith('//') ? `https:${s}` : s);
  } catch (e) {
    return '';
  }
  const segs = u.pathname.split('/').filter(Boolean);
  if (!segs.length) return '';
  let rest = segs;
  const hasPrefix = segs.length >= 3 && !IMAGE_BUCKETS.test(segs[0])
    && (/^\d{8,}$/.test(segs[0]) || u.hostname.startsWith('sns-webpic'));
  if (hasPrefix) rest = segs.slice(2);
  return rest.join('/').split('!')[0];
}

/** 小红书自己的图片服务：auto 是上传时的原图，其他格式由图片服务转换 */
function imageUrl(token, format) {
  if (!token) return '';
  const fmt = IMAGE_FORMATS.includes(format) ? format : 'png';
  if (fmt === 'auto') return `https://sns-img-bd.xhscdn.com/${token}`;
  return `https://ci.xiaohongshu.com/${token}?imageView2/format/${fmt}`;
}

/**
 * 图片下载候选地址：优先走无水印原图 / 图片处理服务多条 CDN 线路，
 * 避免 ci.xiaohongshu.com 单点失败（如 notes_pre_post / spectrum 404 或转码 500）
 * 就直接退回带网页样式后缀（可能带水印）的 sns-webpic 预览图。
 */
function imageCandidates(token, format, fallbackUrl, site) {
  const list = [];
  const t = str(token).trim();
  const fmt = IMAGE_FORMATS.includes(format) ? format : 'png';
  const effectiveSite = site === 'rednote' || siteOfUrl(fallbackUrl) === 'rednote' ? 'rednote' : 'cn';
  if (t) {
    if (effectiveSite === 'rednote') {
      if (fmt === 'auto') {
        list.push(`https://sns-i8.rednotecdn.com/${t}`);
        for (const h of IMAGE_HOSTS) list.push(`https://${h}/${t}`);
        list.push(`https://ci.xiaohongshu.com/${t}`);
      } else {
        // 实测 rednote token 在 ci.xiaohongshu.com 支持 format/png；sns-i8 的 format/png 会返回 500，
        // 但 sns-i8 原图直出稳定 200，所以紧随 ci 作为无水印原图兜底，落盘后按文件头修正扩展名。
        list.push(`https://ci.xiaohongshu.com/${t}?imageView2/format/${fmt}`);
        list.push(`https://sns-i8.rednotecdn.com/${t}`);
        for (const h of IMAGE_HOSTS) list.push(`https://${h}/${t}?imageView2/format/${fmt}`);
        for (const h of IMAGE_HOSTS) list.push(`https://${h}/${t}`);
      }
    } else if (fmt === 'auto') {
      for (const h of IMAGE_HOSTS) list.push(`https://${h}/${t}`);
      list.push(`https://ci.xiaohongshu.com/${t}`);
    } else {
      list.push(`https://ci.xiaohongshu.com/${t}?imageView2/format/${fmt}`);
      for (const h of IMAGE_HOSTS) list.push(`https://${h}/${t}?imageView2/format/${fmt}`);
      for (const h of IMAGE_HOSTS) list.push(`https://${h}/${t}`);
    }
  }
  if (fallbackUrl) list.push(secureMediaUrl(fallbackUrl));
  return uniq(list);
}

function imageExt(format) {
  return format === 'png' || format === 'webp' ? `.${format}` : '.jpg';
}

/**
 * 列表里显示的封面。网页给的封面地址是带签名和附件的网页图（...!nd_dft_wlteh_webp_3），
 * 只能在打开它的网页里用；列表缩略图改用图片标识走图片处理服务，缩到 360 像素宽，
 * 插件窗口（file:// 页面）里也能直接加载。
 */
function thumbUrl(raw, width) {
  const src = typeof raw === 'string' ? raw : coverUrl(raw);
  const token = imageToken(src);
  if (!token || !isXhsImage(src)) return '';
  const w = Math.max(40, Math.min(1080, Number(width) || 360));
  const host = siteOfUrl(src) === 'rednote' ? 'sns-i8.rednotecdn.com' : 'ci.xiaohongshu.com';
  return `https://${host}/${token}?imageView2/2/w/${w}/format/jpg`;
}

/** 是不是小红书 / Rednote 自己的图片地址（其他网站的地址不做转换） */
function isXhsImage(raw) {
  const s = str(raw).trim();
  if (s.startsWith('//')) return /(^|\.)(xhscdn|rednotecdn)\.com\//i.test(s.slice(2));
  try {
    const host = new URL(s).hostname.toLowerCase();
    return host.endsWith('.xhscdn.com') || host.endsWith('.xiaohongshu.com')
      || host.endsWith('.rednotecdn.com') || host.endsWith('.rednote.com');
  } catch (e) {
    return false;
  }
}

/** 网页数据里的封面字段（对象或字符串）→ 原图地址 */
function coverUrl(cover) {
  if (!cover) return '';
  if (typeof cover === 'string') return str(cover).trim();
  const direct = cover.urlDefault || cover.url || cover.urlPre;
  if (direct) return str(direct).trim();
  const list = Array.isArray(cover.infoList) ? cover.infoList : [];
  const dft = list.find((x) => x && x.imageScene === 'WB_DFT') || list.find((x) => x && x.url);
  return dft ? str(dft.url).trim() : '';
}

function uniq(list) {
  const out = [];
  for (const x of list) if (x && !out.includes(x)) out.push(String(x));
  return out;
}

/**
 * 小红书的视频、实况地址常给的是 http://sns-video-*.xhscdn.com/...
 * 客户端下载中心会直接拒绝明文 http 的媒体（ERR_BLOCKED_BY_CLIENT，实况就被静默跳过），
 * 这些主机都支持 https，所以统一换成 https 再下。
 */
const SECURE_HOSTS = /(^|\.)(xhscdn\.com|xiaohongshu\.com|rednotecdn\.com|rednote\.com)$/i;

function secureMediaUrl(raw) {
  const s = str(raw).trim();
  if (!/^http:\/\//i.test(s)) return s;
  try {
    if (!SECURE_HOSTS.test(new URL(s).hostname)) return s;
  } catch (e) {
    return s;
  }
  return `https://${s.slice(7)}`;
}

function codecOf(key, s) {
  const raw = `${str(s.videoCodec)} ${str(s.streamDesc)} ${str(key)}`.toLowerCase();
  if (/264|avc/.test(raw) || s.streamType === 258 || s.streamType === 259) return 'h264';
  if (/265|hevc|hev1|hvc1/.test(raw)) return 'h265';
  if (/av1|av01/.test(raw)) return 'av1';
  return str(key).toLowerCase() || 'unknown';
}

/**
 * 判断这条视频流是不是带小红书水印的流：
 * 小红书部分笔记的视频流列表里同时下发无水印流（如 streamType 258）和带水印流（如 streamType 259
 * 或标记了 watermark / streamDesc 带 wm），直接按码率或顺序挑容易挑到带水印的那条。
 */
function watermarkOf(s) {
  if (!s || typeof s !== 'object') return false;
  if (Number(s.streamType) === 259) return true;
  if (s.watermark === true || Number(s.watermark) === 1 || s.hasWatermark === true) return true;
  const desc = `${str(s.streamDesc)} ${str(s.qualityType)}`.toLowerCase();
  if (/watermark|(?:^|[^a-z])wm(?:$|[^a-z])/.test(desc)) return true;
  const url = `${str(s.masterUrl)} ${str(s.url)}`.toLowerCase();
  if (/\/watermark(?:[/?_.-]|$)|[?&]watermark=1\b/.test(url)) return true;
  return false;
}

/**
 * 这条流有没有声音：true 有 / false 明确没有 / null 数据里没写，判断不了。
 * 小红书有的笔记同一个视频给出好几条流，其中有的没带音轨（网页播放器另配音乐），
 * 按分辨率挑最容易挑到没声音的那条。
 */
function audioOf(s) {
  const codec = str(s.audioCodec).trim().toLowerCase();
  if (codec) return !['none', 'null', '0'].includes(codec);
  const num = (v) => Number(v) || 0;
  const bits = num(s.audioBitrate) + num(s.audioChannels) + num(s.audioSampleRate) + num(s.audioDuration);
  if (bits > 0) return true;
  if ('audioCodec' in s || 'audioBitrate' in s || 'audioChannels' in s) return false;
  return null;
}

/** 笔记里全部可用的视频流（不排序） */
function videoStreams(video) {
  if (!video || typeof video !== 'object') return [];
  const media = video.media && typeof video.media === 'object' ? video.media : video;
  const stream = media.stream && typeof media.stream === 'object' ? media.stream : (video.stream || {});
  const out = [];
  for (const key of Object.keys(stream)) {
    const list = Array.isArray(stream[key]) ? stream[key] : [stream[key]];
    for (const s of list) {
      if (!s || typeof s !== 'object') continue;
      const urls = uniq([s.masterUrl].concat(Array.isArray(s.backupUrls) ? s.backupUrls : [], s.url, s.mainUrl).map(secureMediaUrl));
      if (!urls.length) continue;
      out.push({
        url: urls[0],
        backups: urls.slice(1),
        codec: codecOf(key, s),
        audio: audioOf(s),
        watermark: watermarkOf(s),
        streamType: Number(s.streamType) || 0,
        width: Number(s.width) || 0,
        height: Number(s.height) || 0,
        bitrate: Number(s.avgBitrate || s.videoBitrate) || 0,
        size: Number(s.size) || 0,
        duration: Number(s.duration) || 0
      });
    }
  }
  return out;
}

const CODEC_RANK = { h264: 3, h265: 2, av1: 1 };

function pickTopStream(list) {
  const best = list[0];
  if (!best) return null;
  // 同一个分辨率有「静音」和「带音轨」两条流时挑带声音的，别为了分辨率挑到没声音的那条
  return best.audio !== true
    ? list.find((s) => s.audio === true && s.width === best.width && s.height === best.height) || best
    : best;
}

/**
 * 选视频。prefer = 'h264'（兼容优先，和原版一致）或 'best'（分辨率优先）。
 * 始终优先无水印流和作者上传的原始视频（originVideoKey），带水印流（如 streamType 259）只作最后兜底。
 * 返回 { url, backups, label, width, height, codec, audio }。
 */
function pickVideo(video, prefer, site) {
  const streams = videoStreams(video);
  const area = (s) => (s.width * s.height) || s.height || s.width;
  const rank = (s) => CODEC_RANK[s.codec] || 0;
  const cmp = (a, b) => {
    if (prefer !== 'best') {
      const d = (b.codec === 'h264') - (a.codec === 'h264');
      if (d) return d;
    }
    return area(b) - area(a) || rank(b) - rank(a) || b.bitrate - a.bitrate || b.size - a.size;
  };
  const clean = streams.filter((s) => !s.watermark).sort(cmp);
  const marked = streams.filter((s) => s.watermark).sort(cmp);
  const originKey = str(video && video.consumer && video.consumer.originVideoKey);
  const videoHosts = siteConfig(site).videoHosts;
  const origins = originKey ? videoHosts.map((h) => `https://${h}/${originKey}`) : [];

  const cleanH264 = prefer !== 'best' ? clean.filter((s) => s.codec === 'h264') : clean;
  const useOriginFirst = !cleanH264.length && origins.length > 0;
  const top = useOriginFirst ? null : (pickTopStream(clean) || pickTopStream(marked));
  const restClean = clean.filter((s) => s !== top).flatMap((s) => [s.url].concat(s.backups));
  const restMarked = marked.filter((s) => s !== top).flatMap((s) => [s.url].concat(s.backups));
  const urls = useOriginFirst
    ? uniq(origins.concat(restClean, restMarked))
    : uniq((top ? [top.url].concat(top.backups) : []).concat(restClean, origins, restMarked));
  if (!urls.length) return null;
  const short = top ? Math.min(top.width || top.height, top.height || top.width) : 0;
  const base = top
    ? [short ? `${short}P` : '', top.codec === 'unknown' ? '' : top.codec.toUpperCase()].filter(Boolean).join(' ') || '视频'
    : '原始视频';
  const label = top && top.audio === false ? `${base}（源视频没有声音）` : base;
  return {
    url: urls[0],
    backups: urls.slice(1),
    label,
    width: top ? top.width : 0,
    height: top ? top.height : 0,
    codec: top ? top.codec : '',
    audio: top ? top.audio : null
  };
}

function pickImageUrl(img) {
  if (!img || typeof img !== 'object') return '';
  if (img.urlDefault) return str(img.urlDefault);
  if (img.url) return str(img.url);
  const list = Array.isArray(img.infoList) ? img.infoList : [];
  const dft = list.find((x) => x && x.imageScene === 'WB_DFT' && x.url)
    || list.find((x) => x && x.url && !/wm|watermark/i.test(str(x.imageScene)))
    || list.find((x) => x && x.url);
  return dft ? str(dft.url) : str(img.urlPre);
}

const LIVE_KEYS = ['h264', 'h265', 'h266', 'av1'];

/** 实况视频流的编码优先级：H.264 兼容性最好，其他编码排在后面 */
function liveRank(key) {
  const i = LIVE_KEYS.indexOf(String(key).toLowerCase());
  return i < 0 ? LIVE_KEYS.length : i;
}

/**
 * 实况照片的视频流。网页数据里同一个编码可能是数组，也可能直接是一个对象；
 * 有的流只有 backupUrls；编码也不一定只有 h264/h265/av1。这里都收进来，优先无水印 H.264。
 */
function livePhoto(img) {
  if (!img || typeof img !== 'object') return null;
  if (img.livePhoto === false) return null;
  const stream = img.stream;
  if (!stream || typeof stream !== 'object') return null;
  const keys = Array.isArray(stream)
    ? stream.map((_, i) => String(i))
    : Object.keys(stream).sort((a, b) => liveRank(a) - liveRank(b));
  let markedFallback = null;
  for (const key of keys) {
    const raw = Array.isArray(stream) ? stream[Number(key)] : stream[key];
    const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : []);
    for (const s of list) {
      if (!s || typeof s !== 'object') continue;
      const urls = uniq([s.masterUrl].concat(Array.isArray(s.backupUrls) ? s.backupUrls : [], s.url, s.mainUrl).map(secureMediaUrl));
      if (!urls.length) continue;
      if (!watermarkOf(s)) return { url: urls[0], backups: urls.slice(1) };
      if (!markedFallback) markedFallback = { url: urls[0], backups: urls.slice(1) };
    }
  }
  return markedFallback;
}

// ---------------- 实况补全：H5 分享页 ----------------
//
// 桌面版网页的笔记数据（noteDetailMap）里只有图片，没有实况视频流；
// 同一个笔记的 H5 分享页（手机端分享链接打开的那个页面）里有 stream。
// 分享链接本来就带 xsec_token，用手机 UA 取一次 H5 页面就能把实况流补回来。

/** H5 分享页地址；没有 xsec_token 时返回 ''（不带 token 页面会直接 404） */
function h5NoteUrl(id, token, site) {
  const t = str(token).trim();
  if (!validId(id) || !t) return '';
  const cfg = siteConfig(site);
  const q = new URLSearchParams({
    app_platform: 'android',
    app_version: '8.6.0',
    type: 'normal',
    xsec_source: 'app_share',
    xsec_token: t
  });
  return `${cfg.web}${cfg.h5Path(id)}?${q.toString()}`;
}

/** 从页面文字里按括号配平取出 "key":{...} 这一整段对象 */
function objectText(text, key) {
  const src = String(text || '');
  const k = src.indexOf(`"${key}"`);
  if (k < 0) return '';
  const start = src.indexOf('{', k);
  if (start < 0) return '';
  let depth = 0;
  let quote = '';
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"') quote = '"';
    else if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (!depth) return src.slice(start, i + 1);
    }
  }
  return '';
}

/** 页面里的状态带着 undefined 这种写法，不是严格 JSON；把空值换成 null 再解析 */
function stateJson(text) {
  const src = String(text || '');
  if (!src) return null;
  try {
    return JSON.parse(src);
  } catch (e) { /* 修补一下再试 */ }
  try {
    return JSON.parse(src.replace(/([:[,])\s*undefined\s*(?=[,}\]])/g, '$1null'));
  } catch (e) {
    return null;
  }
}

/** H5 分享页里的笔记数据（noteData.data.noteData）；取不到返回 null */
function h5Note(html) {
  const note = stateJson(objectText(html, 'noteData'));
  const inner = note && note.data && note.data.noteData;
  return inner && typeof inner === 'object' ? inner : null;
}

/** H5 笔记数据里的实况视频流：{ fileId, url, backups } */
function h5Lives(note) {
  const list = note && Array.isArray(note.imageList) ? note.imageList : [];
  const out = [];
  for (const img of list) {
    const live = livePhoto(img);
    if (!live) continue;
    out.push({ fileId: str(img.fileId) || imageToken(pickImageUrl(img)), url: live.url, backups: live.backups || [] });
  }
  return out;
}

/**
 * 把补到的实况流装回笔记：先按图片 id 对，两边张数一样时再按顺序补。
 * 已经带实况的图片不动。
 */
function mergeLives(detail, lives) {
  if (!detail || !Array.isArray(detail.images) || !Array.isArray(lives) || !lives.length) return detail;
  const used = new Set();
  const images = detail.images.map((img) => {
    if (img.live || !img.token) return img;
    const k = lives.findIndex((x, i) => !used.has(i) && x.fileId === img.token);
    if (k < 0) return img;
    used.add(k);
    return Object.assign({}, img, { live: { url: lives[k].url, backups: lives[k].backups || [] } });
  });
  if (lives.length === images.length) {
    for (let i = 0; i < images.length; i++) {
      if (images[i].live || used.has(i) || !lives[i]) continue;
      images[i] = Object.assign({}, images[i], { live: { url: lives[i].url, backups: lives[i].backups || [] } });
      used.add(i);
    }
  }
  const count = images.filter((x) => x.live).length;
  if (count === detail.lives) return detail;
  return Object.assign({}, detail, { images, lives: count });
}

// ---------------- 笔记 ----------------

function firstLine(text, max) {
  const line = str(text).split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/**
 * 网页里的笔记数据（note.noteDetailMap[id].note）→ 插件用的笔记详情。
 * opts: { id, token, source } 来自链接，网页数据里没有时用它们。
 */
function normalizeNote(note, opts) {
  const o = opts || {};
  if (!note || typeof note !== 'object') return null;
  const id = str(note.noteId || note.id || o.id);
  if (!validId(id)) return null;
  const cfg = siteConfig(o.site);
  const token = str(o.token || note.xsecToken);
  const rawTitle = str(note.title).trim();
  const desc = str(note.desc).trim();
  const tags = (Array.isArray(note.tagList) ? note.tagList : []).map((t) => str(t && t.name).trim()).filter(Boolean);
  const interact = note.interactInfo || {};
  const user = note.user || {};
  const authorId = str(user.userId || user.id);
  const time = Number(note.time) || 0;
  const images = [];
  const imageList = Array.isArray(note.imageList) ? note.imageList : [];
  let liveMarks = 0;
  for (const img of imageList) {
    if (img && img.livePhoto === true) liveMarks += 1;
    const url = secureMediaUrl(pickImageUrl(img));
    const token2 = imageToken(url) || str(img && (img.fileId || img.traceId)).trim();
    if (!url && !token2) continue;
    images.push({
      url: url || (cfg.id === 'rednote' ? `https://sns-i8.rednotecdn.com/${token2}` : imageUrl(token2, 'auto')),
      token: token2,
      width: Number(img.width) || 0,
      height: Number(img.height) || 0,
      live: livePhoto(img)
    });
  }
  const hasVideo = !!(note.video && videoStreams(note.video).length) || !!(note.video && note.video.consumer && note.video.consumer.originVideoKey);
  const type = hasVideo || note.type === 'video' ? 'video' : 'normal';
  const cover = str(coverUrl(note.cover) || (images[0] && images[0].url));
  const video = type === 'video' && note.video ? note.video : null;
  return {
    id,
    site: cfg.id,
    token,
    url: noteUrl(id, token, o.source, cfg.id),
    title: rawTitle || firstLine(desc, 40) || `${cfg.name}笔记_${id}`,
    rawTitle,
    desc,
    tags,
    type,
    typeLabel: type === 'video' ? '视频' : '图文',
    author: {
      id: authorId,
      name: str(user.nickname || user.nickName).trim() || '未知博主',
      avatar: str(user.avatar || user.image),
      url: authorId ? profileUrl(authorId, '', cfg.id) : ''
    },
    stats: {
      liked: formatCount(interact.likedCount),
      collected: formatCount(interact.collectedCount),
      comment: formatCount(interact.commentCount),
      share: formatCount(interact.shareCount)
    },
    counts: {
      liked: toNumber(interact.likedCount),
      collected: toNumber(interact.collectedCount),
      comment: toNumber(interact.commentCount),
      share: toNumber(interact.shareCount)
    },
    time,
    publishTime: formatTime(time),
    ipLocation: str(note.ipLocation),
    cover,
    thumb: thumbUrl(cover),
    images,
    lives: images.filter((x) => x.live).length,
    liveMarks,
    video,
    duration: durationOf(video)
  };
}

/** 视频时长（秒）：capa / media.video 里是秒，单个流里是毫秒 */
function durationOf(video) {
  if (!video) return 0;
  const sec = Number((video.capa && video.capa.duration) || (video.media && video.media.video && video.media.video.duration)) || 0;
  if (sec) return Math.round(sec);
  const s = videoStreams(video).find((x) => x.duration);
  return s ? Math.round(s.duration / 1000) : 0;
}

/** 博主主页的笔记卡片（网页数据或页面上的卡片）→ 列表项 */
function normalizeCards(list, opts) {
  const o = opts || {};
  const flat = [];
  const walk = (x, depth) => {
    if (Array.isArray(x) && depth < 3) x.forEach((y) => walk(y, depth + 1));
    else if (x && typeof x === 'object') flat.push(x);
  };
  walk(list, 0);
  const out = [];
  const seen = new Set();
  for (const item of flat) {
    const card = item.noteCard && typeof item.noteCard === 'object' ? item.noteCard : item;
    const id = str(card.noteId || item.id || card.id);
    if (!validId(id) || seen.has(id)) continue;
    seen.add(id);
    const cover = coverUrl(card.cover);
    const interact = card.interactInfo || {};
    // 主页列表的数据一般只有封面，没有图片列表；有的列表会带 imageList，
    // 那就把张数和实况数一起带上，让人在下载前就能看出哪些笔记有实况照片
    const imageList = Array.isArray(card.imageList) ? card.imageList : [];
    out.push({
      id,
      site: o.site ? normalizeSite(o.site) : undefined,
      token: str(item.xsecToken || card.xsecToken),
      title: str(card.displayTitle || card.title).trim() || '（无标题）',
      cover,
      thumb: thumbUrl(cover),
      type: card.type === 'video' ? 'video' : 'normal',
      images: imageList.filter((x) => x && typeof x === 'object').length,
      lives: imageList.filter((x) => x && x.livePhoto === true).length,
      liked: formatCount(interact.likedCount),
      likedCount: toNumber(interact.likedCount),
      sticky: !!interact.sticky,
      author: str((card.user && (card.user.nickname || card.user.nickName)) || o.author)
    });
  }
  return out;
}

/** 博主主页网页数据（user.userPageData / user.notes / user.noteQueries）→ { user, notes, hasMore } */
function normalizeProfile(data, opts) {
  const o = opts || {};
  const d = data || {};
  const cfg = siteConfig(o.site);
  const page = d.userPageData || {};
  const basic = page.basicInfo || {};
  const interactions = Array.isArray(page.interactions) ? page.interactions : [];
  const count = (type) => (interactions.find((x) => x && x.type === type) || {}).count;
  const userId = str(basic.userId || o.userId);
  const user = {
    id: userId,
    site: cfg.id,
    name: str(basic.nickname).trim(),
    avatar: str(basic.imageb || basic.images),
    desc: str(basic.desc).trim(),
    redId: str(basic.redId),
    ipLocation: str(basic.ipLocation),
    fans: formatCount(count('fans')),
    follows: formatCount(count('follows')),
    liked: formatCount(count('interaction')),
    tags: (Array.isArray(page.tags) ? page.tags : []).map((t) => str(t && t.name)).filter(Boolean).slice(0, 8),
    url: userId ? profileUrl(userId, '', cfg.id) : ''
  };
  const notes = normalizeCards([d.notes, d.cards], { author: user.name, site: cfg.id });
  const queries = Array.isArray(d.noteQueries) ? d.noteQueries : [];
  const q = queries[0] && typeof queries[0] === 'object' ? queries[0] : null;
  const hasMore = q && typeof q.hasMore === 'boolean' ? q.hasMore : true;
  return { user, notes, hasMore };
}

function loginName(me) {
  return str(me.nickname).trim() || (me.redId ? `小红书号 ${me.redId}` : '小红书用户');
}

/**
 * 网页自己查「当前用户」（user/me）的结果：返回成功且不是访客才算登录，-101 或访客就是没登录；
 * 其他报错（限流等）说明不了什么，返回 null。
 */
function loginFromApi(api) {
  if (!api || typeof api !== 'object') return null;
  if (api.success && !api.guest) return { loggedIn: true, name: loginName(api), userId: str(api.userId) };
  if (api.success || api.guest || Number(api.code) === -101) return { loggedIn: false, name: '', userId: '' };
  return null;
}

/** 网页里的登录信息：优先看网页自己查到的当前用户，没有结果再看网页数据 */
function loginFromState(r) {
  const api = loginFromApi(r && r.meApi);
  if (api) return api;
  const me = (r && r.me) || {};
  const loggedIn = !!(r && r.loggedIn);
  return {
    loggedIn,
    name: loggedIn ? loginName(me) : '',
    userId: loggedIn ? str(me.userId) : ''
  };
}

// ---------------- 文件名、文案、离线网页 ----------------

/** 和原版一致：去掉非法字符，空格换成下划线，最多 80 个字 */
function cleanName(name, max) {
  let s = str(name).replace(/[\\/:*?"<>|\r\n\t\u0000-\u001f]/g, '').trim().replace(/\s+/g, '_');
  s = Array.from(s).slice(0, max || 80).join('').replace(/[. _]+$/, '');
  if (RESERVED.test(s.split('.')[0])) s = `_${s}`;
  return s;
}

function dateOf(detail) {
  const t = str(detail && detail.publishTime).split(' ')[0];
  if (t) return t;
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** <发布日期>_<标题>；没有标题时用笔记 ID */
function noteDirName(detail) {
  return `${dateOf(detail)}_${cleanName(detail.rawTitle || detail.title) || detail.id}`;
}

function videoFileName(detail) {
  return `${cleanName(detail.rawTitle || detail.title) || detail.id}.mp4`;
}

/** 实况视频的文件名：和同序号的图片对应，例如 01_实况.mp4 */
function liveFileName(num) {
  return `${num}_实况.mp4`;
}

/** 是不是实况视频：新版本存的是 01_实况.mp4，1.0.11 及以前存的是 01.mp4 */
function isLiveFile(name) {
  return /^\d+(?:_实况)?\.mp4$/i.test(str(name));
}

function noteText(detail) {
  const s = detail.stats || {};
  return [
    `标题: ${detail.rawTitle || ''}`,
    `作者: ${(detail.author && detail.author.name) || ''}`,
    `发布时间: ${detail.publishTime || ''}`,
    `类型: ${detail.typeLabel || ''}`,
    `链接: ${detail.url || ''}`,
    `点赞: ${s.liked || ''}  收藏: ${s.collected || ''}  评论: ${s.comment || ''}  分享: ${s.share || ''}`,
    `标签: ${(detail.tags || []).map((t) => `#${t}`).join(' ')}`,
    '',
    detail.desc || ''
  ].join('\n');
}

function esc(v) {
  return str(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** 离线可读的笔记页面：media = { video: '标题.mp4' | '', images: [{ img: '01.png', live: '01.mp4' }] } */
function noteHtml(detail, media) {
  const m = media || {};
  const s = detail.stats || {};
  const author = detail.author || {};
  const parts = [];
  if (m.video) parts.push(`<video controls src="${esc(encodeURI(m.video))}"></video>`);
  for (const it of m.images || []) {
    if (it.img) parts.push(`<img src="${esc(encodeURI(it.img))}" alt="">`);
    if (it.live) parts.push(`<video controls loop muted src="${esc(encodeURI(it.live))}"></video>`);
  }
  const tags = (detail.tags || []).map((t) => `<span class="tag">#${esc(t)}</span>`).join(' ');
  const avatar = author.avatar ? `<img class="avatar" src="${esc(author.avatar)}" referrerpolicy="no-referrer" alt="">` : '';
  const where = detail.ipLocation ? ` · ${esc(detail.ipLocation)}` : '';
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(detail.title)}</title>
<style>
body{margin:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#333;}
.card{max-width:600px;margin:24px auto;background:#fff;border-radius:12px;padding:20px 24px;box-shadow:0 2px 12px rgba(0,0,0,.06);}
.author{display:flex;align-items:center;gap:10px;margin-bottom:16px;}
.avatar{width:40px;height:40px;border-radius:50%;object-fit:cover;background:#eee;margin:0;}
.name{font-weight:600;}
.time{color:#999;font-size:.85rem;}
h1{font-size:1.25rem;margin:8px 0 12px;line-height:1.4;}
img,video{width:100%;border-radius:8px;margin:8px 0;display:block;}
.desc{white-space:pre-wrap;line-height:1.7;font-size:1rem;margin:12px 0;}
.tags{margin:12px 0;}
.tag{color:#13386c;margin-right:8px;font-size:.95rem;}
.stats{color:#999;font-size:.85rem;border-top:1px solid #eee;padding-top:12px;margin-top:12px;}
.link{font-size:.8rem;color:#bbb;word-break:break-all;margin-top:6px;}
</style></head>
<body><div class="card">
<div class="author">${avatar}<div><div class="name">${esc(author.name)}</div><div class="time">${esc(detail.publishTime)}${where}</div></div></div>
<h1>${esc(detail.rawTitle || detail.title)}</h1>
${parts.join('\n')}
<div class="desc">${esc(detail.desc)}</div>
<div class="tags">${tags}</div>
<div class="stats">赞 ${esc(s.liked)} · 藏 ${esc(s.collected)} · 评 ${esc(s.comment)} · 分享 ${esc(s.share)}</div>
<div class="link">原文: <a href="${esc(detail.url)}">${esc(detail.url)}</a></div>
</div></body></html>
`;
}

module.exports = {
  SITES,
  WEB,
  VIDEO_HOSTS,
  IMAGE_HOSTS,
  IMAGE_FORMATS,
  normalizeSite,
  siteConfig,
  siteOfUrl,
  validId,
  classifyUrl,
  extractLinks,
  noteUrl,
  profileUrl,
  pageError,
  toNumber,
  formatCount,
  formatTime,
  imageToken,
  imageUrl,
  imageCandidates,
  imageExt,
  thumbUrl,
  coverUrl,
  secureMediaUrl,
  videoStreams,
  pickVideo,
  livePhoto,
  audioOf,
  watermarkOf,
  h5NoteUrl,
  h5Note,
  h5Lives,
  mergeLives,
  normalizeNote,
  normalizeCards,
  normalizeProfile,
  loginFromApi,
  loginFromState,
  cleanName,
  noteDirName,
  videoFileName,
  liveFileName,
  isLiveFile,
  noteText,
  noteHtml
};
