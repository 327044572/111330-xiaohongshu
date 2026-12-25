/**
 * 下载一篇笔记：视频、图片、实况照片走客户端下载中心，再写「文案.txt」和离线网页 index.html。
 * 目录结构和原版一致：<下载目录>/<博主昵称>/<发布日期>_<标题>/
 */

'use strict';

const fs = require('fs');
const path = require('path');
const xhs = require('./xhs');

const REFERER = 'https://www.xiaohongshu.com/';
/** 直接下载只兜底实况这种小视频，太大的文件还是走下载中心，别把内存撑爆 */
const DIRECT_MAX_BYTES = 64 * 1024 * 1024;

function historyKey(id) {
  return `xhs:${id}`;
}

/** 文件夹里已经有的实况视频数量：01_实况.mp4，或旧版本下载的 01.mp4 */
function liveCount(dir) {
  try {
    return fs.readdirSync(dir).filter((n) => xhs.isLiveFile(n)).length;
  } catch (e) {
    return 0;
  }
}

function fileSize(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile() ? st.size : 0;
  } catch (e) {
    return 0;
  }
}

/** 按文件头判断图片的真实格式；认不出返回 '' */
function sniffImageExt(file) {
  const buf = Buffer.alloc(16);
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    if (fs.readSync(fd, buf, 0, 16, 0) < 12) return '';
  } catch (e) {
    return '';
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch (e) { /* ignore */ }
  }
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  if (buf.toString('ascii', 0, 3) === 'GIF') return '.gif';
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12);
    if (/^(heic|heix|heim|heis|hevc|hevx|mif1|msf1)$/.test(brand)) return '.heic';
    if (/^avi[fs]$/.test(brand)) return '.avif';
  }
  return '';
}

/** 图片服务偶尔返回和请求不同的格式（原图尤其如此），扩展名按实际内容改正 */
function fixImageExt(file) {
  const real = sniffImageExt(file);
  const ext = path.extname(file).toLowerCase();
  if (!real || real === ext || (real === '.jpg' && ext === '.jpeg')) return file;
  const next = `${file.slice(0, file.length - ext.length)}${real}`;
  try {
    if (fs.existsSync(next)) return file;
    fs.renameSync(file, next);
    return next;
  } catch (e) {
    return file;
  }
}

/**
 * @param {object} deps { app, util, ua, rewrite? }
 *   rewrite 只在测试时用：把小红书的媒体地址指到本机模拟服务
 */
