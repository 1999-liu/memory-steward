#!/usr/bin/env node
// memory-steward 开源版回归测试。隔离运行：临时 root，不碰真实 drafts/commits。
// 用法：node tests/suite.mjs
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(PKG, 'config');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-test-'));
const SERVER = path.join(ROOT, 'server.mjs');
for (const f of ['principals.json', 'scopes.json', 'roles.json', 'contract.json', 'owners.json']) {
  fs.copyFileSync(path.join(SRC, f + '.example'), path.join(ROOT, f));
}
fs.copyFileSync(path.join(SRC, 'export-profile.md.example'), path.join(ROOT, 'export-profile.md'));
fs.copyFileSync(path.join(PKG, 'src', 'steward.mjs'), SERVER);
const ENV = {
  ...process.env,
  MEMORY_STEWARD_ROOT: ROOT,
  MEMORY_STEWARD_MNEMON_HOME: path.join(PKG, 'examples', 'demo-memory'),
  MEMORY_STEWARD_STATUS: path.join(ROOT, 'status.json'),
  MEMORY_STEWARD_EXPORT_TARGET: path.join(ROOT, 'target.md'),
};

const results = [];
const rec = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${pass ? '' : '  ← ' + detail}`);
};

function rpc(principal, requests) {
  const p = spawnSync(process.execPath, [SERVER, `--principal=${principal}`], {
    input: requests.map((r) => JSON.stringify(r)).join('\n') + '\n',
    encoding: 'utf8',
    env: ENV,
    timeout: 30000,
  });
  return (p.stdout || '')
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
const call = (principal, name, args = {}) =>
  rpc(principal, [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }])[0];
const payload = (resp) => {
  try {
    return JSON.parse(resp.result.content[0].text);
  } catch {
    return null;
  }
};
function cli(principal, cmd, payloadObj) {
  const args = [SERVER, `--cli=${cmd}`, `--principal=${principal}`];
  if (payloadObj) args.push(`--payload=${JSON.stringify(payloadObj)}`);
  const p = spawnSync(process.execPath, args, { encoding: 'utf8', env: ENV, timeout: 30000 });
  let j = null;
  try {
    j = JSON.parse(p.stdout);
  } catch {}
  return { status: p.status, json: j };
}
const tools = (p) => rpc(p, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }])[0].result.tools.map((t) => t.name);

// T1 协议
{
  const r = rpc('lead', [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 't', version: '0' } } }])[0];
  rec('T1 initialize 返回 4.x 版本与协议', String(r?.result?.serverInfo?.version || '').startsWith('4.') && r?.result?.protocolVersion === '2026-07-28', JSON.stringify(r?.result?.serverInfo));
}

// T2 工具面
{
  const lead = tools('lead');
  const codex = tools('codex');
  const desk = tools('claude-desktop');
  const anon = tools('whoever');
  const sess = tools('dsh-session');
  rec('T2a lead 19 个工具', lead.length === 19, `${lead.length}`);
  rec('T2b codex 无提交/审计/归档', !codex.some((t) => ['memory_commit', 'memory_verify', 'memory_audit', 'memory_maintain'].includes(t)), codex.join(','));
  rec('T2c claude-desktop 8 个只读工具', desk.length === 8, `${desk.length}`);
  rec('T2d 未登记身份降级只读', anon.length === 8 && !anon.includes('memory_propose'), anon.join(','));
  rec('T2e dsh-session 无提交权', sess.length === 13 && !sess.includes('memory_commit'), sess.join(','));
}

// T3 越权
{
  rec('T3a codex 调 commit 被拒', call('codex', 'memory_commit', { draft_ids: ['x'], result: 'merged', reason: 't' })?.error?.code === -32003, '');
  rec('T3b 只读身份调 propose 被拒', call('claude-desktop', 'memory_propose', { layer: 'documents', scope: 'ops', operation: 'add', content: 'x' })?.error?.code === -32003, '');
}

// T4 分区写隔离
{
  const r = call('codex', 'memory_propose', { layer: 'documents', scope: 'health', operation: 'add', content: '越权' });
  rec('T4 codex 向 health 提案被拒', String(r?.error?.message || '').includes('提案范围不含'), JSON.stringify(r?.error).slice(0, 120));
}

// T5 读侧投影（Documents + 冷库）
{
  const c = payload(call('codex', 'memory_search', { query: '示例体检复查', limit: 3 }));
  const l = payload(call('lead', 'memory_search', { query: '示例体检复查', limit: 3 }));
  rec('T5a codex 搜健康分区 0 条', c && c.hits.length === 0 && c.hidden_by_scope > 0, JSON.stringify(c).slice(0, 100));
  rec('T5b lead 能命中', l && l.hits.length > 0, JSON.stringify(l).slice(0, 100));
  const coldC = payload(call('codex', 'memory_cold', { limit: 500 }));
  const coldL = payload(call('lead', 'memory_cold', { limit: 500 }));
  rec('T5c 冷库分区：codex 看不到健康切片（问题2）', coldC && coldC.hits.every((h) => h.scope !== 'health') && coldC.hidden_by_scope > 0, JSON.stringify({ hits: coldC?.hits?.length, hidden: coldC?.hidden_by_scope }));
  rec('T5d 冷库分区：lead 能看到健康切片', coldL && coldL.hits.some((h) => h.scope === 'health'), JSON.stringify({ hits: coldL?.hits?.length }));
}

// T6 草案与提交
let D1;
{
  // 证据校验会检查 file 是否真实存在，所以夹具要造一个真文件
  const evFile = path.join(ROOT, 't.md');
  fs.writeFileSync(evFile, 'test evidence');
  const r = payload(call('lead', 'memory_propose', { layer: 'documents', scope: 'family', operation: 'add', content: '测试事实', evidence: [{ kind: 'file', ref: evFile }], valid_from: '2026-11-20', valid_until: '2026-11-29' }));
  D1 = r?.draft_id;
  rec('T6a 草案返回唯一 id 与链哈希', !!D1 && !!r.chain_hash, JSON.stringify(r).slice(0, 120));
  const c = payload(call('lead', 'memory_commit', { draft_ids: [D1], result: 'merged', reason: '测试' }));
  rec('T6b 提交成功', c?.recorded === true, JSON.stringify(c).slice(0, 120));
}

// T7 有效期
{
  const t = payload(call('lead', 'memory_timeline', { within_days: 30 }));
  rec('T7 timeline 判出过期事实', t?.expired === 1, JSON.stringify(t).slice(0, 120));
}

// T8 质疑闭环（第二次裁决须 supersedes）
let CH;
{
  CH = payload(call('codex', 'memory_challenge', { draft_id: D1, reason: '日期不符' }))?.challenge_id;
  rec('T8a 质疑可提交', !!CH, '');
  const v = payload(call('lead', 'memory_verify', {}));
  rec('T8b 未解决质疑进 verify', v?.open_challenges?.length === 1 && v?.verdict === 'needs_attention', JSON.stringify(v?.open_challenges));
  const noSup = call('lead', 'memory_commit', { draft_ids: [D1], result: 'rejected', reason: '撤回' });
  rec('T8c 重复裁决无 supersedes 被拒（问题5）', String(noSup?.error?.message || '').includes('已有终态裁决'), JSON.stringify(noSup?.error).slice(0, 100));
  const sc = payload(call('lead', 'memory_commit', { draft_ids: [D1], result: 'rejected', reason: '撤回', resolves: [CH], supersedes: 'c-prev' }));
  rec('T8d 带 supersedes 可改写并 resolve', sc?.recorded === true, JSON.stringify(sc).slice(0, 120));
  const v2 = payload(call('lead', 'memory_verify', {}));
  rec('T8e resolve 后质疑归零、撤回后不再算过期', v2?.open_challenges?.length === 0 && v2?.expired_facts?.length === 0, JSON.stringify(v2).slice(0, 160));
}

// T9 输入校验
{
  rec('T9a 提交未知草案被拒', String(call('lead', 'memory_commit', { draft_ids: ['d-nope'], result: 'merged', reason: 'x' })?.error?.message || '').includes('未知草案'), '');
  rec('T9b 质疑未知草案被拒', String(call('codex', 'memory_challenge', { draft_id: 'd-nope', reason: 'x' })?.error?.message || '').includes('未知草案'), '');
  rec('T9c 空查询不检索', payload(call('lead', 'memory_search', { query: '  ' }))?.hits?.length === 0, '');
}

// T10 协议健壮性
{
  const out = rpc('lead', [{ jsonrpc: '2.0', id: 1, method: 'nope' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]);
  rec('T10a 未知方法 -32601 且不崩', out.find((x) => x.id === 1)?.error?.code === -32601 && out.find((x) => x.id === 2)?.result !== undefined, '');
  const p = spawnSync(process.execPath, [SERVER, '--principal=lead'], { input: 'bad json\n{"jsonrpc":"2.0","id":9,"method":"ping"}\n', encoding: 'utf8', env: ENV, timeout: 20000 });
  rec('T10b 坏 JSON 行被跳过', (p.stdout || '').includes('"id":9'), '');
}

// T11 并发唯一性
{
  const script = `
