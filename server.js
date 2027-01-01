'use strict';

/**
 * XPAX 反馈站 · Node.js 服务
 *
 * 功能：
 *   - 反馈 / 漏洞工单：七类分类、自动编号、状态流转、评论、投票、收藏
 *   - 账号：USER（GitHub 一键登录，自动采集昵称与头像）与管理员（账号密码 / 邀请码注册 / 绑定 GitHub）分开登录
 *   - 管理员后台：审核结论 + 官方通知、删除工单、生成一次性邀请码（5×5 不含 A/D/F/0/1）、绑定/解绑 GitHub
 *   - 网站状态：服务端每 60 秒 ping 一次监控目标，/api/status 提供最近记录
 *
 * 存储策略：
 *   - 配置了 GITHUB_TOKEN + GITHUB_REPO 时，数据以 JSON 文件形式存于 GitHub 仓库，
 *     通过 GitHub Contents API 读写（Token 只在服务端使用，绝不下发给前端）。
 *   - 否则回退到本地 data/db.json，便于本地开发和联调。
 *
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

const SITE_NAME = 'XPAX 反馈站';
const INDEXNOW_KEY = process.env.INDEXNOW_KEY || '8f3c2a6e9b1d4f70a5c8e2d6b9f1a3c7';
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'frontend');
const LOCAL_DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');

const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_REPO = process.env.GITHUB_REPO || ''; // owner/repo
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';
const GITHUB_DATA_PATH = process.env.GITHUB_DATA_PATH || 'data/db.json';
const USE_GITHUB = Boolean(GITHUB_TOKEN && GITHUB_REPO);

const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'nyanlight-admin-2027';
const SESSION_SECRET = process.env.SESSION_SECRET || ('xpax-session::' + ADMIN_PASSWORD + '::v1');
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const SESSION_COOKIE = 'xpax_sess';

/* GitHub OAuth 配置（未配置时前端回退到本地昵称登录，便于调试） */
const GH_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
const GH_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || '';
const GH_REDIRECT_URI = process.env.GITHUB_OAUTH_REDIRECT_URI ||
  ((process.env.RENDER_EXTERNAL_URL || ('http://localhost:' + PORT)).replace(/\/$/, '') + '/api/auth/github/callback');
const GH_ENABLED = Boolean(GH_CLIENT_ID && GH_CLIENT_SECRET);

/* Microsoft OAuth 配置（Microsoft 身份平台 v2.0 / Entra ID，支持个人与工作账号） */
const MS_CLIENT_ID = process.env.MICROSOFT_CLIENT_ID || process.env.MS_CLIENT_ID || '';
const MS_CLIENT_SECRET = process.env.MICROSOFT_CLIENT_SECRET || process.env.MS_CLIENT_SECRET || '';
const MS_TENANT = process.env.MICROSOFT_TENANT || process.env.MS_TENANT || 'common';
const MS_REDIRECT_URI = process.env.MICROSOFT_OAUTH_REDIRECT_URI ||
  ((process.env.RENDER_EXTERNAL_URL || ('http://localhost:' + PORT)).replace(/\/$/, '') + '/api/auth/microsoft/callback');
const MS_ENABLED = Boolean(MS_CLIENT_ID && MS_CLIENT_SECRET);

/* ------------------------------------------------------------------ */
/* Crypto helpers                                                      */
/* ------------------------------------------------------------------ */

function hmac(text, prefix) {
  return crypto.createHmac('sha256', SESSION_SECRET).update((prefix || '') + text).digest('base64url');
}

function signToken(obj, prefix) {
  const data = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return data + '.' + hmac(data, prefix);
}

function verifyToken(token, prefix) {
  if (!token || typeof token !== 'string') return null;
  const i = token.lastIndexOf('.');
  if (i <= 0) return null;
  const data = token.slice(0, i);
  const sig = token.slice(i + 1);
  const want = hmac(data, prefix);
  const a = Buffer.from(sig);
  const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const obj = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (obj && obj.exp && Date.now() > obj.exp) return null;
    return obj;
  } catch (e) {
    return null;
  }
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

function sessionCookieHeader(session, clear) {
  if (clear) return SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
  const token = signToken(session, 'sess:');
  return SESSION_COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000);
}

function getSession(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const s = verifyToken(token, 'sess:');
  if (!s || !s.r || !s.id) return null;
  return s;
}

function sessionInfo(s) {
  if (!s) return null;
  if (s.r === 'admin') {
    return { role: 'admin', id: s.id, username: s.u || 'admin', nickname: s.n || s.u || '管理员', avatar: s.av || '' };
  }
  return {
    role: 'user', id: s.id, nickname: s.n || '星友', avatar: s.av || '',
    username: s.u || '', provider: s.p || ''
  };
}

/* USER 会话（provider: local / github / microsoft） */
function userSession(user, provider) {
  return {
    r: 'user', id: user._id, n: user.nickname || '星友', av: user.avatar || '',
    u: user.username || '', p: provider || user.provider || 'local',
    exp: Date.now() + SESSION_TTL_MS
  };
}

function safeEqual(a, b) {
  const A = Buffer.from(String(a === undefined || a === null ? '' : a));
  const B = Buffer.from(String(b === undefined || b === null ? '' : b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return salt + ':' + hash;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 2) return false;
  try {
    const cur = crypto.scryptSync(String(password), parts[0], 32);
    const want = Buffer.from(parts[1], 'hex');
    return cur.length === want.length && crypto.timingSafeEqual(cur, want);
  } catch (e) {
    return false;
  }
}

/* 邀请码：5×5 共 25 位，每 5 位一组；字符集剔除 A / D / F / 0 / 1 */
const INVITE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split('')
  .filter(c => 'ADF01'.indexOf(c) === -1).join('');
function generateInviteCode() {
  const bytes = crypto.randomBytes(25);
  let s = '';
  for (let i = 0; i < 25; i++) s += INVITE_CHARS[bytes[i] % INVITE_CHARS.length];
  return s.match(/.{5}/g).join('-');
}
function normalizeInvite(input) {
  return String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
function formatInvite(flat) {
  return String(flat || '').match(/.{5}/g) ? String(flat).match(/.{5}/g).join('-') : String(flat || '');
}

const CAT_CODES = ['AVE', 'BVE', 'CVE', 'DVE', 'EVE', 'FVE', 'GVE'];
const SITE_TARGETS = ['小海的博客', 'Nyanlight 知识星域'];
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
  return {
    reports: [], comments: [], users: [], admins: [], invites: [],
    updatedAt: new Date().toISOString()
  };
}

function normalizeDb(db) {
  if (!db || typeof db !== 'object') return emptyDb();
  return {
    reports: Array.isArray(db.reports) ? db.reports : [],
    comments: Array.isArray(db.comments) ? db.comments : [],
    users: Array.isArray(db.users) ? db.users : [],
    admins: Array.isArray(db.admins) ? db.admins : [],
    invites: Array.isArray(db.invites) ? db.invites : [],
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
      'User-Agent': 'xpax-feedback',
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
      const w = await writeGithubDb(db, sha, 'xpax: update ' + new Date().toISOString());
      if (w.ok) return result;
      if (w.status === 409 || w.status === 422) continue; // sha 冲突 → 重读重试
      throw new Error(`GitHub 写入失败 (${w.status}): ${(w.data && w.data.message) || ''}`);
    }
    throw new Error('GitHub 写入冲突，请稍后重试');
  });
}

