#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: bash scripts/verify-speed.sh <VIDEO_URL>"
  echo "Example: bash scripts/verify-speed.sh https://v-partner.ailingtu.com/test.mp4"
  exit 1
fi

BASE_URL="$1"
SEP="?"
[[ "$BASE_URL" == *"?"* ]] && SEP="&"
TEST_URL="${BASE_URL}${SEP}verify_ts=$(date +%s)"

echo "=== 0. HEAD 响应头检查 ==="
curl -sSI --max-time 15 "$BASE_URL" | grep -iE "^HTTP/|content-type|content-length|accept-ranges|cache-control|cf-cache-status|age:|cf-ray" || true

echo ""
echo "=== 1. 冷拉测试 (预期 cf-cache-status: MISS) ==="
curl -sS --max-time 60 -o /dev/null -D - \
  -w "HTTP:%{http_code} SIZE:%{size_download} TTFB:%{time_starttransfer}s TOTAL:%{time_total}s SPEED:%{speed_download} B/s\n" \
  "$TEST_URL" | grep -iE "^HTTP/|cache-control|cf-cache-status|age:|cf-ray|TTFB:"

echo ""
echo "=== 2. 热拉测试 (预期 cf-cache-status: HIT 且速度大幅提升) ==="
curl -sS --max-time 60 -o /dev/null -D - \
  -w "HTTP:%{http_code} SIZE:%{size_download} TTFB:%{time_starttransfer}s TOTAL:%{time_total}s SPEED:%{speed_download} B/s\n" \
  "$TEST_URL" | grep -iE "^HTTP/|cache-control|cf-cache-status|age:|cf-ray|TTFB:"
