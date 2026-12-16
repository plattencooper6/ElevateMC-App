#!/usr/bin/env bash
# End-to-end API smoke test against a throwaway data dir (no desktop window).
set -u
cd "$(dirname "$0")/.."
rm -rf /tmp/workspace_smoke
export WORKSPACE_DATA_DIR=/tmp/workspace_smoke WORKSPACE_PORT=8799 WORKSPACE_NO_WATCH=1 WORKSPACE_NO_AI_AUTOSTART=1
.venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8799 --log-level warning > /tmp/workspace_smoke.log 2>&1 &
PID=$!
trap "kill $PID" EXIT
sleep 3
B=http://127.0.0.1:8799
J() { python3 -c "import sys,json;d=json.load(sys.stdin);$1"; }
ids=$(curl -s $B/api/documents | J "m={x['ext']:x['id'] for x in d};print(m['.xlsx'],m['.docx'],m['.pdf'])")
X=${ids%% *}; rest=${ids#* }; D=${rest%% *}; P=${rest##* }
SHA=$(curl -s $B/api/docs/$X | J "print(d['sha'])")
echo "apply:    $(curl -s -X POST $B/api/edit/apply -H 'Content-Type: application/json' -d "{\"doc_id\":$X,\"base_sha\":\"$SHA\",\"edits\":[{\"locator\":\"AI Readiness Scores!F3\",\"new_text\":\"3\"}]}" | head -c 120)"
echo "stale:    $(curl -s -X POST $B/api/edit/apply -H 'Content-Type: application/json' -d "{\"doc_id\":$X,\"base_sha\":\"$SHA\",\"edits\":[{\"locator\":\"AI Readiness Scores!F3\",\"new_text\":\"4\"}]}")"
echo "pdf edit: $(curl -s -X POST $B/api/edit/preview -H 'Content-Type: application/json' -d "{\"doc_id\":$P,\"edits\":[]}")"
SIM=$(curl -s -X POST $B/api/conflicts/simulate -H 'Content-Type: application/json' -d "{\"doc_id\":$D}")
CID=$(echo "$SIM" | J "print(d['conflict_id'])")
echo "simulate: $SIM"
echo "counts:   $(curl -s $B/api/conflicts/$CID | J "print(d['counts'])")"
CL=$(curl -s $B/api/conflicts/$CID | J "print([c['id'] for c in d['changes'] if c['kind']=='clash'][0])")
echo "resolve:  $(curl -s -X POST $B/api/conflicts/$CID/resolve -H 'Content-Type: application/json' -d "{\"mode\":\"stitch\",\"choices\":{\"$CL\":{\"choice\":\"manual\",\"text\":\"Manually stitched paragraph.\"}}}" | head -c 120)"
echo "search:   $(curl -s "$B/api/search?q=Manually%20stitched" | J "print(d[0]['name'] if d else 'NOT FOUND')")"
echo "radar:    $(curl -s $B/api/radar | J "print([(x['name'][:25],round(x['score'],2)) for x in d[:2]])")"
echo "vault:    $(curl -s $B/api/versions | J "print(sorted(set(v['kind'] for v in d)))")"
echo "storage:  $(curl -s $B/api/storage/detect | J "print(d['current']['provider'], [p['id'] for p in d['providers']])")"
echo "ai:       $(curl -s $B/api/health | J "print(d['provider_label'], d['ai']['online'], d['ai']['engine_installed'])")"
echo "ask:      $(curl -s -X POST $B/api/ask -H 'Content-Type: application/json' -d '{"question":"fixed fee"}' | J "print('ai' ,d['ai'],'sources',len(d['sources']))")"
echo "ui:       $(curl -s -o /dev/null -w '%{http_code}' $B/) $(curl -s -o /dev/null -w '%{http_code}' $B/static/app.js) $(curl -s -o /dev/null -w '%{http_code}' $B/static/styles.css)"
echo "--- server errors:"; grep -iE "traceback|error" /tmp/workspace_smoke.log || echo none