async function readDb() {
  return USE_GITHUB ? (await readGithubDb()).db : readLocalDb();
}

/* ------------------------------------------------------------------ */
/* Domain logic                                                        */
/* ------------------------------------------------------------------ */

function newId() {
  return crypto.randomBytes(9).toString('base64url');
}

function nowIso() { return new Date().toISOString(); }

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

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

function ensureSuperAdmin(db) {
  let rec = db.admins.find(a => a && a.super === true);
  if (!rec) {
    rec = { _id: newId(), username: ADMIN_USERNAME, super: true, createdAt: nowIso(), oauthId: '', oauthLogin: '', oauthNickname: '', oauthAvatar: '', msId: '', msEmail: '', msNickname: '' };
    db.admins.push(rec);
  } else if (rec.username !== ADMIN_USERNAME) {
    rec.username = ADMIN_USERNAME;
  }
  return rec;
}

function createReport(db, body, session) {
  const title = str(body['标题'], 80);
  const desc = str(body['详细描述'], 2000);
  if (!title || !desc) throw httpError(400, '标题和详细描述为必填项');
  const catRaw = str(body['分类'], 40);
  const code = (catRaw.match(/^[A-G]VE/) || ['AVE'])[0].slice(0, 3);
  const category = CAT_CODES.indexOf(code) >= 0 ? code + ' ' + CAT_NAMES[code] : 'AVE 想法';
  const siteRaw = str(body['站点'], 40);
  const site = SITE_TARGETS.indexOf(siteRaw) >= 0 ? siteRaw : SITE_TARGETS[0];
  const prio = PRIORITIES.indexOf(str(body['优先级'])) >= 0 ? str(body['优先级']) : 'P3';
  const isPublic = body['是否公开'] === undefined ? !isSecurityCode(code) : Boolean(body['是否公开']);
  const contact = str(body['联系方式'], 120);
  const reporter = session ? (session.n || session.u || '星友') : str(body['报告人'], 30) || '匿名星友';
  const avatar = session && session.av ? String(session.av).slice(0, 400) : '';
  const report = {
    _id: newId(),
    '标题': title,
    '编号': nextSeq(db.reports, code),
    '分类': category,
    '站点': site,
    '状态': '待审核',
    '优先级': prio,
    '报告人': reporter,
    '报告人头像': avatar,
    '用户ID': session ? session.id : '',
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
  if (!report) throw httpError(404, '工单不存在');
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

function deleteReport(db, id) {
  const idx = db.reports.findIndex((r) => r._id === id);
  if (idx < 0) throw httpError(404, '工单不存在');
  const report = db.reports[idx];
  const code = report['编号'];
  db.reports.splice(idx, 1);
  const before = db.comments.length;
  db.comments = db.comments.filter((c) => c['工单编号'] !== code);
  return { removed: code, removedComments: before - db.comments.length };
}

function addComment(db, reportId, body, session) {
  const report = db.reports.find((r) => r._id === reportId);
  if (!report) throw httpError(404, '工单不存在');
  const content = str(body['内容'], 500);
  if (!content) throw httpError(400, '评论内容不能为空');
  const official = session && session.r === 'admin';
  const author = session ? (session.n || session.u || '星友') : (str(body['作者'], 30) || '匿名星友');
  const avatar = session && session.av ? String(session.av).slice(0, 400) : '';
  const comment = {
    _id: newId(),
    '工单编号': report['编号'],
    '作者': author,
    '作者头像': avatar,
    '内容': content,
    '是否官方': Boolean(official),
    '提交时间': nowIso()
  };
  db.comments.push(comment);
  return comment;
}

function createInvites(db, count, createdBy) {
  const n = Math.min(5, Math.max(1, Number(count) || 1));
  const made = [];
  for (let i = 0; i < n; i++) {
    let code;
    do { code = generateInviteCode(); } while (db.invites.some(inv => inv.code === code));
    const inv = { code, createdBy, createdAt: nowIso(), usedAt: null, usedBy: null, revoked: false };
    db.invites.push(inv);
    made.push(inv);
  }
  return made;
}

function inviteStatus(inv) {
  if (inv.revoked) return 'revoked';
  if (inv.usedAt) return 'used';
  return 'unused';
}

function revokeInvite(db, rawCode) {
  const flat = normalizeInvite(rawCode);
  const inv = db.invites.find(i => normalizeInvite(i.code) === flat);
  if (!inv) throw httpError(404, '邀请码不存在');
  if (inv.usedAt) throw httpError(400, '已使用的邀请码不能撤销');
  inv.revoked = true;
  return inv;
}

/* 邀请码注册管理员：校验邀请码 → 创建管理员 → 邀请码立即失效 */
function registerAdmin(db, body) {
  const flat = normalizeInvite(body.invite);
  const inv = db.invites.find(i => normalizeInvite(i.code) === flat);
  if (!inv || inv.revoked) throw httpError(400, '邀请码无效或已失效');
  if (inv.usedAt) throw httpError(400, '邀请码已被使用');
  const username = str(body.username, 20);
  const password = String(body.password || '');
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) throw httpError(400, '用户名需为 3-20 位字母、数字或下划线');
  if (username.toLowerCase() === ADMIN_USERNAME.toLowerCase()) throw httpError(400, '该用户名为系统保留');
  if (db.admins.some(a => !a.super && String(a.username).toLowerCase() === username.toLowerCase())) {
    throw httpError(400, '用户名已存在');
  }
  if (password.length < 6 || password.length > 64) throw httpError(400, '密码长度需为 6-64 位');
  const record = {
    _id: newId(),
    username,
    super: false,
    saltHash: hashPassword(password),
    oauthId: '',
    oauthLogin: '',
    oauthNickname: '',
    oauthAvatar: '',
    msId: '',
    msEmail: '',
    msNickname: '',
    createdAt: nowIso(),
    createdBy: inv.createdBy || ''
  };
  db.admins.push(record);
  inv.usedAt = nowIso();
  inv.usedBy = username;
  return record;
}

function adminProfile(rec) {
  return {
    id: rec._id,
    username: rec.username,
    super: Boolean(rec.super),
    oauthBound: Boolean(rec.oauthId),
    oauthLogin: rec.oauthLogin || '',
    oauthNickname: rec.oauthNickname || '',
    oauthAvatar: rec.oauthAvatar || '',
    msBound: Boolean(rec.msId),
    msEmail: rec.msEmail || '',
    msNickname: rec.msNickname || '',
    createdAt: rec.createdAt || '',
    createdBy: rec.createdBy || ''
  };
}

/* 给会话补充第三方账号绑定信息（bootstrap / me 用）：USER 与管理员通用 */
function attachUserBindings(info, db) {
  if (!info) return info;
  if (info.role === 'admin') {
    const a = db.admins.find(x => x._id === info.id) || {};
    info.bindings = { github: Boolean(a.oauthId), microsoft: Boolean(a.msId) };
    info.boundNames = {
      github: a.oauthNickname || a.oauthLogin || '',
      microsoft: a.msNickname || a.msEmail || ''
    };
    return info;
  }
  if (info.role !== 'user') return info;
  const u = db.users.find(x => x._id === info.id);
  if (!u) return info;
  const primary = String(u.openid || '');
  const gh = (primary.indexOf('gh:') === 0 ? { nickname: u.nickname, login: u.login } : null) || (u.links && u.links.github) || null;
  const ms = (primary.indexOf('ms:') === 0 ? { nickname: u.nickname, email: u.email } : null) || (u.links && u.links.microsoft) || null;
  info.bindings = { github: Boolean(gh), microsoft: Boolean(ms) };
  info.boundNames = {
    github: gh ? (gh.nickname || gh.login || '已绑定') : '',
    microsoft: ms ? (ms.nickname || ms.email || '已绑定') : ''
  };
  info.primary = primary.indexOf('gh:') === 0 ? 'github' : (primary.indexOf('ms:') === 0 ? 'microsoft' : 'local');
  return info;
}

/* ------------------------------------------------------------------ */
/* GitHub OAuth                                                        */
/* ------------------------------------------------------------------ */

function githubAuthorizeUrl(state) {
  const params = new URLSearchParams({
    client_id: GH_CLIENT_ID,
    redirect_uri: GH_REDIRECT_URI,
    scope: 'read:user',
    state,
    allow_signup: 'true'
  });
  return 'https://github.com/login/oauth/authorize?' + params.toString();
}

async function githubExchangeCode(code) {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': 'xpax-feedback' },
    body: JSON.stringify({
      client_id: GH_CLIENT_ID,
      client_secret: GH_CLIENT_SECRET,
      code,
      redirect_uri: GH_REDIRECT_URI
    })
  });
  const data = await res.json().catch(() => null);
  if (!data || !data.access_token) {
    throw httpError(502, 'GitHub 授权失败：' + ((data && (data.error_description || data.error)) || '未获取到 access_token'));
  }
  return data.access_token;
}

