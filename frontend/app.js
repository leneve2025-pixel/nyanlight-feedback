(function () {
  'use strict';

  var CATS = [
    {code:'AVE', glyph:'✦', name:'想法', desc:'功能建议、体验优化与内容提案', pri:'P3'},
    {code:'BVE', glyph:'⚠', name:'严重问题', desc:'核心功能不可用、数据错误', pri:'P1'},
    {code:'CVE', glyph:'◈', name:'非严重问题', desc:'局部异常、样式瑕疵、小故障', pri:'P2'},
    {code:'DVE', glyph:'⛨', name:'重大安全事故', desc:'数据泄露、越权、服务中断', pri:'P0'},
    {code:'EVE', glyph:'⚙', name:'后端安全事故', desc:'接口越权、注入、配置泄露', pri:'P0'},
    {code:'FVE', glyph:'◇', name:'前端安全事故', desc:'XSS、CSRF、前端信息暴露', pri:'P0'},
    {code:'GVE', glyph:'☁', name:'上游问题', desc:'Render / Cloudflare 等第三方', pri:'P0'}
  ];
  var SITES = ['小海的博客', 'Nyanlight 知识星域'];
  var STATUS = ['待审核','已确认','处理中','已修复','已关闭','无法复现','重复反馈','不予处理'];
  var PRIORITIES = ['P0','P1','P2','P3'];

  var reports = [], comments = [];
  var auth = null;          // {role, id, nickname, avatar, username?}
  var githubEnabled = false;
  var microsoftEnabled = false;
  var userMode = 'login';
  var invites = [];
  var monitorData = null;

  var ui = { status:'全部', category:'全部', site:'全部', sort:'new', query:'', detailId:'', view:'home' };
  var reviewFilter = '待审核';
  var adminTab = 'review';
  var draftTimer = null, toastTimer = null;
  var confirmCb = null;

  /* ---------------- helpers ---------------- */
  function $(id){ return document.getElementById(id); }
  function h(tag, cls, text){
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }
  function setText(el, text){ if (el) el.textContent = String(text); }
  function safe(v){ return String(v === undefined || v === null ? '' : v); }
  function val(row, key){ return row[key] === undefined || row[key] === null ? '' : row[key]; }
  function num(v){ var n = Number(v); return isFinite(n) ? n : 0; }
  function toast(msg){
    var t = $('toast'); if (!t) return;
    t.textContent = msg; t.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function(){ t.classList.remove('show'); }, 2600);
  }
  function initialOf(name){
    var s = safe(name).trim();
    return s ? s.charAt(0).toUpperCase() : 'X';
  }
  function paintAvatar(el, name, url){
    if (!el) return;
    el.innerHTML = '';
    el.classList.add('avatar');
    var u = safe(url);
    if (u) {
      var img = document.createElement('img');
      img.src = u; img.alt = safe(name) || '头像'; img.referrerPolicy = 'no-referrer'; img.loading = 'lazy';
      img.onerror = function(){ el.innerHTML = ''; el.textContent = initialOf(name); };
      el.appendChild(img);
    } else {
      el.textContent = initialOf(name);
    }
  }
  function fmtDate(v){
    if (!v) return '—';
    var d = new Date(v);
    if (isNaN(d.getTime())) return String(v).slice(0, 16);
    try {
      return d.toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
    } catch (e) { return String(v).slice(0, 16); }
  }
  function fmtAgo(ts){
    if (!ts) return '尚未检测';
    var s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return s + ' 秒前';
    return Math.round(s / 60) + ' 分钟前';
  }
  function catOf(code){
    for (var i=0;i<CATS.length;i++) if (CATS[i].code === code) return CATS[i];
    return CATS[0];
  }
  function siteOf(r){
    var s = safe(val(r, '站点'));
    return SITES.indexOf(s) >= 0 ? s : SITES[0];
  }
  function isAdmin(){ return !!(auth && auth.role === 'admin'); }
  function copyText(text, okMsg){
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function(){ toast(okMsg || '已复制'); }).catch(function(){ toast(text); });
    } else { toast(text); }
  }

  /* ---------------- api ---------------- */
  function api(path, opts){
    var o = opts || {};
    var init = { method: o.method || 'GET', headers: {} };
    if (o.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(o.body);
    }
    return fetch(path, init).then(function(res){
      return res.json().catch(function(){ return {}; }).then(function(data){
        if (!res.ok) throw new Error((data && data.error) || ('请求失败 (' + res.status + ')'));
        return data;
      });
    });
  }
  function loadData(){
    return api('/api/bootstrap').then(function(data){
      reports = data.reports || [];
      comments = data.comments || [];
      auth = data.auth || null;
      githubEnabled = Boolean(data.githubEnabled);
      microsoftEnabled = Boolean(data.microsoftEnabled);
      applyStats(data.stats || {});
      renderStates();
    }).catch(function(err){
      console.error('[api] 加载失败:', err);
      reports = []; comments = [];
      renderStates();
      toast('数据加载失败，请检查网络后刷新');
    });
  }
  function loadStats(){
    api('/api/stats').then(applyStats).catch(function(){});
  }
  function applyStats(m){
    setText($('statTotal'), typeof m.total === 'number' ? m.total : reports.length);
    setText($('statFixed'), typeof m.fixed === 'number' ? m.fixed : '—');
    setText($('statVotes'), typeof m.votes === 'number' ? m.votes : '—');
  }
  function patchReport(r, payload, okMsg){
    return api('/api/reports/' + encodeURIComponent(r._id), {method:'PATCH', body: payload})
      .then(function(data){
        for (var i=0;i<reports.length;i++) if (reports[i]._id === data.report._id) reports[i] = data.report;
        renderHome(); renderList();
        if (ui.view === 'detail') renderDetail();
        if (ui.view === 'admin') renderAdmin();
        loadStats();
        if (okMsg) toast(okMsg);
        return data;
      })
      .catch(function(err){ toast('操作失败：' + err.message); throw err; });
  }

  /* ---------------- account / auth modal ---------------- */
  function renderAccount(){
    var box = $('accountArea'); if (!box) return;
    box.innerHTML = '';
    document.body.setAttribute('data-role', auth ? auth.role : 'guest');
    if (!auth) {
      var b = h('button','btn btn-primary btn-sm','登录');
      b.addEventListener('click', function(){ openAuth('choose'); });
      box.appendChild(b);
    } else {
      var btn = h('button','acct-btn');
      var av = h('span','avatar');
      av.style.width = '32px'; av.style.height = '32px'; av.style.fontSize = '13px';
      paintAvatar(av, auth.nickname, auth.avatar);
      btn.appendChild(av);
      btn.appendChild(h('span','acct-name', auth.nickname));
      btn.appendChild(h('span','role-tag' + (auth.role === 'admin' ? ' admin' : ''), auth.role === 'admin' ? '管理员' : 'USER'));
      btn.addEventListener('click', openMe);
      box.appendChild(btn);
    }
    Array.prototype.forEach.call(document.querySelectorAll('.admin-only'), function(el){
      el.classList.toggle('hidden', !isAdmin());
    });
  }

  function showPanel(name){
    ['choose','user','admin','register','me'].forEach(function(p){
      var el = $('panel' + p.charAt(0).toUpperCase() + p.slice(1));
      if (el) el.classList.toggle('hidden', p !== name);
    });
    ['userMsg','adminMsg','regMsg','meMsg'].forEach(function(id){ setText($(id), ''); });
  }
  function openAuth(panel){
    $('authModal').classList.remove('hidden');
    if (panel === 'user') { syncQqUi(); setText($('userMsg'), ''); }
    if (panel === 'admin') { syncQqUi(); setText($('adminMsg'), ''); }
    showPanel(panel || 'choose');
  }
  function closeAuth(){ $('authModal').classList.add('hidden'); }
  function syncQqUi(){
    var cu = $('ghUserBtn'), ca = $('ghAdminBtn'), ms = $('msUserBtn'), ma = $('msAdminBtn'), box = $('userLocalBox');
    if (cu) cu.classList.toggle('hidden', !githubEnabled);
    if (ca) ca.classList.toggle('hidden', !githubEnabled);
    if (ms) ms.classList.toggle('hidden', !microsoftEnabled);
    if (ma) ma.classList.toggle('hidden', !microsoftEnabled);
    if (box) box.classList.toggle('hidden', githubEnabled || microsoftEnabled);
  }
  function setUserMode(mode){
    userMode = mode === 'register' ? 'register' : 'login';
    var reg = userMode === 'register';
    if ($('userTabLogin')) $('userTabLogin').classList.toggle('on', !reg);
    if ($('userTabRegister')) $('userTabRegister').classList.toggle('on', reg);
    if ($('userNickWrap')) $('userNickWrap').classList.toggle('hidden', !reg);
    if ($('userAccBtn')) $('userAccBtn').textContent = reg ? '注册并登录' : '登录';
    if ($('userAccPwd')) $('userAccPwd').setAttribute('autocomplete', reg ? 'new-password' : 'current-password');
    setText($('userMsg'), '');
  }
  function doUserAuth(){
    var username = $('userAccName').value.trim();
    var pwd = $('userAccPwd').value;
    var nick = $('userAccNick') ? $('userAccNick').value.trim() : '';
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) { setText($('userMsg'), '用户名需为 3-20 位字母、数字或下划线'); return; }
    if (pwd.length < 6 || pwd.length > 64) { setText($('userMsg'), '密码长度需为 6-64 位'); return; }
    var btn = $('userAccBtn'); if (btn.disabled) return;
    var reg = userMode === 'register';
    btn.disabled = true; btn.textContent = reg ? '注册中...' : '登录中...';
    var path = reg ? '/api/auth/register' : '/api/auth/login';
    var body = reg ? {username: username, password: pwd, nickname: nick} : {username: username, password: pwd};
    api(path, {method:'POST', body: body}).then(function(){
      btn.disabled = false; setUserMode(userMode);
      closeAuth(); toast(reg ? '注册成功，已登录' : '登录成功');
      $('userAccPwd').value = '';
      loadData().then(function(){ if (ui.view === 'submit') renderSubmitGate(); });
    }).catch(function(err){
      btn.disabled = false; btn.textContent = reg ? '注册并登录' : '登录';
      setText($('userMsg'), err.message || '操作失败');
    });
  }
  function setBindBtn(btn, provider, on, enabled, label){
    if (!btn) return;
    btn.classList.toggle('hidden', !enabled);
    btn.textContent = on ? ('解绑 ' + label) : ('绑定 ' + label);
    btn.classList.toggle('btn-danger', on);
    btn.classList.toggle('btn-tonal', !on);
  }
  function openMe(){
    if (!auth) { openAuth('choose'); return; }
    setText($('meName'), auth.nickname);
    var providerLabel = auth.provider === 'github' ? 'GitHub 账号' : (auth.provider === 'microsoft' ? 'Microsoft 账号' : ('用户名 @' + (auth.username || auth.nickname || 'local')));
    setText($('meRole'), auth.role === 'admin' ? ('管理员 · @' + (auth.username || 'admin')) : ('USER · ' + providerLabel));
    paintAvatar($('meAvatar'), auth.nickname, auth.avatar);
    $('meAdminBtn').classList.toggle('hidden', auth.role !== 'admin');
    var isUser = auth.role === 'user';
    var b = auth.bindings || {};
    setBindBtn($('meBindGhBtn'), 'github', !!b.github, isUser && githubEnabled, 'GitHub');
    setBindBtn($('meBindMsBtn'), 'microsoft', !!b.microsoft, isUser && microsoftEnabled, 'Microsoft');
    $('meBindBtn').classList.toggle('hidden', auth.role !== 'admin');
    $('authModal').classList.remove('hidden');
    showPanel('me');
  }
  function handleUserBind(provider){
    if (!auth || auth.role !== 'user') return;
    var b = auth.bindings || {};
    if (b[provider]) {
      confirmDialog('解绑 ' + (provider === 'github' ? 'GitHub' : 'Microsoft'), '解绑后该' + (provider === 'github' ? ' GitHub' : ' Microsoft') + '账号将不能用于登录当前账号。', '解绑', function(){
        api('/api/auth/unbind', {method:'POST', body:{provider: provider}}).then(function(){
          toast('已解绑'); loadData().then(function(){ openMe(); });
        }).catch(function(err){ setText($('meMsg'), '解绑失败：' + err.message); });
      });
      return;
    }
    var enabled = provider === 'github' ? githubEnabled : microsoftEnabled;
    if (!enabled) { setText($('meMsg'), (provider === 'github' ? 'GitHub' : 'Microsoft') + ' 登录尚未配置'); return; }
    location.href = '/api/auth/' + provider + '/start?intent=binduser';
  }

  function doLocalLogin(){
    var nick = $('localNick').value.trim();
    if (!nick) { setText($('userMsg'), '请输入昵称'); return; }
    var btn = $('localLoginBtn'); btn.disabled = true;
    api('/api/auth/local', {method:'POST', body:{nickname: nick}}).then(function(){
      btn.disabled = false; closeAuth(); toast('登录成功，欢迎 ' + nick);
      loadData().then(function(){ if (ui.view === 'submit') renderSubmitGate(); });
    }).catch(function(err){ btn.disabled = false; setText($('userMsg'), err.message); });
  }
  function doAdminLogin(){
    var username = $('adminUser').value.trim();
    var pwd = $('adminPwd').value;
    if (!pwd) { setText($('adminMsg'), '请输入密码'); return; }
    var btn = $('adminLoginBtn'); if (btn.disabled) return;
    btn.disabled = true; btn.textContent = '验证中...';
    api('/api/admin/login', {method:'POST', body:{username: username, password: pwd}}).then(function(){
      btn.disabled = false; btn.textContent = '登录';
      closeAuth(); toast('管理员登录成功');
      loadData().then(function(){ go('admin'); });
    }).catch(function(err){
      btn.disabled = false; btn.textContent = '登录';
      setText($('adminMsg'), err.message || '账号或密码错误');
    });
  }
  function doRegister(){
    var invite = $('regInvite').value.trim();
    var username = $('regUser').value.trim();
    var pwd = $('regPwd').value;
    if (!invite || !username || !pwd) { setText($('regMsg'), '请填写邀请码、用户名和密码'); return; }
    var btn = $('regBtn'); if (btn.disabled) return;
    btn.disabled = true; btn.textContent = '注册中...';
    api('/api/admin/register', {method:'POST', body:{invite: invite, username: username, password: pwd}}).then(function(){
      btn.disabled = false; btn.textContent = '注册并登录';
      closeAuth(); toast('注册成功，已登录管理员');
      $('regInvite').value = ''; $('regUser').value = ''; $('regPwd').value = '';
      loadData().then(function(){ go('admin'); });
    }).catch(function(err){
      btn.disabled = false; btn.textContent = '注册并登录';
      setText($('regMsg'), err.message || '注册失败');
    });
  }
  function doLogout(){
    api('/api/auth/logout', {method:'POST'}).catch(function(){}).then(function(){
      auth = null; closeAuth(); toast('已退出登录');
      loadData().then(function(){ if (ui.view === 'admin' || ui.view === 'review') go('home'); });
    });
  }

  /* ---------------- confirm modal ---------------- */
  function confirmDialog(title, text, okLabel, onOk){
    setText($('confirmTitle'), title);
    setText($('confirmText'), text);
    setText($('confirmOk'), okLabel || '确认');
    confirmCb = onOk;
    $('confirmModal').classList.remove('hidden');
  }
  function closeConfirm(){ $('confirmModal').classList.add('hidden'); confirmCb = null; }

  /* ---------------- options ---------------- */
  function renderOptions(){
    var sf = $('catFilter'); if (!sf) return;
    var stf = $('siteFilter');
    if (stf) {
      stf.innerHTML = '';
      var allSite = h('option','','全部站点'); allSite.value = '全部'; stf.appendChild(allSite);
      SITES.forEach(function(site){ var o = h('option','', site); o.value = site; stf.appendChild(o); });
      stf.value = ui.site;
    }
    sf.innerHTML = '';
    var allc = h('option','','全部分类'); allc.value = '全部'; sf.appendChild(allc);
    CATS.forEach(function(c){ var o = h('option','', c.code + ' ' + c.name); o.value = c.code; sf.appendChild(o); });
    sf.value = ui.category;
    var ps = $('prioSelect'); ps.innerHTML = '';
    PRIORITIES.forEach(function(p){
      var o = h('option','', p + ({P0:' 紧急',P1:' 高',P2:' 中',P3:' 低'}[p]));
      o.value = p; ps.appendChild(o);
    });
    var se = $('statusEdit'); se.innerHTML = '';
    STATUS.forEach(function(s){ var o = h('option','', s); o.value = s; se.appendChild(o); });
    renderChips(); renderCatPick(); restoreDraft(); updateIdPreview();
  }

  /* ---------------- rendering ---------------- */
  function renderStates(){
    renderAccount();
    renderCats(); renderChips(); renderHome(); renderList();
    renderSubmitGate(); renderHomeStatus();
    if (ui.view === 'detail') renderDetail();
    if (ui.view === 'status') renderStatus();
    if (ui.view === 'admin') renderAdmin();
  }
  function countByCode(code){
    var n = 0;
    reports.forEach(function(r){ if (safe(val(r,'编号')).indexOf(code) === 0) n++; });
    return n;
  }
  function renderCats(){
    var grid = $('catGrid'); grid.innerHTML = '';
    CATS.forEach(function(c){
      var card = h('button','cat cat-' + c.code);
      card.type = 'button';
      card.appendChild(h('span','ci', c.glyph));
      var body = h('div','cbody');
      body.appendChild(h('div','ccode', c.code));
      body.appendChild(h('h3','', c.name));
      body.appendChild(h('p','', c.desc));
      card.appendChild(body);
      card.appendChild(h('span','count', countByCode(c.code) + ' 条'));
      card.addEventListener('click', function(){ ui.category = c.code; ui.status = '全部'; renderChips(); go('reports'); });
      grid.appendChild(card);
    });
  }
  function renderChips(){
    var box = $('statusChips'); box.innerHTML = '';
    ['全部'].concat(STATUS).forEach(function(s){
      var b = h('button','chip-btn' + (ui.status === s ? ' on' : ''), s);
      b.type = 'button';
      b.addEventListener('click', function(){ ui.status = s; renderChips(); renderList(); });
      box.appendChild(b);
    });
  }
  function filtered(){
    var q = ui.query.toLowerCase();
    var out = reports.filter(function(r){
      var okS = ui.status === '全部' || safe(val(r,'状态')) === ui.status;
      var okC = ui.category === '全部' || safe(val(r,'编号')).indexOf(ui.category) === 0;
      var okT = ui.site === '全部' || siteOf(r) === ui.site;
      var hay = (safe(val(r,'标题')) + ' ' + safe(val(r,'编号')) + ' ' + safe(val(r,'报告人')) + ' ' + safe(val(r,'详细描述')) + ' ' + siteOf(r)).toLowerCase();
      return okS && okC && okT && (!q || hay.indexOf(q) >= 0);
    });
    out.sort(function(a,b){
      if (ui.sort === 'votes') return num(val(b,'票数')) - num(val(a,'票数'));
      var da = new Date(val(a,'提交时间')).getTime() || 0;
      var db2 = new Date(val(b,'提交时间')).getTime() || 0;
      return ui.sort === 'old' ? da - db2 : db2 - da;
    });
    return out;
  }
  function ticketCard(r){
    var code = safe(val(r,'编号')).slice(0,3);
    var c = catOf(code);
    var st = safe(val(r,'状态')) || '待审核';
    var row = h('button','ticket t-' + c.code);
    row.type = 'button';
    row.appendChild(h('span','ti', c.glyph));
    var main = h('span','tmain');
    main.appendChild(h('span','ttitle', val(r,'标题')));
    var meta = h('span','tmeta');
    meta.appendChild(h('span','mono', val(r,'编号')));
    meta.appendChild(h('span','pill site-pill', siteOf(r)));
    meta.appendChild(h('span','pill st-' + st, st));
    meta.appendChild(h('span','', fmtDate(val(r,'提交时间'))));
    meta.appendChild(h('span','', '👁 ' + num(val(r,'浏览量'))));
    main.appendChild(meta);
    row.appendChild(main);
    var side = h('span','tside');
    side.appendChild(h('span','tvotes', '▲ ' + num(val(r,'票数'))));
    side.appendChild(h('span','pill pri-' + safe(val(r,'优先级')), val(r,'优先级')));
    row.appendChild(side);
    row.addEventListener('click', function(){ openDetail(r._id); });
    return row;
  }
  function emptyBox(msg, sub){
    var d = h('div','state');
    d.appendChild(h('div','big','✧'));
    d.appendChild(h('b','', msg));
    if (sub) d.appendChild(h('span','', sub));
    return d;
  }
  function renderHome(){
    var box = $('homeList'); box.innerHTML = '';
    if (!reports.length) { box.appendChild(emptyBox('还没有工单', '登录后提交第一条反馈吧')); return; }
    var sorted = reports.slice().sort(function(a,b){
      return (new Date(val(b,'提交时间')).getTime() || 0) - (new Date(val(a,'提交时间')).getTime() || 0);
    });
    for (var i=0;i<sorted.length && i<5;i++) box.appendChild(ticketCard(sorted[i]));
  }
  function renderList(){
    var box = $('reportList'); box.innerHTML = '';
    var arr = filtered();
    setText($('listCount'), '共 ' + arr.length + ' 条工单');
    if (!arr.length) { box.appendChild(emptyBox(ui.query ? '没有匹配的工单' : '暂无符合条件的工单', '换个筛选条件试试，或提交一条新反馈')); return; }
    var frag = document.createDocumentFragment();
    arr.forEach(function(r){ frag.appendChild(ticketCard(r)); });
    box.appendChild(frag);
  }

  /* ---------------- status monitor ---------------- */
  function loadStatus(){
    return api('/api/status').then(function(d){
      monitorData = d;
      renderHomeStatus();
      if (ui.view === 'status') renderStatus();
    }).catch(function(err){ console.error('[status] 加载失败:', err); });
  }
  function renderHomeStatus(){
    var box = $('homeStatus'); if (!box) return;
    box.innerHTML = '';
    var targets = (monitorData && monitorData.targets) || [];
    if (!targets.length) {
      var d = h('div','ms-card');
      d.appendChild(h('span','s-dot pending'));
      d.appendChild(h('div'));
      d.firstChild.nextSibling.appendChild(h('b','', '等待首次检测…'));
      box.appendChild(d); return;
    }
    targets.forEach(function(t){
      var card = h('button','ms-card'); card.type = 'button';
      card.appendChild(h('span','s-dot ' + t.state));
      var tx = h('div');
      tx.appendChild(h('b','', t.name));
      var sub = t.state === 'up' ? ('在线 · ' + t.latencyMs + ' ms') : (t.state === 'down' ? '离线' : '检测中');
      tx.appendChild(h('small','', sub));
      card.appendChild(tx);
      card.addEventListener('click', function(){ go('status'); });
      box.appendChild(card);
    });
  }
  function renderStatus(){
    var box = $('statusCards'); if (!box) return;
    box.innerHTML = '';
    var d = monitorData;
    if (!d) { box.appendChild(emptyBox('状态加载中…', '')); return; }
    setText($('statusMeta'), '每 ' + d.intervalSec + ' 秒自动检测 · 最近检测 ' + fmtAgo(d.lastRunAt));
    (d.targets || []).forEach(function(t){
      var card = h('div','s-card');
      var top = h('div','s-top');
      top.appendChild(h('span','s-dot ' + t.state));
      top.appendChild(h('span','s-name', t.name));
      var stText = t.state === 'up' ? '在线' : (t.state === 'down' ? '离线' : '检测中');
      top.appendChild(h('span','s-state ' + t.state, stText));
      card.appendChild(top);
      card.appendChild(h('div','s-url', t.url));
      var m = h('div','s-metrics');
      var m1 = h('div'); m1.appendChild(h('b','', t.state === 'pending' ? '—' : (t.latencyMs + ' ms'))); m1.appendChild(h('span','','响应延迟')); m.appendChild(m1);
      var m2 = h('div'); m2.appendChild(h('b','', t.uptimePct + '%')); m2.appendChild(h('span','','近期在线率')); m.appendChild(m2);
      card.appendChild(m);
      var bars = h('div','s-bars');
      var hist = (t.history || []).slice(-30);
      for (var i=0;i<30;i++) {
        var hb = h('i');
        var rec = hist[i - (30 - hist.length)];
        if (!rec) hb.className = 'empty';
        else if (rec[1] === 1) hb.style.height = Math.max(4, Math.min(26, Math.round(rec[2] / 40) + 6)) + 'px';
        else hb.className = 'bad';
        bars.appendChild(hb);
      }
      card.appendChild(bars);
      card.appendChild(h('div','s-foot', '上次检测：' + fmtAgo(t.lastCheck) + (t.code ? (' · HTTP ' + t.code) : '')));
      box.appendChild(card);
    });
    setText($('statusFoot'), d.site + ' · 服务已运行 ' + Math.floor(d.uptimeSec / 60) + ' 分钟 · 存储：' + (d.storage === 'github' ? 'GitHub' : '本地文件'));
  }

  /* ---------------- detail ---------------- */
  function openDetail(id){ ui.detailId = id; location.hash = '#/detail/' + encodeURIComponent(id); }
  function currentReport(){
    for (var i=0;i<reports.length;i++) if (reports[i]._id === ui.detailId) return reports[i];
    return null;
  }
  function verdictOf(st){
    if (st === '已修复') return {cls:'ok', text:'✔ 审核结论：已修复，感谢你的反馈！'};
    if (st === '已关闭') return {cls:'ok', text:'✔ 审核结论：已关闭（已验证修复或不再跟进）'};
    if (st === '无法复现') return {cls:'no', text:'✖ 审核结论：暂无法复现，请补充复现步骤或环境信息'};
    if (st === '重复反馈') return {cls:'no', text:'✖ 审核结论：重复反馈，已合并至原工单'};
    if (st === '不予处理') return {cls:'no', text:'✖ 审核结论：不予处理（不符合反馈范围）'};
    if (st === '处理中') return {cls:'wait', text:'… 审核结论：处理中，修复后将在此告知'};
    if (st === '已确认') return {cls:'wait', text:'… 审核结论：已确认，等待修复'};
    return {cls:'', text:'… 等待管理员审核'};
  }
  function defaultVerdict(status){
    if (status === '已修复') return '经审核，该问题已修复，感谢你的反馈。';
    if (status === '已确认') return '你的反馈已确认，我们将尽快安排处理。';
    if (status === '处理中') return '该问题正在处理中，修复后会在这里同步。';
    if (status === '已关闭') return '该工单已关闭。';
    if (status === '无法复现') return '暂时无法复现该问题，请补充复现步骤或环境信息。';
    if (status === '重复反馈') return '该反馈与已有工单重复，已合并处理。';
    if (status === '不予处理') return '经评估，该反馈不在处理范围内。';
    return '经审核，该问题尚未修复，我们会继续跟进。';
  }
  function renderDetail(){
    var r = currentReport();
    if (!r) {
      setText($('dTitle'), '工单不存在或已被删除');
      setText($('dReporter'), '—'); setText($('dMeta'), '—');
      $('dBody').innerHTML = ''; $('cmtList').innerHTML = ''; $('dVerdict').className = 'verdict hidden';
      $('adminTools').classList.add('hidden');
      return;
    }
    var c = catOf(safe(val(r,'编号')).slice(0,3));
    var st = safe(val(r,'状态')) || '待审核';
    setText($('crumbId'), val(r,'编号'));
    setText($('dSite'), '反馈对象：' + siteOf(r));
    var ds = $('dStatus'); ds.textContent = c.code + ' ' + c.name + ' · ' + st; ds.className = 'pill st-' + st;
    var dp = $('dPri'); dp.textContent = '优先级 ' + val(r,'优先级'); dp.className = 'pill pri-' + safe(val(r,'优先级'));
    setText($('dId'), val(r,'编号'));
    setText($('dTitle'), val(r,'标题'));
    paintAvatar($('dAvatar'), val(r,'报告人'), val(r,'报告人头像'));
    setText($('dReporter'), safe(val(r,'报告人')));
    setText($('dMeta'), c.name + '星球 · ' + fmtDate(val(r,'提交时间')) + ' · ' + num(val(r,'浏览量')) + ' 次阅读');
    var dv = $('dVerdict');
    var vd = verdictOf(st);
    dv.className = 'verdict' + (vd.cls ? ' ' + vd.cls : '');
    dv.textContent = vd.text;

    var body = $('dBody'); body.innerHTML = '';
    var isPublic = val(r,'是否公开') !== false;
    if (!isPublic) {
      body.appendChild(h('div','sec-badge','⛨ 私密披露中 · 细节已脱敏'));
      body.appendChild(h('p','', '该工单属于安全类反馈，修复前不公开利用细节，维护者已收到通知。'));
    }
    body.appendChild(h('h2','','问题说明'));
    body.appendChild(h('p','', val(r,'详细描述') || '（未填写描述）'));
    if (val(r,'复现步骤')) { body.appendChild(h('h2','','复现步骤')); body.appendChild(h('p','', val(r,'复现步骤'))); }
    if (val(r,'期望结果')) { body.appendChild(h('h2','','期望 / 实际结果')); body.appendChild(h('p','', val(r,'期望结果'))); }
    if (val(r,'环境信息')) { body.appendChild(h('h2','','环境信息')); body.appendChild(h('p','', val(r,'环境信息'))); }
    body.appendChild(h('div','note', '编号规则：' + val(r,'编号') + ' — 类别 ' + c.code + '，日期取自提交日，同日同类追加序号。'));

    var re = $('reactions'); re.innerHTML = '';
    ['❤️','👍','😮','😂','🔥','🎉','🙌','😿'].forEach(function(emo){
      var b = h('button', emo); b.type = 'button';
      if (localStorage.getItem('xpax_react_' + ui.detailId + '_' + emo)) b.classList.add('on');
      b.addEventListener('click', function(){
        var k = 'xpax_react_' + ui.detailId + '_' + emo;
        if (localStorage.getItem(k)) { localStorage.removeItem(k); b.classList.remove('on'); }
        else { localStorage.setItem(k,'1'); b.classList.add('on'); }
      });
      re.appendChild(b);
    });
    setText($('voteNum'), num(val(r,'票数')));
    setText($('favNum'), num(val(r,'收藏数')));
    var voted = !!localStorage.getItem('xpax_voted_' + ui.detailId);
    $('btnVote').disabled = voted;
    $('btnVote').textContent = (voted ? '▲ 已点赞 ' : '▲ 点赞 ') + num(val(r,'票数'));
    var faved = !!localStorage.getItem('xpax_fav_' + ui.detailId);
    $('btnFav').textContent = faved ? '★' : '☆';
    $('btnFav2').textContent = (faved ? '★ 已收藏 ' : '☆ 收藏 ') + num(val(r,'收藏数'));
    $('statusEdit').value = st;
    $('btnFeature').textContent = val(r,'精华') ? '✦ 已设精华' : '✦ 设为精华';
    $('btnPin').textContent = val(r,'置顶') ? '⇧ 已置顶' : '⇧ 置顶';
    $('adminTools').classList.toggle('hidden', !isAdmin());
    renderComments(); renderPager(); bumpView(r);
  }
  function renderPager(){
    var arr = filtered();
    var realIdx = -1;
    for (var i=0;i<arr.length;i++) if (arr[i]._id === ui.detailId) realIdx = i;
    var prev = $('prevReport'), next = $('nextReport');
    prev.disabled = true; next.disabled = true;
    prev.textContent = '← 没有了'; next.textContent = '没有了 →';
    if (realIdx > 0) {
      var p = arr[realIdx-1]; prev.disabled = false;
      prev.textContent = '← ' + safe(val(p,'标题')).slice(0,16);
      prev.onclick = function(){ openDetail(p._id); };
    }
    if (realIdx >= 0 && realIdx < arr.length-1) {
      var n = arr[realIdx+1]; next.disabled = false;
      next.textContent = safe(val(n,'标题')).slice(0,16) + ' →';
      next.onclick = function(){ openDetail(n._id); };
    }
  }
  function renderComments(){
    var box = $('cmtList'); box.innerHTML = '';
    var r = currentReport();
    var code = safe(val(r || {},'编号'));
    var list = comments.filter(function(c){ return safe(val(c,'工单编号')) === code; });
    setText($('cmtCount'), list.length);
    if (!list.length) {
      var e = h('div','state');
      e.appendChild(h('div','big','💬'));
      e.appendChild(h('b','','还没有评论，来抢沙发吧'));
      box.appendChild(e);
    } else {
      list.forEach(function(c){
        var d = h('div','cmt');
        var av = h('span','avatar'); av.style.width='36px'; av.style.height='36px'; av.style.fontSize='14px';
        paintAvatar(av, val(c,'作者'), val(c,'作者头像'));
        d.appendChild(av);
        var b = h('div','cb');
        var n = h('div','cn');
        n.appendChild(document.createTextNode(safe(val(c,'作者'))));
        if (val(c,'是否官方')) n.appendChild(h('span','official-tag','官方'));
        n.appendChild(h('span','', fmtDate(val(c,'提交时间'))));
        b.appendChild(n);
        b.appendChild(h('div','ct', val(c,'内容')));
        d.appendChild(b);
        box.appendChild(d);
      });
    }
    var form = $('cform');
    form.innerHTML = '';
    if (!auth) {
      var hint = h('div','cform-hint');
      hint.appendChild(document.createTextNode('登录后才能评论 · '));
      var lb = h('button','', '登录'); lb.type = 'button';
      lb.addEventListener('click', function(){ openAuth('choose'); });
      hint.appendChild(lb);
      form.appendChild(hint);
    } else {
      var ta = h('textarea'); ta.id = 'cmtText'; ta.maxLength = 500; ta.placeholder = '写下你的想法（500 字以内）';
      var sb = h('button','btn btn-primary','发表评论'); sb.id = 'cmtSubmit'; sb.type = 'button';
      sb.addEventListener('click', function(){ submitComment(sb, ta); });
      form.appendChild(ta); form.appendChild(sb);
    }
  }
  function submitComment(btn, ta){
    var r = currentReport(); if (!r) return;
    var text = (ta.value || '').trim();
    if (!text) { toast('写点什么再发表吧'); return; }
    if (text.length > 500) { toast('评论最多 500 字'); return; }
    btn.disabled = true; btn.textContent = '发表中...';
    api('/api/reports/' + encodeURIComponent(r._id) + '/comments', {method:'POST', body:{'内容': text}})
      .then(function(){ ta.value = ''; btn.disabled = false; btn.textContent = '发表评论'; toast('评论已发表'); loadData(); })
      .catch(function(err){ btn.disabled = false; btn.textContent = '发表评论'; toast('发表失败：' + err.message); });
  }
  function bumpView(r){
    var k = 'xpax_viewed_' + r._id;
    if (localStorage.getItem(k)) return;
    localStorage.setItem(k,'1');
    api('/api/reports/' + encodeURIComponent(r._id), {method:'PATCH', body:{inc:{'浏览量':1}}})
      .then(function(data){ if (data.report) { r['浏览量'] = data.report['浏览量']; } })
      .catch(function(){ localStorage.removeItem(k); });
  }
  function confirmDelete(r){
    if (!r) return;
    confirmDialog('删除工单', '确认删除工单 ' + safe(val(r,'编号')) + '《' + safe(val(r,'标题')) + '》？关联评论会一并删除，此操作不可恢复。', '删除工单', function(){
      api('/api/reports/' + encodeURIComponent(r._id), {method:'DELETE'}).then(function(){
        toast('已删除工单 ' + safe(val(r,'编号')));
        if (ui.detailId === r._id) { ui.detailId = ''; go('reports'); }
        loadData();
      }).catch(function(err){ toast('删除失败：' + err.message); });
    });
  }

  /* ---------------- admin panel ---------------- */
  function renderAdmin(){
    if (!isAdmin()) { if (ui.view === 'admin') go('home'); return; }
    setText($('adminWho'), auth.nickname + '（@' + (auth.username || 'admin') + '）');
    Array.prototype.forEach.call(document.querySelectorAll('#adminTabs button'), function(b){
      b.classList.toggle('on', b.getAttribute('data-tab') === adminTab);
    });
    if (adminTab === 'review') renderReview();
    else if (adminTab === 'invites') renderInvites();
    else renderAdmins();
  }
  function renderReview(){
    var pane = $('adminPane'); pane.innerHTML = '';
    var chipRow = h('div','chip-scroll');
    ['待审核','已确认','处理中','已修复','已关闭','全部'].forEach(function(s){
      var b = h('button','chip-btn' + (reviewFilter === s ? ' on' : ''), s);
      b.type = 'button';
      b.addEventListener('click', function(){ reviewFilter = s; renderReview(); });
      chipRow.appendChild(b);
    });
    pane.appendChild(chipRow);
    var list = reports.filter(function(r){ return reviewFilter === '全部' || safe(val(r,'状态')) === reviewFilter; });
    list.sort(function(a,b){
      var pa = safe(val(a,'状态')) === '待审核' ? 0 : 1;
      var pb = safe(val(b,'状态')) === '待审核' ? 0 : 1;
      if (pa !== pb) return pa - pb;
      return (new Date(val(b,'提交时间')).getTime() || 0) - (new Date(val(a,'提交时间')).getTime() || 0);
    });
    if (!list.length) { pane.appendChild(emptyBox('该状态下暂无工单', '')); return; }
    list.forEach(function(r){ pane.appendChild(reviewCard(r)); });
  }
  function reviewCard(r){
    var st = safe(val(r,'状态')) || '待审核';
    var card = h('div','rev');
    var head = h('div','rev-head');
    head.appendChild(h('span','mono', val(r,'编号')));
    head.appendChild(h('span','pill site-pill', siteOf(r)));
    head.appendChild(h('span','pill st-' + st, st));
    head.appendChild(h('span','pill pri-' + safe(val(r,'优先级')), val(r,'优先级')));
    head.appendChild(h('span','tiny', '报告人：' + safe(val(r,'报告人')) + ' · ' + fmtDate(val(r,'提交时间'))));
    card.appendChild(head);
    card.appendChild(h('h4','', val(r,'标题')));
    card.appendChild(h('div','desc', safe(val(r,'详细描述')).slice(0, 260) + (safe(val(r,'详细描述')).length > 260 ? '…' : '')));
    var actions = h('div','rev-actions');
    var sel = h('select');
    STATUS.forEach(function(s){ var o = h('option','', s); o.value = s; sel.appendChild(o); });
    sel.value = st;
    var ta = h('textarea'); ta.maxLength = 300; ta.placeholder = '审核结论通知（将作为官方评论发送给用户）';
    ta.value = defaultVerdict(st);
    sel.addEventListener('change', function(){ ta.value = defaultVerdict(sel.value); });
    var btn = h('button','btn btn-primary btn-sm','审核并通知'); btn.type = 'button';
    btn.addEventListener('click', function(){
      if (btn.disabled) return;
      btn.disabled = true; btn.textContent = '审核中...';
      var newStatus = sel.value;
      var verdict = ta.value.trim() || defaultVerdict(newStatus);
      api('/api/reports/' + encodeURIComponent(r._id), {method:'PATCH', body:{set:{'状态': newStatus}}})
        .then(function(){ return api('/api/reports/' + encodeURIComponent(r._id) + '/comments', {method:'POST', body:{'内容': verdict}}); })
        .then(function(){ toast('已审核并通知：' + newStatus); loadData(); })
        .catch(function(err){ btn.disabled = false; btn.textContent = '审核并通知'; toast('审核失败：' + err.message); });
    });
    var del = h('button','btn btn-danger btn-sm btn-del','删除'); del.type = 'button';
    del.addEventListener('click', function(){ confirmDelete(r); });
    actions.appendChild(sel); actions.appendChild(ta); actions.appendChild(btn); actions.appendChild(del);
    card.appendChild(actions);
    return card;
  }

  function loadInvites(){
    return api('/api/admin/invites').then(function(d){
      invites = d.invites || [];
      if (ui.view === 'admin' && adminTab === 'invites') renderInvites();
    }).catch(function(err){ toast('加载邀请码失败：' + err.message); });
  }
  function renderInvites(){
    var pane = $('adminPane'); pane.innerHTML = '';
    var info = h('div','info-card');
    info.appendChild(h('h3','','管理员邀请码'));
    info.appendChild(h('p','','5×5 共 25 位（每 5 位一组），字符集不含 A / D / F / 0 / 1；每枚邀请码只能注册 1 名管理员，用完立即失效。'));
    var bar = h('div','admin-tools-row');
    var sel = h('select'); sel.style.width = 'auto';
    [1,2,3,5].forEach(function(n){ var o = h('option','', n + ' 个'); o.value = String(n); sel.appendChild(o); });
    var gen = h('button','btn btn-primary btn-sm','生成邀请码'); gen.type = 'button';
    gen.addEventListener('click', function(){
      if (gen.disabled) return;
      gen.disabled = true; gen.textContent = '生成中...';
      api('/api/admin/invites', {method:'POST', body:{count: Number(sel.value)}}).then(function(d){
        gen.disabled = false; gen.textContent = '生成邀请码';
        toast('已生成 ' + d.invites.length + ' 个邀请码');
        loadInvites();
      }).catch(function(err){ gen.disabled = false; gen.textContent = '生成邀请码'; toast('生成失败：' + err.message); });
    });
    bar.appendChild(sel); bar.appendChild(gen);
    info.appendChild(bar);
    pane.appendChild(info);
    if (!invites.length) { pane.appendChild(emptyBox('还没有邀请码', '点上方「生成邀请码」创建，注册时一次性使用')); return; }
    var stMap = { unused:['未使用','inv-unused'], used:['已使用','inv-used'], revoked:['已撤销','inv-revoked'] };
    invites.forEach(function(inv){
      var card = h('div','inv-card');
      card.appendChild(h('span','inv-code', inv.code));
      var meta = h('span','inv-meta');
      var st = stMap[inv.status] || ['未知',''];
      meta.appendChild(h('span','pill ' + st[1], st[0]));
      meta.appendChild(h('span','tiny', inv.status === 'used' ? ((inv.usedBy || '') + ' · ' + fmtDate(inv.usedAt)) : fmtDate(inv.createdAt)));
      card.appendChild(meta);
      var cp = h('button','icon-btn','⧉'); cp.type = 'button'; cp.title = '复制邀请码';
      cp.addEventListener('click', function(){ copyText(inv.code, '邀请码已复制'); });
      card.appendChild(cp);
      if (inv.status === 'unused') {
        var rv = h('button','btn btn-danger btn-sm','撤销'); rv.type = 'button';
        rv.addEventListener('click', function(){
          confirmDialog('撤销邀请码', '撤销后该邀请码将无法用于注册管理员。', '撤销', function(){
            api('/api/admin/invites/' + encodeURIComponent(inv.code), {method:'DELETE'}).then(function(){
              toast('已撤销邀请码'); loadInvites();
            }).catch(function(err){ toast('撤销失败：' + err.message); });
          });
        });
        card.appendChild(rv);
      }
      pane.appendChild(card);
    });
  }

  function renderAdmins(){
    toAdminPaneLoading('管理员信息加载中…');
    api('/api/admin/admins').then(function(d){
      if (ui.view !== 'admin' || adminTab !== 'admins') return;
      var pane = $('adminPane'); pane.innerHTML = '';
      var meRec = null;
      (d.admins || []).forEach(function(a){ if (a.id === auth.id) meRec = a; });
      var info = h('div','info-card');
      info.appendChild(h('h3','','我的管理员账号'));
      info.appendChild(h('p','','@' + (auth.username || 'admin') + ' · ' + (meRec && meRec.super ? '超级管理员' : '管理员')));
      var row = h('div','admin-tools-row');
      if (meRec && meRec.oauthBound) {
        row.appendChild(h('span','pill inv-unused','已绑定 GitHub：' + meRec.oauthNickname));
        var ub = h('button','btn btn-danger btn-sm','解绑 GitHub'); ub.type = 'button';
        ub.addEventListener('click', function(){
          api('/api/admin/oauth/unbind', {method:'POST'}).then(function(){
            toast('已解绑 GitHub'); loadData(); renderAdmins();
          }).catch(function(err){ toast('解绑失败：' + err.message); });
        });
        row.appendChild(ub);
      } else {
        row.appendChild(h('span','pill st-已关闭','未绑定 GitHub'));
        var bb = h('button','btn btn-tonal btn-sm','绑定 GitHub'); bb.type = 'button';
        bb.addEventListener('click', function(){
          if (!githubEnabled) { toast('GitHub 登录未配置（GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET）'); return; }
          location.href = '/api/auth/github/start?intent=bind';
        });
        row.appendChild(bb);
      }
      info.appendChild(row);
      var rowMs = h('div','admin-tools-row');
      rowMs.style.marginTop = '10px';
      if (meRec && meRec.msBound) {
        rowMs.appendChild(h('span','pill inv-unused','已绑定 Microsoft：' + (meRec.msNickname || meRec.msEmail || '已绑定')));
        var ubMs = h('button','btn btn-danger btn-sm','解绑 Microsoft'); ubMs.type = 'button';
        ubMs.addEventListener('click', function(){
          confirmDialog('解绑 Microsoft', '解绑后该 Microsoft 账号将不能用于登录当前管理员账号。', '解绑', function(){
            api('/api/admin/oauth/unbind', {method:'POST', body:{provider:'microsoft'}}).then(function(){
              toast('已解绑 Microsoft'); loadData(); renderAdmins();
            }).catch(function(err){ toast('解绑失败：' + err.message); });
          });
        });
        rowMs.appendChild(ubMs);
      } else {
        rowMs.appendChild(h('span','pill st-已关闭','未绑定 Microsoft'));
        var bbMs = h('button','btn btn-tonal btn-sm','绑定 Microsoft'); bbMs.type = 'button';
        bbMs.addEventListener('click', function(){
          if (!microsoftEnabled) { toast('Microsoft 登录未配置（MICROSOFT_CLIENT_ID / MICROSOFT_CLIENT_SECRET）'); return; }
          location.href = '/api/auth/microsoft/start?intent=bind';
        });
        rowMs.appendChild(bbMs);
      }
      info.appendChild(rowMs);
      var tip = h('p','tiny','绑定 GitHub / Microsoft 后可在「管理员登录」窗口用对应的「一键登录（需已绑定管理员）」进入后台。');
      tip.style.margin = '10px 0 0';
      info.appendChild(tip);
      pane.appendChild(info);

      var list = h('div','info-card');
      list.appendChild(h('h3','','管理员列表'));
      (d.admins || []).forEach(function(a){
        var r = h('div','admin-row');
        var av = h('span','avatar'); av.style.width = '38px'; av.style.height = '38px'; av.style.fontSize = '14px';
        paintAvatar(av, a.oauthNickname || a.username, a.oauthAvatar);
        r.appendChild(av);
        var m = h('div','ar-main');
        m.appendChild(h('b','', a.username + (a.super ? ' · 超级管理员' : '')));
        var bindLine = (a.oauthBound ? ('GitHub 已绑定：' + a.oauthNickname) : 'GitHub 未绑定') + ' · ' + (a.msBound ? ('Microsoft 已绑定：' + (a.msNickname || a.msEmail || '已绑定')) : 'Microsoft 未绑定');
        m.appendChild(h('small','', bindLine));
        r.appendChild(m);
        if (auth.id === a.id) r.appendChild(h('span','pill st-已确认','当前'));
        list.appendChild(r);
      });
      pane.appendChild(list);
    }).catch(function(err){
      toast('加载管理员失败：' + err.message);
      toAdminPaneLoading('加载失败：' + err.message);
    });
  }
  function toAdminPaneLoading(msg){
    var pane = $('adminPane'); if (!pane) return;
    pane.innerHTML = '';
    pane.appendChild(emptyBox(msg || '加载中…', ''));
  }

  /* ---------------- submit form ---------------- */
  function renderSubmitGate(){
    var gate = $('submitGate'), wrap = $('submitWrap');
    if (!gate || !wrap) return;
    if (!auth) { gate.classList.remove('hidden'); wrap.classList.add('hidden'); return; }
    gate.classList.add('hidden'); wrap.classList.remove('hidden');
    var box = $('submitWho'); box.innerHTML = '';
    var av = h('span','avatar');
    paintAvatar(av, auth.nickname, auth.avatar);
    box.appendChild(av);
    var tx = h('div','ws-text');
    tx.appendChild(document.createTextNode('以 '));
    tx.appendChild(h('b','', auth.nickname));
    tx.appendChild(document.createTextNode(' 身份提交（' + (auth.role === 'admin' ? '管理员' : 'USER') + '）· 昵称与头像将自动附在工单上'));
    box.appendChild(tx);
  }
  function renderCatPick(){
    var box = $('catPick'); box.innerHTML = '';
    CATS.forEach(function(c){
      var b = h('button','catopt'); b.type = 'button'; b.setAttribute('data-code', c.code);
      b.appendChild(h('span','g', c.glyph));
      var t = h('span'); t.appendChild(h('b','', c.code + ' · ' + c.name)); t.appendChild(h('small','', c.desc));
      b.appendChild(t);
      b.addEventListener('click', function(){
        var form = $('submitForm');
        form.setAttribute('data-cat', c.code);
        Array.prototype.forEach.call(box.children, function(x){ x.classList.remove('on'); });
        b.classList.add('on');
        $('prioSelect').value = c.pri;
        $('isPublic').checked = !(c.code === 'DVE' || c.code === 'EVE' || c.code === 'FVE' || c.code === 'GVE');
        updateIdPreview(); saveDraft();
      });
      box.appendChild(b);
    });
  }
  function selectedCat(){ return $('submitForm').getAttribute('data-cat') || 'AVE'; }
  function selectedSite(){ return $('submitForm').getAttribute('data-site') || SITES[0]; }
  function applySitePick(site){
    var form = $('submitForm');
    if (SITES.indexOf(site) < 0) site = SITES[0];
    form.setAttribute('data-site', site);
    Array.prototype.forEach.call(document.querySelectorAll('#sitePick .siteopt'), function(b){
      b.classList.toggle('on', b.getAttribute('data-site') === site);
    });
  }
  function nextSeq(code){
    var d = new Date();
    var prefix = code + String(d.getFullYear()).slice(2) + '-' + (d.getMonth()+1) + '-' + d.getDate();
    var n = 1;
    reports.forEach(function(r){
      var s = safe(val(r,'编号'));
      if (s.indexOf(prefix) === 0) {
        var rest = s.slice(prefix.length);
        if (rest && /^-\d+$/.test(rest)) { var k = parseInt(rest.slice(1),10); if (k >= n) n = k + 1; }
        else { n = Math.max(n, 2); }
      }
    });
    return prefix + (n > 1 ? '-' + n : '');
  }
  function updateIdPreview(){ setText($('idPreview'), nextSeq(selectedCat())); }
  function draftFields(){ return ['title','desc','steps','expect','env','contact']; }
  function saveDraft(){
    if (!draftTimer) draftTimer = setTimeout(function(){
      try {
        var d = {}, form = $('submitForm');
        draftFields().forEach(function(n){
          var el = form.querySelector('[name="'+n+'"]');
          if (el) d[n] = el.value;
        });
        d.cat = selectedCat(); d.site = selectedSite(); d.public = $('isPublic').checked;
        localStorage.setItem('xpax_feedback_draft', JSON.stringify(d));
      } catch (err) { /* ignore storage error */ }
      draftTimer = null;
    }, 300);
  }
  function restoreDraft(){
    try {
      var raw = localStorage.getItem('xpax_feedback_draft');
      if (!raw) return;
      var d = JSON.parse(raw), form = $('submitForm');
      draftFields().forEach(function(n){
        var el = form.querySelector('[name="'+n+'"]');
        if (el && d[n] !== undefined) el.value = d[n];
      });
      if (d.cat) {
        form.setAttribute('data-cat', d.cat);
        Array.prototype.forEach.call($('catPick').children, function(x){
          if (x.getAttribute('data-code') === d.cat) x.classList.add('on');
        });
      }
      if (d.site) applySitePick(d.site);
      if (typeof d.public === 'boolean') $('isPublic').checked = d.public;
      updateIdPreview();
    } catch (err) { /* ignore malformed draft */ }
  }
  function clearDraft(){ try { localStorage.removeItem('xpax_feedback_draft'); } catch (e) {} }
  function initForm(){
    var form = $('submitForm');
    form.setAttribute('data-cat','AVE');
    applySitePick(SITES[0]);
    Array.prototype.forEach.call(form.querySelectorAll('input,textarea,select'), function(el){
      el.addEventListener('input', saveDraft);
      el.addEventListener('change', saveDraft);
    });
    if ($('catPick').children[0]) $('catPick').children[0].classList.add('on');
    form.addEventListener('submit', function(e){
      e.preventDefault();
      if (!auth) { toast('请先登录后再提交反馈'); openAuth('choose'); return; }
      var btn = $('submitBtn');
      if (btn.disabled) return;
      var code = selectedCat();
      var title = form.querySelector('[name="title"]').value.trim();
      var desc = form.querySelector('[name="desc"]').value.trim();
      if (!title || !desc) { toast('请填写标题和详细描述'); return; }
      btn.disabled = true; btn.textContent = '提交中...';
      var payload = {
        '标题': title,
        '站点': selectedSite(),
        '分类': catOf(code).code + ' ' + catOf(code).name,
        '优先级': form.querySelector('[name="priority"]').value,
        '详细描述': desc,
        '复现步骤': form.querySelector('[name="steps"]').value,
        '期望结果': form.querySelector('[name="expect"]').value,
        '环境信息': form.querySelector('[name="env"]').value,
        '联系方式': form.querySelector('[name="contact"]').value,
        '是否公开': $('isPublic').checked
      };
      api('/api/reports', {method:'POST', body: payload})
        .then(function(data){
          var created = data.report || {};
          clearDraft(); form.reset();
          btn.disabled = false; btn.textContent = '提交反馈';
          form.setAttribute('data-cat','AVE');
          applySitePick(SITES[0]);
          Array.prototype.forEach.call($('catPick').children, function(x){ x.classList.remove('on'); });
          if ($('catPick').children[0]) $('catPick').children[0].classList.add('on');
          loadData().then(function(){ go('reports'); });
          toast('提交成功！编号 ' + (created['编号'] || nextSeq(code)));
        })
        .catch(function(err){
          btn.disabled = false; btn.textContent = '提交反馈';
          toast('提交失败：' + err.message);
        });
    });
  }

  /* ---------------- interactions ---------------- */
  function toggleFav(){
    var r = currentReport(); if (!r) return;
    if (!auth) { toast('请先登录后再收藏'); openAuth('choose'); return; }
    var k = 'xpax_fav_' + r._id, on = !!localStorage.getItem(k);
    if (on) localStorage.removeItem(k); else localStorage.setItem(k,'1');
    patchReport(r, {inc:{'收藏数': on ? -1 : 1}}, on ? '已取消收藏' : '已收藏')
      .catch(function(){ if (on) localStorage.setItem(k,'1'); else localStorage.removeItem(k); renderDetail(); });
  }
  function initInteractions(){
    $('optUser').addEventListener('click', function(){ openAuth('user'); });
    $('optAdmin').addEventListener('click', function(){ openAuth('admin'); });
    $('backFromUser').addEventListener('click', function(){ showPanel('choose'); });
    $('backFromAdmin').addEventListener('click', function(){ showPanel('choose'); });
    $('backFromRegister').addEventListener('click', function(){ showPanel('admin'); });
    $('toRegisterBtn').addEventListener('click', function(){ showPanel('register'); });
    $('localLoginBtn').addEventListener('click', doLocalLogin);
    if ($('userTabLogin')) $('userTabLogin').addEventListener('click', function(){ setUserMode('login'); });
    if ($('userTabRegister')) $('userTabRegister').addEventListener('click', function(){ setUserMode('register'); });
    if ($('userAccBtn')) $('userAccBtn').addEventListener('click', doUserAuth);
    if ($('userAccPwd')) $('userAccPwd').addEventListener('keydown', function(e){ if (e.key === 'Enter') doUserAuth(); });
    $('adminLoginBtn').addEventListener('click', doAdminLogin);
    $('adminPwd').addEventListener('keydown', function(e){ if (e.key === 'Enter') doAdminLogin(); });
    $('regBtn').addEventListener('click', doRegister);
    $('meAdminBtn').addEventListener('click', function(){ closeAuth(); go('admin'); });
    $('meBindBtn').addEventListener('click', function(){
      if (!githubEnabled) { setText($('meMsg'), 'GitHub 登录未配置（GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET）'); return; }
      location.href = '/api/auth/github/start?intent=bind';
    });
    if ($('meBindGhBtn')) $('meBindGhBtn').addEventListener('click', function(){ handleUserBind('github'); });
    if ($('meBindMsBtn')) $('meBindMsBtn').addEventListener('click', function(){ handleUserBind('microsoft'); });
    $('meLogoutBtn').addEventListener('click', doLogout);
    $('meCloseBtn').addEventListener('click', closeAuth);
    $('authModal').addEventListener('click', function(e){ if (e.target === $('authModal')) closeAuth(); });
    $('confirmCancel').addEventListener('click', closeConfirm);
    $('confirmOk').addEventListener('click', function(){
      var cb = confirmCb; closeConfirm();
      if (cb) cb();
    });
    $('confirmModal').addEventListener('click', function(e){ if (e.target === $('confirmModal')) closeConfirm(); });
    $('btnAdminLogout').addEventListener('click', doLogout);
    $('gateLoginBtn').addEventListener('click', function(){ openAuth('choose'); });
    $('navMe').addEventListener('click', function(){
      if (!auth) { openAuth('choose'); return; }
      if (isAdmin()) { go('admin'); return; }
      openMe();
    });
    Array.prototype.forEach.call(document.querySelectorAll('#adminTabs button'), function(b){
      b.addEventListener('click', function(){
        adminTab = b.getAttribute('data-tab');
        renderAdmin();
        if (adminTab === 'invites') loadInvites();
        if (adminTab === 'admins') renderAdmins();
      });
    });
    document.addEventListener('click', function(e){
      var t = e.target.closest ? e.target.closest('[data-go]') : null;
      if (t) { e.preventDefault(); go(t.getAttribute('data-go')); }
    });
    $('searchInput').addEventListener('input', function(e){
      ui.query = e.target.value.trim();
      renderList();
      if (ui.view !== 'reports' && ui.query) go('reports');
    });
    if ($('siteFilter')) $('siteFilter').addEventListener('change', function(e){ ui.site = e.target.value; renderList(); });
    Array.prototype.forEach.call(document.querySelectorAll('#sitePick .siteopt'), function(b){
      b.addEventListener('click', function(){
        applySitePick(b.getAttribute('data-site'));
        saveDraft();
      });
    });
    $('catFilter').addEventListener('change', function(e){ ui.category = e.target.value; renderList(); });
    $('sortSelect').addEventListener('change', function(e){ ui.sort = e.target.value; renderList(); });
    $('btnVote').addEventListener('click', function(){
      var r = currentReport(); if (!r) return;
      if (!auth) { toast('请先登录后再点赞'); openAuth('choose'); return; }
      var k = 'xpax_voted_' + r._id;
      if (localStorage.getItem(k)) { toast('你已经点过赞啦'); return; }
      localStorage.setItem(k,'1');
      patchReport(r, {inc:{'票数':1}}, '点赞成功').catch(function(){ localStorage.removeItem(k); renderDetail(); });
    });
    $('btnFav').addEventListener('click', toggleFav);
    $('btnFav2').addEventListener('click', toggleFav);
    $('btnFeature').addEventListener('click', function(){
      var r = currentReport(); if (!r) return;
      patchReport(r, {set:{'精华': !val(r,'精华')}}, val(r,'精华') ? '已取消精华' : '已设为精华');
    });
    $('btnPin').addEventListener('click', function(){
      var r = currentReport(); if (!r) return;
      patchReport(r, {set:{'置顶': !val(r,'置顶')}}, val(r,'置顶') ? '已取消置顶' : '已置顶到主页');
    });
    $('btnDelete').addEventListener('click', function(){ confirmDelete(currentReport()); });
    $('btnShare').addEventListener('click', function(){ copyText(location.href, '链接已复制'); });
    $('statusEdit').addEventListener('change', function(e){
      var r = currentReport(); if (!r) return;
      patchReport(r, {set:{'状态': e.target.value}}, '状态已更新为 ' + e.target.value);
    });
  }

  /* ---------------- routing ---------------- */
  function go(name){
    if (name === 'detail') { location.hash = '#/reports'; return; }
    location.hash = '#/' + name;
  }
  var VIEWS = ['home','reports','submit','guide','detail','review','status','admin'];
  function route(){
    var hash = location.hash || '#/home';
    if (hash.charAt(0) === '#') hash = hash.slice(1);
    if (hash.charAt(0) === '/') hash = hash.slice(1);
    var parts = hash.split('/');
    var name = parts[0] || 'home';
    if (name === 'detail' && parts[1]) {
      ui.detailId = decodeURIComponent(parts[1]);
      name = 'detail';
    }
    if (VIEWS.indexOf(name) < 0) name = 'home';
    if ((name === 'admin' || name === 'review') && !isAdmin()) { name = 'home'; if (location.hash !== '#/home') { location.hash = '#/home'; return; } }
    if (name === 'review') name = 'admin';
    var viewName = name;
    if (name === 'reports') viewName = 'reports';
    ui.view = name;
    ['home','reports','submit','guide','detail','status','admin'].forEach(function(v){
      var el = $('view-' + v);
      if (el) el.classList.toggle('hidden', v !== viewName);
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-go]'), function(b){
      if (b.closest('.bottom-nav') || b.closest('.nav') || b.closest('#nav')) {
        b.classList.toggle('active', b.getAttribute('data-go') === name);
      }
    });
    window.scrollTo(0, 0);
    if (name === 'detail') renderDetail();
    if (name === 'reports') renderList();
    if (name === 'status') { renderStatus(); loadStatus(); }
    if (name === 'admin') {
      renderAdmin();
      if (adminTab === 'invites') loadInvites();
      if (adminTab === 'admins') renderAdmins();
    }
  }

  function handleQueryFlags(){
    try {
      var params = new URLSearchParams(location.search);
      var gh = params.get('gh');
      var ms = params.get('ms');
      var err = params.get('autherr');
      var msgs = {
        not_configured:'服务端尚未配置该登录方式（需要对应的 OAuth 环境变量）',
        state:'授权状态失效，请重试', state_expired:'授权已过期，请重试',
        nocode:'授权已取消', not_bound:'该第三方账号尚未绑定管理员',
        exchange:'授权失败，请重试', admin_required:'请先登录管理员后再绑定',
        login_required:'请先登录 USER 账号后再绑定', already_bound:'该第三方账号已绑定到其他账号',
        session:'登录状态失效，请重新登录'
      };
      if (gh === 'user') toast('GitHub 登录成功');
      else if (gh === 'admin') toast('管理员 GitHub 登录成功');
      else if (gh === 'bound') toast('已绑定 GitHub');
      else if (gh === 'bound_user') toast('USER 账号已绑定 GitHub');
      else if (ms === 'user') toast('Microsoft 登录成功');
      else if (ms === 'admin') toast('管理员 Microsoft 登录成功');
      else if (ms === 'bound') toast('已绑定 Microsoft');
      else if (ms === 'bound_user') toast('USER 账号已绑定 Microsoft');
      else if (err) toast('登录失败：' + (msgs[err] || err));
      if (gh || ms || err) {
        try { history.replaceState(null, '', location.pathname + (location.hash || '#/home')); } catch (e) {}
      }
    } catch (e) { /* ignore */ }
  }

  window.addEventListener('hashchange', route);
  handleQueryFlags();
  initForm(); initInteractions(); renderOptions();
  loadData().then(function(){ route(); if (location.hash && location.hash.indexOf('#/admin') === 0) renderAdmin(); });
  loadStatus();
  setInterval(function(){ if (!document.hidden) loadStatus(); }, 20000);
})();
