#!/usr/bin/env bash
# 恢复演练:从备份目标拉最新快照到临时目录,验证审计链+世界文件可恢复。
# 用法:
#   BACKUP_DEST=ssh://user@host:/path ./scripts/restore-drill.sh          # 演练后保留临时目录
#   BACKUP_DEST=... ./scripts/restore-drill.sh --clean                    # 演练后清理
# 验证项:MANIFEST 校验和 / 审计哈希链完整 / world.json 可解析 / 与源 world.json 差异报告。
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)/data"
DEST="${BACKUP_DEST:-}"
CLEAN=0
[ "${1:-}" = "--clean" ] && CLEAN=1
if [ -z "$DEST" ]; then echo "用法: BACKUP_DEST=... $0 [--clean]" >&2; exit 2; fi

WORK="$(mktemp -d /tmp/dayu-restore-XXXXXX)"
echo "[drill] 工作目录: $WORK"

if [[ "$DEST" == ssh://* ]]; then
  REMOTE="${DEST#ssh://}"; HOSTPART="${REMOTE%%:*}"; REMOTEPATH="${REMOTE#*:}"
  LATEST=$(ssh -o BatchMode=yes "$HOSTPART" "ls -1d '$REMOTEPATH'/snap-* | sort | tail -1")
  ssh -o BatchMode=yes "$HOSTPART" "cd '$REMOTEPATH' && tar czf - '$(basename "$LATEST")'" | tar xzf - -C "$WORK"
  SNAP="$WORK/$(basename "$LATEST")"
else
  SNAP="$DEST/$(ls -1d "$DEST"/snap-* | sort | tail -1 | xargs basename)"
fi
echo "[drill] 快照: $SNAP"

# 1) MANIFEST 校验
( cd "$SNAP" && sha256sum -c MANIFEST.sha256 --quiet ) && echo "[drill] ✓ 校验和通过" || { echo "[drill] ✗ 校验和失败" >&2; exit 1; }

# 2) 审计链完整
node -e "
const { AuditChain } = require('$(pwd)/server/audit');
const v = AuditChain.verify('$SNAP/value-audit.jsonl');
if (!v.ok) { console.error('[drill] ✗ 审计链断于 #' + v.brokenAt + ': ' + v.reason); process.exit(1); }
console.log('[drill] ✓ 审计链完整 ' + v.entries + ' 条');
"

# 3) world.json 可解析 + 与源差异
node -e "
const fs = require('fs');
const w = JSON.parse(fs.readFileSync('$SNAP/world.json', 'utf8'));
const rooms = Object.values(w.rooms || {}).reduce((s, a) => s + a.length, 0);
console.log('[drill] ✓ world.json 可解析, 鱼 ' + rooms + ' 条, savedAt=' + w.savedAt);
"
if [ -f "$SRC/world.json" ]; then
  A=$(sha256sum < "$SRC/world.json" | cut -d' ' -f1)
  B=$(sha256sum < "$SNAP/world.json" | cut -d' ' -f1)
  if [ "$A" = "$B" ]; then echo "[drill] ✓ 与源 world.json 一致"; else echo "[drill] · 与源 world.json 不同(快照早于/晚于源,正常:备份是时间点快照)"; fi
fi

if [ "$CLEAN" = "1" ]; then rm -rf "$WORK"; echo "[drill] 已清理 $WORK"; else echo "[drill] 保留 $WORK 供检查"; fi
echo "[drill] 恢复演练通过"