async function githubUserInfo(accessToken) {
  const res = await fetch('https://api.github.com/user', {
    headers: {
      'Authorization': 'Bearer ' + accessToken,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'xpax-feedback'
    }
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.id) throw httpError(502, 'GitHub 用户信息获取失败');
  return {
    openid: 'gh:' + data.id,
    login: str(data.login, 40) || '',
    nickname: str(data.name, 30) || str(data.login, 30) || 'GitHub 用户',
    avatar: str(data.avatar_url, 400) || ''
  };
}

/* ------------------------------------------------------------------ */
/* Microsoft OAuth（Microsoft 身份平台 v2.0 + Microsoft Graph）           */
/* ------------------------------------------------------------------ */

function microsoftAuthorizeUrl(state) {
  const params = new URLSearchParams({
    client_id: MS_CLIENT_ID,
    response_type: 'code',
    redirect_uri: MS_REDIRECT_URI,
    response_mode: 'query',
    scope: 'openid profile email User.Read',
    state
  });
  return 'https://login.microsoftonline.com/' + encodeURIComponent(MS_TENANT) + '/oauth2/v2.0/authorize?' + params.toString();
}

async function microsoftExchangeCode(code) {
  const body = new URLSearchParams({
    client_id: MS_CLIENT_ID,
    client_secret: MS_CLIENT_SECRET,
    grant_type: 'authorization_code',
    code,
    redirect_uri: MS_REDIRECT_URI,
    scope: 'openid profile email User.Read'
  });
  const res = await fetch('https://login.microsoftonline.com/' + encodeURIComponent(MS_TENANT) + '/oauth2/v2.0/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
    body: body.toString()
  });
  const data = await res.json().catch(() => null);
  if (!data || !data.access_token) {
    throw httpError(502, 'Microsoft 授权失败：' + ((data && (data.error_description || data.error)) || '未获取到 access_token'));
  }
  return data.access_token;
}

