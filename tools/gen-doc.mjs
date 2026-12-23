#!/usr/bin/env node
// 从 config/contract.json.example + principals.json.example + scopes.json.example
// 生成 docs/capabilities.md，避免手写文档与契约漂移。
// 用法：node tools/gen-doc.mjs

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; } };
const contract = readJson(path.join(PKG, 'config/contract.json.example'), null);
if (!contract) { console.error('config/contract.json.example 读不到，中止'); process.exit(1); }
const principals = readJson(path.join(PKG, 'config/principals.json.example'), { principals: {}, defaults: {} });
const scopes = readJson(path.join(PKG, 'config/scopes.json.example'), { scopes: {}, documents: {} });
const limits = (() => {
  const p = spawnSync(process.execPath, [path.join(PKG, 'src/steward.mjs'), '--cli=limits', '--principal=lead'], { encoding: 'utf8', timeout: 15000 });
  try { return JSON.parse(p.stdout).limits || {}; } catch { return {}; }
})();

const L = [
  '# 能力清单（自动生成）', '',
  '> 由 `tools/gen-doc.mjs` 从 `config/contract.json.example` 生成。',
  '> **不要手改**——改契约后重跑本脚本。', '',
  `- 契约版本：**${contract.contract_version}**`,
  `- 服务：${contract.server?.name} ${contract.server?.version}`,
  `- 分区：${Object.keys(scopes.scopes || {}).map((s) => `\`${s}\``).join('、')}`, '',
  '## 工具', '', '| 工具 | 最低等级 | 自版本 |', '|---|---|---|',
  ...(contract.tools || []).map((t) => `| \`${t.name}\` | ${t.min_class} | ${t.since} |`),
  '', '## 各身份可见权限', '', '| 身份 | 等级 | 工具数 | 可读分区 | 可提案分区 | 可写分区 |', '|---|---|---|---|---|---|',
  ...Object.entries(principals.principals || {}).map(([n, p]) =>
    `| \`${n}\` | ${p.class} | ${(p.allow || []).length} | ${(p.read_scopes || []).join(', ') || '—'} | ${(p.propose_scopes || []).join(', ') || '—'} | ${(p.write_scopes || []).join(', ') || '—'} |`),
];
if (principals.defaults?.unknown) {
  const u = principals.defaults.unknown;
  L.push(`| 未登记 | ${u.class} | ${(u.allow || []).length} | ${(u.read_scopes || []).join(', ') || '—'} | — | — |`);
}
L.push('', '## 限额', '', '| 项 | 值 |', '|---|---|', ...Object.entries(limits).map(([k, v]) => `| \`${k}\` | ${v} |`));
L.push('', '## 功能开关', '', '| id | 自版本 | 状态 | 说明 |', '|---|---|---|---|',
  ...(contract.features || []).map((f) => `| \`${f.id}\` | ${f.since} | ${f.status} | ${f.note || ''} |`));
L.push('', '## 变更历史', '');
for (const c of contract.changelog || []) {
  L.push(`### ${c.version} · ${c.date}${c.breaking ? ' · **破坏性**' : ''}`, '', c.summary, '');
  if (c.detail) L.push(c.detail, '');
}
L.push('## 自检清单', '', ...(contract.self_check || []).map((s) => `- [ ] ${s}`), '');
L.push('## 能力发现', '', `MCP: ${contract.discovery?.mcp_tool || 'memory_capabilities'}`,
  `增量: ${contract.discovery?.incremental || ''}`, '', contract.discovery?.note || '', '');
fs.writeFileSync(path.join(PKG, 'docs/capabilities.md'), L.join('\n'));
console.log('已生成 docs/capabilities.md');
