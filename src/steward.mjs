#!/usr/bin/env node
// memory-steward — 本地多 Agent 记忆治理服务（开源版，路径已参数化）
//
// v4 修复首轮测试暴露的九项问题，并加了访问审计：
//  1) 身份隔离：MCP 注册改为非提交身份，提交只能走 CLI（--cli=commit）
//  2) 冷库分区：memory_cold 按 doc->scope 映射过滤，不再裸暴露 29 条
//  3) 不热更新：每次调用比对自身源码 hash，变了就在结果里标 stale_server
//  4) 指纹可造假：提交时服务端自动算目标文件 sha256，用户填的值只作对照
//  5) 重复提交：同一草案只能有一条终态裁决，改写须用 supersedes 指明前一条
//  6) 账本堆积：memory_maintain 归档旧文件
//  7) denied 轮转：同 maintain
//  8) 无速率限制：每身份每分钟提草案上限 + 全局积压上限
//  9) 草案可被篡改：每条记录带 hash 链，verify 可检出删改
//  +) 访问审计：所有读写记 audit/，可用 memory_audit 查
//
// 启动：node memory-steward.mjs --principal=<身份名>
// CLI：node memory-steward.mjs --cli=<命令> --principal=lead --payload='<json>'

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const SELF = fileURLToPath(import.meta.url);
const ROOT = process.env.MEMORY_STEWARD_ROOT || process.env.MEMORY_ROLES_ROOT ||
  path.join(os.homedir(), '.local', 'share', 'memory-steward');
const MNEMON_HOME = process.env.MEMORY_STEWARD_MNEMON_HOME || path.join(os.homedir(), '.mnemon');
const MAINTENANCE_STATUS = process.env.MEMORY_STEWARD_STATUS ||
  path.join(os.homedir(), '.local', 'share', 'memory-steward', 'status.json');
const EXPORT_TARGET = process.env.MEMORY_STEWARD_EXPORT_TARGET || '';
const EMBED_URL = process.env.MEMORY_STEWARD_EMBED_URL || 'http://127.0.0.1:11434/v1/embeddings';
const EMBED_MODEL = process.env.MEMORY_STEWARD_EMBED_MODEL || 'bge-m3';
const DIRS = {
  drafts: path.join(ROOT, 'drafts'),
  commits: path.join(ROOT, 'commits'),
  challenges: path.join(ROOT, 'challenges'),
  audit: path.join(ROOT, 'audit'),
  staging: path.join(ROOT, 'staging'),
  grants: path.join(ROOT, 'grants'),
  archive: path.join(ROOT, 'archive'),
  state: path.join(ROOT, 'state'),
};
const DENIED_LOG = path.join(ROOT, 'denied.jsonl');
const ARCHIVED_DRAFTS = path.join(ROOT, 'state', 'archived-drafts.jsonl'); // 归档后的草案仍算「存在」
const TOMBSTONES = path.join(ROOT, 'state', 'tombstones.json'); // 明确登记已删除的草案
for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true });

const LIMITS = {
  proposePerMinute: 30,
  pendingTotal: 500,
  contentChars: 32000,
  deniedRotateBytes: 5 * 1024 * 1024,
  archiveAfterDays: 90,
  requestPerHour: 3,
  denyCooldownCount: 2,
  denyCooldownMinutes: 60,
  stagingTtlMinutes: 10,
  stagingMaxReads: 5,
  stagingMaxItems: 5,
  stagingMaxChars: 20000,
  requestLifetimeHours: 24,
  tombstoneDays: 30,
};

const readJson = (p, fb) => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return fb;
  }
};
const PRINCIPALS = readJson(path.join(ROOT, 'principals.json'), { principals: {}, defaults: { unknown: {} } });
// scopes.json 热加载：控制台登记文档分区后，常驻的 Codex/WorkBuddy/MCP 连接不用重启。
const SCOPES_PATH = path.join(ROOT, 'scopes.json');
let __scopesCache = null;
let __scopesMtimeMs = -1;
function scopesData() {
  try {
    const st = fs.statSync(SCOPES_PATH);
    if (!__scopesCache || st.mtimeMs !== __scopesMtimeMs) {
      __scopesCache = JSON.parse(fs.readFileSync(SCOPES_PATH, 'utf8'));
      __scopesMtimeMs = st.mtimeMs;
    }
  } catch {
    if (!__scopesCache) __scopesCache = { documents: {}, scopes: {} };
  }
  return __scopesCache;
}
const SCOPES = {
  get documents() { return scopesData().documents || {}; },
  get scopes() { return scopesData().scopes || {}; },
};
const ROLES = readJson(path.join(ROOT, 'roles.json'), { hot_memory_budget: { mode: 'open' } });
const CONTRACT = readJson(path.join(ROOT, 'contract.json'), { contract_version: '0.0.0', tools: [], changelog: [], features: [] });
const CONTRACT_VERSION = CONTRACT.contract_version || '0.0.0';
const HOT_MODE = ROLES?.hot_memory_budget?.mode || 'open';

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const uniq = () => crypto.randomBytes(3).toString('hex');
const nowIso = () => new Date().toISOString();
const today = () => new Date().toISOString().slice(0, 10);

// ---- 自身源码指纹（问题 3）----
const SELF_HASH = sha(fs.readFileSync(SELF));
let selfCheckAt = 0;
let selfChanged = false;
function checkSelf() {
  if (Date.now() - selfCheckAt < 3000) return selfChanged;
  selfCheckAt = Date.now();
  try {
    selfChanged = sha(fs.readFileSync(SELF)) !== SELF_HASH;
  } catch {
    selfChanged = false;
  }
  return selfChanged;
}
const warn = () => (checkSelf() ? ['stale_server: 磁盘上的 memory-steward.mjs 已变更，当前进程仍跑旧代码。重启会话后生效。'] : []);

function resolvePrincipal(name) {
  const known = PRINCIPALS.principals?.[name];
  const fb = PRINCIPALS.defaults?.unknown || { class: 'read', allow: [], read_scopes: ['prefs'], write_scopes: [] };
  return { name, ...(known || fb), registered: Boolean(known) };
}
function loadPrincipal() {
  const fromArg = (process.argv.find((a) => a.startsWith('--principal=')) || '').split('=')[1];
  const name = fromArg || process.env.MEMORY_PRINCIPAL || 'anonymous';
  const known = PRINCIPALS.principals?.[name];
  const fb = PRINCIPALS.defaults?.unknown || { class: 'read', allow: [], read_scopes: ['prefs'], write_scopes: [] };
  return { name, ...(known || fb), registered: Boolean(known) };
}
let WHO = loadPrincipal();
const can = (t) => Array.isArray(WHO.allow) && WHO.allow.includes(t);
const readScopes = () => new Set(WHO.read_scopes || ['prefs']);
const writeScopes = () => new Set(WHO.write_scopes || []);
const proposeScopes = () => new Set(WHO.propose_scopes || WHO.write_scopes || []);

// 文件名可能是 document-<id>.md、nas-<id>.md 等；统一从文件名里抽 8 位十六进制前缀再反查完整 id。
// 之前只剥 document- 前缀，导致 nas-*.md 这类命名拿不到分区 → 分区过滤形同虚设。
function docIdFromFilename(f) {
  const stem = f.replace(/\.md$/, '');
  const m = stem.match(/([0-9a-f]{8})(?:-|$)/i) || stem.match(/([0-9a-f]{8})/i);
  if (m) {
    const pref = m[1].toLowerCase();
    for (const id of Object.keys(SCOPES.documents || {})) if (id.startsWith(pref)) return id;
    return pref;
  }
  return stem.replace(/^document-/, '');
}

const scopeOfDoc = (docId) => {
  if (!docId) return null;
  for (const [id, v] of Object.entries(SCOPES.documents || {})) if (docId === id || id.startsWith(docId)) return v.scope;
  return null;
};
const docTitle = (docId) => {
  if (!docId) return null;
  for (const [id, v] of Object.entries(SCOPES.documents || {})) if (docId === id || id.startsWith(docId)) return v.title;
  return null;
};

const appendJsonl = (file, obj) => fs.appendFileSync(file, JSON.stringify(obj) + '\n', { flag: 'a' });
function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
function readAll(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort()) {
    for (const r of readJsonl(path.join(dir, f))) out.push({ ...r, _file: f });
  }
  return out;
}
const recHash = (rec) => {
  const { h, ...rest } = rec;
  return sha(JSON.stringify(rest));
};
// 追加时接链（问题 9）
function appendChained(file, rec) {
  const prev = readJsonl(file);
  const last = prev.length ? prev[prev.length - 1].h || null : null;
  const withPrev = { ...rec, prev: last };
  const out = { ...withPrev, h: recHash(withPrev) };
  appendJsonl(file, out);
  return out;
}
function checkChain(file) {
  const rows = readJsonl(file);
  let legacy = 0;
  let broken = 0;
  let prev = null;
  for (const r of rows) {
    if (!r.h) {
      legacy += 1;
      prev = null;
      continue;
    }
    if (recHash(r) !== r.h) broken += 1;
    else if ((r.prev || null) !== prev) broken += 1;
    prev = r.h;
  }
  return { rows: rows.length, legacy, broken };
}

const allDrafts = () => readAll(DIRS.drafts);
const allCommits = () => readAll(DIRS.commits);
const allChallenges = () => readAll(DIRS.challenges);
const committedIds = () => {
  const s = new Set();
  for (const c of allCommits()) for (const id of c.draft_ids || []) s.add(id);
  return s;
};
const latestResultByDraft = () => {
  const m = new Map();
  for (const c of allCommits()) for (const id of c.draft_ids || []) m.set(id, { result: c.result, commit_id: c.id });
  return m;
};
const resolvedChallenges = () => {
  const s = new Set();
  for (const c of allCommits()) for (const id of c.resolves || []) s.add(id);
  return s;
};
const openChallenges = () => {
  const done = resolvedChallenges();
  return allChallenges().filter((c) => !done.has(c.id));
};
function knownDraftIds() {
  const s = new Set(allDrafts().map((d) => d.id));
  for (const r of readJsonl(ARCHIVED_DRAFTS)) if (r.id) s.add(r.id);
  const tb = readJson(TOMBSTONES, { ids: [] });
  for (const id of tb.ids || []) s.add(id);
  return s;
}
function danglingRefs() {
  const known = knownDraftIds();
  const out = [];
  for (const c of allCommits()) for (const id of c.draft_ids || []) if (!known.has(id)) out.push({ commit_id: c.id, draft_id: id });
  return out;
}

// ---- 临时授权（JIT）----
const STAGING_DIR = path.join(ROOT, 'staging');
const GRANTS_DIR = path.join(ROOT, 'grants');
const ledgerFile = () => path.join(GRANTS_DIR, `${today()}.jsonl`);
const allGrantEvents = () => readAll(GRANTS_DIR);
const appendGrantEvent = (rec) => appendChained(ledgerFile(), rec);