async function microsoftPhotoDataUrl(accessToken) {
  try {
    const res = await fetch('https://graph.microsoft.com/v1.0/me/photo/$value', {
      headers: { 'Authorization': 'Bearer ' + accessToken }
    });
    if (!res.ok) return '';
    const type = String(res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
    if (!/^image\//.test(type)) return '';
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 200 * 1024) return '';
    return 'data:' + type + ';base64,' + buf.toString('base64');
  } catch (e) {
    return '';
  }
}

async function microsoftUserInfo(accessToken) {
  const res = await fetch('https://graph.microsoft.com/v1.0/me?$select=id,displayName,mail,userPrincipalName', {
    headers: { 'Authorization': 'Bearer ' + accessToken, 'Accept': 'application/json' }
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.id) throw httpError(502, 'Microsoft 用户信息获取失败');
  const email = str(data.mail || data.userPrincipalName, 120) || '';
  const displayName = str(data.displayName, 30) || (email ? email.split('@')[0] : '') || 'Microsoft 用户';
  return {
    openid: 'ms:' + data.id,
    login: email || data.id,
    email,
    nickname: displayName,
    photo: await microsoftPhotoDataUrl(accessToken)
  };
}

/* 头像接口：/api/users/<id>/avatar 读取 Microsoft Graph 头像（data URL 存于用户记录） */
function sendUserAvatar(res, user) {
  const raw = user && typeof user.photo === 'string' ? user.photo : '';
  const m = /^data:([^;]+);base64,(.+)$/.exec(raw);
  if (!m) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found'); return; }
  const buf = Buffer.from(m[2], 'base64');
  res.writeHead(200, { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=86400', 'Content-Length': buf.length });
  res.end(buf);
}

async function handleMicrosoftCallback(req, res, url) {
  const q = url.searchParams;
  const back = '/?autherr=';
  if (q.get('error')) return redirect(res, back + encodeURIComponent(q.get('error') || 'denied'));
  const state = verifyToken(q.get('state'), 'oauthstate:');
  if (!state) return redirect(res, back + 'state');
  if (state.exp && Date.now() > state.exp) return redirect(res, back + 'state_expired');
  const code = q.get('code');
  if (!code) return redirect(res, back + 'nocode');
  try {
    const token = await microsoftExchangeCode(code);
    const info = await microsoftUserInfo(token);
    const intent = state.i || 'user';
    if (intent === 'admin') {
      const db = await readDb();
      const rec = db.admins.find(a => a.msId && a.msId === info.openid);
      if (!rec) return redirect(res, back + 'not_bound');
      const session = { r: 'admin', id: rec._id, u: rec.username, n: rec.msNickname || info.nickname, av: '', exp: Date.now() + SESSION_TTL_MS };
      return redirect(res, '/?ms=admin#/admin', { 'Set-Cookie': sessionCookieHeader(session) });
    }
    if (intent === 'bind') {
      if (!state.aid) return redirect(res, back + 'session');
      const cur = await readDb();
      if (cur.admins.some(a => a.msId === info.openid && a._id !== state.aid)) return redirect(res, back + 'already_bound');
      await mutator((db) => {
        const rec = db.admins.find(a => a._id === state.aid);
        if (!rec) throw httpError(404, '管理员不存在');
        rec.msId = info.openid;
        rec.msEmail = info.email || '';
        rec.msNickname = info.nickname;
        return rec;
      });
      return redirect(res, '/?ms=bound#/admin');
    }
    if (intent === 'binduser') {
      if (!state.uid) return redirect(res, back + 'session');
      try {
        await mutator((db) => {
          const u = db.users.find(x => x._id === state.uid);
          if (!u) throw httpError(404, '用户不存在');
          const conflict = db.users.find(x => x._id !== u._id && (x.openid === info.openid || (x.links && x.links.microsoft && x.links.microsoft.openid === info.openid)));
          if (conflict) throw httpError(409, 'already_bound');
          if (!u.links) u.links = {};
          u.links.microsoft = { openid: info.openid, email: info.email || '', nickname: info.nickname, photo: info.photo || '' };
          return u;
        });
      } catch (err) {
        if (err.statusCode === 409) return redirect(res, back + 'already_bound');
        throw err;
      }
      return redirect(res, '/?ms=bound_user#/home');
    }
    /* intent === 'user' */
    const user = await mutator((db) => {
      let u = db.users.find(x => x.openid === info.openid || (x.links && x.links.microsoft && x.links.microsoft.openid === info.openid));
      if (!u) {
        u = {
          _id: newId(), openid: info.openid, provider: 'microsoft',
          login: info.login, email: info.email, nickname: info.nickname,
          avatar: '', photo: info.photo || '', createdAt: nowIso(), lastLoginAt: nowIso()
        };
        db.users.push(u);
      } else if (u.openid === info.openid) {
        u.provider = 'microsoft';
        u.login = info.login;
        u.email = info.email;
        u.nickname = info.nickname;
        if (info.photo) u.photo = info.photo;
        u.lastLoginAt = nowIso();
      } else {
        if (!u.links) u.links = {};
        u.links.microsoft = { openid: info.openid, email: info.email || '', nickname: info.nickname, photo: info.photo || '' };
        u.lastLoginAt = nowIso();
      }
      if (u.openid === info.openid) u.avatar = u.photo ? ('/api/users/' + u._id + '/avatar') : '';
      return u;
    });
    const session = userSession(user, 'microsoft');
    return redirect(res, '/?ms=user#/home', { 'Set-Cookie': sessionCookieHeader(session) });
  } catch (err) {
    console.error('[microsoft-oauth] callback error:', err.message);
    return redirect(res, back + 'exchange');
  }
}

/* 用户名密码注册 USER：用户名唯一、密码 scrypt 存储 */
function registerLocalUser(db, body) {
  const username = str(body.username, 20).trim();
  const password = String(body.password || '');
  const nickname = str(body.nickname, 20).trim() || username;
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) throw httpError(400, '用户名需为 3-20 位字母、数字或下划线');
  if (password.length < 6 || password.length > 64) throw httpError(400, '密码长度需为 6-64 位');
  if (db.users.some(u => u.username && String(u.username).toLowerCase() === username.toLowerCase())) {
    throw httpError(400, '用户名已被注册');
  }
  const user = {
    _id: newId(),
    openid: 'local:' + crypto.createHash('sha1').update(username.toLowerCase()).digest('hex').slice(0, 16),
    provider: 'local',
    username,
    saltHash: hashPassword(password),
    nickname,
    avatar: '',
    createdAt: nowIso(),
    lastLoginAt: nowIso()
  };
  db.users.push(user);
  return user;
}

function authenticateLocalUser(db, body) {
  const username = str(body.username, 20).trim();
  const password = String(body.password || '');
  if (!username || !password) throw httpError(400, '请输入用户名和密码');
  const user = db.users.find(u => u.provider !== 'github' && u.provider !== 'microsoft' && u.username && String(u.username).toLowerCase() === username.toLowerCase());
  if (!user || !verifyPassword(password, user.saltHash)) throw httpError(401, '用户名或密码错误');
  return user;
}

/* ------------------------------------------------------------------ */
/* Site monitor (每 60 秒 ping 一次)                                    */
/* ------------------------------------------------------------------ */

const MONITOR_INTERVAL_MS = Math.max(10, Number(process.env.MONITOR_INTERVAL_SEC || 60)) * 1000;
const MONITOR_TIMEOUT_MS = 20000;

function defaultTargets() {
  const selfUrl = (process.env.RENDER_EXTERNAL_URL || ('http://127.0.0.1:' + PORT)).replace(/\/$/, '') + '/api/health';
  return [
    { id: 'xpax', name: SITE_NAME, url: selfUrl },
    { id: 'nyanlight', name: 'Nyanlight 知识星域', url: 'https://nyanlight.qd.je/' },
    { id: 'xiaohaiblog', name: 'xiaohaiblog.dpdns.org', url: 'https://xiaohaiblog.dpdns.org/api/health' }
  ];
}

function parseTargets() {
  const raw = String(process.env.MONITOR_TARGETS || '').trim();
  if (!raw) return defaultTargets();
  const out = [];
  raw.split(',').forEach((part, i) => {
    const s = part.trim();
    if (!s) return;
    const eq = s.indexOf('=');
    if (eq <= 0) return;
    const name = s.slice(0, eq).trim();
    const url = s.slice(eq + 1).trim();
    if (!/^https?:\/\//.test(url)) return;
    out.push({ id: 't' + (i + 1), name, url });
  });
  return out.length ? out : defaultTargets();
}

const monitor = {
  startedAt: Date.now(),
  lastRunAt: 0,
  running: false,
  targets: parseTargets().map(t => Object.assign({}, t, { history: [], last: null }))
};

async function pingTarget(t) {
  const t0 = Date.now();
  let ok = false, code = 0;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), MONITOR_TIMEOUT_MS);
    const res = await fetch(t.url, {
      method: 'GET',
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'XPAX-Monitor/1.0' }
    });
    code = res.status;
    ok = res.status < 500;
    clearTimeout(timer);
    try { await res.arrayBuffer(); } catch (e) { /* ignore body */ }
  } catch (err) {
    ok = false;
    code = 0;
  }
  const ms = Date.now() - t0;
  t.history.push([Math.floor(Date.now() / 1000), ok ? 1 : 0, ms, code]);
  if (t.history.length > 120) t.history.shift();
  t.last = { ok: ok, ms: ms, code: code, at: Date.now() };
}

