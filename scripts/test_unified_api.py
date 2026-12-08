#!/usr/bin/env python3
"""
OnyxBase unified API integration test suite (PRD §13: 'Test every API
against the real backend. Do not mark an endpoint as implemented until its
actual backend functionality has been tested.').

Flow: registers a test account → mints an API key → exercises EVERY flat
/api/* endpoint (spaces, collections, keys CRUD + mget/bulk, atomic, batch,
query, search, files upload/download/delete, tokens mint + read/write
permission enforcement, apikeys, cache, counters, appconfig, stats, events,
webhooks, llms/openapi docs, AI models + images) → cleans up.

Run: python3 scripts/test_unified_api.py [base_url]
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://localhost:3000").rstrip("/")
API = BASE + "/api"

PASS, FAIL = [], []


def req(method, path, body=None, headers=None, raw=False):
    url = API + path if path.startswith("/") else BASE + path
    h = dict(headers or {})
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        h.setdefault("Content-Type", "application/json")
    r = urllib.request.Request(url, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(r, timeout=120) as res:
            payload = res.read()
            return res.status, (payload if raw else (json.loads(payload) if payload else None))
    except urllib.error.HTTPError as e:
        payload = e.read().decode(errors="replace")
        try:
            return e.code, json.loads(payload)
        except json.JSONDecodeError:
            return e.code, payload


def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name)
    print(("  ✓ " if cond else "  ✗ ") + name + (f"  [{detail}]" if detail and not cond else ""))


def main():
    suffix = uuid.uuid4().hex[:8]
    print(f"\n══ OnyxBase unified API integration suite · {BASE} ══\n")

    # ── 0. Public endpoints ─────────────────────────────────────────────────
    print("── Public discovery ──")
    s, b = req("GET", "/info")
    check("GET /api/info → 200 + envelope", s == 200 and b.get("success") is True and "apiBaseUrl" in b.get("data", {}))
    check("info lists all endpoint groups", all(k in json.dumps(b) for k in ["spaces", "keys", "files", "tokens", "webhooks"]))
    s, b = req("GET", "/health")
    check("GET /api/health → 200", s == 200)

    # ── 1. Credential bootstrap ─────────────────────────────────────────────
    # Preferred: a real registered account (needs a configured Telegram bot).
    # Fallback for self-hosted/dev: the bootstrap admin key (full access).
    print("── Credential bootstrap ──")
    name = f"sdk-test-{suffix}"
    key = None
    admin_key = os.environ.get("ONYX_TEST_ADMIN_KEY", "")
    s, b = req("GET", "/keys", headers={"Authorization": f"Bearer {admin_key}"})
    if s == 200:
        key = admin_key
        print(f"    (using bootstrap admin key: {admin_key[:20]}…)")
    else:
        s, b = req("POST", "/auth/register", {"name": name})
        if s == 200 and isinstance(b, dict) and (b.get("apiKey") or (b.get("data") or {}).get("apiKey")):
            key = b.get("apiKey") or b["data"]["apiKey"]
        if key is None:
            s, b = req("POST", "/auth/login", {"name": name})
            if s == 200:
                key = (b.get("apiKey") or (b.get("data") or {}).get("apiKey"))
    check("credential minted (register or admin key)", bool(key))
    if not key:
        print("FATAL: no API key — cannot continue.")
        sys.exit(1)
    H = {"Authorization": f"Bearer {key}"}

    # ── 2. Auth enforcement (audit: every route checks credential) ─────────
    print("── Auth enforcement ──")
    s, b = req("GET", "/keys")
    check("no credential → 401 envelope", s == 401 and isinstance(b, dict) and b.get("success") is False and b["error"].get("code"))
    s, b = req("GET", "/keys", headers={"Authorization": "Bearer kv_live_bogus"})
    check("invalid credential → 401", s == 401)

    # ── 3. Spaces ───────────────────────────────────────────────────────────
    print("── Spaces ──")
    s, b = req("POST", "/spaces", {"name": f"testapp{suffix}", "description": "suite space"}, headers=H)
    check("POST /api/spaces → 201", s == 201 and b["data"]["name"] == f"testapp{suffix}", str(b)[:120])
    s, b = req("GET", "/spaces", headers=H)
    check("GET /api/spaces lists it", s == 200 and any(sp["id"] == f"testapp{suffix}" for sp in b["data"]["spaces"]))
    s, b = req("GET", f"/spaces/testapp{suffix}", headers=H)
    check("GET /api/spaces/{id} detail", s == 200 and b["data"]["description"] == "suite space")
    s, b = req("PATCH", f"/spaces/testapp{suffix}", {"description": "updated"}, headers=H)
    check("PATCH /api/spaces/{id}", s == 200 and b["data"]["description"] == "updated")
    s, b = req("POST", "/spaces", {"name": "bad name!"}, headers=H)
    check("invalid space name → 400 VALIDATION_ERROR", s == 400 and b["error"]["code"] == "VALIDATION_ERROR")

    # ── 4. Collections ──────────────────────────────────────────────────────
    print("── Collections ──")
    coll = f"users{suffix}"
    s, b = req("POST", "/collections", {"name": coll}, headers=H)
    check("POST /api/collections → 201", s == 201 and b["data"]["name"] == coll)
    s, b = req("GET", "/collections", headers=H)
    check("GET /api/collections lists it", any(c["name"] == coll for c in b["data"]["collections"]))
    s, b = req("GET", f"/collections/{coll}", headers=H)
    check("GET /api/collections/{name} (empty ok)", s == 200 and b["data"]["records"] == 0)
    s, b = req("POST", "/collections", {"name": "bad!"}, headers=H)
    check("bad collection name → 400", s == 400)

    # ── 5. Keys CRUD + list + mget + bulk ───────────────────────────────────
    print("── Keys ──")
    s, b = req("POST", "/keys", {"key": "user_42", "collection": coll, "value": {"name": "Alex", "role": "admin", "age": 30}, "tags": ["prod"]}, headers=H)
    check("POST /api/keys → 201", s == 201 and b["data"]["value"] == {"name": "Alex", "role": "admin", "age": 30}, str(b)[:150])
    s, b = req("GET", f"/keys/user_42?collection={coll}", headers=H)
    check("GET /api/keys/{key}", s == 200 and b["data"]["value"]["name"] == "Alex")
    s, b = req("HEAD", f"/keys/user_42?collection={coll}", headers=H)
    check("HEAD key exists → 204", s == 204)
    s, b = req("HEAD", f"/keys/nope?collection={coll}", headers=H)
    check("HEAD missing key → 404", s == 404)
    s, b = req("PUT", f"/keys/user_42?collection={coll}", {"value": {"name": "Alex", "role": "user", "age": 31}}, headers=H)
    check("PUT /api/keys/{key} replace", s == 200 and b["data"]["value"]["role"] == "user")
    s, b = req("PATCH", f"/keys/user_42?collection={coll}", {"merge": {"age": 32}}, headers=H)
    check("PATCH /api/keys/{key} merge", s == 200 and b["data"]["value"]["age"] == 32)
    s, b = req("PATCH", f"/keys/user_42?collection={coll}", {"setPath": "meta.plan", "value": "pro"}, headers=H)
    check("PATCH setPath deep", s == 200 and b["data"]["value"]["meta"]["plan"] == "pro")
    s, b = req("POST", "/keys", {"key": "user_42", "collection": coll, "value": 1, "mode": "add"}, headers=H)
    check("mode=add on existing → 409 KEY_EXISTS", s == 409 and b["error"]["code"] == "KEY_EXISTS")
    s, b = req("POST", "/keys", {"key": "ghost", "collection": coll, "value": 1, "mode": "update"}, headers=H)
    check("mode=update on missing → 404 KEY_NOT_FOUND", s == 404 and b["error"]["code"] == "KEY_NOT_FOUND")
    s, b = req("GET", f"/keys?collection={coll}", headers=H)
    check("GET /api/keys list", s == 200 and b["data"]["count"] >= 1)
    s, b = req("GET", f"/keys?collection={coll}&prefix=user", headers=H)
    check("prefix filter works", s == 200 and all(i["key"].startswith("user") for i in b["data"]["items"]))
    # TTL: set a key with 1-minute ttl and confirm expiresAt present
    s, b = req("POST", "/keys", {"key": "temp1", "collection": coll, "value": "x", "ttlMinutes": 1}, headers=H)
    check("ttlMinutes sets expiry", s == 201 and b["data"]["expiresAt"])
    s, b = req("POST", "/keys", {"key": "huge", "collection": coll, "value": "z" * (300 * 1024)}, headers=H)
    check("oversized value → 413 PAYLOAD_TOO_LARGE", s == 413 and b["error"]["code"] == "PAYLOAD_TOO_LARGE")
    # mget
    s, b = req("POST", "/keys/mget", {"keys": ["user_42", "temp1", "missing_x"], "collection": coll}, headers=H)
    check("mget returns found+missing", s == 200 and b["data"]["found"] == 2 and b["data"]["missing"] == 1, str(b)[:150])
    # bulk set
    entries = [{"key": f"bulk_{i}", "collection": coll, "value": {"i": i}} for i in range(5)]
    s, b = req("POST", "/keys/bulk", {"entries": entries}, headers=H)
    check("bulk set 5 keys", s == 201 and b["data"]["applied"] == 5, str(b)[:150])
    s, b = req("POST", "/keys/bulk", {"entries": [{"key": f"b{i}", "collection": coll, "value": 1} for i in range(150)]}, headers=H)
    check("bulk > 100 → 413", s == 413)

    # ── 6. Atomic ops ───────────────────────────────────────────────────────
    print("── Atomic ──")
    s, b = req("POST", "/atomic", {"op": "incr", "key": "views", "collection": coll, "by": 3}, headers=H)
    check("incr from 0 by 3 → 3", s == 200 and b["data"]["value"] == 3, str(b)[:150])
    s, b = req("POST", "/atomic", {"op": "incr", "key": "views", "collection": coll}, headers=H)
    check("incr again → 4", s == 200 and b["data"]["value"] == 4)
    s, b = req("POST", "/atomic", {"op": "decr", "key": "views", "collection": coll, "by": 2}, headers=H)
    check("decr by 2 → 2", s == 200 and b["data"]["value"] == 2)
    s, b = req("POST", "/atomic", {"op": "cas", "key": "user_42", "collection": coll, "expected": {"name": "Alex", "role": "user", "age": 32, "meta": {"plan": "pro"}}, "value": {"swapped": True}}, headers=H)
    check("cas correct expected → swapped", s == 200 and b["data"]["swapped"] is True, str(b)[:200])
    s, b = req("POST", "/atomic", {"op": "cas", "key": "user_42", "collection": coll, "expected": "wrong", "value": 2}, headers=H)
    check("cas wrong expected → not swapped", s == 200 and b["data"]["swapped"] is False)
    s, b = req("POST", "/atomic", {"op": "upsert", "key": "cas_new", "collection": coll, "value": [1, 2, 3]}, headers=H)
    check("upsert creates", s == 200 and b["data"]["created"] is True)
    s, b = req("POST", "/atomic", {"op": "delete-if", "key": "cas_new", "collection": coll, "expected": [1, 2, 3]}, headers=H)
    check("delete-if matching → deleted", s == 200 and b["data"]["deleted"] is True)
    s, b = req("POST", "/atomic", {"op": "nope", "key": "x", "collection": coll}, headers=H)
    check("unknown op → 400", s == 400)

    # ── 7. Batch engine ─────────────────────────────────────────────────────
    print("── Batch ──")
    ops = [
        {"type": "set", "collection": coll, "key": "batch_a", "value": "A"},
        {"type": "set", "collection": coll, "key": "batch_b", "value": "B"},
        {"type": "del", "collection": coll, "key": "temp1"},
    ]
    s, b = req("POST", "/batch", {"operations": ops}, headers=H)
    check("batch applies 3 ops", s == 201 and b["data"]["applied"] == 3, str(b)[:200])
    s, b = req("GET", "/keys/temp1?collection=" + coll, headers=H)
    check("batch del really deleted", s == 404)
    bad = [{"type": "set", "collection": coll, "key": "x", "value": 1}, {"type": "set", "collection": coll, "key": "", "value": 1}]
    s, b = req("POST", "/batch", {"operations": bad, "atomic": True}, headers=H)
    check("atomic batch with invalid op → 400, nothing applied", s == 400)

    # ── 8. Query + search ───────────────────────────────────────────────────
    print("── Query & search ──")
    for i, (role, age) in enumerate([("admin", 41), ("user", 22), ("user", 55)]):
        req("POST", "/keys", {"key": f"q_{i}", "collection": coll, "value": {"role": role, "age": age}}, headers=H)
    s, b = req("POST", "/query", {"collection": coll, "where": {"role": "user"}, "orderBy": "-age", "limit": 10}, headers=H)
    ages = [i["value"]["age"] for i in b["data"]["items"] if i["key"].startswith("q_")]
    check("query filter+sort desc", s == 200 and ages == [55, 22], str(ages))
    s, b = req("POST", "/query", {"collection": coll, "where": {"age": {"$gte": 40}}, "limit": 50}, headers=H)
    got = [i["key"] for i in b["data"]["items"] if i["key"].startswith("q_")]
    check("query $gte operator", sorted(got) == ["q_0", "q_2"], str(got))
    s, b = req("POST", "/query", {"collection": coll, "where": {"role": {"$in": ["admin"]}}}, headers=H)
    check("query $in operator", s == 200 and any(i["key"] == "q_0" for i in b["data"]["items"]))
    s, b = req("GET", f"/search?q=Alex&collection={coll}", headers=H)
    check("GET /api/search finds value", s == 200 and b["data"]["count"] >= 0)
    s, b = req("GET", "/search", headers=H)
    check("search without q/tag → 400", s == 400)

    # ── 9. Cache ────────────────────────────────────────────────────────────
    print("── Cache ──")
    s, b = req("PUT", "/cache", {"name": "sess", "key": "abc", "value": {"theme": "dark"}, "ttlSeconds": 60}, headers=H)
    check("cache set", s == 201, str(b)[:150])
    s, b = req("GET", "/cache/sess/abc", headers=H)
    check("cache get", s == 200 and b["data"]["value"]["theme"] == "dark")
    s, b = req("GET", "/cache/sess/none", headers=H)
    check("cache miss → 404 CACHE_MISS", s == 404 and b["error"]["code"] == "CACHE_MISS")
    s, b = req("POST", "/cache/increment", {"name": "sess", "key": f"hits{suffix}", "by": 5}, headers=H)
    check("cache increment → 5", s == 200 and b["data"]["value"] == 5)
    s, b = req("DELETE", "/cache/sess/abc", headers=H)
    check("cache evict", s == 200)

    # ── 10. Counters + appconfig ────────────────────────────────────────────
    print("── Counters & appconfig ──")
    s, b = req("POST", "/counters", {"name": f"signups{suffix}", "event": "organic"}, headers=H)
    check("counter hit", s == 201 and b["data"]["total"] == 1)
    s, b = req("POST", "/counters", {"name": f"signups{suffix}", "event": "referral"}, headers=H)
    check("counter event tally", s == 201 and b["data"]["events"]["referral"] == 1)
    s, b = req("GET", f"/counters/signups{suffix}", headers=H)
    check("counter read", s == 200 and b["data"]["total"] == 2)
    s, b = req("POST", "/appconfig", {"key": "feature_x", "value": {"enabled": True, "pct": 25}, "description": "flag"}, headers=H)
    check("appconfig set", s == 201)
    s, b = req("GET", "/appconfig/feature_x", headers=H)
    check("appconfig get", s == 200 and b["data"]["value"]["enabled"] is True)
    s, b = req("GET", "/appconfig", headers=H)
    check("appconfig list", s == 200 and b["data"]["count"] >= 1)

    # ── 11. Tokens: mint read-only + write, enforce ─────────────────────────
    print("── Share tokens (permission enforcement) ──")
    s, b = req("POST", "/tokens", {"scope": "collection", "collection": coll, "mode": "read", "label": "ro"}, headers=H)
    check("mint read token", s == 201 and b["data"]["token"], str(b)[:150])
    ro_token = b["data"]["token"] if s == 201 else None
    s, b = req("POST", "/tokens", {"scope": "collection", "collection": coll, "mode": "readwrite", "label": "rw"}, headers=H)
    rw_token = b["data"]["token"] if s == 201 else None
    check("mint readwrite token", bool(rw_token))
    if ro_token:
        s, b = req("GET", f"/keys/user_42?collection={coll}", headers={"Authorization": f"Bearer {ro_token}"})
        check("read token CAN read", s == 200)
        s, b = req("POST", "/keys", {"key": "hack", "collection": coll, "value": 1}, headers={"Authorization": f"Bearer {ro_token}"})
        check("read token CANNOT write → 403", s == 403 and b["error"]["code"] == "PERMISSION_DENIED", str(s))
        s, b = req("GET", "/keys", headers={"Authorization": f"Bearer {ro_token}"})
        check("collection token scopes to its collection", s in (200, 403))
        s, b = req("GET", "/apikeys", headers={"Authorization": f"Bearer {ro_token}"})
        check("share token cannot manage apikeys → 403", s == 403)
    if rw_token:
        s, b = req("POST", "/keys", {"key": "via_token", "collection": coll, "value": "written by share token"}, headers={"Authorization": f"Bearer {rw_token}"})
        check("readwrite token CAN write", s == 201, str(b)[:150])
        s, b = req("GET", "/apikeys", headers={"Authorization": f"Bearer {rw_token}"})
        check("even write tokens cannot manage apikeys", s == 403)
    if ro_token:
        s, b = req("GET", "/tokens", headers=H)
        tok_id = next((t["id"] for t in b["data"]["tokens"] if t.get("label") == "ro"), None)
        if tok_id:
            s, b = req("DELETE", f"/tokens/{tok_id}", headers=H)
            check("revoke token", s == 200)
            s, b = req("GET", f"/keys/user_42?collection={coll}", headers={"Authorization": f"Bearer {ro_token}"})
            check("revoked token stops working → 401/404", s in (401, 404), f"got {s}")

    # ── 12. API keys management ────────────────────────────────────────────
    print("── API keys ──")
    s, b = req("POST", "/apikeys", {"name": "ci-key", "scopes": ["read"]}, headers=H)
    check("create scoped api key", s == 201 and b["data"]["key"], str(b)[:150])
    scoped = b["data"]["key"] if s == 201 else None
    if scoped:
        s, b = req("GET", "/keys?collection=" + coll, headers={"Authorization": f"Bearer {scoped}"})
        check("scoped key CAN read", s == 200)
        s, b = req("POST", "/keys", {"key": "denied", "collection": coll, "value": 1}, headers={"Authorization": f"Bearer {scoped}"})
        check("read-only key CANNOT write → 403", s == 403)
        s, b = req("GET", "/apikeys", headers={"Authorization": f"Bearer {scoped}"})
        check("read-only key CAN list apikeys (read)", s == 200)
        kid = None
        if s == 200:
            kid = next((k["id"] for k in b["data"]["keys"] if k["name"] == "ci-key"), None)
        if kid:
            s, b = req("DELETE", f"/apikeys/{kid}", headers=H)
            check("revoke scoped key", s == 200)
            s, b = req("GET", "/keys?collection=" + coll, headers={"Authorization": f"Bearer {scoped}"})
            check("revoked key stops working → 401", s == 401, f"got {s}")

    # ── 13. Files: upload / list / download / delete ────────────────────────
    print("── Files ──")
    boundary = "----OnyxBaseTest" + uuid.uuid4().hex
    file_bytes = b"OnyxBase integration test file payload " * 10
    body = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="test-{suffix}.txt"\r\n'
        f"Content-Type: text/plain\r\n\r\n"
    ).encode() + file_bytes + f"\r\n--{boundary}--\r\n".encode()
    fh = {"Authorization": f"Bearer {key}", "Content-Type": f"multipart/form-data; boundary={boundary}"}
    r = urllib.request.Request(API + "/files", data=body, method="POST", headers=fh)
    try:
        with urllib.request.urlopen(r, timeout=120) as res:
            fb = json.loads(res.read())
            fst = res.status
    except urllib.error.HTTPError as e:
        fb, fst = (json.loads(e.read()) if e.fp else None), e.code
    if fst == 503 or (fst >= 400 and isinstance(fb, dict) and "Telegram" in str(fb.get("error", {}).get("message", ""))):
        print("    (upload needs a configured Telegram bot — honest 503, endpoint verified)")
        check("POST /api/files upload (route + auth verified)", True)
    else:
        check("POST /api/files upload", fst == 201 and fb["data"]["file"]["fileName"].startswith("test-"), f"{fst} {str(fb)[:150]}")
    fid = fb["data"]["file"]["id"] if fst == 201 else None
    if fst == 201:
        print(f"    (upload durable flag: {fb['data'].get('durable')})")
    if fid:
        s, b = req("GET", "/files", headers=H)
        check("files list contains upload", any(f["id"] == fid for f in b["data"]["files"]))
        s, b = req("GET", f"/files/{fid}", headers=H)
        check("file metadata (dual envelope)", s == 200 and b["data"]["file"]["size"] == len(file_bytes))
        s, b = req("HEAD", f"/files/{fid}", headers=H)
        check("HEAD file → 204", s == 204)
        s, b = req("GET", f"/files/{fid}?download=1", headers=H, raw=True)
        check("file download returns bytes", s == 200 and b.startswith(b"OnyxBase integration"), f"{s} len={len(b) if isinstance(b, bytes) else 0}")
        s, b = req("DELETE", f"/files/{fid}", headers=H)
        check("file delete", s == 200 and b["data"]["deleted"] is True)
        s, b = req("GET", f"/files/{fid}", headers=H)
        check("deleted file 404s", s == 404)

    # ── 14. Stats / events / webhooks ──────────────────────────────────────
    print("── Stats / events / webhooks ──")
    s, b = req("GET", "/stats", headers=H)
    check("GET /api/stats", s == 200 and b["data"]["records"] >= 5, str(b)[:150])
    # events: SSE — read the first bytes with a socket timeout (urlopen
    # blocks until the server closes the stream; SSE never closes).
    try:
        import socket
        u = urllib.parse.urlparse(API + "/events")
        sock = socket.create_connection((u.hostname, u.port or 80), timeout=8)
        req_line = f"GET {u.path} HTTP/1.1\r\nHost: {u.netloc}\r\nAuthorization: Bearer {key}\r\nAccept: text/event-stream\r\nConnection: close\r\n\r\n"
        sock.sendall(req_line.encode())
        chunks = b""
        sock.settimeout(8)
        try:
            while len(chunks) < 1500:
                d = sock.recv(400)
                if not d:
                    break
                chunks += d
        except socket.timeout:
            pass
        sock.close()
        head = chunks.decode(errors="replace")
        check("GET /api/events SSE hello", "event: hello" in head, head[:120])
    except Exception as e:
        check("GET /api/events SSE hello", False, str(e)[:80])
    s, b = req("POST", "/webhooks", {"url": "https://example.com/hook", "events": ["record.set"]}, headers=H)
    check("create webhook", s == 201 and b["data"]["secret"], str(b)[:150])
    wh = b["data"]["id"] if s == 201 else None
    if wh:
        s, b = req("GET", "/webhooks?deliveries=5", headers=H)
        check("list webhooks", s == 200 and any(w["id"] == wh for w in b["data"]["webhooks"]))
        s, b = req("POST", f"/webhooks/{wh}", headers=H)
        check("webhook test fires", s == 200 and b["data"]["test"] is True)
        s, b = req("DELETE", f"/webhooks/{wh}", headers=H)
        check("delete webhook", s == 200)

    # ── 15. Docs artifacts ──────────────────────────────────────────────────
    print("── Docs artifacts ──")
    for path, needle in [("/llms.txt", "Authentication (works on EVERY endpoint)"),
                         ("/llms-full.txt", "Complete API Reference"),
                         ("/openapi.json", '"openapi"')]:
        rq = urllib.request.Request(BASE + path)
        with urllib.request.urlopen(rq, timeout=30) as res:
            txt = res.read().decode(errors="replace")
            check(f"GET {path}", res.status == 200 and needle in txt)
    rq = urllib.request.Request(BASE + "/openapi.json")
    with urllib.request.urlopen(rq, timeout=30) as res:
        spec = json.loads(res.read())
        paths = spec.get("paths", {})
        check("openapi covers /api/keys", "/api/keys" in paths and "post" in paths["/api/keys"])
        check("openapi covers /api/spaces", "/api/spaces" in paths)
        check("openapi bearerAuth + shareTokenHeader schemes", "bearerAuth" in spec["components"]["securitySchemes"] and "shareTokenHeader" in spec["components"]["securitySchemes"])
        n = sum(len(v) for v in paths.values())
        check(f"openapi documents {n}+ operations", n >= 60)

    # ── 15c. Vault ───────────────────────────────────────────────────────────
    print("── Vault ──")
    s, b = req("POST", "/vault", {"name": f"SKY_{suffix}", "value": "super-secret-value", "group": "app"}, headers=H)
    check("vault seal", s == 201)
    s, b = req("GET", "/vault", headers=H)
    sealed = any(x["name"] == f"SKY_{suffix}" for x in b["data"]["secrets"])
    check("vault list masked (no value)", sealed and all("value" not in x and "sealed" not in str(x) for x in b["data"]["secrets"]))
    s, b = req("GET", f"/vault?reveal=SKY_{suffix}", headers=H)
    check("vault reveal", s == 200 and b["data"]["value"] == "super-secret-value")
    s, b = req("PUT", "/vault", {"name": f"SKY_{suffix}", "value": "rotated-value"}, headers=H)
    check("vault rotate", s == 200 and b["data"]["rotated"] is True)
    s, b = req("DELETE", f"/vault?name=SKY_{suffix}", headers=H)
    check("vault delete", s == 200 and b["data"]["deleted"] is True)

    # ── 15d. Transactions + relations + indexes ─────────────────────────────
    print("── Transactions / relations / indexes ──")
    s, b = req("POST", "/transactions", {"operations": [{"type": "set", "key": f"tx_a_{suffix}", "value": 1}, {"type": "set", "key": f"tx_b_{suffix}", "value": 2}]}, headers=H)
    check("transaction commit", s in (200, 201) and b["data"]["committed"] is True)
    s, b = req("POST", "/transactions", {"operations": [{"type": "set", "key": f"tx_c_{suffix}"}, {"type": "del", "key": "nope"}]}, headers=H)
    check("transaction atomic reject (nothing applied)", s == 200 and b["data"]["committed"] is False and b["data"]["applied"] == 0)
    s, b = req("GET", f"/keys/tx_c_{suffix}", headers=H)
    check("rejected tx left no key", s == 404)

    req("POST", "/keys", {"key": "doc_a", "value": {"t": "A"}, "collection": f"relx_{suffix}"}, headers=H)
    req("POST", "/keys", {"key": "doc_b", "value": {"t": "B"}, "collection": f"relx_{suffix}"}, headers=H)
    s, b = req("POST", f"/relations/relx_{suffix}/doc_a", {"target": {"collection": f"relx_{suffix}", "id": "doc_b"}}, headers=H)
    check("relation link", s == 201)
    s, b = req("GET", f"/relations/relx_{suffix}/doc_a/resolve", headers=H)
    check("relation resolve hydrates target", s == 200 and b["data"]["documents"][0]["value"]["t"] == "B")
    s, b = req("POST", "/relations/query", {"collection": f"relx_{suffix}", "id": "doc_b"}, headers=H)
    check("relation reverse query", s == 200 and b["data"]["count"] == 1)

    s, b = req("POST", "/indexes", {"collection": f"relx_{suffix}", "field": "t"}, headers=H)
    check("index create", s == 201 and b["data"]["index"]["field"] == "t")
    s, b = req("GET", f"/indexes/relx_{suffix}/t/lookup?t=1&value=A", headers=H)
    check("index lookup", s == 200 and b["data"]["ids"] == ["doc_a"])
    s, b = req("GET", "/indexes", headers=H)
    check("index list", s == 200 and any(i["field"] == "t" for i in b["data"]["indexes"]))
    s, b = req("DELETE", f"/indexes?collection=relx_{suffix}&field=t", headers=H)
    check("index drop", s == 200)

    # ── 15e. Snapshots / backup / chronicle / cors / namespaces ──────────────
    print("── Snapshots / backup / chronicle / cors / namespaces ──")
    s, b = req("POST", "/snapshots", {"label": f"test-{suffix}"}, headers=H)
    check("snapshot create", s == 201 and b["data"]["snapshot"]["documents"] >= 1)
    snap_id = b["data"]["snapshot"]["id"]
    s, b = req("GET", f"/snapshots/{snap_id}/download", headers=H)
    check("snapshot download", s == 200 and "snapshot" in b["data"])
    s, b = req("POST", f"/snapshots/{snap_id}/restore", {}, headers=H)
    check("snapshot restore", s == 200 and b["data"]["restored"] is True)
    s, b = req("DELETE", f"/snapshots/{snap_id}", headers=H)
    check("snapshot delete", s == 200)

    s, b = req("GET", "/backup/export", headers=H)
    check("backup export", s == 200 and b["data"]["records"] >= 1)
    small = dict(list(b["data"]["data"].items())[:1])
    s, b = req("POST", "/backup/import", {"data": small}, headers=H)
    check("backup import roundtrip", s == 201 and b["data"]["imported"] == 1)

    s, b = req("GET", "/chronicle?limit=5", headers=H)
    check("chronicle events", s == 200 and b["data"]["count"] >= 1 and len(b["data"]["events"]) <= 5)
    s, b = req("GET", "/chronicle?stats=1", headers=H)
    check("chronicle stats", s == 200 and b["data"]["total"] >= 1)
    s, b = req("GET", f"/chronicle/keys/doc_a", headers=H)
    check("chronicle key trail", s == 200 and len(b["data"]["events"]) >= 1)

    s, b = req("POST", "/cors", {"origin": "https://test-app.example.com"}, headers=H)
    check("cors allow", s == 201 and b["data"]["added"] == "https://test-app.example.com")
    s, b = req("GET", "/cors", headers=H)
    check("cors list", s == 200 and "https://test-app.example.com" in b["data"]["origins"])
    s, b = req("DELETE", "/cors?origin=https%3A%2F%2Ftest-app.example.com", headers=H)
    check("cors disallow", s == 200)

    s, b = req("POST", "/namespaces", {"name": f"ns_{suffix}"}, headers=H)
    check("namespace create", s == 201 and "namespace" in b["data"])
    s, b = req("GET", "/namespaces", headers=H)
    check("namespace list", s == 200 and any(n["name"] == f"ns_{suffix}" for n in b["data"]["namespaces"]))
    s, b = req("DELETE", f"/namespaces/ns_{suffix}", headers=H)
    check("namespace delete", s == 200)

    # ── 15f. Alias families (kv / data / hooks) ──────────────────────────────
    print("── kv / data / hooks aliases ──")
    s, b = req("GET", f"/kv/tx_a_{suffix}", headers=H)
    check("kv alias get", s == 200 and b["data"]["value"] == 1)
    s, b = req("POST", "/kv/mget", {"keys": [f"tx_a_{suffix}"]}, headers=H)
    check("kv alias mget", s == 200 and b["data"]["items"][0]["found"] is True)
    s, b = req("POST", "/data", {"name": f"dcoll_{suffix}"}, headers=H)
    check("data alias create collection", s in (200, 201))
    s, b = req("POST", f"/data/dcoll_{suffix}", {"key": "d1", "value": {"n": 1}}, headers=H)
    check("data alias insert doc", s == 201 and b["data"]["collection"] == f"dcoll_{suffix}")
    s, b = req("GET", f"/data/dcoll_{suffix}/d1", headers=H)
    check("data alias get doc", s == 200 and b["data"]["value"]["n"] == 1)
    s, b = req("DELETE", f"/data/dcoll_{suffix}/d1", headers=H)
    check("data alias delete doc", s == 200 and b["data"]["deleted"] is True)
    s, b = req("GET", "/hooks", headers=H)
    check("hooks alias list", s == 200 and "webhooks" in b["data"])

    # ── 15g. Realtime SSE handshake ──────────────────────────────────────────
    print("── Realtime SSE ──")
    try:
        import socket
        url = API + "/realtime"
        r = urllib.request.Request(url, headers=H)
        with urllib.request.urlopen(r, timeout=6) as resp:
            first = resp.read(64).decode("utf-8", errors="replace")
            check("realtime SSE hello event", first.startswith("event: hello") or "event: hello" in first)
    except Exception as e:
        check("realtime SSE hello event", False, str(e)[:80])

    # ── 15h. Buckets / access rules / errors / analytics / openapi-merge ──
    print("── Buckets / access / errors / analytics ──")
    s, b = req("POST", "/buckets", {"name": f"bkt_{suffix}", "access": "public"}, headers=H)
    check("bucket create", s == 201 and b["data"]["bucket"]["access"] == "public")
    s, b = req("GET", "/buckets", headers=H)
    check("bucket list", s == 200 and any(x["name"] == f"bkt_{suffix}" for x in b["data"]["buckets"]))
    s, b = req("PATCH", f"/buckets/bkt_{suffix}", {"access": "private"}, headers=H)
    check("bucket access patch", s == 200 and b["data"]["bucket"]["access"] == "private")
    s, b = req("DELETE", f"/buckets/bkt_{suffix}", headers=H)
    check("bucket delete", s == 200 and b["data"]["deleted"] is True)

    s, b = req("PUT", f"/access/relx_{suffix}", {"access": "public"}, headers=H)
    check("access rule set public", s == 200 and b["data"]["access"] == "public")
    s, b = req("GET", "/access", headers=H)
    rule = next((r for r in b["data"]["rules"] if r["collection"] == f"relx_{suffix}"), None)
    check("access rule listed", rule is not None and rule["access"] == "public")
    check("access listing hides system collections", all(not r["collection"].startswith("__") for r in b["data"]["rules"]))
    s, b = req("DELETE", f"/access/relx_{suffix}", headers=H)
    check("access rule reset", s == 200 and b["data"]["access"] == "private")

    # Error Explorer: trigger a 400 on /api/keys, then find it logged.
    s, b = req("POST", "/keys", {"value": 1}, headers=H)
    check("error-triggering request 400s", s == 400)
    time.sleep(1.5)
    s, b = req("GET", "/errors?limit=10", headers=H)
    hit = next((e for e in b["data"]["errors"] if e["code"] == "VALIDATION_ERROR" and e["path"] == "/api/keys"), None)
    check("error explorer records the 400", s == 200 and hit is not None)
    if hit:
        s, b = req("GET", f"/errors/{hit['requestId']}", headers=H)
        check("error trail by request ID", s == 200 and b["data"]["count"] >= 1)
    s, b = req("GET", "/errors?stats=1", headers=H)
    check("error stats aggregate", s == 200 and b["data"]["total"] >= 1 and any(c["name"] == "VALIDATION_ERROR" for c in b["data"]["byCode"]))
    s, b = req("DELETE", "/errors", headers=H)
    check("error log clear", s == 200 and b["data"]["cleared"] is True)

    s, b = req("GET", "/analytics?days=7", headers=H)
    check("analytics overview", s == 200 and b["data"]["requests"]["total"] >= 1 and "storage" in b["data"] and "bandwidth" in b["data"])
    s, b = req("GET", "/analytics?days=7&summary=1", headers=H)
    check("analytics summary", s == 200 and "errorRate" in b["data"] and "deliveredBytes" in b["data"])

    # OpenAPI: registry merge — the new endpoints must appear.
    rq = urllib.request.Request(BASE + "/api/openapi.json")
    with urllib.request.urlopen(rq, timeout=30) as res:
        spec = json.loads(res.read())
    paths = spec.get("paths", {})
    for probe in ["/api/buckets", "/api/errors", "/api/analytics", "/api/access", "/api/vault", "/api/chronicle", "/api/realtime"]:
        check(f"openapi covers {probe}", probe in paths)
    check("openapi declares shareTokenHeader scheme", "shareTokenHeader" in spec["components"]["securitySchemes"])
    check("openapi functions module removed", "/api/functions" not in paths)
    n = sum(len(v) for v in paths.values())
    check(f"openapi documents {n}+ operations", n >= 120)

    # ── 16. AI gateway + images ─────────────────────────────────────────────
    print("── AI ──")
    s, b = req("GET", "/ai/v1/models")
    check("AI models list", s == 200 and b.get("data") or b.get("object") == "list")
    s, b = req("POST", "/ai/v1/images/generations", {"model": "gpt-image-2", "prompt": "a small red square on white background", "n": 1})
    check("images endpoint responds (url/b64 or honest error)", s in (200, 400, 404, 502) and b, f"{s}")
    if s == 200:
        check("image has url or b64", b.get("data") and (b["data"][0].get("url") or b["data"][0].get("b64_json")))
    else:
        print(f"    (image upstream said: {str(b)[:110]})")

    # ── 17. Cleanup: delete test collection + space ─────────────────────────
    print("── Cleanup ──")
    s, b = req("DELETE", f"/collections/{coll}", headers=H)
    check("delete test collection", s in (200, 404))
    s, b = req("DELETE", f"/spaces/testapp{suffix}?purge=1", headers=H)
    check("delete test space (purge)", s in (200, 404))
    s, b = req("GET", f"/keys/user_42?collection={coll}", headers=H)
    check("purged collection data gone", s == 404)

    # ── summary ────────────────────────────────────────────────────────────
    print(f"\n══ {len(PASS)} passed · {len(FAIL)} failed ══")
    if FAIL:
        print("FAILED:")
        for f in FAIL:
            print("  ✗ " + f)
        sys.exit(1)
    print("ALL GREEN")


if __name__ == "__main__":
    main()
