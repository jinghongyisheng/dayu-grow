#!/usr/bin/env bash
# 备份异地化(RUNBOOK §4 挂账项):把 data/ 快照推到异地目标,校验校验和,保留 N 代。
# 用法:
#   BACKUP_DEST=ssh://user@host:/path/dayu-backups ./scripts/backup-offsite.sh
#   BACKUP_DEST=/mnt/other-disk/dayu-backups ./scripts/backup-offsite.sh   # 非真正异地,仅演练
#   BACKUP_INCLUDE_SECRET=1 ./scripts/backup-offsite.sh                     # 含 oracle 私钥(默认排除)
# 目标形态:本地路径 / ssh://user@host:/abs/path(走 rsync over ssh)。
# 真异地=物理分离的机器/云存储;同盘目录只是机制演练,不满足"同盘备份=未备份"。
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)/data"
DEST="${BACKUP_DEST:-}"
KEEP="${BACKUP_KEEP:-7}"
INCLUDE_SECRET="${BACKUP_INCLUDE_SECRET:-0}"

if [ -z "$DEST" ]; then
  echo "用法: BACKUP_DEST=ssh://user@host:/path 或本地路径 $0" >&2
  exit 2
fi

TS="$(date -u +%Y%m%d-%H%M%S)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

# 1)  staging:复制需备份文件(审计链+世界+部署身份;默认不含 oracle 私钥)
cp "$SRC/world.json" "$SRC/world.json.sha256" "$SRC/value-audit.jsonl" "$SRC/chain-deploy.json" "$STAGE/" 2>/dev/null || true
[ -f "$SRC/reconcile.json" ] && cp "$SRC/reconcile.json" "$STAGE/" || true
if [ "$INCLUDE_SECRET" = "1" ]; then
  cp "$SRC/oracle-key.json" "$STAGE/" && echo "[backup] 含 oracle 私钥(仅演练/受控异地)"
fi
mkdir -p "$STAGE/backups"
# 带上本地备份代(轮转链的一部分)
cp "$SRC"/backups/world.*.json "$SRC"/backups/world.*.json.sha256 "$STAGE/backups/" 2>/dev/null || true

# 2)  清单校验和
MANIFEST="$STAGE/MANIFEST.sha256"
( cd "$STAGE" && find . -type f ! -name MANIFEST.sha256 | sort | xargs sha256sum > MANIFEST.sha256 )

# 3)  推送:本地 cp / rsync over ssh
SNAP_NAME="snap-$TS"
if [[ "$DEST" == ssh://* ]]; then
  REMOTE="${DEST#ssh://}"; HOSTPART="${REMOTE%%:*}"; REMOTEPATH="${REMOTE#*:}"
  ssh -o BatchMode=yes "$HOSTPART" "mkdir -p '$REMOTEPATH/$SNAP_NAME'"
  rsync -a --checksum "$STAGE/" "$HOSTPART:$REMOTEPATH/$SNAP_NAME/"
else
  mkdir -p "$DEST/$SNAP_NAME"
  rsync -a --checksum "$STAGE/" "$DEST/$SNAP_NAME/" 2>/dev/null || cp -a "$STAGE/." "$DEST/$SNAP_NAME/"
fi

# 4)  校验:目标侧逐文件 sha256 比对
VERIFY=$(mktemp)
if [[ "$DEST" == ssh://* ]]; then
  REMOTE="${DEST#ssh://}"; HOSTPART="${REMOTE%%:*}"; REMOTEPATH="${REMOTE#*:}"
  ssh -o BatchMode=yes "$HOSTPART" "cd '$REMOTEPATH/$SNAP_NAME' && sha256sum -c MANIFEST.sha256 --quiet && echo VERIFY-OK" > "$VERIFY"
else
  ( cd "$DEST/$SNAP_NAME" && sha256sum -c MANIFEST.sha256 --quiet && echo VERIFY-OK ) > "$VERIFY"
fi
if ! grep -q VERIFY-OK "$VERIFY"; then
  echo "[backup] 校验失败,快照不可信:" >&2; cat "$VERIFY" >&2; exit 1
fi

# 5)  保留 N 代:删最旧
if [[ "$DEST" == ssh://* ]]; then
  ssh -o BatchMode=yes "$HOSTPART" "cd '$REMOTEPATH' && ls -1d snap-* 2>/dev/null | sort | head -n -'$KEEP' | xargs -r rm -rf"
else
  cd "$DEST" && ls -1d snap-* 2>/dev/null | sort | head -n -"$KEEP" | xargs -r rm -rf
fi

echo "[backup] OK: $SNAP_NAME → $DEST(保留 $KEEP 代,校验通过)"