async function runMonitor() {
  if (monitor.running) return;
  monitor.running = true;
  try {
    await Promise.all(monitor.targets.map(pingTarget));
    monitor.lastRunAt = Date.now();
  } catch (err) {
    console.error('[monitor]', err.message);
  } finally {
    monitor.running = false;
  }
}

function statusSnapshot() {
  const targets = monitor.targets.map(t => {
    const total = t.history.length;
    const up = t.history.filter(h => h[1] === 1).length;
    return {
      id: t.id,
      name: t.name,
      url: t.url,
      state: t.last ? (t.last.ok ? 'up' : 'down') : 'pending',
      latencyMs: t.last ? t.last.ms : 0,
      code: t.last ? t.last.code : 0,
      lastCheck: t.last ? t.last.at : 0,
      uptimePct: total ? Math.round((up / total) * 1000) / 10 : 100,
      history: t.history.slice(-60).map(h => [h[0], h[1], h[2]])
    };
  });
  return {
    site: SITE_NAME,
    intervalSec: Math.round(MONITOR_INTERVAL_MS / 1000),
    startedAt: monitor.startedAt,
    lastRunAt: monitor.lastRunAt,
    uptimeSec: Math.floor(process.uptime()),
    storage: USE_GITHUB ? 'github' : 'local',
    targets
  };
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function redirect(res, location, extraHeaders) {
  const headers = Object.assign({ Location: location, 'Cache-Control': 'no-store' }, extraHeaders || {});
  res.writeHead(302, headers);
  res.end();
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
      'Cache-Control': (ext === '.html' || ext === '.js') ? 'no-cache' : 'public, max-age=300'
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

async function handleGithubCallback(req, res, url) {
  const q = url.searchParams;
  const back = '/?autherr=';
  if (q.get('error')) return redirect(res, back + encodeURIComponent(q.get('error') || 'denied'));
  const state = verifyToken(q.get('state'), 'oauthstate:');
  if (!state) return redirect(res, back + 'state');
  if (state.exp && Date.now() > state.exp) return redirect(res, back + 'state_expired');
  const code = q.get('code');
  if (!code) return redirect(res, back + 'nocode');
  try {
    const token = await githubExchangeCode(code);
    const info = await githubUserInfo(token);
    const intent = state.i || 'user';
    if (intent === 'admin') {
      const db = await readDb();
      const rec = db.admins.find(a => a.oauthId && a.oauthId === info.openid);
      if (!rec) return redirect(res, back + 'not_bound');
      const session = { r: 'admin', id: rec._id, u: rec.username, n: rec.oauthNickname || info.nickname, av: rec.oauthAvatar || info.avatar, exp: Date.now() + SESSION_TTL_MS };
      return redirect(res, '/?gh=admin#/admin', { 'Set-Cookie': sessionCookieHeader(session) });
    }
    if (intent === 'bind') {
      if (!state.aid) return redirect(res, back + 'session');
      const cur = await readDb();
      if (cur.admins.some(a => a.oauthId === info.openid && a._id !== state.aid)) return redirect(res, back + 'already_bound');
      await mutator((db) => {
        const rec = db.admins.find(a => a._id === state.aid);
        if (!rec) throw httpError(404, '管理员不存在');
        rec.oauthId = info.openid;
        rec.oauthLogin = info.login;
        rec.oauthNickname = info.nickname;
        rec.oauthAvatar = info.avatar;
        return rec;
      });
      const session = { r: 'admin', id: state.aid, u: state.u || 'admin', n: info.nickname, av: info.avatar, exp: Date.now() + SESSION_TTL_MS };
      return redirect(res, '/?gh=bound#/admin', { 'Set-Cookie': sessionCookieHeader(session) });
    }
    if (intent === 'binduser') {
      if (!state.uid) return redirect(res, back + 'session');
      try {
        await mutator((db) => {
          const u = db.users.find(x => x._id === state.uid);
          if (!u) throw httpError(404, '用户不存在');
          const conflict = db.users.find(x => x._id !== u._id && (x.openid === info.openid || (x.links && x.links.github && x.links.github.openid === info.openid)));
          if (conflict) throw httpError(409, 'already_bound');
          if (!u.links) u.links = {};
          u.links.github = { openid: info.openid, login: info.login, nickname: info.nickname, avatar: info.avatar };
          if (u.openid === info.openid) u.avatar = info.avatar;
          return u;
        });
      } catch (err) {
        if (err.statusCode === 409) return redirect(res, back + 'already_bound');
        throw err;
      }
      return redirect(res, '/?gh=bound_user#/home');
    }
    /* intent === 'user' */
    const user = await mutator((db) => {
      let u = db.users.find(x => x.openid === info.openid || (x.links && x.links.github && x.links.github.openid === info.openid));
      if (!u) {
        u = { _id: newId(), openid: info.openid, provider: 'github', login: info.login, nickname: info.nickname, avatar: info.avatar, createdAt: nowIso(), lastLoginAt: nowIso() };
        db.users.push(u);
      } else if (u.openid === info.openid) {
        u.provider = 'github';
        u.login = info.login;
        u.nickname = info.nickname;
        u.avatar = info.avatar;
        u.lastLoginAt = nowIso();
      } else {
        if (!u.links) u.links = {};
        u.links.github = { openid: info.openid, login: info.login, nickname: info.nickname, avatar: info.avatar };
        u.lastLoginAt = nowIso();
      }
      return u;
    });
    const session = userSession(user, 'github');
    return redirect(res, '/?gh=user#/home', { 'Set-Cookie': sessionCookieHeader(session) });
  } catch (err) {
    console.error('[github-oauth] callback error:', err.message);
    return redirect(res, back + 'exchange');
  }
}

async function handleApi(req, res, pathname, url) {
  try {
    const session = getSession(req);
    const isAdmin = Boolean(session && session.r === 'admin');
    const method = req.method;

    /* ---------------- public ---------------- */
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, site: SITE_NAME, storage: USE_GITHUB ? 'github' : 'local', time: nowIso(), uptime: Math.floor(process.uptime()) });
    }
    if (method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, statusSnapshot());
    }
    if (method === 'GET' && pathname === '/api/oauth/config') {
      return sendJson(res, 200, { provider: 'github', enabled: GH_ENABLED, githubEnabled: GH_ENABLED, microsoftEnabled: MS_ENABLED });
    }

    /* ---------------- auth ---------------- */
    if (method === 'GET' && pathname === '/api/auth/me') {
      const db = await readDb();
      return sendJson(res, 200, { auth: attachUserBindings(sessionInfo(session), db), githubEnabled: GH_ENABLED, microsoftEnabled: MS_ENABLED });
    }
    if (method === 'GET' && pathname === '/api/bootstrap') {
      const db = await readDb();
      return sendJson(res, 200, {
        reports: db.reports,
        comments: db.comments,
        stats: statsOf(db),
        auth: attachUserBindings(sessionInfo(session), db),
        githubEnabled: GH_ENABLED,
        microsoftEnabled: MS_ENABLED
      });
    }
    if (method === 'GET' && pathname === '/api/reports') {
      const db = await readDb();
      return sendJson(res, 200, { reports: db.reports, comments: db.comments, stats: statsOf(db) });
    }
    if (method === 'GET' && pathname === '/api/stats') {
      const db = await readDb();
      return sendJson(res, 200, statsOf(db));
    }
    if (method === 'POST' && pathname === '/api/auth/logout') {
      res.setHeader('Set-Cookie', sessionCookieHeader(null, true));
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'POST' && pathname === '/api/auth/local') {
      if (GH_ENABLED) return sendJson(res, 403, { error: '本站在线 GitHub 登录已启用，请使用 GitHub 登录' });
      const body = await readBody(req);
      const nickname = str(body.nickname, 20);
      if (nickname.length < 1) return sendJson(res, 400, { error: '请输入昵称' });
      const openid = 'local:' + crypto.createHash('sha1').update(nickname).digest('hex').slice(0, 16);
      const user = await mutator((db) => {
        let u = db.users.find(x => x.openid === openid);
        if (!u) {
          u = { _id: newId(), openid, nickname, avatar: '', createdAt: nowIso(), lastLoginAt: nowIso() };
          db.users.push(u);
        } else {
          u.nickname = nickname;
          u.lastLoginAt = nowIso();
        }
        return u;
      });
      const s = userSession(user);
      res.setHeader('Set-Cookie', sessionCookieHeader(s));
      return sendJson(res, 200, { ok: true, auth: sessionInfo(s) });
    }

    /* 用户名密码注册 / 登录 USER */
    if (method === 'POST' && pathname === '/api/auth/register') {
      const body = await readBody(req);
      const user = await mutator((db) => registerLocalUser(db, body));
      const s = userSession(user);
      res.setHeader('Set-Cookie', sessionCookieHeader(s));
      return sendJson(res, 201, { ok: true, auth: sessionInfo(s) });
    }
    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readBody(req);
      const db = await readDb();
      const user = authenticateLocalUser(db, body);
      const user2 = await mutator((d) => {
        const rec = d.users.find(u => u._id === user._id);
        if (rec) { rec.lastLoginAt = nowIso(); return rec; }
        return user;
      });
      const s = userSession(user2);
      res.setHeader('Set-Cookie', sessionCookieHeader(s));
      return sendJson(res, 200, { ok: true, auth: sessionInfo(s) });
    }
    let avatarMatch = pathname.match(/^\/api\/users\/([^/]+)\/avatar$/);
    if (method === 'GET' && avatarMatch) {
      const db = await readDb();
      const u = db.users.find(x => x._id === decodeURIComponent(avatarMatch[1]));
      return sendUserAvatar(res, u);
    }

    /* Microsoft OAuth 入口（intent: user 登录/注册 / admin 管理员登录 / bind 管理员绑定 / binduser 用户绑定） */
    if (method === 'GET' && pathname === '/api/auth/microsoft/start') {
      if (!MS_ENABLED) return redirect(res, '/?autherr=not_configured#/home');
      const intentRaw = String(url.searchParams.get('intent') || 'user');
      const intent = ['user', 'admin', 'bind', 'binduser'].indexOf(intentRaw) >= 0 ? intentRaw : 'user';
      if (intent === 'bind' && !isAdmin) return redirect(res, '/?autherr=admin_required#/home');
      if (intent === 'binduser' && !(session && session.r === 'user')) return redirect(res, '/?autherr=login_required#/home');
      const payload = { i: intent, exp: Date.now() + 10 * 60 * 1000 };
      if (intent === 'bind') { payload.aid = session.id; payload.u = session.u || ''; }
      if (intent === 'binduser') { payload.uid = session.id; }
      return redirect(res, microsoftAuthorizeUrl(signToken(payload, 'oauthstate:')));
    }
    if (method === 'GET' && pathname === '/api/auth/microsoft/callback') {
      return await handleMicrosoftCallback(req, res, url);
    }

    /* GitHub OAuth 入口 */
    if (method === 'GET' && pathname === '/api/auth/github/start') {
      const intentRaw = String(url.searchParams.get('intent') || 'user');
      const intent = ['user', 'admin', 'bind', 'binduser'].indexOf(intentRaw) >= 0 ? intentRaw : 'user';
      if (!GH_ENABLED) return redirect(res, '/?autherr=not_configured#/home');
      if (intent === 'bind' && !isAdmin) return redirect(res, '/?autherr=admin_required#/home');
      if (intent === 'binduser' && !(session && session.r === 'user')) return redirect(res, '/?autherr=login_required#/home');
      const payload = { i: intent, exp: Date.now() + 10 * 60 * 1000 };
      if (intent === 'bind') { payload.aid = session.id; payload.u = session.u || ''; }
      if (intent === 'binduser') { payload.uid = session.id; }
      return redirect(res, githubAuthorizeUrl(signToken(payload, 'oauthstate:')));
    }
    if (method === 'GET' && pathname === '/api/auth/github/callback') {
      return await handleGithubCallback(req, res, url);
    }

    /* ---------------- admin auth ---------------- */
    if (method === 'POST' && pathname === '/api/admin/login') {
      const body = await readBody(req);
      const username = str(body.username, 30) || ADMIN_USERNAME;
      const password = String(body.password || '');
      if (!password) return sendJson(res, 400, { error: '请输入密码' });
      if (username.toLowerCase() === ADMIN_USERNAME.toLowerCase()) {
        if (!safeEqual(password, ADMIN_PASSWORD)) return sendJson(res, 401, { error: '管理员账号或密码错误' });
        const rec = await mutator((db) => ensureSuperAdmin(db));
        const s = { r: 'admin', id: rec._id, u: rec.username, n: rec.oauthNickname || rec.username, av: rec.oauthAvatar || '', exp: Date.now() + SESSION_TTL_MS };
        res.setHeader('Set-Cookie', sessionCookieHeader(s));
        return sendJson(res, 200, { ok: true, auth: sessionInfo(s) });
      }
      const db = await readDb();
      const rec = db.admins.find(a => !a.super && String(a.username).toLowerCase() === username.toLowerCase());
      if (!rec || !verifyPassword(password, rec.saltHash)) return sendJson(res, 401, { error: '管理员账号或密码错误' });
      const s = { r: 'admin', id: rec._id, u: rec.username, n: rec.oauthNickname || rec.username, av: rec.oauthAvatar || '', exp: Date.now() + SESSION_TTL_MS };
      res.setHeader('Set-Cookie', sessionCookieHeader(s));
      return sendJson(res, 200, { ok: true, auth: sessionInfo(s) });
    }
    if (method === 'POST' && pathname === '/api/admin/register') {
      const body = await readBody(req);
      const rec = await mutator((db) => registerAdmin(db, body));
      const s = { r: 'admin', id: rec._id, u: rec.username, n: rec.oauthNickname || rec.username, av: rec.oauthAvatar || '', exp: Date.now() + SESSION_TTL_MS };
      res.setHeader('Set-Cookie', sessionCookieHeader(s));
      return sendJson(res, 201, { ok: true, auth: sessionInfo(s) });
    }
    if (method === 'GET' && pathname === '/api/admin/status') {
      return sendJson(res, 200, { admin: isAdmin, auth: sessionInfo(session) });
    }

    /* ---------------- reports ---------------- */
    if (method === 'POST' && pathname === '/api/reports') {
      if (!session) return sendJson(res, 401, { error: '请先登录后再提交反馈' });
      const body = await readBody(req);
      const report = await mutator((db) => createReport(db, body, session));
      return sendJson(res, 201, { report });
    }
    let m = pathname.match(/^\/api\/reports\/([^/]+)\/comments$/);
    if (method === 'POST' && m) {
      if (!session) return sendJson(res, 401, { error: '请先登录后再评论' });
      const id = decodeURIComponent(m[1]);
      const body = await readBody(req);
      const comment = await mutator((db) => addComment(db, id, body, session));
      return sendJson(res, 201, { comment });
    }
    m = pathname.match(/^\/api\/reports\/([^/]+)$/);
    if (method === 'PATCH' && m) {
      const id = decodeURIComponent(m[1]);
      const body = await readBody(req);
      const hasSet = body && body.set && typeof body.set === 'object' && Object.keys(body.set).length > 0;
      if (hasSet && !isAdmin) return sendJson(res, 403, { error: '需要管理员登录才能修改工单状态' });
      const inc = (body && typeof body.inc === 'object' && body.inc) || {};
      const incKeys = Object.keys(inc);
      const nonViewInc = incKeys.filter(k => k !== '浏览量');
      if (nonViewInc.length && !session) return sendJson(res, 401, { error: '请先登录后再操作' });
      const report = await mutator((db) => patchReport(db, id, body));
      return sendJson(res, 200, { report });
    }
    if (method === 'DELETE' && m) {
      if (!isAdmin) return sendJson(res, 403, { error: '需要管理员登录才能删除工单' });
      const id = decodeURIComponent(m[1]);
      const result = await mutator((db) => deleteReport(db, id));
      return sendJson(res, 200, { ok: true, result });
    }

    /* ---------------- admin panel ---------------- */
    if (method === 'GET' && pathname === '/api/admin/invites') {
      if (!isAdmin) return sendJson(res, 403, { error: '需要管理员登录' });
      const db = await readDb();
      const invites = db.invites.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .map(inv => ({ code: inv.code, status: inviteStatus(inv), createdAt: inv.createdAt, usedAt: inv.usedAt, usedBy: inv.usedBy, createdBy: inv.createdBy }));
      return sendJson(res, 200, { invites });
    }
    if (method === 'POST' && pathname === '/api/admin/invites') {
      if (!isAdmin) return sendJson(res, 403, { error: '需要管理员登录' });
      const body = await readBody(req);
      const made = await mutator((db) => createInvites(db, body.count, session.u || ADMIN_USERNAME));
      return sendJson(res, 201, { invites: made.map(inv => ({ code: inv.code, status: 'unused', createdAt: inv.createdAt })) });
    }
    m = pathname.match(/^\/api\/admin\/invites\/([^/]+)$/);
    if (method === 'DELETE' && m) {
      if (!isAdmin) return sendJson(res, 403, { error: '需要管理员登录' });
      const inv = await mutator((db) => revokeInvite(db, decodeURIComponent(m[1])));
      return sendJson(res, 200, { ok: true, code: inv.code });
    }
    if (method === 'GET' && pathname === '/api/admin/admins') {
      if (!isAdmin) return sendJson(res, 403, { error: '需要管理员登录' });
      const db = await readDb();
      const superRec = db.admins.find(a => a.super);
      const list = db.admins.slice().sort((a, b) => (a.super ? -1 : 0) - (b.super ? -1 : 0)).map(adminProfile);
      if (!superRec) list.unshift({ id: 'super', username: ADMIN_USERNAME, super: true, oauthBound: false, oauthLogin: '', oauthNickname: '', oauthAvatar: '', createdAt: '' });
      return sendJson(res, 200, { admins: list, me: sessionInfo(session) });
    }
    if (method === 'POST' && pathname === '/api/admin/oauth/unbind') {
      if (!isAdmin) return sendJson(res, 403, { error: '需要管理员登录' });
      const body = await readBody(req);
      const provider = body && body.provider === 'microsoft' ? 'microsoft' : 'github';
      await mutator((db) => {
        const rec = db.admins.find(a => a._id === session.id);
        if (!rec) throw httpError(404, '管理员不存在');
        if (provider === 'microsoft') {
          rec.msId = '';
          rec.msEmail = '';
          rec.msNickname = '';
        } else {
          rec.oauthId = '';
          rec.oauthLogin = '';
          rec.oauthNickname = '';
          rec.oauthAvatar = '';
        }
        return rec;
      });
      const s = { r: 'admin', id: session.id, u: session.u, n: session.u || ADMIN_USERNAME, av: provider === 'github' ? '' : (session.av || ''), exp: Date.now() + SESSION_TTL_MS };
      res.setHeader('Set-Cookie', sessionCookieHeader(s));
      return sendJson(res, 200, { ok: true, auth: sessionInfo(s) });
    }
    /* USER 解绑第三方账号 */
    if (method === 'POST' && pathname === '/api/auth/unbind') {
      if (!(session && session.r === 'user')) return sendJson(res, 401, { error: '请先登录 USER 账号' });
      const body = await readBody(req);
      const provider = body && body.provider === 'microsoft' ? 'microsoft' : 'github';
      const prefix = provider === 'github' ? 'gh:' : 'ms:';
      const db0 = await readDb();
      const u0 = db0.users.find(x => x._id === session.id);
      if (!u0) return sendJson(res, 404, { error: '用户不存在' });
      if (String(u0.openid || '').indexOf(prefix) === 0) {
        return sendJson(res, 400, { error: '该账号以 ' + (provider === 'github' ? 'GitHub' : 'Microsoft') + ' 为主要登录方式，不能解绑' });
      }
      await mutator((db) => {
        const u = db.users.find(x => x._id === session.id);
        if (u && u.links) delete u.links[provider];
        return u;
      });
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: '接口不存在' });
  } catch (err) {
    const code = err.statusCode || 500;
    if (code >= 500) console.error('[api]', err);
    return sendJson(res, code, { error: err.message || '服务器内部错误' });
  }
}

