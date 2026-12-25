#!/usr/bin/env bash
# Daily: re-sends schedule.json so GitHub retries clips Buffer refused (10-scheduled-posts limit).
cd /c/Users/User/gta-uploader || exit 1
exec >> refill.log 2>&1
echo "=== $(date -u +%FT%TZ)"
git pull -q --rebase origin main || { echo "pull failed"; exit 1; }
if ! ls queue/*.mp4 >/dev/null 2>&1; then echo "queue empty - nothing to do"; exit 0; fi
node -e '
const fs=require("fs");const p="schedule.json";const s=JSON.parse(fs.readFileSync(p,"utf8"));
for (const k of Object.keys(s)) if (k.startsWith("tick")) delete s[k];
s["tick"+Date.now()]="status";fs.writeFileSync(p,JSON.stringify(s,null,2)+"\n");'
git add schedule.json && git commit -q -m "Daily refill: retry clips waiting for a free Buffer slot" && git push -q origin main && echo "pushed"