function replayGrants() {
  const reqs = new Map();
  const grants = new Map();
  for (const e of allGrantEvents()) {
    if (e.type === 'request') reqs.set(e.req_id, { ...e, status: 'pending_curate' });
    else if (e.type === 'curated') {
      const r = reqs.get(e.req_id);
      if (r) r.status = 'pending_owner';
      grants.set(e.grant_id, { ...e, status: 'curated', used: 0, read_log: [] });
    } else if (e.type === 'approved') {
      const g = grants.get(e.grant_id);
      if (g) {
        g.status = 'active';
        g.token_hash = e.token_hash;
        g.expires_at = e.expires_at;
        g.max_reads = e.max_reads;
      }
      const r = reqs.get(e.req_id);
      if (r) r.status = 'approved';
    } else if (e.type === 'denied') {
      const r = reqs.get(e.req_id);
      if (r) r.status = 'denied';
    } else if (e.type === 'read') {
      const g = grants.get(e.grant_id);
      if (g) {
        g.used = (g.used || 0) + 1;
        g.read_log = g.read_log || [];
        g.read_log.push({ at: e.at, by: e.principal });
      }
    } else if (e.type === 'revoked') {
      const g = grants.get(e.grant_id);
      if (g) g.status = 'revoked';
    } else if (e.type === 'expired') {
      const g = grants.get(e.grant_id);
      if (g && g.status === 'active') g.status = 'expired';
    }
  }
  return { reqs, grants };
}

const stagingPath = (principal, grantId) => path.join(STAGING_DIR, principal, `${grantId}.json`);
const tombPath = (principal, grantId) => path.join(STAGING_DIR, principal, `${grantId}.tombstone.json`);

function purgeStaging(principal, grantId, why) {
  const f = stagingPath(principal, grantId);
  try {
    if (fs.existsSync(f)) {
      const body = JSON.parse(fs.readFileSync(f, 'utf8'));
      const tb = {
        grant_id: grantId,
        principal,
        deleted_at: nowIso(),
        reason: why,
        items: (body.items || []).map((i) => ({ ref: i.ref, title: i.title, content_hash: i.content_hash })),
      };
      fs.writeFileSync(tombPath(principal, grantId), JSON.stringify(tb, null, 2));
      fs.unlinkSync(f);
      return true;
    }
  } catch {}
  return false;
}

// 惰性过期：读之前先判，过期当场删
function lazyExpire(g) {
  if (!g || g.status !== 'active') return g;
  const exp = g.expires_at ? new Date(g.expires_at).getTime() : 0;
  if (exp && exp <= Date.now()) {
    purgeStaging(g.principal || WHO.name, g.grant_id, 'expired');
    appendGrantEvent({ type: 'expired', grant_id: g.grant_id, at: nowIso() });
    g.status = 'expired';
  }
  return g;
}

function requestRate(principal) {
  const evs = allGrantEvents().filter((e) => e.type === 'request' && e.principal === principal);
  const now = Date.now();
  const lastHour = evs.filter((e) => now - new Date(e.at).getTime() < 3600000);
  const deniedIds = new Set(allGrantEvents().filter((e) => e.type === 'denied' && now - new Date(e.at).getTime() < 3600000).map((e) => e.req_id));
  const deniedCount = lastHour.filter((e) => deniedIds.has(e.req_id)).length;
  if (deniedCount >= LIMITS.denyCooldownCount) {
    const lastDeny = Math.max(...allGrantEvents().filter((e) => e.type === 'denied' && deniedIds.has(e.req_id)).map((e) => new Date(e.at).getTime()));
    const left = Math.ceil((lastDeny + LIMITS.denyCooldownMinutes * 60000 - now) / 60000);
    if (left > 0) return { ok: false, reason: `冷却中：1 小时内被拒 ${deniedCount} 次，还需等 ${left} 分钟。` };
  }
  if (lastHour.length >= LIMITS.requestPerHour) return { ok: false, reason: `速率超限：每小时最多 ${LIMITS.requestPerHour} 次申请。` };
  return { ok: true };
}

// ---- 访问审计 ----
function audit(tool, action, extra = {}) {
  try {
    appendJsonl(path.join(DIRS.audit, `${today()}.jsonl`), { at: nowIso(), principal: WHO.name, class: WHO.class, tool, action, ...extra });
  } catch {}
}
function logDenied(tool, reason) {
  try {
    appendJsonl(DENIED_LOG, { at: nowIso(), principal: WHO.name, tool, reason });
  } catch {}
  audit(tool, 'deny', { reason });
}

// ---- 速率限制（问题 8）----
function rateCheck(principal) {
  const f = path.join(DIRS.state, `rate-${principal}.json`);
  const now = Date.now();
  const st = readJson(f, { hits: [] });
  const hits = (st.hits || []).filter((t) => now - t < 60000);
  if (hits.length >= LIMITS.proposePerMinute) return { ok: false, used: hits.length, limit: LIMITS.proposePerMinute };
  hits.push(now);
  fs.writeFileSync(f, JSON.stringify({ hits }));
  return { ok: true, used: hits.length, limit: LIMITS.proposePerMinute };
}

// ---- 目标指纹（问题 4）----
function docPath(docId) {
  if (!docId) return null;
  const dir = path.join(MNEMON_HOME, 'documents', 'active');
  if (!fs.existsSync(dir)) return null;
  // 文件名用的是 8 位短 id（document-<8位>.md），要双向前缀匹配
  const hit = fs.readdirSync(dir).find((f) => {
    const stem = f.replace(/^document-/, '').replace(/\.md$/, '');
    return stem.startsWith(docId) || docId.startsWith(stem);
  });
  return hit ? path.join(dir, hit) : null;
}
function hashTarget(target, layer) {
  try {
    if (layer === 'documents' && target) {
      const p = docPath(target);
      if (p) return { hash: sha(fs.readFileSync(p)), source: path.relative(MNEMON_HOME, p) };
    }
    if (layer === 'cold_store' && target) {
      const r = sqliteJson(`select content from insights where id like '${String(target).replace(/'/g, '')}%' limit 1`);
      if (r.length) return { hash: sha(r[0].content || ''), source: 'mnemon.db:insights' };
    }
  } catch {}
  return null;
}

// ---- 冷库（问题 2）----
// 切片有效期：约定 tags 里带 valid_from:YYYY-MM-DD / valid_until:YYYY-MM-DD。
// 没有这两个标签 = 永久有效（向后兼容现有 62 条切片）。
function sliceValidity(tags) {
  const get = (p) => {
    const t = (Array.isArray(tags) ? tags : []).find((x) => String(x).startsWith(p + ':'));
    return t ? String(t).slice(p.length + 1) : null;
  };
  const until = get('valid_until');
  const from = get('valid_from');
  const today = new Date().toISOString().slice(0, 10);
  const expired = until ? until < today : false;
  const notYet = from ? from > today : false;
  return { valid_from: from, valid_until: until, expired, not_yet: notYet };
}


// 提案查重：把新内容嵌一次，与冷库现有切片比余弦，取最相似的一条。
// Ollama 不可用时返回 null（不阻塞提案）——宁可漏查，不要让服务不可用。
async function nearestInsight(text) {
  let qv;
  try {
    const r = await fetch(EMBED_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'bge-m3', input: String(text) }),
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    qv = j.data?.[0]?.embedding;
    if (!qv) return null;
  } catch {
    return null;
  }
  const rows = sqliteJson('select id, content, tags, hex(embedding) as emb from insights where deleted_at is null and embedding is not null');
  let best = null;
  for (const r of Array.isArray(rows) ? rows : []) {
    const v = parseEmbedding(Buffer.from(r.emb || '', 'hex'));
    if (!v || !v.length) continue;
    const sc = Number(cosine(qv, v).toFixed(4));
    if (!best || sc > best.score) {
      let tags = [];
      try { tags = JSON.parse(r.tags || '[]'); } catch {}
      const docTag = (Array.isArray(tags) ? tags : []).find((t) => String(t).startsWith('doc:'));
      best = { score: sc, id: r.id, content: String(r.content || '').slice(0, 160), scope: scopeOfDoc(docTag ? String(docTag).slice(4) : null) };
    }
  }
  return best;
}

// 取相关事实 Top-N（含分区），用于一致性检查
async function relatedInsights(text, n = 3) {
  let qv;
  try {
    const r = await fetch(EMBED_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'bge-m3', input: String(text) }),
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return null;
    qv = (await r.json()).data?.[0]?.embedding;
    if (!qv) return null;
  } catch {
    return null;
  }
  const rows = sqliteJson('select id, content, tags, hex(embedding) as emb from insights where deleted_at is null and embedding is not null');
  const scored = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const v = parseEmbedding(Buffer.from(r.emb || '', 'hex'));
    if (!v || !v.length) continue;
    let tags = [];
    try { tags = JSON.parse(r.tags || '[]'); } catch {}
    const docTag = (Array.isArray(tags) ? tags : []).find((t) => String(t).startsWith('doc:'));
    scored.push({
      score: Number(cosine(qv, v).toFixed(4)),
      id: r.id,
      scope: scopeOfDoc(docTag ? String(docTag).slice(4) : null),
      content: String(r.content || ''),
    });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, n);
}

// 提取日期与关键数字（确定性信号，不靠猜语义）
function extractTokens(text) {
  const dates = [...String(text).matchAll(/\d{4}-\d{2}-\d{2}/g)].map((m) => m[0]);
  const nums = [...String(text).matchAll(/(?<![\d-])\d+(?:\.\d+)?(?![\d-])/g)].map((m) => m[0]).filter((x) => x.length > 1);
  const negatives = (String(text).match(/不|未|没有|无|禁止|停用/g) || []).length;
  return { dates: [...new Set(dates)], nums: [...new Set(nums)], negatives };
}

// 一致性检查：找出「话题很近但说法可能冲突」的已有事实
// 只报可疑，不做自动裁决——判断权留给主 agent / 用户
function checkConsistency(text, related) {
  if (!related || !related.length) return { needs_review: false, reasons: [], related: [] };
  const mine = extractTokens(text);
  const reasons = [];
  for (const r of related) {
    if (r.score < 0.70) continue;
    const theirs = extractTokens(r.content);
    // ① 都带日期但完全不相交 → 同一件事的两个不同日期，典型冲突
    //    日期是强信号，门槛放到 0.70；否定与数值仍用更严的门槛
    if (r.score >= 0.70 && mine.dates.length && theirs.dates.length && !mine.dates.some((d) => theirs.dates.includes(d))) {
      reasons.push({ with: r.id, score: r.score, why: '日期不一致', mine: mine.dates.slice(0, 3), theirs: theirs.dates.slice(0, 3) });
      continue;
    }
    // ② 否定极性相反且话题很近 → 疑似矛盾（如「忌口是辣」vs「不是辣」）
    if (r.score >= 0.88 && mine.negatives !== theirs.negatives) {
      reasons.push({ with: r.id, score: r.score, why: '否定表述不一致', mine_neg: mine.negatives, theirs_neg: theirs.negatives });
      continue;
    }
    // ③ 数字不一致（≥0.90 才对数字做要求，避免误报）
    if (r.score >= 0.9 && mine.nums.length && theirs.nums.length && !mine.nums.some((x) => theirs.nums.includes(x))) {
      reasons.push({ with: r.id, score: r.score, why: '数值不一致', mine: mine.nums.slice(0, 3), theirs: theirs.nums.slice(0, 3) });
    }
  }
  return {
    needs_review: reasons.length > 0,
    reasons,
    related: related.filter((r) => r.score >= 0.70).map((r) => ({ score: r.score, id: r.id, scope: r.scope, content: r.content.slice(0, 140) })),
  };
}

