#!/usr/bin/env python3
"""
OnyxBase — V8 Fusion V2 end-to-end verification suite (HTTP-level).

Run against a DEV server (or a deployment base URL):
    python3 scripts/e2e-v2.py [base]

Covers the V2 checklist's critical paths:
  1. Auth lifecycle: register → login → set/get/delete → logout → re-login →
     set/get/delete (the "unauthorized after re-login" regression).
  2. Multi-account isolation (RLS at the engine level).
  3. Batch mset/mget.
  4. Auto-generated REST tables API (create/insert/filter/update/delete).
  5. Auto-generated GraphQL (typed query + mutation + filter).
  6. Buckets: create private bucket → upload → 403 public → signed link 200.
  7. File upload timing (90KB ≤ 3s budget on a clean mock).
  8. Read-after-write / read-after-delete consistency.
  9. Legacy v5 KV surface rides the V8 engine (v5-delta channel retired);
     with E2E_MOCK_URL set, asserts the whole run uploaded ZERO v5-delta docs.
"""
import json
import os
import sys
import time
import urllib.request
import urllib.error
import uuid

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:3100"
PASS = 0
FAIL = 0
FAILURES = []


def check(name, ok, detail=""):
    global PASS, FAIL
    if ok:
        PASS += 1
        print(f"  PASS  {name}" + (f" — {detail}" if detail else ""))
    else:
        FAIL += 1
        FAILURES.append(name)
        print(f"  FAIL  {name}" + (f" — {detail}" if detail else ""))


def req(method, path, body=None, key=None, timeout=120, raw=False):
    url = BASE + path
    data = None
    headers = {}
    if body is not None:
        if raw:
            data = body
            headers["Content-Type"] = "application/octet-stream"
        else:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
    if key:
        headers["Authorization"] = f"Bearer {key}"
    r = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as res:
            text = res.read().decode()
            try:
                return res.status, json.loads(text) if text else {}
            except Exception:
                return res.status, {"raw": text[:400]}
    except urllib.error.HTTPError as e:
        text = e.read().decode()
        try:
            return e.code, json.loads(text)
        except Exception:
            return e.code, {"raw": text[:400]}


