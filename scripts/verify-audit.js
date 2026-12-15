'use strict';
// 审计哈希链校验工具(02 §4):npm run verify-audit
const path = require('path');
const { AuditChain } = require('../server/audit');

const file = process.argv[2] || path.join(__dirname, '..', 'data', 'value-audit.jsonl');
try {
  const v = AuditChain.verify(file);
  if (v.ok) {
    console.log(`✓ 审计链完整: ${v.entries} 条 (${file})`);
    process.exit(0);
  } else {
    console.error(`✗ 审计链断裂于 #${v.brokenAt}: ${v.reason}`);
    process.exit(1);
  }
} catch (e) {
  console.error(`✗ 无法校验: ${e.message}`);
  process.exit(1);
}