function createDownloader(deps) {
  const { app, util } = deps;
  const rewrite = deps.rewrite || ((u) => u);
  const headers = (site) => {
    const cfg = xhs.siteConfig(site);
    return { Referer: cfg.referer, Origin: cfg.origin, 'User-Agent': deps.ua };
  };
  const aborted = (job, err) => job.signal.aborted || (err && err.code === 'ABORTED');

  /** 插件自己的网页会话（和读笔记的隐藏窗口同一个 Cookie 空间） */
  function pluginSession(site) {
    if (typeof deps.sessionFor === 'function') return deps.sessionFor(xhs.normalizeSite(site));
    if (deps.session) return deps.session;
    try {
      const electron = require('electron');
      if (!electron || !electron.session || typeof electron.session.fromPartition !== 'function') return null;
      const base = (app && app.ctx && app.ctx.partition) || '';
      const partition = xhs.normalizeSite(site) === 'rednote' && base ? `${base}_rednote` : base;
      return electron.session.fromPartition(partition);
    } catch (e) {
      return null;
    }
  }

  /**
   * 下载中心没下成时，用插件自己的会话直接把文件取回来。
   * 小红书的实况视频要登录 Cookie，下载中心偶尔会拒掉（403）；同一个小窗口的会话里能正常取到。
   */
  async function saveDirect(job, url, filename, dir, range, site) {
    const ses = pluginSession(site);
    if (!ses || typeof ses.fetch !== 'function') throw util.userError('没有可用的下载会话');
    const res = await ses.fetch(url, { method: 'GET', headers: headers(site), redirect: 'follow' });
    if (!res || !res.ok) throw util.userError(`HTTP ${res ? res.status : '未知'}`);
    const len = Number((res.headers && res.headers.get('content-length')) || 0);
    if (len > DIRECT_MAX_BYTES) throw util.userError('文件太大，不能直接下载');
    const body = Buffer.from(await res.arrayBuffer());
    if (!body.length) throw util.userError('下载到的是空文件');
    const file = util.uniquePath ? util.uniquePath(dir, filename) : path.join(dir, filename);
    fs.writeFileSync(file, body);
    job.update({ percent: range && Number.isFinite(range.to) ? range.to : 100, text: (range && range.text) || '下载完成' });
    return file;
  }

  /** 按顺序试候选地址，第一个下载成功的为准；direct 时下载中心失败后再用插件会话直接下一次 */
  async function fetchOne(job, candidates, filename, dir, range, opts) {
    const list = candidates.filter(Boolean);
    const site = opts && opts.site;
    let lastErr = null;
    for (const url of list) {
      job.throwIfCanceled();
      try {
        const [file] = await app.downloadAll(job, [{ url: rewrite(xhs.secureMediaUrl(url)), filename, dir, headers: headers(site) }], range);
        if (!fileSize(file)) {
          try {
            if (file) fs.unlinkSync(file);
          } catch (e) { /* ignore */ }
          throw util.userError('下载到的是空文件');
        }
        return file;
      } catch (err) {
        if (aborted(job, err)) throw err;
        lastErr = err;
      }
    }
    if (opts && opts.direct) {
      for (const url of list) {
        job.throwIfCanceled();
        try {
          return await saveDirect(job, rewrite(xhs.secureMediaUrl(url)), filename, dir, range, site);
        } catch (err) {
          if (aborted(job, err)) throw err;
          lastErr = err;
        }
      }
    }
    throw lastErr || util.userError('下载失败');
  }

  function noteDir(detail, prefs) {
    const author = prefs.folderByAuthor === false ? '' : (xhs.cleanName(detail.author && detail.author.name) || '未知博主');
    const base = author ? app.subDir(author) : app.downloadDir();
    const name = xhs.noteDirName(detail);
    let dir = path.join(base, name);
    // 已经有同名文件夹（重新下载或同日同名）时另建一个，不覆盖也不混在一起
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length) dir = util.uniquePath(base, name);
    } catch (e) { /* ignore */ }
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** 补下时直接用在的文件夹：不新建、不加序号 */
  function noteDirOf(dir) {
    const d = path.resolve(String(dir));
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  function listDir(dir) {
    try {
      return fs.readdirSync(dir);
    } catch (e) {
      return [];
    }
  }

  async function runVideo(job, detail, dir, prefs, end, files, media, existing) {
    const site = detail.site || xhs.siteOfUrl(detail.url) || 'cn';
    const pick = xhs.pickVideo(detail.video, prefs.videoCodec, site);
    if (!pick) throw util.userError('没有找到这篇笔记的视频地址');
    // 补下模式：文件夹里已经有这个视频就不再下一遍
    const name = xhs.videoFileName(detail);
    if (existing && existing.has(name)) {
      media.video = name;
      return '视频已经有了';
    }
    const withCover = !!(prefs.saveCover && detail.cover);
    const videoEnd = withCover ? end - 3 : end;
    // 数据里写明了这条流没有音轨就别让人以为下载坏了（有的笔记配乐是网页播放器自己混的）
    if (pick.audio === false) console.log(`视频 ${detail.id}：小红书给的视频流没有音轨（源视频本身静音），下下来的文件也不会有声音`);
    const file = await fetchOne(job, [pick.url].concat(pick.backups), xhs.videoFileName(detail), dir, {
      from: 0,
      to: videoEnd,
      text: `下载视频 · ${pick.label}`
    }, { site });
    files.push(file);
    media.video = path.basename(file);
    if (withCover) {
      try {
        const token = xhs.imageToken(detail.cover);
        const cover = await fetchOne(job, xhs.imageCandidates(token, 'jpg', detail.cover, site), '封面.jpg', dir, {
          from: videoEnd,
          to: end,
          text: '保存封面'
        }, { site });
        files.push(fixImageExt(cover));
      } catch (err) {
        if (aborted(job, err)) throw err;
      }
    }
    return `视频 ${pick.label}`;
  }

  async function runImages(job, detail, dir, prefs, end, files, media, opts) {
    const o = opts || {};
    const site = detail.site || xhs.siteOfUrl(detail.url) || 'cn';
    const images = detail.images || [];
    if (!images.length) throw util.userError('没有找到这篇笔记的图片');
    const fmt = xhs.IMAGE_FORMATS.includes(prefs.imageFormat) ? prefs.imageFormat : 'png';
    const width = images.length >= 100 ? 3 : 2;
    const withLive = prefs.downloadLive !== false;
    const marks = Number(detail.liveMarks) || 0;
    // 补下模式：文件夹里已经有上次下载的东西，已有的直接算好，只补缺的
    const have = o.existing instanceof Set ? o.existing : null;
    const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic', '.avif'];
    const numOf = (i) => String(i + 1).padStart(width, '0');
    const plan = images.map((img, i) => {
      const num = numOf(i);
      const image = have ? IMAGE_EXTS.map((ext) => `${num}${ext}`).find((n) => have.has(n)) || '' : '';
      // 旧版本把实况存成 01.mp4，新版本存成 01_实况.mp4，两种都算已经有了
      const live = have && img.live ? [xhs.liveFileName(num), `${num}.mp4`].find((n) => have.has(n)) || '' : '';
      return { img, i, num, image, live };
    });
    const imageTodo = plan.filter((p) => !p.image).length;
    const liveTodo = withLive ? plan.filter((p) => p.img.live && !p.live).length : 0;
    const lives = withLive ? plan.filter((p) => p.img.live).length : 0;
    const steps = imageTodo + liveTodo || 1;
    if (marks || lives) {
      console.log(`实况照片：页面标记 ${marks} 个，取到视频流 ${lives} 个，下载开关 ${withLive ? '开' : '关'}`
        + (have ? `；文件夹里已有 ${plan.filter((p) => p.live).length} 个实况视频` : ''));
    }
    let step = 0;
    const range = (text) => ({ from: Math.floor((step / steps) * end), to: Math.floor(((step + 1) / steps) * end), text });
    let liveSaved = 0;
    let liveNew = 0;
    for (const p of plan) {
      let imageName = p.image;
      if (!imageName) {
        const file = fixImageExt(await fetchOne(job, xhs.imageCandidates(p.img.token, fmt, p.img.url, site), `${p.num}${xhs.imageExt(fmt)}`, dir,
          range(`下载图片 ${p.i + 1}/${images.length}`), { site }));
        step += 1;
        files.push(file);
        imageName = path.basename(file);
      }
      const item = { img: imageName };
      if (withLive && p.img.live) {
        if (p.live) {
          item.live = p.live;
          liveSaved += 1;
        } else {
          try {
            const live = await fetchOne(job, [p.img.live.url].concat(p.img.live.backups || []), xhs.liveFileName(p.num), dir,
              range(`下载实况 ${p.i + 1}/${images.length}`), { direct: true, site });
            files.push(live);
            item.live = path.basename(live);
            liveSaved += 1;
            liveNew += 1;
          } catch (err) {
            if (aborted(job, err)) throw err;
            console.log(`实况照片 ${p.i + 1} 没下下来：${(err && err.message) || String(err)}`);
          }
          step += 1;
        }
      }
      media.images.push(item);
    }
    if (have) {
      const size = `图文 ${images.length} 张`;
      if (!withLive || !lives) return size;
      return liveNew
        ? `补齐实况 ${liveNew} 个（${size} · 实况 ${liveSaved}/${lives}）`
        : `实况视频已经是全的（${size} · 实况 ${liveSaved}）`;
    }
    return `图文 ${images.length} 张${lives ? ` · 实况 ${liveSaved === lives ? lives : `${liveSaved}/${lives}`}` : ''}`;
  }

  /** 失败或取消时删掉这次已经下好的文件，文件夹空了也一起删掉，不留半成品 */
  function cleanup(dir, files) {
    for (const f of files) {
      try {
        fs.unlinkSync(f);
      } catch (e) { /* ignore */ }
    }
    try {
      if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
    } catch (e) { /* ignore */ }
  }

  /** 下载一篇笔记；返回给任务与历史记录用的结果 */
  async function runNote(job, detail, prefs, opts) {
    const o = opts || {};
    const p = prefs || {};
    // 补下模式：指定上次下载的文件夹，文件夹里已有的文件不再重下
    const topUp = !!o.dir;
    const dir = topUp ? noteDirOf(o.dir) : noteDir(detail, p);
    const existing = topUp ? new Set(listDir(dir)) : null;
    const wantText = p.saveText !== false;
    const wantHtml = p.saveHtml !== false;
    const end = wantText || wantHtml ? 98 : 100;
    const files = [];
    const media = { video: '', images: [] };
    job.update({ text: topUp ? '检查已下载的文件' : '准备下载' });
    let quality;
    try {
      quality = detail.type === 'video'
        ? await runVideo(job, detail, dir, p, end, files, media, existing)
        : await runImages(job, detail, dir, p, end, files, media, { existing });
      job.throwIfCanceled();
    } catch (err) {
      cleanup(dir, files);
      throw err;
    }
    if (wantText) {
      const f = path.join(dir, '文案.txt');
      fs.writeFileSync(f, xhs.noteText(detail), 'utf8');
      files.push(f);
    }
    if (wantHtml) {
      const f = path.join(dir, 'index.html');
      fs.writeFileSync(f, xhs.noteHtml(detail, media), 'utf8');
      files.push(f);
    }
    job.update({ percent: 100, text: '完成' });
    return {
      path: dir,
      dir,
      files,
      size: listDir(dir).reduce((sum, n) => sum + fileSize(path.join(dir, n)), 0),
      quality,
      lives: media.images.filter((x) => x.live).length,
      liveMarks: Number(detail.liveMarks) || 0
    };
  }

  return { runNote, headers };
}

module.exports = { REFERER, historyKey, liveCount, createDownloader, sniffImageExt, fixImageExt };