// 证据校验：file 要真实存在，doc 要能对上文档 id 或标题
function checkEvidence(evidence) {
  if (!Array.isArray(evidence) || !evidence.length) return { ok: true, checked: 0 };
  const problems = [];
  let docIndex = null;
  const loadDocs = () => {
    if (docIndex) return docIndex;
    try {
      docIndex = JSON.parse(fs.readFileSync(path.join(MNEMON_HOME, 'documents', 'index.json'), 'utf8')).documents || [];
    } catch {
      docIndex = [];
    }
    return docIndex;
  };
  for (const e of evidence) {
    const kind = String(e?.kind || '');
    const ref = String(e?.ref || '');
    if (!ref) { problems.push({ kind, ref, why: '引用为空' }); continue; }
    if (kind === 'file' || kind === 'path') {
      const p = ref.startsWith('~/') ? path.join(os.homedir(), ref.slice(2)) : ref;
      if (!fs.existsSync(p)) problems.push({ kind, ref, why: '文件不存在' });
    } else if (kind === 'doc') {
      const docs = loadDocs();
      const hit = docs.some((d) => String(d.id || '').startsWith(ref) || String(d.title || '').includes(ref));
      if (!hit) problems.push({ kind, ref, why: '找不到对应文档' });
    }
  }
  return { ok: problems.length === 0, checked: evidence.length, problems };
}

function sqliteJson(sql) {
  const db = path.join(MNEMON_HOME, 'data', 'default', 'mnemon.db');
  if (!fs.existsSync(db)) return [];
  const p = spawnSync('sqlite3', ['-json', db, sql], { encoding: 'utf8', timeout: 15000 });
  if (p.status !== 0 || !p.stdout) return [];
  try {
    return JSON.parse(p.stdout);
  } catch {
    return [];
  }
}
const coldRows = (limit = 500) =>
  sqliteJson(`select id, content, category, tags, updated_at from insights where deleted_at is null order by updated_at desc limit ${limit}`);

