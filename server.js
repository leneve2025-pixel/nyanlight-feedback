'use strict';

/**
 * Nyanlight 反馈星域 · Node.js 服务
 *
 * 存储策略：
 *   - 配置了 GITHUB_TOKEN + GITHUB_REPO 时，数据以 JSON 文件形式存于 GitHub 仓库，
 *     通过 GitHub Contents API 读写（Token 只在服务端使用，绝不下发给前端）。
 *   - 否则回退到本地 data/db.json，便于本地开发和联调。
 *
 * 运行：node server.js
 * 环境变量见 .env.example
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* 极简 .env 加载：存在 .env 时注入 process.env（不覆盖已有变量） */
(function loadDotEnv() {
  const envFile = path.join(__dirname, '.env');
  if (!fs.existsSync(envFile)) return;
  try {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m || line.trim().startsWith('#')) continue;
      const key = m[1];
      let value = m[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch (err) {
    console.error('[env] .env 读取失败:', err.message);
  }
})();

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'frontend');
const LOCAL_DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_REPO = process.env.GITHUB_REPO || ''; // owner/repo
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';
const GITHUB_DATA_PATH = process.env.GITHUB_DATA_PATH || 'data/db.json';
const USE_GITHUB = Boolean(GITHUB_TOKEN && GITHUB_REPO);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'nyanlight-admin-2027';

/* ------------------------------------------------------------------ */
/* Admin session (password → signed cookie)                            */
/* ------------------------------------------------------------------ */