function requestOrigin(req) {
  const h = String(req.headers['x-forwarded-host'] || req.headers.host || 'xpax.onrender.com').split(',')[0].trim();
  return 'https://' + h;
}

/* SEO / IndexNow：robots.txt、sitemap.xml、IndexNow 密钥校验文件 */
function serveSeo(req, res, pathname) {
  const p = pathname.toLowerCase();
  if (p === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    res.end('User-agent: *\nAllow: /\n\nSitemap: ' + requestOrigin(req) + '/sitemap.xml\n');
    return true;
  }
  if (p === '/sitemap.xml') {
    const origin = requestOrigin(req);
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
    res.end('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>' + origin + '/</loc><changefreq>daily</changefreq><priority>1.0</priority></url>\n</urlset>\n');
    return true;
  }
  if (p === '/' + INDEXNOW_KEY.toLowerCase() + '.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(INDEXNOW_KEY);
    return true;
  }
  return false;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname, url);
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405); res.end('Method Not Allowed'); return;
  }
  if (serveSeo(req, res, pathname)) return;
  serveStatic(req, res, pathname);
});

let monitorTimer = null;
server.listen(PORT, () => {
  console.log(`[xpax-feedback] listening on http://localhost:${PORT}`);
  console.log(`[xpax-feedback] storage: ${USE_GITHUB ? `github (${GITHUB_REPO}/${GITHUB_DATA_PATH}@${GITHUB_BRANCH})` : 'local (' + LOCAL_DATA_FILE + ')'}`);
  console.log(`[xpax-feedback] github oauth: ${GH_ENABLED ? 'enabled' : 'not configured'}`);
  console.log(`[xpax-feedback] microsoft oauth: ${MS_ENABLED ? 'enabled' : 'not configured'}`);
  setTimeout(() => {
    runMonitor();
    monitorTimer = setInterval(runMonitor, MONITOR_INTERVAL_MS);
    if (monitorTimer.unref) monitorTimer.unref();
  }, 1500);
});
