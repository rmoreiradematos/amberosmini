#!/bin/sh
set -e
cd "$(dirname "$0")"
echo "=== 1. git status --short ==="
git status --short
echo ""
echo "=== 2. git diff ==="
git diff
echo ""
echo "=== 3. git diff --cached ==="
git diff --cached
echo ""
echo "=== 4. git log --oneline -8 ==="
git log --oneline -8