const ADMIN_COOKIE = 'fb_admin';
function adminToken() {
  return crypto.createHmac('sha256', ADMIN_PASSWORD).update('nyanlight-feedback-admin-v1').digest('hex');
}
function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
      catch (e) { /* ignore malformed cookie */ }
    }
  });
  return out;
}
function isAdminAuthed(req) {
  const token = parseCookies(req)[ADMIN_COOKIE];
  return Boolean(token) && token === adminToken();
}
function adminCookieHeader(clear) {
  return ADMIN_COOKIE + '=' + (clear ? '' : adminToken()) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + (clear ? 0 : 7 * 24 * 3600);
}
function passwordMatches(input) {
  const a = Buffer.from(String(input || ''));
  const b = Buffer.from(ADMIN_PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const CAT_CODES = ['AVE', 'BVE', 'CVE', 'DVE', 'EVE', 'FVE', 'GVE'];
const CAT_NAMES = {
  AVE: '想法', BVE: '严重问题', CVE: '非严重问题', DVE: '重大安全事故',
  EVE: '后端安全事故', FVE: '前端安全事故', GVE: '上游问题'
};
const STATUSES = ['待审核', '已确认', '处理中', '已修复', '已关闭', '无法复现', '重复反馈', '不予处理'];
const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
const PATCH_SET_FIELDS = ['状态', '优先级', '精华', '置顶'];
const PATCH_INC_FIELDS = ['票数', '浏览量', '收藏数'];
const MAX_BODY = 256 * 1024;

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

function emptyDb() {
  return { reports: [], comments: [], updatedAt: new Date().toISOString() };
}

function normalizeDb(db) {
  if (!db || typeof db !== 'object') return emptyDb();
  return {
    reports: Array.isArray(db.reports) ? db.reports : [],
    comments: Array.isArray(db.comments) ? db.comments : [],
    updatedAt: db.updatedAt || new Date().toISOString()
  };
}

function readLocalDb() {
  try {
    if (!fs.existsSync(LOCAL_DATA_FILE)) return emptyDb();
    return normalizeDb(JSON.parse(fs.readFileSync(LOCAL_DATA_FILE, 'utf8')));
  } catch (err) {
    console.error('[store] 本地数据读取失败:', err.message);
    return emptyDb();
  }
}

function writeLocalDb(db) {
  fs.mkdirSync(path.dirname(LOCAL_DATA_FILE), { recursive: true });
  const tmp = LOCAL_DATA_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmp, LOCAL_DATA_FILE);
}

async function githubRequest(method, apiPath, body) {
  const url = 'https://api.github.com' + apiPath;
  const res = await fetch(url, {
    method,
    headers: {
      'Authorization': 'Bearer ' + GITHUB_TOKEN,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'nyanlight-feedback',
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
  return { status: res.status, ok: res.ok, data };
}

async function readGithubDb() {
  const enc = GITHUB_DATA_PATH.split('/').map(encodeURIComponent).join('/');
  const r = await githubRequest('GET', `/repos/${GITHUB_REPO}/contents/${enc}?ref=${encodeURIComponent(GITHUB_BRANCH)}`);
  if (r.status === 404) return { db: emptyDb(), sha: null };
  if (!r.ok) throw new Error(`GitHub 读取失败 (${r.status}): ${(r.data && r.data.message) || ''}`);
  const content = Buffer.from((r.data.content || '').replace(/\n/g, ''), 'base64').toString('utf8');
  let parsed;
  try { parsed = JSON.parse(content); } catch (_) { parsed = emptyDb(); }
  return { db: normalizeDb(parsed), sha: r.data.sha || null };
}

async function writeGithubDb(db, sha, message) {
  const enc = GITHUB_DATA_PATH.split('/').map(encodeURIComponent).join('/');
  const body = {
    message,
    content: Buffer.from(JSON.stringify(db, null, 2), 'utf8').toString('base64'),
    branch: GITHUB_BRANCH
  };
  if (sha) body.sha = sha;
  return githubRequest('PUT', `/repos/${GITHUB_REPO}/contents/${enc}`, body);
}

/* 所有写操作串行化，避免并发覆盖 */
let mutationChain = Promise.resolve();
function withMutation(fn) {
  const run = mutationChain.then(fn, fn);
  mutationChain = run.catch(() => {});
  return run;
}

function mutator(applyFn) {
  return withMutation(async () => {
    if (!USE_GITHUB) {
      const db = readLocalDb();
      const result = applyFn(db);
      db.updatedAt = new Date().toISOString();
      writeLocalDb(db);
      return result;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const { db, sha } = await readGithubDb();
      const result = applyFn(db);
      db.updatedAt = new Date().toISOString();
      const w = await writeGithubDb(db, sha, 'feedback: update ' + new Date().toISOString());
      if (w.ok) return result;
      if (w.status === 409 || w.status === 422) continue; // sha 冲突 → 重读重试
      throw new Error(`GitHub 写入失败 (${w.status}): ${(w.data && w.data.message) || ''}`);
    }
    throw new Error('GitHub 写入冲突，请稍后重试');
  });
}

/* ------------------------------------------------------------------ */
/* Domain logic                                                         */
/* ------------------------------------------------------------------ */

function newId() {
  return crypto.randomBytes(9).toString('base64url');
}

function nowIso() { return new Date().toISOString(); }

function todayPrefix(code) {
  const d = new Date();
  return code + String(d.getFullYear()).slice(2) + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

function nextSeq(reports, code) {
  const prefix = todayPrefix(code);
  let n = 1;
  for (const r of reports) {
    const s = String(r['编号'] || '');
    if (s.indexOf(prefix) === 0) {
      const rest = s.slice(prefix.length);
      if (/^-\d+$/.test(rest)) {
        const k = parseInt(rest.slice(1), 10);
        if (k >= n) n = k + 1;
      } else {
        n = Math.max(n, 2);
      }
    }
  }
  return prefix + (n > 1 ? '-' + n : '');
}

function isSecurityCode(code) {
  return ['DVE', 'EVE', 'FVE', 'GVE'].indexOf(code) >= 0;
}

function str(v, max) {
  const s = typeof v === 'string' ? v.trim() : (v === undefined || v === null ? '' : String(v).trim());
  return max && s.length > max ? s.slice(0, max) : s;
}

function statsOf(db) {
  const reports = db.reports;
  let fixed = 0, votes = 0;
  for (const r of reports) {
    const st = r['状态'];
    if (st === '已修复' || st === '已关闭') fixed++;
    votes += Number(r['票数']) || 0;
  }
  return { total: reports.length, fixed, votes };
}

function createReport(db, body) {
  const title = str(body['标题'], 80);
  const reporter = str(body['报告人'], 30);
  const desc = str(body['详细描述'], 2000);
  if (!title || !reporter || !desc) {
    const err = new Error('标题、报告人和详细描述为必填项');
    err.statusCode = 400;
    throw err;
  }
  const catRaw = str(body['分类'], 40);
  const code = (catRaw.match(/^[A-G]VE/) || ['AVE'])[0].slice(0, 3);
  const category = CAT_CODES.indexOf(code) >= 0 ? code + ' ' + CAT_NAMES[code] : 'AVE 想法';
  const prio = PRIORITIES.indexOf(str(body['优先级'])) >= 0 ? str(body['优先级']) : 'P3';
  const isPublic = body['是否公开'] === undefined ? !isSecurityCode(code) : Boolean(body['是否公开']);
  const contact = str(body['联系方式'], 120);
  const report = {
    _id: newId(),
    '标题': title,
    '编号': nextSeq(db.reports, code),
    '分类': category,
    '状态': '待审核',
    '优先级': prio,
    '报告人': reporter,
    '详细描述': desc,
    '复现步骤': str(body['复现步骤'], 1000),
    '期望结果': str(body['期望结果'], 1000),
    '环境信息': str(body['环境信息'], 200),
    '联系方式': /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) ? contact : '',
    '是否公开': isPublic,
    '票数': 0,
    '浏览量': 0,
    '收藏数': 0,
    '精华': false,
    '置顶': false,
    '提交时间': nowIso()
  };
  db.reports.push(report);
  return report;
}

function patchReport(db, id, body) {
  const report = db.reports.find((r) => r._id === id);
  if (!report) {
    const err = new Error('工单不存在');
    err.statusCode = 404;
    throw err;
  }
  if (body && typeof body.set === 'object' && body.set) {
    for (const key of PATCH_SET_FIELDS) {
      if (!(key in body.set)) continue;
      const value = body.set[key];
      if (key === '状态') {
        if (STATUSES.indexOf(value) >= 0) report['状态'] = value;
      } else if (key === '优先级') {
        if (PRIORITIES.indexOf(value) >= 0) report['优先级'] = value;
      } else {
        report[key] = Boolean(value);
      }
    }
  }
  if (body && typeof body.inc === 'object' && body.inc) {
    for (const key of PATCH_INC_FIELDS) {
      if (!(key in body.inc)) continue;
      const delta = Number(body.inc[key]);
      if (!isFinite(delta) || Math.abs(delta) > 1000) continue;
      const current = Number(report[key]) || 0;
      report[key] = Math.max(0, current + Math.trunc(delta));
    }
  }
  return report;
}

function addComment(db, reportId, body, official) {
  const report = db.reports.find((r) => r._id === reportId);
  if (!report) {
    const err = new Error('工单不存在');
    err.statusCode = 404;
    throw err;
  }
  const content = str(body['内容'], 500);
  if (!content) {
    const err = new Error('评论内容不能为空');
    err.statusCode = 400;
    throw err;
  }
  const comment = {
    _id: newId(),
    '工单编号': report['编号'],
    '作者': str(body['作者'], 30) || (official ? 'Nyanlight 管理员' : '匿名星友'),
    '内容': content,
    '是否官方': Boolean(official),
    '提交时间': nowIso()
  };
  db.comments.push(comment);
  return comment;
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                 */
/* ------------------------------------------------------------------ */

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(Object.assign(new Error('JSON 格式错误'), { statusCode: 400 })); }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp'
};

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300'
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

async function handleApi(req, res, pathname) {
  try {
    const isAdmin = isAdminAuthed(req);
    if (req.method === 'POST' && pathname === '/api/admin/login') {
      const body = await readBody(req);
      if (!passwordMatches(body.password)) return sendJson(res, 401, { error: '管理员密码错误' });
      res.setHeader('Set-Cookie', adminCookieHeader(false));
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && pathname === '/api/admin/logout') {
      res.setHeader('Set-Cookie', adminCookieHeader(true));
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/api/admin/status') {
      return sendJson(res, 200, { admin: isAdmin });
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, storage: USE_GITHUB ? 'github' : 'local', time: nowIso() });
    }
    if (req.method === 'GET' && (pathname === '/api/bootstrap' || pathname === '/api/reports')) {
      const db = USE_GITHUB ? (await readGithubDb()).db : readLocalDb();
      return sendJson(res, 200, { reports: db.reports, comments: db.comments, stats: statsOf(db) });
    }
    if (req.method === 'GET' && pathname === '/api/stats') {
      const db = USE_GITHUB ? (await readGithubDb()).db : readLocalDb();
      return sendJson(res, 200, statsOf(db));
    }
    if (req.method === 'POST' && pathname === '/api/reports') {
      const body = await readBody(req);
      const report = await mutator((db) => createReport(db, body));
      return sendJson(res, 201, { report });
    }
    let m = pathname.match(/^\/api\/reports\/([^/]+)\/comments$/);
    if (req.method === 'POST' && m) {
      const id = decodeURIComponent(m[1]);
      const body = await readBody(req);
      const comment = await mutator((db) => addComment(db, id, body, isAdmin));
      return sendJson(res, 201, { comment });
    }
    m = pathname.match(/^\/api\/reports\/([^/]+)$/);
    if (req.method === 'PATCH' && m) {
      const id = decodeURIComponent(m[1]);
      const body = await readBody(req);
      if (body && body.set && typeof body.set === 'object' && Object.keys(body.set).length > 0 && !isAdmin) {
        return sendJson(res, 403, { error: '需要管理员登录才能修改工单状态' });
      }
      const report = await mutator((db) => patchReport(db, id, body));
      return sendJson(res, 200, { report });
    }
    return sendJson(res, 404, { error: '接口不存在' });
  } catch (err) {
    const code = err.statusCode || 500;
    if (code >= 500) console.error('[api]', err);
    return sendJson(res, code, { error: err.message || '服务器内部错误' });
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405); res.end('Method Not Allowed'); return;
  }
  serveStatic(req, res, pathname);
});

server.listen(PORT, () => {
  console.log(`[nyanlight-feedback] listening on http://localhost:${PORT}`);
  console.log(`[nyanlight-feedback] storage: ${USE_GITHUB ? `github (${GITHUB_REPO}/${GITHUB_DATA_PATH}@${GITHUB_BRANCH})` : 'local (' + LOCAL_DATA_FILE + ')'}`);
});