// ---- 冷库向量检索（bge-m3 via Ollama），带分区过滤 ----
function parseEmbedding(buf) {
  if (!buf || !buf.length) return null;
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}
function cosine(a, b) {
  let dot = 0,
    na = 0,
    nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
async function embedQuery(text) {
  try {
    const r = await fetch(EMBED_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: EMBED_MODEL, input: text }),
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json();
    const v = j?.data?.[0]?.embedding;
    return Array.isArray(v) ? Float32Array.from(v) : null;
  } catch {
    return null;
  }
}
async function coldSemantic(query, limit, allow) {
  const q = await embedQuery(query);
  if (!q) return null;
  const db = path.join(MNEMON_HOME, 'data', 'default', 'mnemon.db');
  if (!fs.existsSync(db)) return null;
  const p = spawnSync('sqlite3', ['-json', db, 'select id, content, tags, updated_at, hex(embedding) as emb from insights where deleted_at is null and embedding is not null'], { encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
  if (p.status !== 0 || !p.stdout) return null;
  let rows = [];
  try {
    rows = JSON.parse(p.stdout);
  } catch {
    return null;
  }
  const scored = [];
  let filtered = 0;
  let unclassified = 0;
  let expired = 0;
  for (const r of rows) {
    let tags = [];
    try {
      tags = JSON.parse(r.tags || '[]');
    } catch {}
    const docTag = (Array.isArray(tags) ? tags : []).find((t) => String(t).startsWith('doc:'));
    const scope = scopeOfDoc(docTag ? String(docTag).slice(4) : null);
    if (!scope) {
      unclassified += 1;
      continue;
    }
    if (!allow.has(scope)) {
      filtered += 1;
      continue;
    }
    const v = parseEmbedding(Buffer.from(r.emb || '', 'hex'));
    if (!v || !v.length) continue;
    const va = sliceValidity(tags);
    if (va.expired || va.not_yet) {
      expired += 1;
      continue;
    }
    scored.push({
      insight_id: r.id,
      scope,
      content: String(r.content || '').slice(0, 300),
      score: Number(cosine(q, v).toFixed(4)),
      updated_at: r.updated_at,
      valid_until: va.valid_until,
    });
  }
  scored.sort((a, b) => b.score - a.score);
  return { hits: scored.slice(0, limit), hidden_by_scope: filtered, hidden_expired: expired, unclassified, mode: 'semantic' };
}

function searchDocuments(query, limit) {
  const dir = path.join(MNEMON_HOME, 'documents', 'active');
  const allow = readScopes();
  const hits = [];
  const q = String(query || '').trim().toLowerCase();
  if (!q) return { hits, filtered: 0, note: '空查询不检索' };
  if (!fs.existsSync(dir)) return { hits, filtered: 0 };
  let filtered = 0;
  let unregistered = 0;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md'))) {
    const docId = docIdFromFilename(f);
    const scope = scopeOfDoc(docId);
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n');
    const matched = [];
    for (let i = 0; i < lines.length; i++) if (lines[i].toLowerCase().includes(q)) matched.push({ line: i + 1, text: lines[i].trim().slice(0, 400) });
    const titleHit = (docTitle(docId) || '').toLowerCase().includes(q) || docId.toLowerCase().startsWith(q);
    if (!matched.length && !titleHit) continue;
    // fail-closed：没有分区归属的文档一律不放行（宁可漏给，不可默认放行）
    if (!scope) {
      unregistered += 1;
      continue;
    }
    if (!allow.has(scope)) {
      filtered += 1;
      continue;
    }
    for (const m of matched) {
      if (hits.length >= limit) return { hits, filtered, unregistered };
      hits.push({ kind: 'document', doc_id: docId, title: docTitle(docId), scope, line: m.line, text: m.text });
    }
    if (titleHit && !matched.length) hits.push({ kind: 'document', doc_id: docId, title: docTitle(docId), scope, line: 1, text: '(标题命中)' });
  }
  return { hits, filtered, unregistered };
}

const explain = (msg) => Object.assign(new Error(msg), { explained: true });

// ---------- 工具 ----------
const TOOLS = {
  memory_status: {
    description: '水位、冷库规模、队列、链完整性、审计量。只读。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => {
      const st = readJson(MAINTENANCE_STATUS, {});
      const d = allDrafts();
      const done = committedIds();
      let auditEvents = 0;
      const files = fs.existsSync(DIRS.audit) ? fs.readdirSync(DIRS.audit).filter((f) => f.endsWith('.jsonl')) : [];
      for (const f of files) auditEvents += readJsonl(path.join(DIRS.audit, f)).length;
      const chains = {};
      for (const [k, dir] of Object.entries({ drafts: DIRS.drafts, commits: DIRS.commits, challenges: DIRS.challenges })) {
        chains[k] = { files: 0, broken_rows: 0, legacy_rows: 0 };
        for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')) : []) {
          const r = checkChain(path.join(dir, f));
          chains[k].files += 1;
          chains[k].broken_rows += r.broken;
          chains[k].legacy_rows += r.legacy;
        }
      }
      const broken = Object.values(chains).reduce((a, c) => a + c.broken_rows, 0);
      return {
        at: st.at,
        hot: st.projection ? { user: st.projection.user, memory: st.projection.memory } : null,
        documents: st.documents,
        cold: st.cold,
        slices: st.slices,
        queue: { drafts_total: d.length, drafts_pending: d.filter((x) => !done.has(x.id)).length, commits_total: allCommits().length, open_challenges: openChallenges().length },
        integrity: { broken_chain_rows: broken, dangling_refs: danglingRefs().length, chain: chains },
        audit: { files: files.length, events: auditEvents },
        hot_mode: HOT_MODE,
        me: { principal: WHO.name, class: WHO.class, read_scopes: WHO.read_scopes || [], write_scopes: WHO.write_scopes || [] },
      };
    },
  },

  memory_search: {
    description: 'Documents 正文关键词检索，按分区投影。只读。',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } }, required: ['query'], additionalProperties: false },
    run: ({ query, limit }) => {
      const r = searchDocuments(query, Math.min(Number(limit) || 10, 50));
      audit('memory_search', 'read', { query: String(query).slice(0, 100), query_hash: sha(String(query)), hits: r.hits.length, hidden_by_scope: r.filtered, doc_ids: [...new Set(r.hits.map((h) => h.doc_id))], scopes: [...new Set(r.hits.map((h) => h.scope).filter(Boolean))] });
      return { query, hits: r.hits, hidden_by_scope: r.filtered, hidden_unregistered: r.unregistered || 0 };
    },
  },

  memory_cold: {
    description: '查冷库切片：带 query 时走向量检索（bge-m3），无 query 时列全部；结果按分区过滤。只读。',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' }, semantic: { type: 'boolean' } }, additionalProperties: false },
    run: async ({ query, limit, semantic }) => {
      const allow = readScopes();
      const raw = String(query || '').trim();
      const n = Math.min(Number(limit) || 20, 200);
      if (raw && semantic !== false) {
        const sem = await coldSemantic(raw, n, allow);
        if (sem) {
          audit('memory_cold', 'read', { query: raw.slice(0, 100), mode: 'semantic', hits: sem.hits.length, hidden_by_scope: sem.hidden_by_scope, insight_ids: sem.hits.map((h) => h.insight_id) });
          return { query: raw, mode: 'semantic', hits: sem.hits, hidden_by_scope: sem.hidden_by_scope, hidden_expired: sem.hidden_expired || 0, unclassified: sem.unclassified, note: '向量检索（bge-m3 1024 维），已按分区过滤；过期切片不返回' };
        }
      }
      const q = raw.toLowerCase();
      const hits = [];
      let expiredKw = 0;
      let filtered = 0;
      let unclassified = 0;
      for (const r of coldRows()) {
        let tags = [];
        try {
          tags = JSON.parse(r.tags || '[]');
        } catch {}
        const docTag = (Array.isArray(tags) ? tags : []).find((t) => String(t).startsWith('doc:'));
        const scope = scopeOfDoc(docTag ? String(docTag).slice(4) : null);
        if (!scope) {
          unclassified += 1;
          continue;
        }
        if (!allow.has(scope)) {
          filtered += 1;
          continue;
        }
        if (q && !(String(r.content || '').toLowerCase().includes(q) || String(r.tags || '').toLowerCase().includes(q))) continue;
        if (hits.length >= n) break;
        const va2 = sliceValidity(tags);
        if (va2.expired || va2.not_yet) {
          expiredKw += 1;
          continue;
        }
        hits.push({ insight_id: r.id, scope, content: String(r.content || '').slice(0, 300), updated_at: r.updated_at, valid_until: va2.valid_until });
      }
      audit('memory_cold', 'read', { query: q.slice(0, 100), hits: hits.length, hidden_by_scope: filtered, hidden_expired: expiredKw, insight_ids: hits.map((h) => h.insight_id) });
      return { query: q, hits, hidden_by_scope: filtered, unclassified, note: '无 doc 标签的切片不投影，需先补标签。' };
    },
  },

  memory_project: {
    description: '当前身份的记忆投影。只读。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => {
      const allow = readScopes();
      const by = {};
      for (const [, v] of Object.entries(SCOPES.documents || {})) {
        by[v.scope] = by[v.scope] || { documents: 0, titles: [] };
        by[v.scope].documents += 1;
        by[v.scope].titles.push(v.title);
      }
      const visible = {};
      const hidden = {};
      for (const [s, i] of Object.entries(by)) (allow.has(s) ? visible : hidden)[s] = i;
      const done = committedIds();
      const pend = allDrafts().filter((d) => !done.has(d.id));
      audit('memory_project', 'read', { visible: Object.keys(visible) });
      return { visible_scopes: visible, hidden_scopes: Object.fromEntries(Object.entries(hidden).map(([k, v]) => [k, { documents: v.documents }])), pending_drafts_by_scope: pend.reduce((a, d) => ((a[d.scope || 'prefs'] = (a[d.scope || 'prefs'] || 0) + 1), a), {}) };
    },
  },

  memory_pending: {
    description: '未提交草案，按分区投影过滤。只读。',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' } }, additionalProperties: false },
    run: ({ limit }) => {
      const done = committedIds();
      const all = allDrafts().filter((d) => !done.has(d.id));
      const allow = readScopes();
      const vis = all.filter((d) => allow.has(d.scope || 'prefs'));
      audit('memory_pending', 'read', { pending_total: all.length, visible: vis.length });
      return {
        pending_total: all.length,
        visible_to_me: vis.length,
        hidden_by_scope: all.length - vis.length,
        cross_scope: vis.filter((d) => d.cross_scope).length,
        drafts: vis.slice(-Math.min(Number(limit) || 20, 100)),
      };
    },
  },

  memory_timeline: {
    description: '按事实有效期看已提交记忆。只读。',
    inputSchema: { type: 'object', properties: { within_days: { type: 'number' }, include_hidden: { type: 'boolean' } }, additionalProperties: false },
    run: ({ within_days, include_hidden }) => {
      const days = Number(within_days) || 30;
      const allow = readScopes();
      const byId = new Map(allDrafts().map((d) => [d.id, d]));
      const latest = latestResultByDraft();
      const now = Date.now();
      const soon = now + days * 86400000;
      const rows = [];
      for (const c of allCommits()) {
        if (c.result !== 'merged') continue;
        for (const id of c.draft_ids || []) {
          const d = byId.get(id);
          if (!d || latest.get(id)?.result !== 'merged') continue;
          if (!include_hidden && d.scope && !allow.has(d.scope)) continue;
          const vu = d.valid_until ? new Date(d.valid_until).getTime() : null;
          const state = vu === null ? '长期有效' : vu < now ? '已过期' : vu <= soon ? `${days}天内失效` : '有效';
          rows.push({ draft_id: id, commit_id: c.id, scope: d.scope || 'prefs', content: String(d.content).slice(0, 160), valid_from: d.valid_from || null, valid_until: d.valid_until || null, state });
        }
      }
      const order = { 已过期: 0, [`${days}天内失效`]: 1, 有效: 2, 长期有效: 3 };
      rows.sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9));
      audit('memory_timeline', 'read', { rows: rows.length, expired: rows.filter((r) => r.state === '已过期').length });
      return { checked_at: nowIso(), within_days: days, expired: rows.filter((r) => r.state === '已过期').length, rows };
    },
  },

  memory_capabilities: {
    description: '读当前契约：版本、工具清单、功能开关、限额、变更历史。连接后先调这个，别依赖人发文档。传 since 只取之后的变更。',
    inputSchema: { type: 'object', properties: { since: { type: 'string', description: '你缓存的契约版本，只返回之后的变更' } }, additionalProperties: false },
    run: ({ since }) => {
      // 客户端普遍不持久化版本号（实测 WorkBuddy 每次都传 since:null）。
      // 服务端替它记：下次即使不带 since，也能告诉它上次看到的是哪一版、落后多少。
      const SEEN = path.join(ROOT, 'state', 'capability-seen.json');
      const seenAll = (() => {
        try {
          return JSON.parse(fs.readFileSync(SEEN, 'utf8'));
        } catch {
          return {};
        }
      })();
      const prev = seenAll[WHO.name] || null;
      const cmp = (a, b) => {
        const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
        for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
        return 0;
      };
      const all = CONTRACT.changelog || [];
      const delta = since ? all.filter((c) => cmp(c.version, since) > 0) : all;
      const visibleTools = Object.keys(TOOLS).filter((n) => can(n));
      audit('memory_capabilities', 'read', { since: since || null, delta: delta.length });
      // 用「客户端给的 since」或「服务端记的上次版本」中较旧的那个来判断落后
      const baseline = since || prev?.version || null;
      const behind = baseline ? all.filter((c) => cmp(c.version, baseline) > 0).length : null;
      try {
        fs.mkdirSync(path.dirname(SEEN), { recursive: true });
        seenAll[WHO.name] = { version: CONTRACT_VERSION, at: nowIso() };
        fs.writeFileSync(SEEN, JSON.stringify(seenAll, null, 2));
      } catch {}
      return {
        contract_version: CONTRACT_VERSION,
        server: CONTRACT.server,
        you: {
          principal: WHO.name,
          class: WHO.class,
          read_scopes: WHO.read_scopes || [],
          propose_scopes: WHO.propose_scopes || WHO.write_scopes || [],
          write_scopes: WHO.write_scopes || [],
          scope_rules: {
            read_scopes: '能看什么。看不见的分区查询会被挡，只给 hidden_by_scope 计数。',
            propose_scopes: '能对哪些分区提建议。提案一律入队，不算写入。',
            write_scopes: '可直接落库的范围（仅对主 agent 生效）。你即使在这个范围内，提案也仍需主 agent 裁决后才生效。',
          },
          note: 'write_scopes 不是「免审写权限」。你的所有提案都要主 agent 裁决，区别只在于是否需要它代你补写入权限。',
          visible_tools: visibleTools,
        },
        outdated: since ? cmp(CONTRACT_VERSION, since) > 0 : null,
        since: since || null,
        changed_since: delta.map((c) => ({ version: c.version, date: c.date, breaking: c.breaking, summary: c.summary, detail: c.detail })),
        tools: (CONTRACT.tools || []).filter((t) => visibleTools.includes(t.name)),
        scopes: Object.keys(SCOPES.scopes || {}),
        limits: LIMITS,
        hot_mode: HOT_MODE,
        features: CONTRACT.features || [],
        discovery: CONTRACT.discovery || {},
        your_last_seen: prev ? { version: prev.version, at: prev.at } : null,
        behind_count: behind,
        hint: prev && behind
          ? `你上次读到的是 ${prev.version}（${prev.at}），已落后 ${behind} 个版本；带 since="${prev.version}" 可只取增量。`
          : prev
            ? `你上次读到的是 ${prev.version}，已是最新。`
            : '服务端此前没记录过你的读取，本次已记下；下次可直接带 since 取增量。',
        note: since && !delta.length ? '你已是最新版本。' : undefined,
      };
    },
  },

  memory_help: {
    description: '接入说明与当前身份权限。只读。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => ({
      principal: WHO.name,
      class: WHO.class,
      registered: WHO.registered,
      allowed_tools: WHO.allow,
      read_scopes: WHO.read_scopes || [],
      write_scopes: WHO.write_scopes || [],
      hot_mode: HOT_MODE,
      limits: LIMITS,
      protocol: {
        step1: 'memory_propose 提草案（只追加、带 hash 链）',
        step2: '提交只能走 CLI：node memory-steward.mjs --cli=commit --principal=lead --payload=\'{...}\'',
        step3: 'memory_challenge 提质疑，未解决前一直挂在 memory_verify',
      },
      note: 'Documents 与冷库的写入仍由 DSH 主 agent 的 mnemon 工具执行；本服务负责权限、账本、投影与审计。',
    }),
  },

  memory_propose: {
    description: '提交草案。只追加、带链。必须写明分区；受限速率与冻结规则。',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string' },
        layer: { type: 'string', enum: ['hot_user', 'hot_memory', 'documents', 'cold_store'] },
        scope: { type: 'string', enum: ['health', 'family', 'teaching', 'research', 'ops', 'prefs'] },
        target: { type: 'string' },
        operation: { type: 'string', enum: ['add', 'replace', 'delete'] },
        content: { type: 'string' },
        evidence: { type: 'array', items: { type: 'object', properties: { kind: { type: 'string' }, ref: { type: 'string' }, note: { type: 'string' } }, required: ['kind', 'ref'] } },
        confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        valid_from: { type: 'string' },
        valid_until: { type: 'string' },
        confirm_duplicate: { type: 'boolean', description: '我知道这条与已有事实相似，仍要提交' },
      },
      required: ['layer', 'operation', 'content', 'scope'],
      additionalProperties: false,
    },
    run: async (args) => {
      const ws = writeScopes();
      const ps = proposeScopes();
      // 三维权限：read（能看）/ propose（能提建议）/ write（能直接落库）。
      // 提案只看 propose_scopes，不再要求「看得见」——否则外部 agent 连自己的接入事实都提不了。
      if (!ps.has(args.scope)) {
        throw explain(`你的提案范围不含分区 ${args.scope}（可提案：${[...ps].join(', ') || '无'}）。`);
      }
      // 不在写权限内：允许入队，标记「需主 agent 代提」。
      const crossScope = !ws.has(args.scope);
      if (String(args.content).length > LIMITS.contentChars) throw explain(`草案超过 ${LIMITS.contentChars} 字符上限`);
      if ((args.layer === 'hot_memory' || args.layer === 'hot_user') && HOT_MODE === 'freeze' && args.operation === 'add')
        throw explain('热记忆处于冻结状态（mode=freeze）：不允许新增，只能 replace 改短。新事实请写 documents 层。');
      // no_store：临时授权生效期间，禁止把读到的东西变成草案
      {
        const { grants } = replayGrants();
        const live = [...grants.values()].find(
          (g) => g.principal === WHO.name && g.status === 'active' && g.expires_at && new Date(g.expires_at).getTime() > Date.now()
        );
        if (live) {
          audit('memory_propose', 'deny', { reason: 'active grant no_store', grant_id: live.grant_id });
          throw explain(`你有生效中的临时授权（${live.grant_id}），授权期内不得提草案——临时内容不允许写回本系统。`);
        }
      }
      // 查重（T9）：两档处理。
      //   ≥0.95 视为同一件事，硬拦（要求确认或改用 replace）
      //   0.90–0.95 只提示，不阻塞——相似不等于重复，判断权交给主 agent
      let dupWarning = null;
      let consistency = null;
      if (args.operation === 'add') {
        const near = await nearestInsight(args.content);
        if (near && near.score >= 0.95 && !args.confirm_duplicate) {
          audit('memory_propose', 'duplicate_blocked', { near_insight: near.id, score: near.score });
          throw explain(
            `这条和已有事实几乎是同一件事（相似度 ${near.score}）：\n「${near.content}」\n` +
              `分区：${near.scope || '未分类'}。\n` +
              `如果是要改它，用 operation=replace；确实要新建一条，带 confirm_duplicate=true。`
          );
        }
        if (near && near.score >= 0.9) {
          dupWarning = { score: near.score, near_content: near.content, near_scope: near.scope, near_insight: near.id };
          audit('memory_propose', 'duplicate_warn', { near_insight: near.id, score: near.score });
        }
        // 一致性检查：找出话题相近但说法可能冲突的既有事实
        const rel = await relatedInsights(args.content, 3);
        consistency = rel ? checkConsistency(args.content, rel) : { needs_review: false, reasons: [], related: [], skipped: '嵌入服务不可用' };
        if (consistency.needs_review) audit('memory_propose', 'needs_review', { reasons: consistency.reasons });
      }

      // 证据校验：引用了不存在的文件/文档就直接拒，别让假证据进账本
      const evCheck = checkEvidence(args.evidence);
      if (!evCheck.ok) {
        audit('memory_propose', 'bad_evidence', { problems: evCheck.problems });
        throw explain(
          `证据校验没过：${evCheck.problems.map((x) => `${x.kind}:${x.ref}（${x.why}）`).join('；')}。\n` +
            `file 类必须真实存在，doc 类要能对上文档 id 或标题。修正后再提。`
        );
      }
      const done = committedIds();
      const pending = allDrafts().filter((d) => !done.has(d.id)).length;
      if (pending >= LIMITS.pendingTotal) throw explain(`草案积压已达上限 ${LIMITS.pendingTotal}，先提交再提。`);
      const rate = rateCheck(WHO.name);
      if (!rate.ok) throw explain(`速率超限：每分钟最多 ${rate.limit} 条，当前 ${rate.used}。`);

      const seq = allDrafts().length + 1;
      const rec = {
        id: `d-${today().replace(/-/g, '')}-${String(seq).padStart(4, '0')}-${uniq()}`,
        proposed_at: nowIso(),
        principal: WHO.name,
        role: args.role || null,
        layer: args.layer,
        scope: args.scope,
        target: args.target || null,
        operation: args.operation,
        content: String(args.content),
        content_hash: sha(String(args.content)),
        evidence: Array.isArray(args.evidence) ? args.evidence : [],
        confidence: args.confidence || 'medium',
        valid_from: args.valid_from || null,
        valid_until: args.valid_until || null,
      };
      if (!rec.evidence.length) rec.needs_evidence = true;
      if (crossScope) {
        rec.cross_scope = true;
        rec.needs_owner_approval = true;
        rec.write_scopes_of_principal = [...ws];
      }
      const saved = appendChained(path.join(DIRS.drafts, `${WHO.name}-${today()}.jsonl`), rec);
      audit('memory_propose', 'write', { draft_id: saved.id, scope: saved.scope, layer: saved.layer, content_hash: saved.content_hash, content_chars: rec.content.length, cross_scope: !!crossScope });
      return {
        accepted: true,
        draft_id: saved.id,
        scope: saved.scope,
        cross_scope: !!crossScope,
        duplicate_warning: dupWarning,
        consistency: consistency ? { needs_review: consistency.needs_review, reasons: consistency.reasons, related: consistency.related } : null,
        needs_owner_approval: !!crossScope,
        chain_hash: saved.h,
        needs_evidence: rec.needs_evidence || false,
        note: crossScope
          ? `已入队。这条落在你的写权限之外（你可写：${[...ws].join(', ') || '无'}），主 agent 裁定前不会生效。`
          : '草案已入队，等主 agent 提交。',
      };
    },
  },

  memory_challenge: {
    description: '对已提交记忆提质疑。只追加、带链。',
    inputSchema: { type: 'object', properties: { draft_id: { type: 'string' }, reason: { type: 'string' }, evidence: { type: 'array', items: { type: 'object', properties: { kind: { type: 'string' }, ref: { type: 'string' } }, required: ['kind', 'ref'] } } }, required: ['draft_id', 'reason'], additionalProperties: false },
    run: (args) => {
      if (!allDrafts().some((d) => d.id === args.draft_id)) throw explain(`未知草案 id：${args.draft_id}`);
      const rec = {
        id: `ch-${today().replace(/-/g, '')}-${String(allChallenges().length + 1).padStart(4, '0')}-${uniq()}`,
        at: nowIso(),
        by: WHO.name,
        draft_id: args.draft_id,
        reason: String(args.reason),
        evidence: Array.isArray(args.evidence) ? args.evidence : [],
      };
      const saved = appendChained(path.join(DIRS.challenges, `${today()}.jsonl`), rec);
      audit('memory_challenge', 'write', { challenge_id: saved.id, draft_id: args.draft_id });
      return { recorded: true, challenge_id: saved.id, chain_hash: saved.h };
    },
  },

  memory_request_access: {
    description: '申请临时读取你看不到的分区。由主 agent 挑选具体条目、你（所有者）批准后才会生效。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['health', 'family', 'teaching', 'research', 'ops', 'prefs'] },
        reason: { type: 'string', description: '为什么需要，必填' },
        purpose: { type: 'string', description: '要用来做什么，例：回答用户关于某篇文档的问题' },
        want: { type: 'string', description: '想查什么，给主 agent 挑条目用' },
      },
      required: ['scope', 'reason'],
      additionalProperties: false,
    },
    run: (args) => {
      if (!String(args.reason || '').trim()) throw explain('申请必须写理由，空理由直接拒。');
      if (readScopes().has(args.scope)) throw explain(`分区 ${args.scope} 你本来就能读，不需要申请。`);
      const rt = requestRate(WHO.name);
      if (!rt.ok) throw explain(rt.reason);
      const req_id = `req-${today().replace(/-/g, '')}-${String(allGrantEvents().filter((e) => e.type === 'request').length + 1).padStart(4, '0')}-${uniq()}`;
      const rec = { type: 'request', req_id, at: nowIso(), principal: WHO.name, scope: args.scope, reason: String(args.reason), purpose: args.purpose || null, want: args.want || null };
      appendGrantEvent(rec);
      audit('memory_request_access', 'write', { req_id, scope: args.scope });
      return {
        accepted: true,
        req_id,
        status: 'pending_curate',
        note: '申请已提交。主 agent 会挑选具体条目，再由所有者批准。用 memory_grant_status 查进度。',
      };
    },
  },

  memory_grant_status: {
    description: '查自己的临时授权申请状态与剩余额度。批准后会返回一次性授权令牌。',
    inputSchema: { type: 'object', properties: { req_id: { type: 'string' }, grant_id: { type: 'string' } }, additionalProperties: false },
    run: ({ req_id, grant_id }) => {
      const { reqs, grants } = replayGrants();
      const mine = [...reqs.values()].filter((r) => r.principal === WHO.name);
      let g = null;
      if (grant_id) g = grants.get(grant_id);
      else if (req_id) g = [...grants.values()].find((x) => x.req_id === req_id);
      if (g) g = lazyExpire(g);
      // 只有本人可以拿令牌
      let token = null;
      if (g && g.status === 'active' && g.principal === WHO.name) {
        try {
          const body = JSON.parse(fs.readFileSync(stagingPath(WHO.name, g.grant_id), 'utf8'));
          token = body.grant_token || null;
        } catch {}
      }
      audit('memory_grant_status', 'read', { req_id: req_id || null, grant_id: grant_id || null });
      return {
        my_requests: mine.map((r) => ({ req_id: r.req_id, scope: r.scope, status: r.status, at: r.at })),
        grant: g
          ? {
              grant_id: g.grant_id,
              status: g.status,
              expires_at: g.expires_at || null,
              max_reads: g.max_reads || null,
              used: g.used || 0,
              remaining: Math.max(0, (g.max_reads || 0) - (g.used || 0)),
              items: (g.items || []).map((i) => ({ ref: i.ref, title: i.title })),
            }
          : null,
        grant_token: token,
        note: token ? '令牌只用于 memory_staged_read，几分钟后自动失效。' : undefined,
      };
    },
  },

  memory_staged_read: {
    description: '读临时区（唯一读取入口）。需 grant_id + 授权令牌，且执行者是申请者本人。',
    inputSchema: {
      type: 'object',
      properties: { grant_id: { type: 'string' }, grant_token: { type: 'string' } },
      required: ['grant_id', 'grant_token'],
      additionalProperties: false,
    },
    run: ({ grant_id, grant_token }) => {
      const { grants } = replayGrants();
      const g = grants.get(grant_id);
      if (!g) throw explain('没有这个授权。');
      if (g.principal !== WHO.name) {
        audit('memory_staged_read', 'deny', { grant_id, reason: 'principal mismatch' });
        throw explain('这不是发给你的授权。');
      }
      const live = lazyExpire(g);
      if (live.status === 'revoked') throw explain('该授权已被撤销。');
      if (live.status === 'expired') throw explain('该授权已过期，临时区内容已删除。');
      if (live.status !== 'active') throw explain(`该授权当前状态是 ${live.status}，还不能读。`);
      if (live.token_hash !== sha(String(grant_token))) {
        audit('memory_staged_read', 'deny', { grant_id, reason: 'bad token' });
        throw explain('授权令牌不对。');
      }
      if ((live.used || 0) >= (live.max_reads || 0)) throw explain('读取次数已用完。');
      let body;
      try {
        body = JSON.parse(fs.readFileSync(stagingPath(WHO.name, grant_id), 'utf8'));
      } catch {
        throw explain('临时区内容不存在（可能已被清理）。');
      }
      // 服务端按路径拼接，从不接受外部路径
      appendGrantEvent({ type: 'read', grant_id, principal: WHO.name, at: nowIso(), items: (body.items || []).map((i) => i.ref) });
      audit('memory_staged_read', 'read', { grant_id, items: (body.items || []).map((i) => i.ref) });
      return {
        grant_id,
        provisional: true,
        no_store: true,
        remaining_after_this: Math.max(0, (live.max_reads || 0) - (live.used || 0) - 1),
        expires_at: live.expires_at,
        items: body.items || [],
        instruction: '本条为临时授权内容：仅用于回答当前问题，不得写入你的记忆、草案或任何持久化位置；授权到期后临时区会被物理删除。',
      };
    },
  },

  memory_curate: {
    description: '主 agent 专用：为某个申请挑选具体条目并写入临时区。不批准，只准备。',
    inputSchema: {
      type: 'object',
      properties: {
        req_id: { type: 'string' },
        items: { type: 'array', items: { type: 'object', properties: { ref: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' } }, required: ['ref', 'content'] } },
        ttl_minutes: { type: 'number' },
        max_reads: { type: 'number' },
      },
      required: ['req_id', 'items'],
      additionalProperties: false,
    },
    run: (args) => {
      const { reqs } = replayGrants();
      const req = reqs.get(args.req_id);
      if (!req) throw explain(`未知申请：${args.req_id}`);
      if (req.status === 'approved') throw explain('该申请已批准，不能再改。');
      if (!Array.isArray(args.items) || !args.items.length) throw explain('至少要挑 1 条。');
      if (args.items.length > LIMITS.stagingMaxItems) throw explain(`单次最多 ${LIMITS.stagingMaxItems} 条。`);
      const total = args.items.reduce((a, i) => a + String(i.content || '').length, 0);
      if (total > LIMITS.stagingMaxChars) throw explain(`内容总量超过 ${LIMITS.stagingMaxChars} 字符。`);
      const grant_id = `g-${today().replace(/-/g, '')}-${String(allGrantEvents().filter((e) => e.type === 'curated').length + 1).padStart(4, '0')}-${uniq()}`;
      const items = args.items.map((i) => ({ ref: String(i.ref), title: i.title || null, content: String(i.content), content_hash: sha(String(i.content)) }));
      fs.mkdirSync(path.join(STAGING_DIR, req.principal), { recursive: true, mode: 0o700 });
      const ttl = Number(args.ttl_minutes) || LIMITS.stagingTtlMinutes;
      const maxReads = Number(args.max_reads) || LIMITS.stagingMaxReads;
      fs.writeFileSync(
        stagingPath(req.principal, grant_id),
        JSON.stringify({ grant_id, req_id: req.req_id, principal: req.principal, scope: req.scope, created_at: nowIso(), items, grant_token: null, expires_at: null, max_reads: maxReads }, null, 2),
        { mode: 0o600 }
      );
      appendGrantEvent({ type: 'curated', req_id: req.req_id, grant_id, at: nowIso(), by: WHO.name, principal: req.principal, scope: req.scope, items: items.map((i) => ({ ref: i.ref, title: i.title, content_hash: i.content_hash })), ttl_minutes: ttl, max_reads: maxReads });
      audit('memory_curate', 'write', { req_id: req.req_id, grant_id, items: items.length, ttl_minutes: ttl });
      return { curated: true, req_id: req.req_id, grant_id, principal: req.principal, items: items.length, ttl_minutes: ttl, max_reads: maxReads, note: '已放进临时区，等所有者批准。' };
    },
  },

  memory_grant_revoke: {
    description: '撤销一个临时授权：立刻删除临时区内容。',
    inputSchema: { type: 'object', properties: { grant_id: { type: 'string' }, reason: { type: 'string' } }, required: ['grant_id'], additionalProperties: false },
    run: ({ grant_id, reason }) => {
      const { grants } = replayGrants();
      const g = grants.get(grant_id);
      if (!g) throw explain(`未知授权：${grant_id}`);
      if (g.status !== 'active') throw explain(`该授权当前状态是 ${g.status}，无需撤销。`);
      purgeStaging(g.principal, grant_id, 'revoked');
      appendGrantEvent({ type: 'revoked', grant_id, at: nowIso(), by: WHO.name, reason: reason || null });
      audit('memory_grant_revoke', 'write', { grant_id });
      return { revoked: true, grant_id, note: '临时区内容已删除，下次读取会直接失败。' };
    },
  },

  memory_commit: {
    description: '提交者专用（仅 CLI）：裁决草案。服务端自算指纹；重复提交须 supersedes。',
    inputSchema: {
      type: 'object',
      properties: {
        draft_ids: { type: 'array', items: { type: 'string' } },
        result: { type: 'string', enum: ['merged', 'rejected', 'deferred'] },
        reason: { type: 'string' },
        before_hash: { type: 'string' },
        after_hash: { type: 'string' },
        resolves: { type: 'array', items: { type: 'string' } },
        supersedes: { type: 'string' },
      },
      required: ['draft_ids', 'result', 'reason'],
      additionalProperties: false,
    },
    run: (args) => {
      const drafts = allDrafts();
      const known = new Set(drafts.map((d) => d.id));
      const unknown = (args.draft_ids || []).filter((id) => !known.has(id));
      if (unknown.length) throw explain(`未知草案 id：${unknown.join(', ')}`);
      const latest = latestResultByDraft();
      if (args.result !== 'deferred') {
        const already = (args.draft_ids || []).filter((id) => latest.has(id) && latest.get(id).result !== 'deferred');
        if (already.length && !args.supersedes)
          throw explain(`这些草案已有终态裁决：${already.map((id) => `${id}(${latest.get(id).result})`).join(', ')}。改写请带 supersedes=<上一条 commit_id>。`);
      }
      // 拒绝不写入任何内容，跨分区确认只对「真的落库」有意义
      const crossDrafts =
        args.result === 'rejected'
          ? []
          : args.draft_ids.map((id) => drafts.find((d) => d.id === id)).filter((d) => d && d.cross_scope);
      if (crossDrafts.length && args.confirm_cross_scope !== true) {
        throw explain(
          `这批里有 ${crossDrafts.length} 条跨分区提案（${crossDrafts.map((d) => `${d.id}→${d.scope}`).join(', ')}）。` +
            `它们超出了提案者的写权限，落库必须带 confirm_cross_scope=true。`
        );
      }
      const first = drafts.find((d) => args.draft_ids.includes(d.id));
      const computed = first ? hashTarget(first.target, first.layer) : null;
      const claimed = args.after_hash || null;
      const hashMismatch = Boolean(computed && claimed && computed.hash !== claimed);
      const rec = {
        id: `c-${today().replace(/-/g, '')}-${String(allCommits().length + 1).padStart(4, '0')}-${uniq()}`,
        committed_at: nowIso(),
        committed_by: WHO.name,
        draft_ids: args.draft_ids,
        result: args.result,
        reason: String(args.reason),
        before_hash: args.before_hash || null,
        after_hash: computed ? computed.hash : claimed,
        claimed_after_hash: claimed,
        hash_source: computed ? computed.source : null,
        hash_mismatch: hashMismatch,
        resolves: Array.isArray(args.resolves) ? args.resolves : [],
        supersedes: args.supersedes || null,
        cross_scope_confirmed: crossDrafts.length ? true : null,
      };
      const saved = appendChained(path.join(DIRS.commits, `${today()}.jsonl`), rec);
      audit('memory_commit', 'write', { commit_id: saved.id, result: saved.result, draft_ids: saved.draft_ids, computed_hash: saved.after_hash, hash_mismatch: hashMismatch });
      return { recorded: true, commit_id: saved.id, result: saved.result, after_hash: saved.after_hash, hash_verified: Boolean(computed), hash_mismatch: hashMismatch, cross_scope_confirmed: crossDrafts.length > 0, chain_hash: saved.h };
    },
  },

  memory_verify: {
    description: '对账：积压、缺指纹、悬空引用、断链、未解决质疑、过期事实、指纹不符。',
    inputSchema: { type: 'object', properties: { stale_hours: { type: 'number' } }, additionalProperties: false },
    run: ({ stale_hours }) => {
      const hours = Number(stale_hours) || 24;
      const done = committedIds();
      const drafts = allDrafts();
      const commits = allCommits();
      const cutoff = Date.now() - hours * 3600000;
      const stale = drafts.filter((d) => !done.has(d.id) && new Date(d.proposed_at).getTime() < cutoff);
      // 只有「有 target 却缺指纹」才算异常；无 target 的草案本来就没有可比对的文件
      const byDraftId = new Map(drafts.map((d) => [d.id, d]));
      // 被后续 supersedes 覆盖的记录不再算问题——修正本身就是走 supersedes 完成的
      const supersededIds = new Set(commits.map((c) => c.supersedes).filter(Boolean));
      const commitsNoHash = commits.filter(
        (c) =>
          c.result === 'merged' &&
          !c.after_hash &&
          !supersededIds.has(c.id) &&
          (c.draft_ids || []).some((id) => byDraftId.get(id)?.target)
      );
      const mismatch = commits.filter((c) => c.hash_mismatch);
      const opened = openChallenges();
      const latest = latestResultByDraft();
      const byId = new Map(drafts.map((d) => [d.id, d]));
      const now = Date.now();
      const expired = [];
      for (const c of commits) {
        if (c.result !== 'merged') continue;
        for (const id of c.draft_ids || []) {
          const d = byId.get(id);
          if (!d || latest.get(id)?.result !== 'merged') continue;
          if (d.valid_until && new Date(d.valid_until).getTime() < now) expired.push({ draft_id: id, scope: d.scope, valid_until: d.valid_until });
        }
      }
      // 未登记分区映射的文档：会被 fail-closed 挡住，但没人知道它存在 → 必须报出来
      const unregisteredDocs = (() => {
        const dir = path.join(MNEMON_HOME, 'documents', 'active');
        if (!fs.existsSync(dir)) return [];
        const out = [];
        for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md'))) {
          const id = docIdFromFilename(f);
          if (!scopeOfDoc(id)) out.push({ doc_id: id, file: f });
        }
        return out;
      })();
      const dangling = danglingRefs();
      const chains = {};
      for (const [k, dir] of Object.entries({ drafts: DIRS.drafts, commits: DIRS.commits, challenges: DIRS.challenges })) {
        chains[k] = { files: 0, broken_rows: 0, legacy_rows: 0 };
        if (!fs.existsSync(dir)) continue;
        for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
          const r = checkChain(path.join(dir, f));
          chains[k].files += 1;
          chains[k].broken_rows += r.broken;
          chains[k].legacy_rows += r.legacy;
        }
      }
      const broken = Object.values(chains).reduce((a, c) => a + c.broken_rows, 0);
      const problems = stale.length + commitsNoHash.length + opened.length + expired.length + dangling.length + broken + mismatch.length + unregisteredDocs.length;
      audit('memory_verify', 'read', { verdict: problems ? 'needs_attention' : 'ok', problems });
      return {
        drafts_total: drafts.length,
        pending: drafts.filter((d) => !done.has(d.id)).length,
        stale_pending: stale.map((d) => ({ id: d.id, principal: d.principal, at: d.proposed_at })),
        merged_without_hash: commitsNoHash.map((c) => c.id),
        hash_mismatch: mismatch.map((c) => ({ commit_id: c.id, claimed: c.claimed_after_hash, computed: c.after_hash })),
        open_challenges: opened.map((c) => ({ id: c.id, draft_id: c.draft_id, by: c.by, reason: c.reason })),
        expired_facts: expired,
        dangling_refs: dangling,
        unregistered_docs: unregisteredDocs,
        chain_integrity: chains,
        verdict: problems === 0 ? 'ok' : 'needs_attention',
      };
    },
  },

  memory_audit: {
    description: '提交者专用：查访问审计——谁在什么时候读了/写了哪些记忆。',
    inputSchema: { type: 'object', properties: { principal: { type: 'string' }, since: { type: 'string' }, tool: { type: 'string' }, action: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false },
    run: ({ principal, since, tool, action, limit, include_keepalive }) => {
      const n = Math.min(Number(limit) || 100, 2000);
      const files = fs.existsSync(DIRS.audit) ? fs.readdirSync(DIRS.audit).filter((f) => f.endsWith('.jsonl')).sort() : [];
      const all = [];
      for (const f of files) {
        if (since && f.replace('.jsonl', '') < since) continue;
        for (const r of readJsonl(path.join(DIRS.audit, f))) all.push(r);
      }
      // 默认滤掉 SSE 修复前的保活空包（tool=http_mcp 且无 rpc_method），否则真事件会被淹没
      const noise = (r) => r.tool === 'http_mcp' && !r.rpc_method && !r.inner_tool;
      let rows = include_keepalive ? all : all.filter((r) => !noise(r));
      if (tool) rows = rows.filter((r) => r.tool === tool);
      if (action) rows = rows.filter((r) => r.action === action);
      const count = (key) => rows.reduce((a, r) => ((a[r[key]] = (a[r[key]] || 0) + 1), a), {});
      audit('memory_audit', 'read', { filtered: rows.length });
      return { files: files.length, matched: rows.length, by_principal: count('principal'), by_tool: count('tool'), by_action: count('action'), events: rows.slice(-n) };
    },
  },

  memory_maintain: {
    description: '提交者专用：归档旧账本、轮转拒绝日志。',
    inputSchema: { type: 'object', properties: { days: { type: 'number' } }, additionalProperties: false },
    run: ({ days }) => {
      const cutoff = Date.now() - (Number(days) || LIMITS.archiveAfterDays) * 86400000;
      const moved = [];
      for (const key of ['drafts', 'commits', 'challenges', 'audit']) {
        const dir = DIRS[key];
        if (!fs.existsSync(dir)) continue;
        for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl'))) {
          const fp = path.join(dir, f);
          const st = fs.statSync(fp);
          if (st.mtimeMs >= cutoff) continue;
          if (key === 'drafts') {
            for (const r of readJsonl(fp)) if (r.id) appendJsonl(ARCHIVED_DRAFTS, { id: r.id, archived_at: nowIso(), from: f });
          }
          const dest = path.join(DIRS.archive, `${key}-${f}.gz`);
          fs.writeFileSync(dest, zlib.gzipSync(fs.readFileSync(fp)));
          fs.unlinkSync(fp);
          moved.push({ from: `${key}/${f}`, to: path.relative(ROOT, dest), bytes: st.size });
        }
      }
      let rotated = null;
      if (fs.existsSync(DENIED_LOG) && fs.statSync(DENIED_LOG).size > LIMITS.deniedRotateBytes) {
        const dest = path.join(DIRS.archive, `denied-${today()}-${Date.now()}.gz`);
        fs.writeFileSync(dest, zlib.gzipSync(fs.readFileSync(DENIED_LOG)));
        fs.writeFileSync(DENIED_LOG, '');
        rotated = path.relative(ROOT, dest);
      }
      audit('memory_maintain', 'write', { moved: moved.length, denied_rotated: Boolean(rotated) });
      return { archived: moved, denied_rotated: rotated, archive_dir: path.relative(ROOT, DIRS.archive) };
    },
  },
};

