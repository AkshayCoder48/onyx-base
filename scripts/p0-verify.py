#!/usr/bin/env python3
"""OnyxBase production verification suite — post-deploy acceptance run.

Usage: python3 scripts/p0-verify.py [base_url]
Default base: https://onyxbase-chi.vercel.app

Verifies the P0 contract against the REAL deployed app:
  1. register + auth
  2. KV SET -> immediate GET (read-after-write) -> LIST -> UPDATE -> DELETE
     -> GET 404 -> LIST absent
  3. single-record GET route (was 405) + missing-key 404
  4. collection create -> list -> delete
  5. file upload -> GET metadata by internal id (was the 404 bug)
     -> LIST -> public /f/ download -> DELETE (was the 404 bug)
     -> LIST after delete (was the stale-visible bug)
  6. signed-token route no longer 500s
  7. timings for the acceptance table
"""
import json
import sys
import time
import urllib.request
import urllib.error
import uuid

BASE = (sys.argv[1] if len(sys.argv) > 1 else "https://onyxbase-chi.vercel.app").rstrip("/")
EMAIL = f"p0.verify+{uuid.uuid4().hex[:8]}@respectedly.com"
PASS = "Verify-2026-P0!x"

results = []


def req(method, path, body=None, headers=None, raw=False, form=None, timeout=120):
    url = BASE + path
    data = None
    hdrs = dict(headers or {})
    if form is not None:
        boundary = "----p0verify"
        chunks = []
        for k, v, fn, ct in form:
            head = f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"'
            if fn:
                head += f'; filename="{fn}"'
            head += '\r\n'
            if ct:
                head += f'Content-Type: {ct}\r\n'
            head += '\r\n'
            chunks.append(head.encode())
            chunks.append(v if isinstance(v, (bytes, bytearray)) else v.encode())
            chunks.append(b'\r\n')
        chunks.append(f'--{boundary}--\r\n'.encode())
        data = b''.join(chunks)
        hdrs["Content-Type"] = f"multipart/form-data; boundary={boundary}"
    elif body is not None:
        data = json.dumps(body).encode()
        hdrs["Content-Type"] = "application/json"
    r = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    t0 = time.time()
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            payload = resp.read()
            elapsed = time.time() - t0
            parsed = json.loads(payload) if payload and not raw else (payload if raw else None)
            return resp.status, parsed, elapsed
    except urllib.error.HTTPError as e:
        payload = e.read()
        elapsed = time.time() - t0
        try:
            parsed = json.loads(payload)
        except Exception:
            parsed = payload.decode(errors="replace") if raw else (payload.decode(errors="replace") if payload else None)
        return e.code, parsed, elapsed


def check(name, cond, detail=""):
    results.append((name, cond, detail))
    mark = "PASS" if cond else "FAIL"
    print(f"[{mark}] {name}" + (f"  — {detail}" if detail else ""))


KEY = None


def bearer():
    return {"Authorization": f"Bearer {KEY}"}