const {spawn}=require('child_process');
const server=${JSON.stringify(SERVER)}, root=${JSON.stringify(ROOT)};
(async()=>{const ps=[];for(let i=0;i<10;i++){ps.push(new Promise(r=>{const c=spawn(process.execPath,[server,'--principal=codex'],{env:{...process.env,MEMORY_STEWARD_ROOT:root}});let o='';c.stdout.on('data',d=>o+=d);c.on('close',()=>r(o));c.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'memory_propose',arguments:{layer:'documents',scope:'ops',operation:'add',content:'并发'+i}}})+'\\n');c.stdin.end();}));}await Promise.all(ps);})();`;
  spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 60000 });
  const ids = [];
  for (const f of fs.readdirSync(path.join(ROOT, 'drafts'))) for (const line of fs.readFileSync(path.join(ROOT, 'drafts', f), 'utf8').split('\n').filter(Boolean)) ids.push(JSON.parse(line).id);
  rec('T11 10 并发草案 id 全唯一', ids.length >= 10 && new Set(ids).size === ids.length, `总数=${ids.length} 唯一=${new Set(ids).size}`);
}

// T12 冻结
{
  rec('T12a 冻结禁止热记忆新增', String(call('lead', 'memory_propose', { layer: 'hot_memory', scope: 'prefs', operation: 'add', content: 'x' })?.error?.message || '').includes('冻结'), '');
  rec('T12b 冻结允许 replace', payload(call('lead', 'memory_propose', { layer: 'hot_memory', scope: 'prefs', operation: 'replace', content: 'x' }))?.accepted === true, '');
}

// T13 长度上限
rec('T13 超长草案被拒', String(call('lead', 'memory_propose', { layer: 'documents', scope: 'ops', operation: 'add', content: 'x'.repeat(33000) })?.error?.message || '').includes('32000'), '');

// T14 悬空引用 + 断链
{
  const d = payload(call('lead', 'memory_propose', { layer: 'documents', scope: 'ops', operation: 'add', content: '悬空' })).draft_id;
  call('lead', 'memory_commit', { draft_ids: [d], result: 'merged', reason: 't' });
  const files = fs.readdirSync(path.join(ROOT, 'drafts'));
  const fp = path.join(ROOT, 'drafts', files.find((f) => fs.readFileSync(path.join(ROOT, 'drafts', f), 'utf8').includes(d)));
  // 篡改该行内容：链哈希对不上
  const tampered = fs.readFileSync(fp, 'utf8').split('\n').map((l) => (l.includes(d) ? l.replace('悬空', '被篡改') : l));
  fs.writeFileSync(fp, tampered.join('\n'));
  let v = payload(call('lead', 'memory_verify', {}));
  rec('T14b 篡改草案内容报断链（问题9）', (v?.chain_integrity?.drafts?.broken_rows || 0) > 0, JSON.stringify(v?.chain_integrity?.drafts));
  // 再删掉该行：账本出现悬空引用
  const keep = fs.readFileSync(fp, 'utf8').split('\n').filter((l) => l && !l.includes(d));
  fs.writeFileSync(fp, keep.join('\n') + (keep.length ? '\n' : ''));
  v = payload(call('lead', 'memory_verify', {}));
  rec('T14a 删草案后报悬空引用', (v?.dangling_refs || []).some((x) => x.draft_id === d), JSON.stringify(v?.dangling_refs).slice(0, 120));
}

// T15 指纹自算（问题4）
{
  const docId = '33333333-3333-4333-8333-333333333333';
  const d = payload(call('lead', 'memory_propose', { layer: 'documents', scope: 'ops', operation: 'replace', target: docId, content: '指纹测试' })).draft_id;
  const c = payload(call('lead', 'memory_commit', { draft_ids: [d], result: 'merged', reason: '带假指纹', after_hash: 'deadbeef' }));
  rec('T15a 服务端自算指纹覆盖提交者填的', c?.hash_verified === true && c?.after_hash !== 'deadbeef', JSON.stringify(c).slice(0, 160));
  rec('T15b 指纹不符被标记', c?.hash_mismatch === true, JSON.stringify({ mismatch: c?.hash_mismatch }));
}

// T16 速率限制（问题8）
{
  let hit = null;
  for (let i = 0; i < 35; i++) {
    const r = call('claude-code', 'memory_propose', { layer: 'documents', scope: 'ops', operation: 'add', content: '限速' + i });
    if (String(r?.error?.message || '').includes('速率超限')) {
      hit = i + 1;
      break;
    }
  }
  rec('T16 超过每分钟上限被拒', hit !== null && hit <= 31, `第 ${hit} 次被拒`);
}

// T17 访问审计
{
  const a = payload(call('lead', 'memory_audit', { limit: 5 }));
  rec('T17a 审计记录了读写事件', (a?.matched || 0) > 0 && !!a?.by_principal && !!a?.by_tool, JSON.stringify({ matched: a?.matched, by_principal: a?.by_principal }));
  rec('T17b 审计能按身份过滤', (payload(call('lead', 'memory_audit', { principal: 'codex' }))?.matched || 0) > 0, '');
  const allEv = payload(call('lead', 'memory_audit', {}));
  const onlyRead = payload(call('lead', 'memory_audit', { action: 'read' }));
  rec('T17c 审计区分读与写', (allEv?.by_action?.read || 0) > 0 && (allEv?.by_action?.write || 0) > 0 && (onlyRead?.by_action?.write || 0) === 0, JSON.stringify(allEv?.by_action));
}

// T18 归档（问题6/7）
{
  const old = path.join(ROOT, 'drafts', 'ancient-2020-01-01.jsonl');
  fs.writeFileSync(old, JSON.stringify({ id: 'd-old', proposed_at: '2020-01-01T00:00:00.000Z', principal: 'lead', layer: 'documents', scope: 'ops', operation: 'add', content: '很旧' }) + '\n');
  const t = new Date(Date.now() - 120 * 86400000);
  fs.utimesSync(old, t, t);
  const r = cli('lead', 'maintain', { days: 90 });
  rec('T18 旧账本被归档', (r.json?.result?.archived || []).some((x) => String(x.from).includes('ancient')), JSON.stringify(r.json?.result?.archived)?.slice(0, 160));
}

// T19 提交走 CLI（问题1）
{
  const r = cli('dsh-session', 'commit', { draft_ids: ['x'], result: 'merged', reason: 't' });
  rec('T19a dsh-session 走 CLI 也无提交权', r.status === 3 && String(r.json?.error || '').includes('权限不足'), JSON.stringify(r.json).slice(0, 120));
  const okc = cli('lead', 'verify', {});
  rec('T19b lead 走 CLI 正常', okc.status === 0 && okc.json?.ok === true, JSON.stringify(okc.json)?.slice(0, 120));
}

// T20 陈旧进程自检（问题3）——必须用长驻进程测，一次性 spawn 永远不 stale
{
  const probe = path.join(ROOT, 'stale-probe.cjs');
  fs.writeFileSync(probe, `