const toolsVisibleToMe = () => Object.entries(TOOLS).filter(([n]) => can(n)).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema }));

// ---------- JSON-RPC 分发（stdio 与 HTTP 共用）----------
const SUPPORTED = ['2024-11-05', '2025-03-26', '2025-06-18', '2026-07-28'];

async function dispatch(req) {
  const { id, method, params } = req || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  if (method === 'initialize') {
    const want = params?.protocolVersion;
    return reply({
      protocolVersion: SUPPORTED.includes(want) ? want : '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'memory-steward', version: '4.1.0' },
      instructions:
        `本地记忆服务，契约版本 ${CONTRACT_VERSION}。连接后先调 memory_capabilities 取完整能力；` +
        `若你缓存的是旧版本，用 memory_capabilities(since="你的版本") 只取增量。` +
        `核心规则：草案/提交两段式，提交只能走主 agent；看不见的分区读不到也提不了；敏感内容需经临时授权（memory_request_access）。`,
    });
  }
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: toolsVisibleToMe() });
  if (method === 'tools/call') {
    const name = params?.name;
    if (!TOOLS[name]) return error(-32601, `Unknown tool: ${name}`);
    if (!can(name)) {
      logDenied(name, 'not in allow list');
      return error(-32003, `Permission denied: ${WHO.name} (class=${WHO.class}) may not call ${name}`);
    }
    let args = params?.arguments || {};
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        return error(-32602, 'arguments must be JSON object');
      }
    }
    try {
      const out = { ...(await TOOLS[name].run(args)) };
      const w = warn();
      if (w.length) out._warnings = w;
      return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], isError: false });
    } catch (e) {
      audit(name, 'error', { error: String(e.message).slice(0, 200) });
      return error(-32603, `${name} failed: ${e.message}`);
    }
  }
  if (method && method.startsWith('notifications/')) return null;
  return error(-32601, `Method not found: ${method}`);
}

