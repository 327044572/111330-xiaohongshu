/* 小红书下载 · 页面 */
(function () {
  'use strict';

  const { h, $, $$, clear, invoke, on, toast, modal, busy, handleError, formatBytes, formatDuration, toolPrompt } = Kit;

  const WEB = 'https://www.xiaohongshu.com';
  const REDNOTE_WEB = 'https://www.rednote.com';
  const LINK_HINT = /xiaohongshu\.com|rednote\.com|xhslink\.(com|cn)/i;
  const VERIFY_TITLES = {
    XHS_LOGIN: '需要登录账号',
    XHS_VERIFY: '站点要求安全验证'
  };

  const state = {
    results: [],
    profile: null,
    bloggers: [],
    settings: {},
    lastClip: '',
    ignoredClip: '',
    switchAfterLogin: false,
    parsing: false,
    profileLoading: false,
    jobs: null,
    history: null,
    settingsCtl: null,
    me: null,
    verifyUrl: '',
    verifySite: ''
  };

  // ---------------- 小工具 ----------------

  function param(url, name) {
    const m = new RegExp(`[?&]${name}=([^&#]*)`).exec(String(url || ''));
    if (!m) return '';
    try {
      return decodeURIComponent(m[1]);
    } catch (e) {
      return m[1];
    }
  }

  function siteOfUrl(url) {
    const s = String(url || '');
    if (/(?:^|\/\/|\.)rednote\.com(?:[/:?#]|$)/i.test(s)) return 'rednote';
    if (/(?:^|\/\/|\.)xiaohongshu\.com(?:[/:?#]|$)/i.test(s)) return 'cn';
    return '';
  }

  function siteLabel(site) {
    return site === 'rednote' ? 'Rednote' : '小红书';
  }

  function noteLink(note) {
    if (note.url) return note.url;
    const site = note.site === 'rednote' ? 'rednote' : 'cn';
    const q = note.token ? `?xsec_token=${encodeURIComponent(note.token)}&xsec_source=pc_user` : '';
    return site === 'rednote'
      ? `${REDNOTE_WEB}/zh/discovery/item/${encodeURIComponent(note.id)}${q}`
      : `${WEB}/explore/${encodeURIComponent(note.id)}${q}`;
  }

  /** 发给主进程的下载条目：只带重新打开笔记需要的字段 */
  function pickNote(note) {
    const author = note.author && typeof note.author === 'object' ? note.author.name : note.author;
    const site = note.site === 'rednote' || note.site === 'cn' ? note.site : (siteOfUrl(note.url) || state.settings.site || 'cn');
    return {
      id: note.id,
      site,
      token: note.token || '',
      source: param(note.url, 'xsec_source') || 'pc_user',
      title: note.title || '',
      cover: note.thumb || note.cover || '',
      type: note.type,
      author: author || ''
    };
  }

  function authorName(note) {
    return note.author && typeof note.author === 'object' ? note.author.name : (note.author || '');
  }

  function setText(sel, text) {
    const el = $(sel);
    if (el) el.textContent = text || '';
  }

  function show(sel, visible) {
    const el = $(sel);
    if (el) el.classList.toggle('kit-hidden', !visible);
  }

  function openExternal(url) {
    if (url) busy(null, () => invoke('kit:open.external', { url }));
  }

  /** 调用主进程：小红书要求登录 / 验证时弹出引导条，主动停止不算错误，其他错误照常提示 */
  function run(button, name, payload) {
    return busy(button, async () => {
      try {
        return await invoke(name, payload);
      } catch (err) {
        if (err && VERIFY_TITLES[err.code]) {
          showVerify(err.code, err.message);
          return undefined;
        }
        if (err && err.code === 'ABORTED') return undefined;
        throw err;
      }
    });
  }

  // ---------------- 登录与验证 ----------------

  /** 顶部徽标：已登录显示昵称，未登录显示「未登录」，读取失败/太慢显示「登录状态未知」 */
  function paintWhoami(me) {
    const el = $('#whoami');
    if (!el) return;
    if (!me) {
      el.className = 'kit-badge';
      el.textContent = '登录状态未知';
      el.title = '读取登录状态失败，点击重试';
      return;
    }
    // 有账号名字但没登录（比如保持器账号的登录失效）：写成「名字（未登录）」
    // 连名字都没读到又带错误（读超时、读不到 Cookie）：说明状态没查出来，写「未知」更准确
    if (!me.loggedIn && me.error && !me.name) {
      el.className = 'kit-badge';
      el.textContent = '登录状态未知';
      el.title = `读取登录状态失败：${me.error}，点击在插件里登录`;
      return;
    }
    el.className = `kit-badge ${me.loggedIn ? 'ok' : 'warn'}`;
    const prefix = (me.site || state.settings.site) === 'rednote' ? 'Rednote · ' : '';
    if (me.loggedIn) el.textContent = `${prefix}${me.name || '已登录'}`;
    else el.textContent = me.source === 'none' || !me.name ? `${prefix}未登录` : `${prefix}${me.name}（未登录）`;
    if (me.loggedIn) el.title = `解析和下载都用这个${siteLabel(me.site || state.settings.site)}账号的登录态，点击可以更换账号`;
    else if (me.error) el.title = `读取登录状态失败：${me.error}，点击在插件里登录`;
    else el.title = `${siteLabel(me.site || state.settings.site)}网页要登录后才能查看笔记，点击在插件里登录`;
  }

  // 后台查登录态要真的打开一次小红书网页，网络慢时可能要几十秒：先显示「读取中」，
  // 太久了就改成「登录状态未知」，等结果回来再换成最终状态，不能一直停在「登录状态读取中…」。
  const WHOAMI_SLOW_MS = 12000;
  let whoamiInFlight = null;
  let whoamiSlowTimer = null;
  let whoamiSeq = 0;

  function refreshWhoami(force) {
    if (whoamiInFlight && !force) return whoamiInFlight;
    const seq = ++whoamiSeq;
    clearTimeout(whoamiSlowTimer);
    whoamiSlowTimer = setTimeout(() => {
      if (seq !== whoamiSeq || !whoamiInFlight) return;
      const el = $('#whoami');
      if (!el) return;
      el.className = 'kit-badge';
      el.textContent = '登录状态未知';
      el.title = '读取登录状态有点慢，点击重试';
    }, WHOAMI_SLOW_MS);
    const p = invoke('whoami', { site: state.settings.site || 'cn' }).then((me) => {
      if (seq !== whoamiSeq) return null;
      state.me = me;
      paintWhoami(me);
      if (me.loggedIn && !$('#verify-banner').classList.contains('kit-hidden') && $('#verify-banner').dataset.code === 'XHS_LOGIN') {
        show('#verify-banner', false);
      }
      return me;
    }, (err) => {
      if (seq !== whoamiSeq) return null;
      state.me = null;
      paintWhoami(null);
      const el = $('#whoami');
      if (el) el.title = err && err.message ? `读取登录状态失败：${err.message}，点击重试` : '读取登录状态失败，点击重试';
      return null;
    }).then((me) => {
      if (seq === whoamiSeq) {
        clearTimeout(whoamiSlowTimer);
        whoamiInFlight = null;
      }
      return me;
    });
    whoamiInFlight = p;
    return p;
  }

  function showVerify(code, message, url) {
    state.verifyUrl = String(url || '');
    const site = (url && siteOfUrl(url)) || (state.settings.site === 'rednote' ? 'rednote' : 'cn');
    state.verifySite = site;
    const name = siteLabel(site);
    const sourceKey = site === 'rednote' ? 'rednoteAccountSource' : 'accountSource';
    const source = state.settings[sourceKey] || 'none';
    let tip = '';
    if (code === 'XHS_VERIFY') {
      tip = source === 'none' || source === 'plugin'
        ? `点右边的按钮打开${name}网页，在里面完成验证后关掉窗口再试；也可以稍等几分钟再试。`
        : `请在保持器里打开这个${name}账号完成验证后再试；也可以稍等几分钟再试。`;
    } else if (source === 'none') {
      tip = `请在「站点版本」和账号下拉框里选择${name}已登录账号，或点右边的按钮在插件里登录（国内版与 Rednote 登录态互相独立）。`;
    } else if (source === 'plugin') {
      tip = `插件里的${name}登录已经失效，点右边的按钮重新登录。`;
    } else {
      tip = `保持器里这个${name}账号的登录已经失效，请在保持器里重新登录；也可以点右边的按钮在插件里登录。`;
    }
    if (code === 'XHS_LOGIN') {
      tip += '（在插件里登录或用保持器账号后，外面的浏览器可能会掉线；要在软件里浏览、复制链接，点「在软件里打开网页」。）';
    }
    const banner = $('#verify-banner');
    banner.dataset.code = code;
    setText('#verify-title', code === 'XHS_VERIFY' ? `${name}要求安全验证` : `需要登录${name}`);
    setText('#verify-text', `${message || ''} ${tip}`.trim());
    setText('#verify-login', code === 'XHS_VERIFY' ? `打开${name}网页` : `在插件里登录${name}`);
    banner.classList.remove('kit-hidden');
  }

  async function maybeSwitchToPlugin() {
    if (!state.switchAfterLogin) return;
    try {
      const st = await invoke('kit:accounts.state');
      if (st && st.login && st.login.loggedIn) {
        state.switchAfterLogin = false;
        if ((st.source || 'none') === 'none') {
          await state.settingsCtl.save({ accountSource: 'plugin' });
          toast(`已改用插件内登录的${siteLabel(st.site || state.settings.site)}账号`, 'ok');
        }
        show('#verify-banner', false);
      }
    } catch (e) { /* ignore */ }
  }

  // ---------------- 笔记卡片 ----------------

  function noteTag(note) {
    if (note.type === 'video') return note.duration ? formatDuration(note.duration) : '视频';
    if (!note.images) return '图文';
    return `图文 ${note.images} 张${note.lives ? ` · 实况 ${note.lives}` : ''}`;
  }

  /**
   * 实况照片的角标：
   * - 已下载：文件夹里存了几个实况视频
   * - 没下全 / 页面标着实况但没取到视频流：提醒一下，免得以为「全部都是图片」
   */
  function liveBadge(note) {
    if (note.type === 'video') return null;
    const saved = Number(note.savedLives) || 0;
    const lives = Number(note.lives) || 0;
    const marks = Number(note.liveMarks) || 0;
    if (note.downloaded) {
      if (saved) return h('span', { class: 'kit-badge ok item-live', title: '文件夹里已经存了实况视频（01_实况.mp4）' }, `实况 ${saved}`);
      if (lives) return h('span', { class: 'kit-badge warn item-live', title: '这篇有实况照片，但文件夹里的实况视频不全或没有；重新下载时选「补下实况视频」就能补上' }, '缺实况');
      return null;
    }
    if (lives) return h('span', { class: 'kit-badge item-live', title: '这篇有实况照片，下载时会和图片一起存成 01_实况.mp4' }, `实况 ${lives}`);
    if (marks) return h('span', { class: 'kit-badge warn item-live', title: '页面标着是实况照片，但这次没取到视频流（可能被限制），只会下到图片' }, '实况取不到');
    return null;
  }

  function noteMeta(note) {
    const liked = note.stats ? note.stats.liked : note.liked;
    const date = String(note.publishTime || '').split(' ')[0];
    const meta = [note.site === 'rednote' ? 'Rednote' : '', authorName(note), date, liked && liked !== '0' ? `赞 ${liked}` : ''].filter(Boolean).join(' · ');
    return meta;
  }

  function noteCard(note, onToggle) {
    const cb = h('input', { type: 'checkbox', class: 'item-check', 'aria-label': '选择' });
    cb.checked = !!note.selected;
    const meta = noteMeta(note);
    const empty = h('div', { class: 'item-thumb-empty' }, note.type === 'video' ? '🎬' : '🖼️');
    // 列表用图片处理服务给的缩略图（带签名的网页封面地址在插件窗口里加载不出来）；
    // 还是加载失败就换成占位图，别留一块空白
    const thumb = note.thumb || note.cover || '';
    const img = thumb ? h('img', { src: thumb, referrerpolicy: 'no-referrer', alt: '', loading: 'lazy' }) : null;
    if (img) {
      img.addEventListener('error', () => {
        // 缩略图没取到就退回网页给的封面地址，再不行才显示占位图
        if (note.cover && img.src !== note.cover && !img.dataset.retried) {
          img.dataset.retried = '1';
          img.src = note.cover;
          return;
        }
        if (img.parentNode) img.replaceWith(empty);
      });
    }
    const card = h('div', { class: `item-card${note.selected ? ' selected' : ''}`, dataset: { id: note.id } },
      h('div', { class: 'item-thumb' },
        img || empty,
        h('span', { class: 'item-tag' }, noteTag(note)),
        liveBadge(note),
        note.sticky ? h('span', { class: 'kit-badge warn item-pin' }, '置顶') : null,
        note.downloaded ? h('span', { class: 'kit-badge ok item-done' }, '已下载') : null,
        cb),
      h('div', { class: 'item-body' },
        h('div', { class: 'item-title', title: note.desc || note.title }, note.title),
        h('div', { class: 'item-meta kit-muted', title: meta }, meta),
        h('div', { class: 'item-links' },
          h('button', {
            class: 'item-open',
            type: 'button',
            onClick: (e) => {
              e.stopPropagation();
              openExternal(noteLink(note));
            }
          }, '打开原页'),
          h('button', {
            class: 'item-open',
            type: 'button',
            title: '用当前登录账号在插件里打开这篇笔记',
            onClick: (e) => {
              e.stopPropagation();
              busy(null, () => invoke('browser.open', { url: noteLink(note), site: note.site || siteOfUrl(note.url) || (state.settings.site || 'cn') }));
            }
          }, '网页浏览'))));
    const set = (value, silent) => {
      note.selected = !!value;
      cb.checked = note.selected;
      card.classList.toggle('selected', note.selected);
      if (!silent) onToggle();
    };
    cb.addEventListener('change', () => set(cb.checked));
    card.addEventListener('click', (e) => {
      if (e.target !== cb) set(!note.selected);
    });
    return { card, set };
  }

  /**
   * 笔记列表卡片：解析结果和博主笔记共用。
   * opts: { badge, sub, extra: [按钮], footer, round }
   */
  function listCard(source, opts) {
    const o = opts || {};
    const setters = new Map();
    const countEl = h('span', { class: 'count' });
    const dlBtn = h('button', { class: 'kit-btn primary' }, '下载选中 ', countEl);
    const selected = () => source.items.filter((it) => it.selected);
    const update = () => {
      const n = selected().length;
      countEl.textContent = `(${n})`;
      dlBtn.disabled = n === 0;
    };
    const setAll = (fn) => {
      for (const it of source.items) {
        const set = setters.get(it);
        if (set) set(!!fn(it), true);
      }
      update();
    };
    dlBtn.addEventListener('click', () => startDownload(selected(), dlBtn, false));

    const cards = source.items.map((it) => {
      const c = noteCard(it, update);
      setters.set(it, c.set);
      return c.card;
    });
    const coverPh = h('div', { class: `source-cover placeholder${o.round ? ' round' : ''}` }, o.round ? '👤' : '📕');
    const coverImg = source.cover
      ? h('img', { class: `source-cover${o.round ? ' round' : ''}`, src: source.cover, referrerpolicy: 'no-referrer', alt: '' })
      : null;
    if (coverImg) coverImg.addEventListener('error', () => { if (coverImg.parentNode) coverImg.replaceWith(coverPh); });
    const cover = coverImg || coverPh;
    const toolbar = h('div', { class: 'kit-row source-tools' },
      h('button', { class: 'kit-btn sm ghost', onClick: () => setAll(() => true) }, '全选'),
      h('button', { class: 'kit-btn sm ghost', onClick: () => setAll(() => false) }, '全不选'),
      h('button', { class: 'kit-btn sm ghost', onClick: () => setAll((it) => !it.selected) }, '反选'),
      source.items.some((it) => it.downloaded)
        ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll((it) => !it.downloaded) }, '只选未下载')
        : null,
      source.items.some((it) => it.downloaded)
        ? h('button', {
          class: 'kit-btn sm ghost',
          title: '读取这些笔记，只补文件夹里缺的实况视频（早先版本只下到图片的用这个），图片、文案和离线网页不会重下',
          onClick: (e) => topUpDownload(e.currentTarget, source.items.filter((it) => it.downloaded))
        }, '补下实况')
        : null,
      ...(o.extra || []),
      h('span', { class: 'kit-spacer' }),
      dlBtn);
    const card = h('div', { class: 'kit-card source', dataset: { key: source.key } },
      h('div', { class: 'kit-card-header source-head' },
        cover,
        h('div', { class: 'kit-grow source-meta' },
          h('div', { class: 'source-title', title: source.title },
            h('span', { class: 'kit-badge brand' }, o.badge || '笔记'), ' ', source.title),
          h('div', { class: 'kit-muted source-sub', title: o.sub || '' }, o.sub || '')),
        source.url
          ? h('div', { class: 'kit-row nowrap' }, h('button', { class: 'kit-btn sm ghost', onClick: () => openExternal(source.url) }, '打开主页'))
          : null),
      h('div', { class: 'kit-card-body source-body' }, toolbar),
      source.items.length
        ? h('div', { class: 'grid-wrap' }, h('div', { class: 'item-grid' }, cards))
        : h('div', { class: 'list-empty kit-muted' }, o.emptyText || '没有读到笔记'),
      o.footer || null);
    update();
    return card;
  }

  // ---------------- 下载 ----------------

  /** 补下：只补已经下载过的笔记文件夹里缺的实况视频，不重下图片 */
  async function topUpDownload(button, items) {
    if (!items.length) {
      toast('列表里还没有已下载的笔记', 'warn');
      return;
    }
    const r = await run(button, 'download', { notes: items.map(pickNote), topUp: true });
    if (r && r.started) toast(`已加入 ${r.started} 个补下任务`, 'ok');
  }

  async function startDownload(items, button, force) {
    if (!items.length) {
      toast('请先勾选要下载的笔记', 'warn');
      return;
    }
    const r = await run(button, 'download', { notes: items.map(pickNote), force: !!force });
    if (!r) return;
    if (r.started) toast(`已加入 ${r.started} 个下载任务`, 'ok');
    if (r.skipped && r.skipped.length) {
      const noLive = r.skipped.filter((s) => !s.lives).length;
      const again = await modal({
        title: `${r.skipped.length} 篇已经下载过`,
        body: h('div', null,
          h('p', { style: { marginTop: 0 } }, '这些笔记之前已经下载过，文件也还在，所以跳过了：'),
          h('ul', { class: 'skip-list' }, r.skipped.slice(0, 8).map((s) => h('li', { class: 'kit-ellipsis', title: s.path }, s.title))),
          r.skipped.length > 8 ? h('div', { class: 'kit-muted' }, `……另有 ${r.skipped.length - 8} 篇`) : null,
          noLive
            ? h('p', { class: 'kit-muted', style: { marginBottom: 0 } }, `其中 ${noLive} 篇的文件夹里没有实况视频（早先版本只下了图片）。选「补下实况视频」会读取这些笔记，只补缺的实况 mp4，图片不会重下。`)
            : null),
        actions: [
          { text: '知道了', value: '' },
          { text: '补下实况视频', kind: 'primary', value: 'topup' },
          { text: '仍然重新下载', value: 'all' }
        ]
      });
      if (again === 'topup') {
        const r2 = await run(null, 'download', { notes: r.skipped.map((s) => s.note), topUp: true });
        if (r2 && r2.started) toast(`已加入 ${r2.started} 个补下任务`, 'ok');
      } else if (again === 'all') {
        const r2 = await run(null, 'download', { notes: r.skipped.map((s) => s.note), force: true });
        if (r2 && r2.started) toast(`已加入 ${r2.started} 个下载任务`, 'ok');
      }
    }
  }

  let marksTimer = null;
  function refreshMarksSoon() {
    clearTimeout(marksTimer);
    marksTimer = setTimeout(() => refreshMarks().catch(() => {}), 400);
  }

  async function refreshMarks() {
    const all = state.results.concat(state.profile ? state.profile.items : []);
    if (!all.length) return;
    const r = await invoke('downloaded', { ids: all.map((n) => n.id) });
    const ids = new Set((r && r.ids) || []);
    const lives = (r && r.lives) || {};
    let changed = false;
    for (const n of all) {
      const next = ids.has(n.id);
      const nextLives = Number(lives[n.id]) || 0;
      if (!!n.downloaded !== next || (Number(n.savedLives) || 0) !== nextLives) {
        n.downloaded = next;
        n.savedLives = nextLives;
        changed = true;
      }
    }
    if (changed) {
      renderResults();
      renderProfile();
    }
  }

  // ---------------- 链接解析 ----------------

  function setParsing(on) {
    state.parsing = on;
    show('#btn-parse-stop', on);
    $('#btn-paste').disabled = on;
  }

  async function parse(text) {
    if (state.parsing) return;
    const input = $('#input');
    const value = String(text !== undefined ? text : input.value).trim();
    if (!value) {
      toast('请先粘贴链接', 'warn');
      input.focus();
      return;
    }
    setParsing(true);
    setText('#parse-status', '解析中…');
    let result;
    try {
      result = await run($('#btn-parse'), 'parse', { text: value });
    } finally {
      setParsing(false);
    }
    if (!result) {
      setText('#parse-status', '');
      return;
    }
    const incoming = (result.notes || []).map((n) => Object.assign(n, { selected: !n.downloaded }));
    state.results = incoming.concat(state.results.filter((n) => !incoming.some((x) => x.id === n.id)));
    renderErrors(result.errors || []);
    renderResults();
    setText('#parse-status', incoming.length ? `解析完成：${incoming.length} 篇笔记` : '');
    const verify = (result.errors || []).find((e) => VERIFY_TITLES[e.code]);
    if (verify) showVerify(verify.code, verify.message, verify.url);
  }

  function renderErrors(errors) {
    const box = clear($('#errors'));
    if (!errors.length) return;
    box.append(h('div', { class: 'kit-banner danger' },
      h('div', { class: 'kit-grow' },
        h('strong', null, `${errors.length} 条没有解析成功`),
        h('ul', { class: 'error-list' }, errors.slice(0, 10).map((e) => h('li', null,
          e.input ? h('span', { class: 'kit-mono' }, e.input.length > 60 ? `${e.input.slice(0, 60)}…` : e.input) : null,
          e.input ? '：' : '', e.message,
          e.code === 'XHS_PROFILE' && e.url
            ? h('button', {
              class: 'kit-btn sm',
              onClick: () => {
                $('#profile-input').value = e.url;
                switchView('profile');
                loadProfile({ input: e.url });
              }
            }, '读取这个博主')
            : null,
          e.url
            ? h('button', {
              class: 'kit-btn sm ghost',
              title: '用当前登录账号在插件里打开这个网页，可以登录、验证或自己跳转地址',
              onClick: () => busy(null, () => invoke('browser.open', { url: e.url }))
            }, '在网页里打开')
            : null)))),
      h('button', { class: 'kit-btn sm ghost', onClick: () => clear(box) }, '关闭')));
  }

  function resultsSub(list) {
    const videos = list.filter((n) => n.type === 'video').length;
    const images = list.reduce((sum, n) => sum + (n.type === 'video' ? 0 : (n.images || 0)), 0);
    const lives = list.reduce((sum, n) => sum + (n.lives || 0), 0);
    return [`共 ${list.length} 篇`, videos ? `视频 ${videos} 篇` : '', list.length - videos ? `图文 ${list.length - videos} 篇（${images} 张图${lives ? `，${lives} 个实况` : ''}）` : '']
      .filter(Boolean).join(' · ');
  }

  function renderResults() {
    const box = clear($('#results'));
    show('#parse-empty', !state.results.length);
    if (!state.results.length) return;
    box.append(listCard({ key: 'parse', title: '解析结果', items: state.results }, {
      badge: '笔记',
      sub: resultsSub(state.results)
    }));
  }

  // ---------------- 博主 ----------------

  function setProfileLoading(on) {
    state.profileLoading = on;
    $('#btn-profile').disabled = on;
    $('#btn-follow').disabled = on;
    renderProfile();
    renderBloggers();
  }

  function applyProfile(r) {
    const same = state.profile && state.profile.user.id === r.user.id;
    const prev = new Map(same ? state.profile.items.map((n) => [n.id, n.selected]) : []);
    for (const n of r.notes) n.selected = prev.has(n.id) ? prev.get(n.id) : !n.downloaded;
    state.profile = {
      key: `profile:${r.user.id}`,
      site: r.site || (r.user && r.user.site) || 'cn',
      user: r.user,
      token: r.token || '',
      title: r.user.name,
      cover: r.user.avatar,
      url: r.user.url,
      items: r.notes,
      hasMore: !!r.hasMore,
      max: r.max || 300
    };
  }

  function profileStatus(r) {
    const p = state.profile;
    if (!p) return '';
    let text = `已读取 ${p.items.length} 篇`;
    if (!p.hasMore) text += p.items.length >= p.max ? `（已到设置的上限 ${p.max} 篇）` : '（全部）';
    if (r && r.stopped) text += '，已停止';
    if (r && r.loggedIn === false) text += '。未登录时小红书只显示一部分笔记，登录后可以读取更多';
    return text;
  }

  async function loadProfile(opts) {
    const o = opts || {};
    if (state.profileLoading) return;
    let payload;
    if (o.more) {
      if (!state.profile) return;
      payload = { userId: state.profile.user.id, site: state.profile.site, token: state.profile.token, more: true, have: state.profile.items.length, all: !!o.all };
    } else if (o.userId) {
      payload = { userId: o.userId, site: o.site || 'cn', token: o.token || '' };
    } else {
      const input = String(o.input || $('#profile-input').value).trim();
      if (!input) {
        toast('请输入博主主页链接', 'warn');
        $('#profile-input').focus();
        return;
      }
      payload = { input };
    }
    setText('#profile-status', o.more ? '正在加载更多…' : '读取中…');
    setProfileLoading(true);
    let r;
    try {
      r = await run(o.button || null, 'profile', payload);
    } finally {
      setProfileLoading(false);
    }
    if (!r) {
      setText('#profile-status', profileStatus());
      return;
    }
    applyProfile(r);
    renderProfile();
    renderBloggers();
    setText('#profile-status', profileStatus(r));
  }

  function profileSub(p) {
    const u = p.user || {};
    return [
      u.redId ? `小红书号 ${u.redId}` : '',
      u.fans ? `粉丝 ${u.fans}` : '',
      u.liked ? `获赞与收藏 ${u.liked}` : '',
      u.ipLocation ? `IP 属地 ${u.ipLocation}` : '',
      u.desc || ''
    ].filter(Boolean).join(' · ');
  }

  function isSaved(userId) {
    return state.bloggers.some((b) => b.userId === userId);
  }

  function renderProfile() {
    const box = clear($('#profile-result'));
    const p = state.profile;
    show('#profile-empty', !p && !state.profileLoading);
    if (!p) return;
    const saved = isSaved(p.user.id);
    const followBtn = h('button', { class: 'kit-btn sm ghost' }, saved ? '✓ 已收藏' : '收藏博主');
    followBtn.disabled = saved || state.profileLoading;
    followBtn.addEventListener('click', () => addBlogger({ user: p.user, token: p.token }, followBtn));
    let footer = null;
    if (state.profileLoading) {
      const stopBtn = h('button', { class: 'kit-btn' }, '停止读取');
      stopBtn.addEventListener('click', () => busy(stopBtn, () => invoke('profile.stop')));
      footer = h('div', { class: 'kit-card-body load-more' }, stopBtn);
    } else if (p.hasMore) {
      const moreBtn = h('button', { class: 'kit-btn' }, '加载更多');
      moreBtn.addEventListener('click', () => loadProfile({ more: true }));
      const allBtn = h('button', { class: 'kit-btn ghost', title: `一直往下翻，最多 ${p.max} 篇` }, '全部加载');
      allBtn.addEventListener('click', () => loadProfile({ more: true, all: true }));
      footer = h('div', { class: 'kit-card-body load-more' }, moreBtn, allBtn);
    }
    box.append(listCard(p, {
      badge: '博主',
      round: true,
      sub: profileSub(p),
      extra: [followBtn],
      footer,
      emptyText: '这个博主还没有可以查看的笔记'
    }));
  }

  // ---------------- 收藏的博主 ----------------

  async function addBlogger(payload, button) {
    const r = await run(button, 'bloggers.add', payload);
    if (!r) return;
    state.bloggers = r.bloggers || [];
    if (r.profile) applyProfile(r.profile);
    renderBloggers();
    renderProfile();
    if (r.profile) setText('#profile-status', profileStatus(r.profile));
    const name = (payload.user && payload.user.name) || (r.profile && r.profile.user.name) || '博主';
    toast(r.existed ? `已更新「${name}」的信息` : `已收藏「${name}」`, 'ok');
  }

  async function followFromInput() {
    const input = $('#profile-input').value.trim();
    if (!input) {
      if (state.profile) {
        await addBlogger({ user: state.profile.user, token: state.profile.token }, $('#btn-follow'));
        return;
      }
      toast('请输入博主主页链接', 'warn');
      $('#profile-input').focus();
      return;
    }
    setText('#profile-status', '读取中…');
    setProfileLoading(true);
    try {
      await addBlogger({ input }, $('#btn-follow'));
    } finally {
      setProfileLoading(false);
    }
    if (!state.profile) setText('#profile-status', '');
  }

  async function removeBlogger(b, button) {
    const ok = await modal({
      title: '移除收藏',
      body: h('p', { style: { margin: 0 } }, `确定不再收藏「${b.name}」吗？已经下载的文件不会删除。`),
      actions: [
        { text: '取消', value: false },
        { text: '移除', kind: 'danger', value: true }
      ]
    });
    if (!ok) return;
    const list = await run(button, 'bloggers.remove', { userId: b.userId });
    if (!list) return;
    state.bloggers = list;
    renderBloggers();
    renderProfile();
  }

  function renderBloggers() {
    const box = clear($('#bloggers'));
    const list = state.bloggers;
    setText('#blogger-sub', list.length ? `${list.length} 个，点「查看笔记」读取最新笔记` : '');
    if (!list.length) {
      box.append(h('div', { class: 'list-empty kit-muted' }, '还没有收藏博主。读取博主笔记后点「收藏博主」，以后点一下就能看到他的新笔记。'));
      return;
    }
    const activeId = state.profile ? state.profile.user.id : '';
    box.append(h('div', { class: 'blogger-list' }, list.map((b) => {
      const viewBtn = h('button', { class: 'kit-btn sm primary' }, '查看笔记');
      viewBtn.disabled = state.profileLoading;
      viewBtn.addEventListener('click', () => {
        $('#profile-input').value = '';
        loadProfile({ userId: b.userId, site: b.site || 'cn', token: b.token });
      });
      const removeBtn = h('button', { class: 'kit-btn sm ghost' }, '移除');
      removeBtn.addEventListener('click', () => removeBlogger(b, removeBtn));
      const meta = [b.site === 'rednote' ? 'Rednote' : '', b.redId ? `小红书号 ${b.redId}` : '', b.fans ? `粉丝 ${b.fans}` : ''].filter(Boolean).join(' · ');
      const avatarPh = h('div', { class: 'blogger-avatar placeholder' }, '👤');
      const avatarImg = b.avatar
        ? h('img', { class: 'blogger-avatar', src: b.avatar, referrerpolicy: 'no-referrer', alt: '' })
        : null;
      if (avatarImg) avatarImg.addEventListener('error', () => { if (avatarImg.parentNode) avatarImg.replaceWith(avatarPh); });
      return h('div', { class: `blogger${b.userId === activeId ? ' active' : ''}`, dataset: { id: b.userId } },
        avatarImg || avatarPh,
        h('div', { class: 'blogger-main' },
          h('div', { class: 'blogger-name', title: b.name }, b.name),
          meta ? h('div', { class: 'blogger-meta kit-muted' }, meta) : null,
          b.desc ? h('div', { class: 'blogger-desc kit-muted', title: b.desc }, b.desc) : null),
        h('div', { class: 'blogger-actions' }, viewBtn, removeBtn));
    })));
  }

  // ---------------- 剪贴板 ----------------

  async function checkClipboard() {
    if (!state.settings.watchClipboard) return;
    let text = '';
    try {
      text = String(await invoke('kit:clipboard.read') || '').trim();
    } catch (e) {
      return;
    }
    if (!text || text.length > 5000 || !LINK_HINT.test(text)) return;
    if (text === state.lastClip || text === state.ignoredClip) return;
    if ($('#input').value.includes(text)) return;
    state.lastClip = text;
    setText('#clip-text', `剪贴板里有${siteLabel(siteOfUrl(text) || state.settings.site)}链接：${text.length > 80 ? `${text.slice(0, 80)}…` : text}`);
    show('#clip-banner', true);
  }

  // ---------------- 下载任务列表 ----------------
  // 按「下载中 → 等待中 → 已结束」排，正在下载的永远在最前面；
  // 顶部可以只看下载中 / 等待中 / 失败的任务，进度条上直接写百分比、已下载大小和速度。

  const JOB_STATE_TEXT = { queued: '等待中', running: '下载中', done: '已完成', error: '失败', canceled: '已取消' };
  const JOB_STATE_BADGE = { queued: 'warn', running: 'brand', done: 'ok', error: 'danger', canceled: '' };
  const JOB_FILTERS = [
    { id: 'all', text: '全部', match: () => true },
    { id: 'running', text: '下载中', match: (j) => j.state === 'running' },
    { id: 'queued', text: '等待中', match: (j) => j.state === 'queued' },
    { id: 'error', text: '失败', match: (j) => j.state === 'error' }
  ];
  const JOB_ICONS = { video: '🎬', audio: '🎵', image: '🖼️', text: '📄', live: '🔴' };

  function jobIcon(job) {
    const box = h('div', { class: 'kit-job-cover' }, JOB_ICONS[job.kind] || '📦');
    if (!job.cover) return box;
    const img = h('img', { class: 'kit-job-cover', src: job.cover, referrerpolicy: 'no-referrer', alt: '' });
    img.addEventListener('error', () => { if (img.parentNode) img.replaceWith(box); });
    return img;
  }

  function jobActions(job) {
    const btn = (text, fn, cls) => {
      const b = h('button', { class: `kit-btn sm ${cls || 'ghost'}` }, text);
      b.addEventListener('click', () => busy(null, fn));
      return b;
    };
    const r = job.result || {};
    const out = [];
    if (job.state === 'queued' || job.state === 'running') {
      if (job.stop && job.stop.name) out.push(btn(job.stop.text || '停止', () => invoke(job.stop.name, job.stop.payload || {})));
      else out.push(btn('取消', () => invoke('kit:jobs.cancel', { id: job.id })));
      return out;
    }
    if (job.state === 'done') {
      if (r.path) {
        out.push(btn('打开', () => invoke('kit:open.path', { path: r.path })));
        out.push(btn('定位', () => invoke('kit:reveal', { path: r.path })));
      } else if (r.dir) {
        out.push(btn('打开文件夹', () => invoke('kit:open.dir', { dir: r.dir })));
      }
    }
    if ((job.state === 'error' || job.state === 'canceled') && job.retry && job.retry.name) {
      out.push(btn('重试', () => invoke('jobs.retry', { id: job.id })));
    }
    if (job.state === 'error' && job.code === 'TOOL_MISSING' && job.toolName) {
      out.push(btn('安装组件', () => toolPrompt(job.toolName), 'primary'));
    }
    out.push(btn('移除', () => invoke('kit:jobs.remove', { id: job.id })));
    return out;
  }

  function jobRow(job, pick) {
    const pct = Math.max(0, Math.min(100, Math.floor(Number(job.percent) || 0)));
    const running = job.state === 'running';
    const queued = job.state === 'queued';
    // 已结束的任务才能勾选批量重试 / 移除；下载中、等待中的要单个操作
    const selectable = !!pick && !running && !queued;
    let check = null;
    if (selectable) {
      check = h('input', { type: 'checkbox', class: 'job-check', title: '选中这个任务，可以一起重试或移除' });
      check.checked = pick.selected.has(job.id);
      check.addEventListener('change', () => {
        if (check.checked) pick.selected.add(job.id);
        else pick.selected.delete(job.id);
        pick.onChange();
      });
    }
    // 直播录制没有总长度，进度条一直走动画；等待中的也走动画，表示还没开始
    const endless = queued || (job.kind === 'live' && running);
    const bar = h('div', {
      class: `kit-progress${job.state === 'done' ? ' ok' : ''}${job.state === 'error' ? ' danger' : ''}${endless ? ' indeterminate' : ''}`
    }, h('i', { style: { width: `${job.state === 'done' ? 100 : pct}%` } }));
    const progress = h('div', { class: 'job-progress-line' }, bar,
      running && !endless ? h('span', { class: 'job-percent' }, `${pct}%`) : null);
    const meta = [h('span', { class: `kit-badge ${JOB_STATE_BADGE[job.state] || ''}` }, JOB_STATE_TEXT[job.state] || job.state)];
    if (running) {
      if (job.total) meta.push(h('span', null, `${formatBytes(job.received || 0)} / ${formatBytes(job.total)}`));
      if (job.speed) meta.push(h('span', null, `${formatBytes(job.speed)}/s`));
    }
    if (job.text && job.state !== 'done') meta.push(h('span', { class: 'kit-ellipsis' }, job.text));
    if (job.state === 'done' && job.result) {
      const r = job.result;
      if (r.size) meta.push(h('span', null, formatBytes(r.size)));
      if (r.path || r.dir) meta.push(h('span', { class: 'kit-ellipsis', title: r.path || r.dir }, r.path || r.dir));
    }
    return h('div', { class: `kit-job${queued ? ' waiting' : ''}${selectable ? ' selectable' : ''}`, dataset: { id: job.id } },
      check,
      jobIcon(job),
      h('div', { class: 'kit-job-main' },
        h('div', { class: 'kit-job-title', title: job.title }, job.title),
        job.state === 'error' ? null : progress,
        h('div', { class: 'kit-job-meta' }, meta),
        job.state === 'error' ? h('div', { class: 'kit-job-error', title: job.error }, job.error) : null),
      h('div', { class: 'kit-job-actions' }, jobActions(job)));
  }

  /** 下载中 → 等待中 → 已结束；同组里正在下载的按开始时间从早到晚，结束的按最新的在前 */
  function jobOrder(state) {
    return state === 'running' ? 0 : state === 'queued' ? 1 : 2;
  }

  function sortJobs(list) {
    return list.slice().sort((a, b) => {
      const d = jobOrder(a.state) - jobOrder(b.state);
      if (d) return d;
      const t = Number(a.createdAt) || 0;
      const u = Number(b.createdAt) || 0;
      return jobOrder(a.state) < 2 ? t - u : u - t;
    });
  }

  /**
   * 任务列表：自己渲染，能按状态筛选、正在下载的排最前。
   * @returns {{ refresh, count(): {active, total}, clearFinished }}
   */
  async function mountJobs(container, options) {
    const o = options || {};
    const jobs = new Map();
    let filter = 'all';
    // 批量操作：勾选已结束的任务，一起重试或移除
    const selected = new Set();
    const pick = { selected, onChange: () => render() };
    const selectedJobs = () => Array.from(jobs.values()).filter((j) => selected.has(j.id));
    const canRetry = (j) => (j.state === 'error' || j.state === 'canceled') && j.retry && j.retry.name;
    const bar = $('#job-filters');
    const buttons = JOB_FILTERS.map((f) => {
      const btn = h('button', { class: 'kit-btn sm', dataset: { filter: f.id }, title: `只看${f.text === '全部' ? '所有任务' : f.text + '的任务'}` });
      btn.addEventListener('click', () => {
        filter = f.id;
        render();
      });
      if (bar) bar.append(btn);
      return { f, btn };
    });
    const stat = () => {
      const c = { all: jobs.size, running: 0, queued: 0, error: 0 };
      for (const j of jobs.values()) if (c[j.state] !== undefined) c[j.state] += 1;
      c.active = c.running + c.queued;
      return c;
    };
    /** 批量操作栏：全选当前筛选里的已结束任务，重试选中、移除选中 */
    const jobBatch = (ended) => {
      const picked = selectedJobs();
      const retryables = picked.filter(canRetry);
      const all = ended.length > 0 && ended.every((j) => selected.has(j.id));
      const some = ended.some((j) => selected.has(j.id));
      const box = h('input', { type: 'checkbox', class: 'job-check', title: '选中当前筛选里所有已结束的任务' });
      box.checked = all;
      box.indeterminate = !all && some;
      box.addEventListener('change', () => {
        if (box.checked) for (const j of ended) selected.add(j.id);
        else for (const j of ended) selected.delete(j.id);
        render();
      });
      const retryBtn = h('button', {
        class: 'kit-btn sm',
        disabled: !retryables.length,
        title: retryables.length ? '把选中的失败 / 已取消任务重新提交一次' : '选中的任务里没有可以重试的'
      }, `重试选中${retryables.length ? ` (${retryables.length})` : ''}`);
      retryBtn.addEventListener('click', () => busy(retryBtn, async () => {
        const picks = selectedJobs().filter(canRetry);
        let ok = 0;
        const failed = [];
        for (const j of picks) {
          try {
            await invoke('jobs.retry', { id: j.id });
            selected.delete(j.id);
            ok += 1;
          } catch (e) {
            failed.push(`${j.title}：${(e && e.message) || e}`);
          }
        }
        await refresh();
        if (failed.length) toast(`重新提交了 ${ok} 个，${failed.length} 个没提交成功：${failed[0]}`, 'danger', 4000);
        else if (ok) toast(`已重新提交 ${ok} 个任务`, 'ok');
      }));
      const removeBtn = h('button', {
        class: 'kit-btn sm',
        disabled: !picked.length,
        title: '从任务列表移除选中的任务；已经下载好的文件不会被删除'
      }, `移除选中${picked.length ? ` (${picked.length})` : ''}`);
      removeBtn.addEventListener('click', () => busy(removeBtn, async () => {
        const picks = selectedJobs();
        for (const j of picks) {
          await invoke('kit:jobs.remove', { id: j.id });
          selected.delete(j.id);
        }
        await refresh();
        if (picks.length) toast(`已移除 ${picks.length} 个任务，下载好的文件不受影响`, 'ok');
      }));
      return h('div', { class: 'job-batch' },
        h('label', { class: 'job-batch-all' }, box, filter === 'error' ? '全选失败' : '全选当前'),
        h('span', { class: 'job-batch-count' }, picked.length ? `已选 ${picked.length} 个任务` : '勾选任务后可以一起重试或移除'),
        h('span', { class: 'kit-spacer' }),
        retryBtn,
        removeBtn,
        picked.length ? h('button', { class: 'kit-btn sm ghost', onClick: () => { selected.clear(); render(); } }, '取消选择') : null);
    };
    const render = () => {
      const c = stat();
      for (const { f, btn } of buttons) {
        btn.textContent = `${f.text} ${c[f.id] || 0}`;
        btn.classList.toggle('primary', filter === f.id);
        btn.classList.toggle('ghost', filter !== f.id);
      }
      clear(container);
      const cur = JOB_FILTERS.find((f) => f.id === filter) || JOB_FILTERS[0];
      const list = sortJobs(Array.from(jobs.values()).filter((j) => cur.match(j)));
      const ended = list.filter((j) => j.state !== 'queued' && j.state !== 'running');
      if (ended.length || selected.size) container.append(jobBatch(ended));
      if (!list.length) {
        const empty = jobs.size
          ? { icon: '🔍', title: '这类任务还没有', text: `现在是「${cur.text}」筛选，换个筛选看看所有任务。` }
          : { icon: '📥', title: o.emptyTitle || '还没有任务', text: o.emptyText || '解析并开始下载后，进度会显示在这里。' };
        container.append(h('div', { class: 'kit-empty' },
          h('div', { class: 'kit-empty-icon' }, empty.icon),
          h('div', { class: 'kit-empty-title' }, empty.title),
          h('div', null, empty.text)));
      } else {
        container.append(h('div', { class: 'kit-jobs' }, list.map((j) => jobRow(j, pick))));
      }
      if (typeof o.onChange === 'function') o.onChange({ active: c.active, total: jobs.size });
    };
    let scheduled = false;
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      const run = () => {
        if (!scheduled) return;
        scheduled = false;
        render();
      };
      requestAnimationFrame(run);
      // 窗口被遮挡或最小化时 requestAnimationFrame 会暂停，列表和计数靠定时器兜底
      setTimeout(run, 250);
    };
    on('job', (job) => {
      if (!job || !job.id) return;
      jobs.set(job.id, job);
      schedule();
      if (job.state === 'done') toast(`已完成：${job.title}`, 'ok');
      if (job.state === 'error') {
        if (job.code === 'TOOL_MISSING' && job.toolName) toolPrompt(job.toolName);
        else toast(`失败：${job.title}`, 'danger');
      }
    });
    const refresh = async () => {
      const list = await invoke('kit:jobs.list');
      jobs.clear();
      for (const j of list) jobs.set(j.id, j);
      // 已经不在列表里的任务不用再算进「已选」
      for (const id of Array.from(selected)) if (!jobs.has(id)) selected.delete(id);
      render();
    };
    container.addEventListener('click', (e) => {
      const btn = e.target.closest && e.target.closest('.kit-btn');
      if (btn && /移除|重试|取消|停止/.test(btn.textContent)) setTimeout(refresh, 60);
    });
    await refresh();
    return {
      refresh,
      count: () => {
        const c = stat();
        return { active: c.active, total: jobs.size };
      },
      clearFinished: async () => {
        await invoke('kit:jobs.clear');
        await refresh();
      }
    };
  }

  // ---------------- 启动 ----------------

  function applySettings(s) {
    state.settings = s;
    setText('#max-profile', String(s.maxProfileNotes || 300));
  }

  let switchView = () => {};

  async function main() {
    await Kit.init();
    const tabs = $$('.kit-tab');
    switchView = (view) => {
      const tab = tabs.find((t) => t.dataset.view === view);
      if (tab) tab.click();
    };
    Kit.tabs(document, (view) => {
      if (view === 'history' && state.history) state.history.refresh().catch(() => {});
    });

    state.settingsCtl = await Kit.bindSettings(document);
    applySettings(state.settingsCtl.get());
    // 先查登录态：后面挂账号选择、任务列表、历史都还要调后台，排在它们后面时
    // 网络一慢徽标就会一直停在「登录状态读取中…」
    const initialWhoami = refreshWhoami();
    on('settings', (s) => {
      const prev = state.settings;
      applySettings(s);
      if (prev.site !== s.site || prev.accountSource !== s.accountSource || prev.rednoteAccountSource !== s.rednoteAccountSource) {
        refreshWhoami(prev.site !== s.site);
      }
    });
    on('accounts', () => {
      refreshWhoami();
      maybeSwitchToPlugin();
    });
    on('parse-progress', (p) => {
      if (p && p.total) setText('#parse-status', p.total > 1 ? `正在解析第 ${p.index}/${p.total} 个链接…` : '正在打开笔记…');
    });
    on('profile-progress', (p) => {
      if (state.profileLoading && p && p.loaded) setText('#profile-status', `正在往下翻… 已读取 ${p.loaded} 篇`);
    });
    on('job', (job) => {
      if (job && job.state === 'done') refreshMarksSoon();
    });
    on('bloggers', (list) => {
      state.bloggers = Array.isArray(list) ? list : [];
      renderBloggers();
      if (!state.profileLoading) renderProfile();
    });
    // 浏览窗口里点「解析当前」：网址和结果都从这里过来，直接铺到「链接下载」页
    on('browser-parse', (p) => {
      if (!p) return;
      switchView('parse');
      if (p.state === 'start') {
        setParsing(true);
        setText('#parse-status', '正在解析网页里的笔记…');
        return;
      }
      setParsing(false);
      if (p.state !== 'done') {
        setText('#parse-status', '');
        toast(`没能解析：${p.message || '未知原因'}`, 'danger', 6000);
        return;
      }
      const incoming = (p.notes || []).map((n) => Object.assign(n, { selected: !n.downloaded }));
      state.results = incoming.concat(state.results.filter((n) => !incoming.some((x) => x.id === n.id)));
      renderErrors(p.errors || []);
      renderResults();
      setText('#parse-status', incoming.length ? `从网页解析完成：${incoming.length} 篇笔记` : '');
      const verify = (p.errors || []).find((e) => VERIFY_TITLES[e.code]);
      if (verify) showVerify(verify.code, verify.message, verify.url);
    });

    await Kit.mountAccountPicker($('#account'));
    state.jobs = await mountJobs($('#jobs'), {
      emptyText: '勾选笔记点「下载选中」后，进度会显示在这里。',
      onChange: (c) => {
        const el = $('#job-count');
        el.textContent = c.active ? String(c.active) : '';
        el.classList.toggle('kit-hidden', !c.active);
      }
    });
    state.history = await Kit.mountHistory($('#history'), { emptyText: '下载完成的笔记会记在这里，也用来判断是否重复下载。' });

    $('#btn-parse').addEventListener('click', () => parse());
    $('#input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) parse();
    });
    $('#btn-paste').addEventListener('click', () => busy($('#btn-paste'), async () => {
      const text = String(await invoke('kit:clipboard.read') || '').trim();
      if (!text) {
        toast('剪贴板是空的', 'warn');
        return;
      }
      $('#input').value = text;
      await parse(text);
    }));
    $('#btn-parse-stop').addEventListener('click', () => busy($('#btn-parse-stop'), () => invoke('parse.stop')));
    $('#btn-clear').addEventListener('click', () => {
      state.results = [];
      renderErrors([]);
      renderResults();
      setText('#parse-status', '');
    });
    // 用当前登录账号打开当前站点网页：输入框里有链接就打开那条，没有就开首页
    $('#btn-browser').addEventListener('click', () => busy($('#btn-browser'), () => {
      const link = (String($('#input').value).match(/https?:\/\/[^\s"'<>，。]+/i) || [''])[0];
      return invoke('browser.open', { url: link, site: (link && siteOfUrl(link)) || (state.settings.site || 'cn') });
    }));
    $('#btn-profile').addEventListener('click', () => loadProfile({}));
    $('#profile-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') loadProfile({});
    });
    $('#btn-follow').addEventListener('click', () => followFromInput());
    $('#whoami').style.cursor = 'pointer';
    $('#whoami').addEventListener('click', () => {
      if (whoamiInFlight) {
        toast('正在读取登录状态…', 'info', 1400);
        return;
      }
      // 已登录：跳到账号选择，可以换账号；未登录 / 读取失败：直接打开插件里的小红书登录窗口
      if (state.me && state.me.loggedIn) {
        switchView('parse');
        $('#account').scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      state.switchAfterLogin = true;
      busy(null, () => invoke('kit:login.open'));
    });
    $('#verify-login').addEventListener('click', () => {
      // 验证 / 打不开：用同一个登录态在网页里处理，处理完关掉窗口重新解析
      if ($('#verify-banner').dataset.code === 'XHS_VERIFY') {
        busy($('#verify-login'), () => invoke('browser.open', { url: state.verifyUrl }));
        return;
      }
      state.switchAfterLogin = true;
      busy($('#verify-login'), () => invoke('kit:login.open', state.verifySite ? { site: state.verifySite } : undefined));
    });
    $('#verify-close').addEventListener('click', () => show('#verify-banner', false));
    $('#btn-clear-jobs').addEventListener('click', () => busy(null, () => state.jobs.clearFinished()));
    $('#btn-reset-dir').addEventListener('click', () => busy(null, () => state.settingsCtl.save({ downloadDir: '' })));
    $('#clip-parse').addEventListener('click', () => {
      show('#clip-banner', false);
      $('#input').value = state.lastClip;
      parse(state.lastClip);
    });
    $('#clip-ignore').addEventListener('click', () => {
      state.ignoredClip = state.lastClip;
      show('#clip-banner', false);
    });
    window.addEventListener('focus', () => checkClipboard());

    renderResults();
    renderProfile();
    state.bloggers = await invoke('bloggers.list');
    renderBloggers();
    const me = await initialWhoami;
    if (me && !me.loggedIn && !me.error) showVerify('XHS_LOGIN', '小红书网页要登录后才能查看笔记。');
    checkClipboard();
    window.__xhsReady = true;
  }

  main().catch((err) => {
    handleError(err);
    window.__xhsReady = true;
  });
})();