def multipart(path, key, file_bytes, filename, fields=None):
    """Minimal multipart/form-data POST."""
    boundary = f"----e2e{uuid.uuid4().hex}"
    parts = []
    for k, v in (fields or {}).items():
        parts.append(
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode()
        )
    parts.append(
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
        f"Content-Type: application/octet-stream\r\n\r\n".encode()
    )
    parts.append(file_bytes)
    parts.append(f"\r\n--{boundary}--\r\n".encode())
    body = b"".join(parts)
    r = urllib.request.Request(
        BASE + path,
        data=body,
        headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(r, timeout=180) as res:
            return res.status, json.loads(res.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode() or "{}")
        except Exception:
            return e.code, {}


def main():
    print(f"== V8 Fusion V2 e2e against {BASE} ==")
    stamp = int(time.time())
    email_a = f"e2ea-{stamp}@example.com"
    email_b = f"e2eb-{stamp}@example.com"

    # ── 1. Register A + B ──────────────────────────────────────────────
    s, r = req("POST", "/api/auth/register", {"name": "E2E A", "email": email_a, "password": "password-a", "source": "web"})
    check("register user A", s == 200 and r.get("ok"), f"status={s}")
    s, r = req("POST", "/api/auth/register", {"name": "E2E B", "email": email_b, "password": "password-b", "source": "web"})
    check("register user B", s == 200 and r.get("ok"), f"status={s}")

    # ── 2. THE BUG: login → set/delete → logout → re-login → set/delete ──
    s, r = req("POST", "/api/auth/login", {"email": email_a, "password": "password-a"})
    check("login (password) A", s == 200 and r.get("ok") and r.get("apiKey"), "")
    key_a = r["apiKey"]
    s, r = req("POST", "/v1/set", {"key": "authbug", "value": "first", "collection": "default"}, key=key_a)
    check("SET after login", s == 200 and r.get("ok"), f"durable={r.get('durable')}")
    s, r = req("GET", "/v1/get/authbug", key=key_a)
    check("GET after login", s == 200 and r.get("value") == "first")
    # "logout" is client-side only (no server session) — re-login directly:
    s, r = req("POST", "/api/auth/login", {"email": email_a, "password": "password-a"})
    check("RE-login after logout", s == 200 and r.get("ok"))
    key_a2 = r["apiKey"]
    check("re-login returns the same usable key", key_a2 == key_a or key_a2.startswith("kv_live_"))
    s, r = req("POST", "/v1/set", {"key": "authbug2", "value": "after-relogin", "collection": "default"}, key=key_a2)
    check("SET after re-login (THE 401 regression)", s == 200 and r.get("ok"), f"status={s} durable={r.get('durable')}")
    s, r = req("DELETE", "/v1/delete/authbug2?collection=default", key=key_a2)
    check("DELETE after re-login (THE 401 regression)", s == 200 and r.get("ok") and r.get("deleted"))
    s, r = req("GET", "/v1/get/authbug2", key=key_a2)
    check("read-after-delete (no resurrection)", s == 404)

    # ── 3. Multi-account isolation (RLS) ─────────────────────────────────
    s, r = req("POST", "/api/auth/login", {"email": email_b, "password": "password-b"})
    key_b = r.get("apiKey")
    s, r = req("GET", "/v1/get/authbug", key=key_b)
    check("cross-account read BLOCKED (RLS)", s == 404, f"status={s}")
    s, r = req("POST", "/v1/set", {"key": "authbug", "value": "hijack", "collection": "default"}, key=key_b)
    check("cross-account write does not clobber A", s == 200 and r.get("ok"))
    s, r = req("GET", "/v1/get/authbug", key=key_a)
    check("A's value intact after B's same-key write", s == 200 and r.get("value") == "first")

    # ── 4. Batch mset/mget ──────────────────────────────────────────────
    s, r = req("POST", "/v1/mset", {"entries": [{"key": f"m{i}", "value": i * 10, "collection": "batch"} for i in range(5)]}, key=key_a)
    check("mset batch of 5", s == 200 and r.get("ok"))
    s, r = req("POST", "/v1/mget", {"keys": ["m0", "m2", "m4"], "collection": "batch"}, key=key_a)
    found = [x for x in r.get("results", []) if x.get("found")]
    check("mget batch returns values", s == 200 and len(found) == 3 and not r.get("missing"), f"found={len(found)} missing={len(r.get('missing', []))}")

    # ── 5. Auto-generated REST tables API ───────────────────────────────
    s, r = req("POST", "/api/v1/tables", {"name": "e2e_people", "schema": {"columns": [
        {"name": "email", "type": "string", "unique": True},
        {"name": "age", "type": "number", "nullable": False},
        {"name": "active", "type": "boolean", "default": True},
        {"name": "profile", "type": "json"},
    ]}}, key=key_a)
    check("create table with schema", s in (200, 201) and r.get("ok"))
    s, r = req("POST", "/api/v1/tables/e2e_people/rows", {"rows": [
        {"id": "p1", "email": "x@y.z", "age": 30, "profile": {"city": "Delhi"}},
        {"id": "p2", "email": "a@b.c", "age": 45, "profile": {"city": "Mumbai"}},
        {"id": "p3", "email": "q@r.s", "age": 22, "profile": {"city": "Delhi"}},
    ]}, key=key_a)
    check("insert 3 rows (schema-validated)", s == 201 and r.get("inserted") == 3)
    s, r = req("GET", "/api/v1/tables/e2e_people/rows?filter=age:gte:25&sort=age:desc&select=id,email,age", key=key_a)
    rows = r.get("rows", [])
    check("filter+sort+select over REST", s == 200 and len(rows) == 2 and rows[0]["id"] == "p2" and rows[0].get("active") is None, f"rows={len(rows)}")
    s, r = req("GET", "/api/v1/tables/e2e_people/rows/p1", key=key_a)
    check("single row GET", s == 200 and r["row"]["profile"]["city"] == "Delhi")
    s, r = req("PATCH", "/api/v1/tables/e2e_people/rows/p3", {"age": 23, "profile": {"city": "Goa"}}, key=key_a)
    check("PATCH row", s == 200 and r["row"]["age"] == 23)
    s, r = req("POST", "/api/v1/tables/e2e_people/rows", {"id": "p4", "email": "x@y.z", "age": 50}, key=key_a)
    check("unique constraint enforced", s == 400 and "unique" in r.get("error", ""))
    s, r = req("DELETE", "/api/v1/tables/e2e_people/rows/p3", key=key_a)
    check("DELETE row", s == 200 and r.get("deleted"))
    s, r = req("GET", "/api/v1/tables", key=key_a)
    check("tables list generated", s == 200 and any(t["name"] == "e2e_people" for t in r.get("tables", [])))

    # ── 6. Auto-generated GraphQL ────────────────────────────────────────
    s, r = req("GET", "/api/v1/graphql", key=key_a)
    check("graphql introspection", s == 200 and "e2e_people" in r.get("queries", []))
    s, r = req("POST", "/api/v1/graphql", {"query": "{ e2e_people { id email age profile } }"}, key=key_a)
    people = ((r.get("data") or {}).get("e2e_people") or [])
    check("graphql typed query", s == 200 and len(people) == 2 and people[0].get("profile", {}).get("city") in ("Delhi", "Mumbai"))
    s, r = req("POST", "/api/v1/graphql", {"query": 'mutation { insertRow(table: "e2e_people", data: { id: "g1", email: "g@q.l", age: 33, profile: { city: "Pune" } }) { ok id durable } }'}, key=key_a)
    m = ((r.get("data") or {}).get("insertRow") or {})
    check("graphql mutation insertRow", s == 200 and m.get("ok") and m.get("id") == "g1", f"durable={m.get('durable')}")
    s, r = req("POST", "/api/v1/graphql", {"query": '{ rows(table: "e2e_people", filter: [{field: "age", op: "gte", value: "40"}]) { total matching hasMore } }'}, key=key_a)
    rp = (r.get("data") or {}).get("rows") or {}
    check("graphql filtered rows query", s == 200 and rp.get("matching") == 1, f"matching={rp.get('matching')}")

    # ── 7. Buckets: private bucket enforcement + signed link ────────────
    s, r = req("POST", "/api/v1/buckets", {"name": "e2e-private", "access": "private"}, key=key_a)
    check("create private bucket", s in (200, 201) and r.get("ok"))
    s, r = req("POST", "/api/v1/buckets", {"name": "e2e-public", "access": "public"}, key=key_a)
    check("create public bucket", s in (200, 201) and r.get("ok"))
    payload = b"E2E bucket test file " * 200  # ~4.4KB
    s, r = multipart("/api/files", key_a, payload, "e2e-bucket.txt", {"bucket": "e2e-private", "public": "true"})
    check("upload to private bucket", s == 200 and r.get("ok"), f"fileDurable={r.get('fileDurable')}")
    furl = (r.get("file") or {}).get("downloadUrl", "")
    fid = (r.get("file") or {}).get("id", "")
    if furl:
        path = furl.replace(BASE, "")
        s2, _ = req("GET", path)
        check("private bucket file NOT public (403)", s2 == 403, f"status={s2}")
        # mint a signed link via the link route
        s3, r3 = req("POST", f"/api/files/{fid}/link", {}, key=key_a)
        if s3 != 200:
            s3, r3 = req("GET", f"/api/files/{fid}/link", key=key_a)
        signed = (r3.get("signedProxyUrl") or "")
        if signed:
            sp = signed.replace(BASE, "")
            s4, _ = req("GET", sp)
            check("signed (presigned) link serves private-bucket file", s4 == 200, f"status={s4}")
        else:
            check("signed link minted", False, f"no signedProxyUrl in response: {str(r3)[:120]}")
    else:
        check("upload returned downloadUrl", False)

    # ── 8. Upload speed (90KB ≤ 3s on the clean mock) ────────────────────
    big = bytes(uuid.uuid4().hex, "ascii") * 5625  # ~90KB
    t0 = time.time()
    s, r = multipart("/api/files", key_a, big, "e2e-90kb.bin", {})
    dt = time.time() - t0
    check("90KB upload completes", s == 200 and r.get("ok"))
    check(f"90KB upload under 3s", dt < 3.0, f"{dt:.2f}s")

    # ── 9. Legacy v5 KV surface rides the V8 engine (v5-delta retired) ────
    #     The v5 REST contract must still WORK end-to-end, but every write
    #     rides the V8 Fusion engine — no v5-delta Telegram documents.
    v5_email = f"e2e5-{stamp}@example.com"
    s, r = req("POST", "/api/v5/accounts", {"name": "E2E V5", "email": v5_email, "password": "password-v5"})
    check("v5 account registered", s == 201 and r.get("ok") and (r.get("data") or {}).get("apiKey"), f"status={s}")
    v5_key = (r.get("data") or {}).get("apiKey", "")

    s, r = req("PUT", "/api/v5/kv/e2ebridge", {"value": {"n": 1}, "collection": "default"}, key=v5_key)
    check("v5 kv PUT works through the bridge", s == 200 and r.get("ok") and (r.get("data") or {}).get("committed"), f"status={s}")
    s, r = req("GET", "/api/v5/kv/e2ebridge?collection=default", key=v5_key)
    check("v5 kv GET returns the value", s == 200 and (r.get("data") or {}).get("value") == {"n": 1}, f"status={s}")
    s, r = req("POST", "/api/v5/kv/batch", {"items": [{"key": f"v5b{i}", "value": i} for i in range(3)], "collection": "v5batch"}, key=v5_key)
    check("v5 kv batch works through the bridge", s == 200 and r.get("ok") and (r.get("data") or {}).get("count") == 3, f"status={s}")
    s, r = req("GET", "/api/v5/kv?collection=v5batch&limit=10", key=v5_key)
    v5_items = (r.get("data") or {}).get("items", [])
    check("v5 kv list sees bridged rows", s == 200 and len(v5_items) == 3, f"items={len(v5_items)}")
    s, r = req("DELETE", "/api/v5/kv/e2ebridge?collection=default", key=v5_key)
    check("v5 kv DELETE works through the bridge", s == 200 and r.get("ok") and (r.get("data") or {}).get("deleted"), f"status={s}")
    s, r = req("GET", "/api/v5/kv/e2ebridge?collection=default", key=v5_key)
    check("v5 deleted key 404s", s == 404, f"status={s}")

    # The mock-census assertion (only when running against the local rig).
    mock_url = os.environ.get("E2E_MOCK_URL", "")
    if mock_url:
        census = json.loads(urllib.request.urlopen(f"{mock_url}/__stats", timeout=15).read()).get("documentsCensus", [])
        deltas = [d for d in census if "v5-delta" in (d.get("fileName") or "").lower() or "ONYXBASE_V5_DELTA" in (d.get("caption") or "")]
        check("ZERO v5-delta documents uploaded (whole e2e run)", len(deltas) == 0, f"docs={len(census)} deltas={len(deltas)}")

    print(f"\n== {PASS} passed, {FAIL} failed ==")
    if FAILURES:
        print("failures:", ", ".join(FAILURES))
        sys.exit(1)


if __name__ == "__main__":
    main()