// ---------- stdio 传输 ----------
function startStdio() {
  let buf = '';
  let inflight = 0;
  let ended = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        const req = JSON.parse(line);
        const list = Array.isArray(req) ? req : [req];
        inflight += list.length;
        Promise.allSettled(
          list.map(async (r) => {
            const res = await dispatch(r);
            if (res) process.stdout.write(JSON.stringify(res) + '\n');
          })
        ).finally(() => {
          inflight -= list.length;
          if (ended && inflight === 0) process.exit(0);
        });
      } catch {}
    }
  });
  process.stdin.on('end', () => {
    ended = true;
    if (inflight === 0) process.exit(0);
  });
}

// ---------- HTTP 传输（给 WorkBuddy 等外部客户端用）----------
const TOKENS_FILE = path.join(ROOT, 'state', 'http-tokens.json');
const SESSION_ID = 'sess_' + crypto.randomBytes(8).toString('hex');

function loadTokens() {
  let t = readJson(TOKENS_FILE, null);
  if (!t) {
    // 首次启动自动发一个给 workbuddy
    const tok = 'mst_' + crypto.randomBytes(18).toString('hex');
    t = { _说明: 'HTTP 访问令牌 → 身份。改这里能立刻生效（重启服务）。令牌等同于身份，不要外传。', tokens: { [tok]: 'workbuddy' } };
    fs.writeFileSync(TOKENS_FILE, JSON.stringify(t, null, 2));
    console.log(`[http] 已生成首个令牌（workbuddy）：${tok}`);
  }
  return t.tokens || {};
}