def main():
    global KEY
    print(f"OnyxBase production verification — {BASE}")
    print(f"account: {EMAIL}\n")

    # ── 1. register ─────────────────────────────────────────────────────
    st, body, t = req("POST", "/api/auth/register", {"name": "P0 Verify", "email": EMAIL, "password": PASS, "source": "web"})
    check("register (durable account creation)", st == 200 and body.get("ok"), f"{st} in {t:.2f}s")
    if not (isinstance(body, dict) and body.get("apiKey")):
        print("FATAL: no apiKey — aborting"); return
    KEY = body["apiKey"]
    print(f"  key ok (userId {body.get('userId')})\n")

    # ── 2. KV CRUD with immediate consistency ───────────────────────────
    k = "verify.k1"
    st, b, t = req("POST", "/api/dashboard/records", {"key": k, "value": "abc", "collection": "default"}, bearer())
    check("SET small value (durable)", st == 200 and b.get("record", {}).get("durable") is True, f"{st} in {t:.2f}s")

    st, b, t = req("GET", f"/api/dashboard/records/{k}?collection=default&fresh=1", headers=bearer())
    check("immediate GET after SET (read-after-write)", st == 200 and b.get("record", {}).get("value") == "abc", f"{st} in {t:.2f}s")

    st, b, t = req("GET", "/api/dashboard/records?collection=default", headers=bearer())
    recs = b.get("records", [])
    check("LIST shows the new key", any(r["key"] == k for r in recs), f"{st} in {t:.2f}s")

    st, b, t = req("POST", "/api/dashboard/records", {"key": k, "value": "updated-def", "collection": "default"}, bearer())
    check("UPDATE via SET (durable)", st == 200 and b.get("record", {}).get("value") == "updated-def" and b.get("record", {}).get("durable") is True, f"{st} in {t:.2f}s")

    st, b, t = req("GET", f"/api/dashboard/records/{k}?collection=default&fresh=1", headers=bearer())
    check("immediate GET after UPDATE shows new value", st == 200 and b.get("record", {}).get("value") == "updated-def", f"{st} in {t:.2f}s")

    st, b, t = req("DELETE", f"/api/dashboard/records/{k}?collection=default", headers=bearer())
    check("DELETE key (durable)", st == 200 and b.get("deleted") and b.get("durable") is True, f"{st} in {t:.2f}s")

    st, b, t = req("GET", f"/api/dashboard/records/{k}?collection=default&fresh=1", headers=bearer())
    check("GET after DELETE -> 404 (gone from db)", st == 404, f"{st} in {t:.2f}s")

    st, b, t = req("GET", "/api/dashboard/records?collection=default", headers=bearer())
    check("LIST after DELETE -> key absent", not any(r["key"] == k for r in b.get("records", [])), f"{st} in {t:.2f}s")

    # ── 3. single-record GET route (was 405) + missing key 404 ───────────
    st, b, t = req("GET", "/api/dashboard/records/definitely.not.there?collection=default", headers=bearer())
    check("GET missing key -> clean 404 (not 405/500)", st == 404, f"{st}")

    st, b, t = req("GET", "/f/f_doesnotexist?t=abc", raw=True)
    check("signed-token route with unknown id -> 4xx (never raw 500)", 400 <= st < 500, f"{st}")

    # ── 4. collections ──────────────────────────────────────────────────
    coll = "verify_coll_1"
    st, b, t = req("POST", "/api/dashboard/collections", {"name": coll}, bearer())
    # durable:false = honest "stored, backup pending" (Telegram throttle window) —
    # the UI retries with backoff; mirror that here before declaring failure.
    if st == 200 and b.get("collection", {}).get("name") == coll and b.get("durable") is not True:
        time.sleep(4)
        st2, b2, t2 = req("POST", "/api/dashboard/collections", {"name": coll}, bearer())
        if st2 == 200 and b2.get("collection", {}).get("name") == coll:
            b, t = b2, t + t2  # idempotent no-op re-create confirms the collection
    check("CREATE collection (durable)", st == 200 and b.get("collection", {}).get("name") == coll and b.get("durable") is True, f"{st} in {t:.2f}s")

    st, b, t = req("GET", "/api/dashboard/collections", headers=bearer())
    check("LIST collections shows it", any(c["name"] == coll for c in b.get("collections", [])), f"{st} in {t:.2f}s")

    st, b, t = req("POST", "/api/dashboard/records", {"key": "c.k1", "value": "v1", "collection": coll}, bearer())
    check("SET key in new collection", st == 200 and b.get("record", {}).get("collection") == coll, f"{st} in {t:.2f}s")

    st, b, t = req("DELETE", f"/api/dashboard/collections/{coll}", headers=bearer())
    check("DELETE collection (durable)", st == 200 and b.get("deleted") and b.get("durable") is True, f"{st} in {t:.2f}s")

    st, b, t = req("GET", "/api/dashboard/collections", headers=bearer())
    check("LIST collections after delete -> absent", not any(c["name"] == coll for c in b.get("collections", [])), f"{st}")

    # ── 5. FILES (the headline bugs) ────────────────────────────────────
    content = f"p0 verify file {uuid.uuid4().hex}\n".encode()
    st, b, t = req("POST", "/api/files", form=[("file", content, "p0-verify.txt", "text/plain")], headers=bearer())
    check("FILE upload (durable)", st == 200 and b.get("ok") and b.get("durable") is True, f"{st} in {t:.2f}s")
    fid_internal = b.get("file", {}).get("id")
    fid_public = b.get("file", {}).get("fileId")
    print(f"  internal id={fid_internal} public id={fid_public}\n")

    st, b, t = req("GET", f"/api/files/{fid_internal}", headers=bearer())
    check("FILE GET by internal id (was 404 bug)", st == 200 and b.get("file", {}).get("id") == fid_internal, f"{st} in {t:.2f}s")

    st, b, t = req("GET", "/api/files", headers=bearer())
    check("FILE LIST shows the upload", any(f["id"] == fid_internal for f in b.get("files", [])), f"{st} in {t:.2f}s")

    st, payload, t = req("GET", f"/f/{fid_public}", raw=True, headers=bearer(), timeout=120)
    check("FILE download via /f/<id> (bytes intact)", st == 200 and payload == content, f"{st} in {t:.2f}s, {len(payload)} bytes")

    st, b, t = req("DELETE", f"/api/files/{fid_internal}", headers=bearer())
    check("FILE DELETE (was 404 bug, durable now)", st == 200 and b.get("deleted") and b.get("durable") is True, f"{st} in {t:.2f}s")

    st, b, t = req("GET", "/api/files", headers=bearer())
    check("FILE LIST after delete -> file absent (was stale-visible bug)", not any(f["id"] == fid_internal for f in b.get("files", [])), f"{st} in {t:.2f}s")

    st, b, t = req("GET", f"/api/files/{fid_internal}", headers=bearer())
    check("FILE GET after delete -> 404", st == 404, f"{st}")

    st, payload, t = req("GET", f"/f/{fid_public}", raw=True, timeout=60)
    check("public /f/ after delete -> 404/403/502 (not 200)", st != 200, f"{st}")

    # ── 6. v1 external surface spot-check ───────────────────────────────
    st, b, t = req("POST", "/v1/set", {"key": "v1.k", "value": "v1val", "collection": "default"}, bearer())
    check("v1 external SET works", st == 200 and b.get("ok"), f"{st} in {t:.2f}s")
    st, b, t = req("GET", "/v1/get/v1.k?collection=default", headers=bearer())
    check("v1 external GET read-after-write", st == 200 and b.get("value") == "v1val", f"{st} in {t:.2f}s")
    st, b, t = req("DELETE", "/v1/delete/v1.k?collection=default", headers=bearer())
    check("v1 external DELETE works", st == 200 and b.get("ok"), f"{st} in {t:.2f}s")

    # ── summary ──────────────────────────────────────────────────────────
    fails = [n for n, ok, _ in results if not ok]
    print("\n" + "=" * 64)
    print(f"TOTAL {len(results)}  PASS {len(results) - len(fails)}  FAIL {len(fails)}")
    if fails:
        print("FAILED:")
        for f in fails:
            print(f"  - {f}")
    print("=" * 64)
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