const {spawn}=require('child_process');
const fs=require('fs');
const server=${JSON.stringify(SERVER)}, root=${JSON.stringify(ROOT)};
const c=spawn(process.execPath,[server,'--principal=lead'],{env:{...process.env,MEMORY_STEWARD_ROOT:root}});
let out=''; let err='';
c.stdout.on('data',d=>{out+=d;});
c.stderr.on('data',d=>{err+=d;});
const send=o=>c.stdin.write(JSON.stringify(o)+String.fromCharCode(10));
c.on('error',e=>{err+=e.message;});
send({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'x',version:'0'}}});
setTimeout(()=>{
  fs.appendFileSync(server,String.fromCharCode(10)+'// stale detect'+String.fromCharCode(10));
  send({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'memory_status',arguments:{}}});
  setTimeout(()=>{
    console.log(JSON.stringify({stale: out.includes('stale_server'), err: err.slice(0,300), len: out.length}));
    try{c.kill();}catch(e){}
  },1200);
},700);
`);
  const p = spawnSync(process.execPath, [probe], { encoding: 'utf8', timeout: 30000 });
  let j = null;
  try {
    j = JSON.parse((p.stdout || '').trim());
  } catch {}
  rec('T20 源码变更后长驻进程自我报告 stale_server', j?.stale === true, JSON.stringify({ stdout: (p.stdout || '').slice(0, 200), stderr: (p.stderr || '').slice(0, 200) }));
}


// T21 归档不应制造悬空引用
{
  const d = payload(call('lead', 'memory_propose', { layer: 'documents', scope: 'ops', operation: 'add', content: '将被归档的草案' })).draft_id;
  call('lead', 'memory_commit', { draft_ids: [d], result: 'merged', reason: 't' });
  const fp = path.join(ROOT, 'drafts', fs.readdirSync(path.join(ROOT, 'drafts')).find((f) => fs.readFileSync(path.join(ROOT, 'drafts', f), 'utf8').includes(d)));
  const t = new Date(Date.now() - 200 * 86400000);
  fs.utimesSync(fp, t, t);
  cli('lead', 'maintain', { days: 90 });
  const v = payload(call('lead', 'memory_verify', {}));
  rec('T21 归档草案不产生悬空引用', !(v?.dangling_refs || []).some((x) => x.draft_id === d), JSON.stringify(v?.dangling_refs).slice(0, 120));
}


// T22 冷库向量检索 + 分区过滤（需 Ollama 可达）
{
  const l = payload(call('lead', 'memory_cold', { query: '示例体检复查要注意什么', limit: 3 }));
  const c = payload(call('codex', 'memory_cold', { query: '示例体检复查要注意什么', limit: 3 }));
  const semanticOk = l?.mode === 'semantic';
  rec('T22a lead 走向量检索且命中健康切片', semanticOk && l.hits.length > 0 && l.hits.some((h) => h.scope === 'health'), JSON.stringify({ mode: l?.mode, hits: l?.hits?.length }));
  // 冷库扩容后，codex 能读的教学/科研切片会被语义命中——正确行为；
  // 要断言的是「一条 health/family 都不漏」，而不是「命中数为 0」。
  const leaked = (c?.hits || []).filter((h) => h.scope === 'health' || h.scope === 'family');
  rec('T22b codex 看不到 health/family 切片', c && leaked.length === 0 && c.hidden_by_scope >= 14, JSON.stringify({ hits: c?.hits?.length, leaked: leaked.length, hidden: c?.hidden_by_scope }));
}


// T23 跨分区提案：入队但不生效；落库须显式确认
{
  const r = payload(call('workbuddy', 'memory_propose', {
    layer: 'documents', scope: 'ops', operation: 'add',
    content: 'WorkBuddy 接入说明（跨区提案）', evidence: [{ kind: 'tool', ref: 'mcp.json' }],
  }));
  rec('T23a 跨区提案被接受并打标记', r?.accepted === true && r?.cross_scope === true && r?.needs_owner_approval === true, JSON.stringify(r).slice(0, 160));
  const did = r?.draft_id;
  const noConf = call('lead', 'memory_commit', { draft_ids: [did], result: 'merged', reason: 't' });
  rec('T23b 不带确认落库被拒', String(noConf?.error?.message || '').includes('confirm_cross_scope'), JSON.stringify(noConf?.error).slice(0, 120));
  const okc = payload(call('lead', 'memory_commit', { draft_ids: [did], result: 'merged', reason: 't', confirm_cross_scope: true }));
  rec('T23c 带确认落库成功', okc?.recorded === true && okc?.cross_scope_confirmed === true, JSON.stringify(okc).slice(0, 120));
  const normal = payload(call('workbuddy', 'memory_propose', {
    layer: 'documents', scope: 'teaching', operation: 'add', content: '分区内提案', evidence: [{ kind: 'user', ref: '对话' }],
  }));
  rec('T23d 写权限内的提案不带跨区标记', normal?.accepted === true && !normal?.cross_scope, JSON.stringify(normal).slice(0, 120));
}


// T24 临时授权（JIT）全链路
{
  const r = payload(call('workbuddy', 'memory_request_access', { scope: 'health', reason: '测试申请', want: '示例指标' }));
  const reqId = r?.req_id;
  rec('T24a 申请被接受', r?.accepted === true && /^req-/.test(reqId || ''), JSON.stringify(r).slice(0, 120));

  const same = call('workbuddy', 'memory_request_access', { scope: 'teaching', reason: '本来就能读' });
  rec('T24b 申请已可读的分区被拒', String(same?.error?.message || '').includes('本来就能读'), JSON.stringify(same?.error).slice(0, 100));

  const empty = call('workbuddy', 'memory_request_access', { scope: 'health', reason: '  ' });
  rec('T24c 空理由被拒', String(empty?.error?.message || '').includes('必须写理由'), '');

  const cur = payload(call('lead', 'memory_curate', { req_id: reqId, items: [{ ref: '11111111#L27', title: '化验', content: '示例化验值 0.021' }] }));
  const gid = cur?.grant_id;
  rec('T24d 主 agent 挑选条目成功', cur?.curated === true && /^g-/.test(gid || ''), JSON.stringify(cur).slice(0, 120));

  const early = call('workbuddy', 'memory_staged_read', { grant_id: gid, grant_token: 'x' });
  rec('T24e 未批准前读不了', String(early?.error?.message || '').includes('还不能读'), JSON.stringify(early?.error).slice(0, 100));

  const ap = cli('lead', 'approve', { req_id: reqId });
  rec('T24f 批准成功', ap.json?.ok === true && ap.json.result?.approved === true, JSON.stringify(ap.json).slice(0, 120));

  const st = payload(call('workbuddy', 'memory_grant_status', { req_id: reqId }));
  const tok = st?.grant_token;
  rec('T24g 申请者能取到令牌', !!tok && /^mgt_/.test(tok), JSON.stringify({ has: !!tok }).slice(0, 80));
  rec('T24h 非本人拿不到令牌', payload(call('codex', 'memory_grant_status', { req_id: reqId }))?.grant_token === null, '');

  const rd = payload(call('workbuddy', 'memory_staged_read', { grant_id: gid, grant_token: tok }));
  rec('T24i 能读临时区且标注 no_store', rd?.no_store === true && rd?.items?.[0]?.content === '示例化验值 0.021', JSON.stringify(rd).slice(0, 140));

  const other = call('codex', 'memory_staged_read', { grant_id: gid, grant_token: tok });
  rec('T24j 别的 agent 拿同一令牌被拒', String(other?.error?.message || '').includes('不是发给你的'), JSON.stringify(other?.error).slice(0, 100));

  const blocked = call('workbuddy', 'memory_propose', { layer: 'documents', scope: 'teaching', operation: 'add', content: '授权期想写回' });
  rec('T24k 授权期禁止提草案', String(blocked?.error?.message || '').includes('不得提草案'), JSON.stringify(blocked?.error).slice(0, 100));

  const rv = payload(call('lead', 'memory_grant_revoke', { grant_id: gid }));
  rec('T24l 撤销成功', rv?.revoked === true, JSON.stringify(rv).slice(0, 80));
  const after = call('workbuddy', 'memory_staged_read', { grant_id: gid, grant_token: tok });
  rec('T24m 撤销后读不了', String(after?.error?.message || '').includes('撤销'), JSON.stringify(after?.error).slice(0, 100));
}


// T25 三维权限：读 / 提案 / 写 分开
{
  const opsRead = payload(call('workbuddy', 'memory_search', { query: '巡检', limit: 5 }));
  rec('T25a workbuddy 读不到 ops（含非标准文件名文档）', (opsRead?.hits || []).every((h) => h.scope !== 'ops') && (opsRead?.hidden_by_scope || 0) >= 2, JSON.stringify({ hits: opsRead?.hits?.length, hidden: opsRead?.hidden_by_scope }));
  const opsProp = payload(call('workbuddy', 'memory_propose', { layer: 'documents', scope: 'ops', operation: 'add', content: '提案到 ops', evidence: [{ kind: 'tool', ref: 't' }] }));
  rec('T25b workbuddy 仍可向 ops 提案', opsProp?.accepted === true && opsProp?.cross_scope === true, JSON.stringify(opsProp).slice(0, 120));
  const healthProp = call('workbuddy', 'memory_propose', { layer: 'documents', scope: 'health', operation: 'add', content: 'x' });
  rec('T25c health 连提案范围都没有', String(healthProp?.error?.message || '').includes('提案范围不含'), '');
  const leadOps = payload(call('lead', 'memory_search', { query: '巡检', limit: 5 }));
  rec('T25d lead 仍能读到 ops', (leadOps?.hits || []).some((h) => h.scope === 'ops'), JSON.stringify({ n: leadOps?.hits?.length }));
}


// T26 fail-closed：未登记分区的文档默认不放行
{
  const sp = path.join(ROOT, 'scopes.json');
  const before = JSON.parse(fs.readFileSync(sp, 'utf8'));
  const victim = '33333333-3333-4333-8333-333333333333';
  const saved = before.documents[victim];
  delete before.documents[victim];
  fs.writeFileSync(sp, JSON.stringify(before, null, 2));
  const r = payload(call('lead', 'memory_search', { query: '示例运维手册', limit: 3 }));
  rec('T26a 未登记文档被挡且计数', (r?.hits || []).length === 0 && (r?.hidden_unregistered || 0) >= 1, JSON.stringify({ hits: r?.hits?.length, unreg: r?.hidden_unregistered }));
  const v = payload(call('lead', 'memory_verify', {}));
  rec('T26b 对账报出未登记文档', (v?.unregistered_docs || []).length >= 1 && v?.verdict === 'needs_attention', JSON.stringify(v?.unregistered_docs));
  before.documents[victim] = saved;
  fs.writeFileSync(sp, JSON.stringify(before, null, 2));
}


// T27 契约发现
{
  const c = payload(call('lead', 'memory_capabilities', {}));
  const wantVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'contract.json'), 'utf8')).contract_version;
  rec('T27a capabilities 版本与契约一致', c?.contract_version === wantVer && (c?.tools || []).length > 10, JSON.stringify({ v: c?.contract_version, want: wantVer, n: c?.tools?.length }));
  const d = payload(call('lead', 'memory_capabilities', { since: '6.0.0' }));
  rec('T27b since 返回增量', d?.outdated === true && (d?.changed_since || []).length >= 2, JSON.stringify((d?.changed_since || []).map((x) => x.version)));
  const w = payload(call('workbuddy', 'memory_capabilities', {}));
  rec('T27c 工具按身份裁剪', (w?.tools || []).every((t) => t.name !== 'memory_commit'), `${(w?.tools || []).length} 个`);
}

// T28 白名单导出
{
  const e = cli('lead', 'export-workbuddy', { dry_run: true });
  const r = e.json?.result || e.json;
  rec('T28a dry_run 不写盘且给出前后字符数', r?.dry_run === true && typeof r?.before_chars === 'number', JSON.stringify(r && { b: r.before_chars, a: r.after_chars }));
  rec('T28b 新块在 2000 字符以内', (r?.after_chars || 9999) <= 2000, `${r?.after_chars}`);
  const pv = r?.preview || '';
  rec('T28c 白名单内容含身份、不含健康与运维词', pv.includes('示例用户') && !/示例体检复查|launchd|冷库/.test(pv), pv.slice(0, 60));
}

// T29 GC 清理孤儿临时区
{
  const dir = path.join(ROOT, 'staging', 'codex');
  fs.mkdirSync(dir, { recursive: true });
  const orphan = path.join(dir, 'g-orphan-test.json');
  fs.writeFileSync(orphan, JSON.stringify({ grant_id: 'g-orphan-test', items: [] }));
  const g = cli('lead', 'gc', {});
  rec('T29a 孤儿临时区被清理', (g.json?.result?.purged || 0) >= 1 && !fs.existsSync(orphan), JSON.stringify(g.json?.result?.purged));
  rec('T29b 清理后留墓碑', fs.readdirSync(path.join(ROOT, 'staging', 'codex')).some((f) => f.includes('tombstone')), '');
}

// T30 只读端点（服务在跑才测）
{
  const up = (() => { try { const p = require('node:http'); return true; } catch { return true; } })();
  const probe = spawnSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '3', 'http://127.0.0.1:8803/health'], { encoding: 'utf8' });
  if (probe.stdout !== '200') {
    rec('T30 只读端点未运行，跳过', true, '服务未起');
  } else {
    const st = spawnSync('curl', ['-s', '--max-time', '5', 'http://127.0.0.1:8803/api/state'], { encoding: 'utf8' });
    let j = null;
    try { j = JSON.parse(st.stdout); } catch {}
    rec('T30a /api/state 返回 live 且脱敏', j?.live === true && !/"query"/.test(st.stdout) && !/"doc_ids"/.test(st.stdout), Object.keys(j || {}).slice(0, 6).join(','));
    const post = spawnSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '3', '-X', 'POST', 'http://127.0.0.1:8803/api/state'], { encoding: 'utf8' });
    rec('T30b 写方法被拒 405', post.stdout === '405', post.stdout);
    const patch = spawnSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '3', 'http://127.0.0.1:8803/api/patch'], { encoding: 'utf8' });
    rec('T30c 配置改写路径 404', patch.stdout === '404', patch.stdout);
  }
}


// T32 草案检验三件套：证据校验 / 冲突检测 / 合并
{
  const bad = call('lead', 'memory_propose', { layer: 'documents', scope: 'ops', operation: 'add', content: '假证据测试', evidence: [{ kind: 'file', ref: path.join(ROOT, '不存在的文件.md') }] });
  rec('T32a 假文件证据被拒', String(bad?.error?.message || '').includes('证据校验没过'), String(bad?.error?.message || '').slice(0, 60));

  const okFile = path.join(ROOT, 't32.md');
  fs.writeFileSync(okFile, 'x');
  const good = payload(call('lead', 'memory_propose', { layer: 'documents', scope: 'ops', operation: 'add', content: '真证据测试：这条引用真实文件', evidence: [{ kind: 'file', ref: okFile }], confirm_duplicate: true }));
  rec('T32b 真文件证据通过', good?.accepted === true && !!good?.consistency, JSON.stringify({ accepted: good?.accepted }));

  const c1 = payload(call('lead', 'memory_propose', { layer: 'documents', scope: 'ops', operation: 'add', content: '合并测试甲：T32 专用文案', evidence: [{ kind: 'tool', ref: 't' }], confirm_duplicate: true }));
  const c2 = payload(call('lead', 'memory_propose', { layer: 'documents', scope: 'ops', operation: 'add', content: '合并测试乙：T32 专用文案', evidence: [{ kind: 'tool', ref: 't' }], confirm_duplicate: true }));
  const mg = cli('lead', 'merge-drafts', { draft_ids: [c1?.draft_id, c2?.draft_id], content: '合并测试：甲乙合成一条', reason: 'T32 合并测试' });
  const mr = mg.json?.result || mg.json;
  rec('T32c 合并两条草案生成新草案', mr?.merged === true && /^d-/.test(mr?.into || ''), JSON.stringify(mr).slice(0, 120));
}


// T33 权限语义不被误读：write_scopes 不是免审写权限
{
  const c = payload(call('workbuddy', 'memory_capabilities', {}));
  const y = c?.you || {};
  rec('T33a 三种范围都单列', Array.isArray(y.read_scopes) && Array.isArray(y.propose_scopes) && Array.isArray(y.write_scopes), JSON.stringify({ r: y.read_scopes?.length, p: y.propose_scopes?.length, w: y.write_scopes?.length }));
  rec('T33b 明确写了「不是免审」', String(y.note || '').includes('免审') && String(y.scope_rules?.write_scopes || '').includes('仍需主 agent 裁决'), String(y.note || '').slice(0, 50));
  rec('T33c 提案范围可以宽于读范围', (y.propose_scopes || []).some((x) => !(y.read_scopes || []).includes(x)), JSON.stringify(y.propose_scopes));
}

const pass = results.filter((r) => r.pass).length;
const fail = results.length - pass;
console.log(`\n合计 ${results.length} 项：通过 ${pass}，失败 ${fail}`);
console.log(`隔离目录：${ROOT}`);
if (fail) for (const r of results.filter((x) => !x.pass)) console.log(' -', r.name, '|', r.detail);
fs.writeFileSync(path.join(ROOT, 'report.json'), JSON.stringify({ at: new Date().toISOString(), total: results.length, pass, fail, results }, null, 2));
process.exit(fail ? 1 : 0);