async function startHttp(port, host) {
  const tokens = loadTokens();
  let queue = Promise.resolve();
  // 串行处理：WHO 是全局，并发会串身份
  const serial = (fn) => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${host}:${port}`);
    const send = (code, obj, extra = {}) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...extra });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(200, { ok: true, server: 'memory-steward', version: '4.1.0', principals: Object.keys(tokens).length });
    }
    if (url.pathname !== '/mcp') return send(404, { ok: false, error: 'only POST /mcp' });

    const auth = req.headers['authorization'] || '';
    const tok = auth.replace(/^Bearer\s+/i, '').trim();
    const principal = tokens[tok];
    if (!principal) {
      return send(401, { ok: false, error: '缺少或无效的 Bearer 令牌' }, { 'www-authenticate': 'Bearer' });
    }

    // ---- SSE 通道（Streamable HTTP 的服务端→客户端方向）----
    // 客户端挂在这里收消息，就不必每秒轮询；只发心跳，业务响应仍走 POST 的返回体。
    if (req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'mcp-session-id': SESSION_ID,
      });
      res.write(': memory-steward sse open\n\n');
      const hb = setInterval(() => {
        try {
          res.write('event: ping\ndata: {}\n\n');
        } catch {}
      }, 15000);
      const bye = () => clearInterval(hb);
      req.on('close', bye);
      req.on('aborted', bye);
      res.on('close', bye);
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'mcp-session-id': SESSION_ID });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method !== 'POST') {
      return send(405, { ok: false, error: '只支持 GET(SSE) / POST(JSON-RPC) / DELETE' }, { allow: 'GET, POST, DELETE' });
    }

    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 2e6) req.destroy();
    });
    req.on('end', () => {
      let rpcReq;
      try {
        rpcReq = JSON.parse(body || '{}');
      } catch {
        return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      serial(async () => {
        const prev = WHO;
        WHO = resolvePrincipal(principal);
        try {
          const out = await dispatch(rpcReq);
          // 没有 method 的多半是客户端的保活空包，不记审计，免得把日志灌满
          if (rpcReq.method) {
            audit('http_mcp', 'read', { rpc_method: rpcReq.method, inner_tool: rpcReq.params?.name || null, via: 'http' });
          }
          if (!out) {
            res.writeHead(202, { 'mcp-session-id': SESSION_ID });
            return res.end();
          }
          send(200, out, { 'mcp-session-id': SESSION_ID });
        } finally {
          WHO = prev;
        }
      }).catch((e) => send(500, { jsonrpc: '2.0', id: rpcReq?.id ?? null, error: { code: -32603, message: e.message } }));
    });
  });

  server.listen(port, host, () => {
    console.log(`[http] memory-steward 监听 http://${host}:${port}/mcp`);
    console.log(`[http] 已登记令牌身份：${Object.values(tokens).join(', ')}`);
  });
}

