# memory-steward

Local governance layer for multiple AI agents sharing one on-disk memory. It turns "please respect the rules" prompts into server-enforced **draft/commit two-phase writes, three-dimensional permissions, scope projection, and hash-chained audit logs**.

This is an MCP server + CLI, **not** a standalone memory product and **not** a dump of anyone's personal memory. Storage and retrieval come from an external mnemon-compatible layer (SQLite + local embeddings).

## Quick start

Requires Node.js >= 22 and the `sqlite3` CLI; semantic search additionally needs an OpenAI-compatible embeddings endpoint.

```bash
cp -r config config.local
for f in config.local/*.example; do mv "$f" "${f%.example}"; done
export MEMORY_STEWARD_ROOT="$PWD/config.local"
export MEMORY_STEWARD_MNEMON_HOME="$PWD/examples/demo-memory"
export MEMORY_STEWARD_STATUS="$PWD/config.local/status.json"
node src/steward.mjs --principal=lead --cli=limits
node tests/suite.mjs    # 85 isolated tests, synthetic fixtures only
```

Run as stdio MCP server: `node src/steward.mjs --principal=demo-client`.

## Key limits

Scope projection is a **view filter, not encryption**. If the host exposes direct memory tools that bypass this service, server-side isolation does not apply. See SECURITY.md and docs/threat-model.md.

License: Apache-2.0.