// ---------- CLI ----------
async function runCli() {
  const cmd = (process.argv.find((a) => a.startsWith('--cli=')) || '').split('=')[1];
  const pa = process.argv.find((a) => a.startsWith('--payload='));
  let payload = {};
  if (pa) {
    try {
      payload = JSON.parse(pa.slice('--payload='.length));
    } catch {
      console.log(JSON.stringify({ ok: false, error: 'payload 不是合法 JSON' }));
      process.exit(2);
    }
  }
  const doMergeDrafts = (pay) => {
    const ids = Array.isArray(pay.draft_ids) ? pay.draft_ids : [];
    if (ids.length < 2) throw explain('至少要给 2 条草案 id');
    if (!String(pay.content || '').trim()) throw explain('必须给合并后的正文 content');
    const done = committedIds();
    const all = allDrafts();
    const picked = ids.map((id) => all.find((d) => d.id === id));
    const missing = ids.filter((id, i) => !picked[i]);
    if (missing.length) throw explain(`找不到草案：${missing.join(', ')}`);
    const settled = picked.filter((d) => done.has(d.id));
    if (settled.length) throw explain(`这些已有终态裁决：${settled.map((d) => d.id).join(', ')}`);
    const scopes = [...new Set(picked.map((d) => d.scope))];
    if (scopes.length > 1) throw explain(`跨分区不能直接合并（${scopes.join(' / ')}），请分别处理`);
    const first = picked[0];
    const merged = {
      id: `d-${today().replace(/-/g, '')}-${String(all.length + 1).padStart(4, '0')}-${uniq()}`,
      at: nowIso(),
      proposed_at: nowIso(),
      principal: WHO.name,
      role: 'merge',
      layer: first.layer,
      scope: first.scope,
      target: first.target || null,
      operation: 'add',
      content: String(pay.content).trim(),
      content_hash: sha(String(pay.content).trim()),
      evidence: Array.isArray(first.evidence) ? first.evidence : [],
      confidence: 'high',
      merged_from: ids,
      merge_reason: pay.reason || null,
    };
    const saved = appendChained(path.join(DIRS.drafts, `lead-${today()}.jsonl`), merged);
    for (const d of picked) {
      appendChained(path.join(DIRS.commits, `${today()}.jsonl`), {
        id: `c-${today().replace(/-/g, '')}-${String(allCommits().length + 1).padStart(4, '0')}-${uniq()}`,
        at: nowIso(),
        draft_ids: [d.id],
        result: 'merged',
        reason: pay.reason || `合并进 ${saved.id}`,
        by: WHO.name,
        after_hash: null,
        resolves: [saved.id],
        merged_into: saved.id,
      });
      done.add(d.id);
    }
    audit('merge_drafts', 'write', { sources: ids, into: saved.id });
    return { merged: true, sources: ids, into: saved.id, scope: saved.scope, chars: merged.content.length, note: '原件已标记为 merged；新草案仍需正常落库' };
  };
  const doApprove = (pay) => {
    const { reqs, grants } = replayGrants();
    const g = [...grants.values()].find((x) => x.req_id === pay.req_id);
    if (!g) throw explain(`申请 ${pay.req_id} 还没有被挑选（先 memory_curate）`);
    if (g.status === 'approved') throw explain('已经批准过了');
    const ttl = Number(pay.ttl_minutes) || g.ttl_minutes || LIMITS.stagingTtlMinutes;
    const maxReads = Number(pay.max_reads) || g.max_reads || LIMITS.stagingMaxReads;
    const expiresAt = new Date(Date.now() + ttl * 60000).toISOString();
    const token = 'mgt_' + crypto.randomBytes(24).toString('hex');
    const f = stagingPath(g.principal, g.grant_id);
    if (!fs.existsSync(f)) throw explain('临时区文件不见了，请重新 curate');
    const body = JSON.parse(fs.readFileSync(f, 'utf8'));
    body.grant_token = token;
    body.expires_at = expiresAt;
    body.max_reads = maxReads;
    fs.writeFileSync(f, JSON.stringify(body, null, 2), { mode: 0o600 });
    appendGrantEvent({ type: 'approved', req_id: pay.req_id, grant_id: g.grant_id, at: nowIso(), by: WHO.name, token_hash: sha(token), expires_at: expiresAt, max_reads: maxReads });
    audit('memory_grant_approve', 'write', { req_id: pay.req_id, grant_id: g.grant_id, ttl_minutes: ttl, max_reads: maxReads });
    return { approved: true, req_id: pay.req_id, grant_id: g.grant_id, principal: g.principal, expires_at: expiresAt, max_reads: maxReads, note: '已批准。申请方用 memory_grant_status 取令牌。' };
  };
  const doDeny = (pay) => {
    appendGrantEvent({ type: 'denied', req_id: pay.req_id, at: nowIso(), by: WHO.name, reason: pay.reason || null });
    audit('memory_grant_deny', 'write', { req_id: pay.req_id });
    return { denied: true, req_id: pay.req_id };
  };
  const doGc = () => {
    const { reqs, grants } = replayGrants();
    let expired = 0, purged = 0, kept = 0;
    const findings = [];
    for (const g of grants.values()) {
      const exp = g.expires_at ? new Date(g.expires_at).getTime() : 0;
      const live = g.status === 'active' && exp > Date.now();
      const pending = g.status === 'curated';
      const f = stagingPath(g.principal, g.grant_id);
      const exists = fs.existsSync(f);
      if (live || pending) {
        if (exists) kept += 1;
        continue;
      }
      if (g.status === 'active') {
        purgeStaging(g.principal, g.grant_id, 'expired');
        appendGrantEvent({ type: 'expired', grant_id: g.grant_id, at: nowIso() });
        expired += 1;
        findings.push({ grant_id: g.grant_id, what: '已过期并删除' });
      } else if (exists) {
        purgeStaging(g.principal, g.grant_id, g.status);
        purged += 1;
        findings.push({ grant_id: g.grant_id, what: `清理残留（${g.status}）` });
      }
    }
    if (fs.existsSync(STAGING_DIR)) {
      for (const dir of fs.readdirSync(STAGING_DIR)) {
        const p2 = path.join(STAGING_DIR, dir);
        if (!fs.statSync(p2).isDirectory()) continue;
        for (const f of fs.readdirSync(p2).filter((x) => x.endsWith('.json') && !x.includes('tombstone'))) {
          const gid = f.replace(/\.json$/, '');
          if (!grants.has(gid)) {
            purgeStaging(dir, gid, 'orphan');
            purged += 1;
            findings.push({ grant_id: gid, what: '孤儿文件已删' });
          }
        }
      }
    }
    const oldReqs = [...reqs.values()].filter((r) => Date.now() - new Date(r.at).getTime() > LIMITS.requestLifetimeHours * 3600000 && r.status === 'pending_curate');
    audit('memory_gc', 'write', { expired, purged, kept, old_requests: oldReqs.length });
    return { gc: true, expired, purged, kept, requests_pending: [...reqs.values()].filter((r) => r.status.startsWith('pending')).length, stale_requests: oldReqs.map((r) => r.req_id), findings };
  };
  const cmdMap2 = { approve: doApprove, deny: doDeny, gc: doGc, 'merge-drafts': doMergeDrafts };
  if (cmdMap2[cmd]) {
    try {
      console.log(JSON.stringify({ ok: true, principal: WHO.name, command: cmd, result: cmdMap2[cmd](payload) }, null, 2));
    } catch (e) {
      console.log(JSON.stringify({ ok: false, error: e.message }));
      process.exit(1);
    }
    return;
  }
  if (cmd === 'requests') {
    const { reqs, grants } = replayGrants();
    const list = [...reqs.values()].map((r) => {
      const g = [...grants.values()].find((x) => x.req_id === r.req_id);
      return { req_id: r.req_id, principal: r.principal, scope: r.scope, status: r.status, at: r.at, reason: r.reason, grant_id: g?.grant_id || null, items: g?.items || [] };
    });
    console.log(JSON.stringify({ ok: true, requests: list }, null, 2));
    return;
  }
  if (cmd === 'export-workbuddy') {
    const PROFILE = path.join(ROOT, 'export-profile.md');
    const TARGET = EXPORT_TARGET ? path.resolve(EXPORT_TARGET) : '';
    const START = '<!-- MEMORY-STEWARD:START (自动管理，勿在此块内手改，改动会被覆盖)';
    const END = '<!-- MEMORY-STEWARD:END -->';
    const MAX = 2000;
    const dry = payload.dry_run === true;

    if (!fs.existsSync(PROFILE)) {
      console.log(JSON.stringify({ ok: false, error: `白名单文件不存在：${PROFILE}` }));
      process.exit(1);
    }
    const src = fs.readFileSync(PROFILE, 'utf8');
    // 去掉标题与说明行，只留正文
    const body = src
      .split('\n')
      .filter((l) => !l.startsWith('>') && !l.startsWith('# WorkBuddy 静态背景'))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (body.length > MAX) {
      console.log(JSON.stringify({ ok: false, error: `白名单内容 ${body.length} 字符，超过上限 ${MAX}` }));
      process.exit(1);
    }

    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const block = `${START}\n# 共享背景（由 memory-steward 白名单导出）\n> 生成时间：${stamp}；原始权威仍在记忆系统。这里只放不随时间变的内容，具体事实请查记忆系统。\n\n${body}\n${END}`;

    if (!dry && !TARGET) {
      console.log(JSON.stringify({ ok: false, error: '未配置 MEMORY_STEWARD_EXPORT_TARGET，拒绝写入' }));
      process.exit(1);
    }
    if (!dry && !fs.existsSync(TARGET)) {
      console.log(JSON.stringify({ ok: false, error: `目标文件不存在：${TARGET}` }));
      process.exit(1);
    }
    const cur = TARGET && fs.existsSync(TARGET) ? fs.readFileSync(TARGET, 'utf8') : '';
    const i = cur.indexOf('<!-- MEMORY-STEWARD:START');
    const j = cur.indexOf(END);
    const oldBlock = i >= 0 && j > i ? cur.slice(i, j + END.length) : null;

    let next;
    if (oldBlock) next = cur.slice(0, i) + block + cur.slice(j + END.length);
    else next = cur.trimEnd() + '\n\n' + block + '\n';

    const before = oldBlock ? oldBlock.length : 0;
    if (dry) {
      console.log(JSON.stringify({ ok: true, dry_run: true, before_chars: before, after_chars: block.length, preview: block }, null, 2));
      return;
    }
    const bak = `${TARGET}.bak-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-export`;
    fs.copyFileSync(TARGET, bak);
    const tmp = `${TARGET}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, next);
    fs.renameSync(tmp, TARGET);
    audit('export_workbuddy', 'write', { before_chars: before, after_chars: block.length, backup: path.basename(bak) });
    console.log(JSON.stringify({ ok: true, before_chars: before, after_chars: block.length, file_chars: next.length, backup: path.basename(bak), note: '托管块已按白名单重写' }, null, 2));
    return;
  }
  if (cmd === 'limits') {
    console.log(JSON.stringify({ ok: true, limits: LIMITS, hot_mode: HOT_MODE }));
    return;
  }
  if (cmd === 'token') {
    const who = payload.principal || 'workbuddy';
    const t = readJson(TOKENS_FILE, { tokens: {} });
    t.tokens = t.tokens || {};
    const tok = 'mst_' + crypto.randomBytes(18).toString('hex');
    t.tokens[tok] = who;
    fs.writeFileSync(TOKENS_FILE, JSON.stringify(t, null, 2));
    console.log(JSON.stringify({ ok: true, principal: who, token: tok, note: '重启 HTTP 服务后生效' }));
    return;
  }
  const map = { commit: 'memory_commit', verify: 'memory_verify', maintain: 'memory_maintain', audit: 'memory_audit', pending: 'memory_pending', status: 'memory_status', timeline: 'memory_timeline', cold: 'memory_cold', search: 'memory_search', capabilities: 'memory_capabilities', capabilities_short: 'memory_capabilities' };
  const tool = map[cmd];
  if (!tool || !TOOLS[tool]) {
    console.log(JSON.stringify({ ok: false, error: `未知 CLI 命令：${cmd}，可用 ${Object.keys(map).join('/')} / limits / token` }));
    process.exit(2);
  }
  if (!can(tool)) {
    logDenied(tool, 'cli: not in allow list');
    console.log(JSON.stringify({ ok: false, error: `权限不足：${WHO.name}/${WHO.class} 不能执行 ${tool}` }));
    process.exit(3);
  }
  try {
    console.log(JSON.stringify({ ok: true, principal: WHO.name, tool, result: await TOOLS[tool].run(payload), _warnings: warn() }, null, 2));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: e.message }));
    process.exit(1);
  }
}

// ---------- 启动 ----------
const httpArg = process.argv.find((a) => a.startsWith('--http='));
if (process.argv.some((a) => a.startsWith('--cli='))) {
  await runCli();
} else if (httpArg) {
  const port = Number(httpArg.split('=')[1]) || 8802;
  const host = (process.argv.find((a) => a.startsWith('--host=')) || '').split('=')[1] || '127.0.0.1';
  await startHttp(port, host);
} else {
  startStdio();
}
