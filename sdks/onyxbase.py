"""
OnyxBase Python SDK — a thin wrapper over the unified REST API.
Python 3.9+, stdlib only (urllib). No third-party dependencies.

Usage:
    from onyxbase import OnyxBase
    onyx = OnyxBase(api_key=os.environ["ONYX_KEY"], base_url="https://your-deployment/api")
    onyx.spaces.create(name="my-app")
    onyx.keys.set("user_42", {"name": "Alex"}, collection="my-app__users")
    user = onyx.keys.get("user_42", collection="my-app__users")
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request


class OnyxBaseError(Exception):
    def __init__(self, message: str, code: str = "", status: int = 0, request_id: str = ""):
        super().__init__(message)
        self.code = code
        self.status = status
        self.request_id = request_id


class OnyxBase:
    """Thin REST wrapper. api_key may be an API key (kv_live_…) OR a share
    token (stok_…) — both work on every endpoint."""

    def __init__(self, api_key: str | None = None, share_token: str | None = None,
                 base_url: str | None = None):
        credential = api_key or share_token
        if not credential:
            raise ValueError("OnyxBase: api_key (or share_token) is required")
        self.credential = credential
        self.using_share_token = share_token is not None and api_key is None
        self.base_url = (base_url or f"http://localhost:3000/api").rstrip("/")

    # ── core ────────────────────────────────────────────────────────────────
    def _req(self, method: str, path: str, body=None, params: dict | None = None):
        url = self.base_url + path
        if params:
            qs = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
            if qs:
                url += ("&" if "?" in url else "?") + qs
        data = None
        headers = {}
        if self.using_share_token:
            headers["X-Share-Token"] = self.credential
        else:
            headers["Authorization"] = f"Bearer {self.credential}"
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=120) as res:
                raw = res.read()
                if res.status == 204 or not raw:
                    return None
                return json.loads(raw)
        except urllib.error.HTTPError as e:
            raw = e.read().decode(errors="replace")
            try:
                payload = json.loads(raw)
                err = payload.get("error", {})
                raise OnyxBaseError(err.get("message", raw), err.get("code", ""), e.code,
                                    payload.get("meta", {}).get("requestId", "")) from None
            except json.JSONDecodeError:
                raise OnyxBaseError(f"OnyxBase request failed ({e.code})", status=e.code) from None

    # ── discovery / health ──────────────────────────────────────────────────
    def info(self):
        return self._req("GET", "/info")

    # ── spaces ──────────────────────────────────────────────────────────────
    def spaces_list(self):
        return self._req("GET", "/spaces")

    def spaces_create(self, name: str, description: str | None = None):
        return self._req("POST", "/spaces", {"name": name, "description": description})

    def spaces_get(self, space_id: str):
        return self._req("GET", f"/spaces/{urllib.parse.quote(space_id, safe='')}")

    def spaces_update(self, space_id: str, description: str | None = None):
        return self._req("PATCH", f"/spaces/{urllib.parse.quote(space_id, safe='')}", {"description": description})

    def spaces_delete(self, space_id: str, purge: bool = False):
        return self._req("DELETE", f"/spaces/{urllib.parse.quote(space_id, safe='')}", params={"purge": 1 if purge else None})

    # ── collections ─────────────────────────────────────────────────────────
    def collections_list(self):
        return self._req("GET", "/collections")

    def collections_create(self, name: str):
        return self._req("POST", "/collections", {"name": name})

    def collections_get(self, name: str, limit: int | None = None, offset: int | None = None, prefix: str | None = None):
        return self._req("GET", f"/collections/{urllib.parse.quote(name, safe='')}",
                          params={"limit": limit, "offset": offset, "prefix": prefix})

    def collections_rename(self, name: str, new_name: str):
        return self._req("PATCH", f"/collections/{urllib.parse.quote(name, safe='')}", {"name": new_name})

    def collections_delete(self, name: str):
        return self._req("DELETE", f"/collections/{urllib.parse.quote(name, safe='')}")

    # ── keys ────────────────────────────────────────────────────────────────
    def keys_set(self, key: str, value, collection: str | None = None, mode: str | None = None,
                 ttl_minutes: int | None = None, tags: list[str] | None = None):
        return self._req("POST", "/keys", {"key": key, "value": value, "collection": collection,
                                           "mode": mode, "ttlMinutes": ttl_minutes, "tags": tags})

    def keys_get(self, key: str, collection: str | None = None):
        return self._req("GET", f"/keys/{urllib.parse.quote(key, safe='')}", params={"collection": collection})

    def keys_exists(self, key: str, collection: str | None = None) -> bool:
        """HEAD → 204 exists / 404 missing (never raises)."""
        try:
            self._req("HEAD", f"/keys/{urllib.parse.quote(key, safe='')}", params={"collection": collection})
            return True
        except OnyxBaseError as e:
            if e.status == 404:
                return False
            raise

    def keys_put(self, key: str, value, collection: str | None = None,
                 ttl_minutes: int | None = None, tags: list[str] | None = None):
        return self._req("PUT", f"/keys/{urllib.parse.quote(key, safe='')}?collection={urllib.parse.quote(collection or 'default', safe='')}",
                         {"value": value, "ttlMinutes": ttl_minutes, "tags": tags})

    def keys_patch(self, key: str, merge: dict | None = None, set_path: str | None = None, value=None,
                   collection: str | None = None):
        return self._req("PATCH", f"/keys/{urllib.parse.quote(key, safe='')}?collection={urllib.parse.quote(collection or 'default', safe='')}",
                         {"merge": merge, "setPath": set_path, "value": value})

    def keys_delete(self, key: str, collection: str | None = None):
        return self._req("DELETE", f"/keys/{urllib.parse.quote(key, safe='')}", params={"collection": collection})

    def keys_list(self, collection: str | None = None, prefix: str | None = None,
                  limit: int | None = None, offset: int | None = None):
        return self._req("GET", "/keys", params={"collection": collection, "prefix": prefix,
                                                 "limit": limit, "offset": offset})

    def keys_mget(self, keys: list[str], collection: str | None = None):
        return self._req("POST", "/keys/mget", {"keys": keys, "collection": collection})

    def keys_mset(self, entries: list[dict]):
        return self._req("POST", "/keys/bulk", {"entries": entries})

    # ── atomic / batch / query / search ─────────────────────────────────────
    def atomic_incr(self, key: str, by: int = 1, collection: str | None = None):
        return self._req("POST", "/atomic", {"op": "incr", "key": key, "by": by, "collection": collection})

    def atomic_decr(self, key: str, by: int = 1, collection: str | None = None):
        return self._req("POST", "/atomic", {"op": "decr", "key": key, "by": by, "collection": collection})

    def atomic_cas(self, key: str, expected, value, collection: str | None = None, ttl_minutes: int | None = None):
        return self._req("POST", "/atomic", {"op": "cas", "key": key, "expected": expected,
                                             "value": value, "collection": collection, "ttlMinutes": ttl_minutes})

    def batch(self, operations: list[dict], atomic: bool = False):
        return self._req("POST", "/batch", {"operations": operations, "atomic": atomic})

    def query(self, collection: str | None = None, where: dict | None = None, order_by: str | None = None,
              limit: int | None = None, offset: int | None = None, fields: list[str] | None = None,
              prefix: str | None = None):
        return self._req("POST", "/query", {"collection": collection, "where": where, "orderBy": order_by,
                                           "limit": limit, "offset": offset, "fields": fields, "prefix": prefix})

    def search(self, q: str, tag: str | None = None, collection: str | None = None, limit: int | None = None):
        return self._req("POST", "/search", {"q": q, "tag": tag, "collection": collection, "limit": limit})

    # ── files ───────────────────────────────────────────────────────────────
    def files_list(self, bucket: str | None = None):
        return self._req("GET", "/files", params={"bucket": bucket})

    def files_upload(self, path: str, label: str | None = None, bucket: str | None = None, public: bool | None = None):
        """Multipart upload from a local file path (stdlib boundary builder)."""
        import uuid
        boundary = "----OnyxBase" + uuid.uuid4().hex
        with open(path, "rb") as f:
            file_bytes = f.read()
        filename = os.path.basename(path)
        parts = []
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode() + file_bytes + b"\r\n")
        if label:
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="label"\r\n\r\n{label}\r\n'.encode())
        if bucket:
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="bucket"\r\n\r\n{bucket}\r\n'.encode())
        if public is not None:
            parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="public"\r\n\r\n{str(public).lower()}\r\n'.encode())
        parts.append(f"--{boundary}--\r\n".encode())
        body = b"".join(parts)
        headers = {"Content-Type": f"multipart/form-data; boundary={boundary}"}
        if self.using_share_token:
            headers["X-Share-Token"] = self.credential
        else:
            headers["Authorization"] = f"Bearer {self.credential}"
        req = urllib.request.Request(self.base_url + "/files", data=body, method="POST", headers=headers)
        with urllib.request.urlopen(req, timeout=600) as res:
            return json.loads(res.read())

    def files_get(self, file_id: str):
        return self._req("GET", f"/files/{urllib.parse.quote(file_id, safe='')}")

    def files_download(self, file_id: str, out_path: str) -> int:
        """Stream the file bytes to out_path; returns the byte count."""
        url = self.base_url + f"/files/{urllib.parse.quote(file_id, safe='')}?download=1&as=attachment"
        headers = {"X-Share-Token": self.credential} if self.using_share_token else {"Authorization": f"Bearer {self.credential}"}
        req = urllib.request.Request(url, headers=headers)
        total = 0
        with urllib.request.urlopen(req, timeout=600) as res, open(out_path, "wb") as out:
            while True:
                chunk = res.read(64 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                total += len(chunk)
        return total

    def files_delete(self, file_id: str):
        return self._req("DELETE", f"/files/{urllib.parse.quote(file_id, safe='')}")

    # ── tokens / api keys ───────────────────────────────────────────────────
    def tokens_list(self):
        return self._req("GET", "/tokens")

    def tokens_create(self, scope: str = "key", collection: str | None = None, key: str | None = None,
                     read: bool = True, write: bool = False, label: str | None = None,
                     ttl_minutes: int | None = None, rate_limit_per_min: int | None = None):
        return self._req("POST", "/tokens", {"scope": scope, "collection": collection, "key": key,
                                             "permissions": {"read": read, "write": write},
                                             "label": label, "ttlMinutes": ttl_minutes,
                                             "rateLimitPerMin": rate_limit_per_min})

    def tokens_rotate(self, token_id: str):
        return self._req("PATCH", f"/tokens/{urllib.parse.quote(token_id, safe='')}", {"rotate": True})

    def tokens_revoke(self, token_id: str):
        return self._req("DELETE", f"/tokens/{urllib.parse.quote(token_id, safe='')}")

    def apikeys_list(self):
        return self._req("GET", "/apikeys")

    def apikeys_create(self, name: str, scopes: list[str] | None = None,
                       collection_allow_list: list[str] | None = None,
                       rate_limit_per_min: int | None = None, expires_at: str | None = None):
        return self._req("POST", "/apikeys", {"name": name, "scopes": scopes,
                                              "collectionAllowList": collection_allow_list,
                                              "rateLimitPerMin": rate_limit_per_min, "expiresAt": expires_at})

    def apikeys_revoke(self, key_id: str):
        return self._req("DELETE", f"/apikeys/{urllib.parse.quote(key_id, safe='')}")

    # ── cache / counters / appconfig ────────────────────────────────────────
    def cache_set(self, name: str, key: str, value, ttl_seconds: int | None = None):
        return self._req("PUT", "/cache", {"name": name, "key": key, "value": value, "ttlSeconds": ttl_seconds})

    def cache_get(self, name: str, key: str):
        return self._req("GET", f"/cache/{urllib.parse.quote(name, safe='')}/{urllib.parse.quote(key, safe='')}")

    def cache_evict(self, name: str, key: str):
        return self._req("DELETE", f"/cache/{urllib.parse.quote(name, safe='')}/{urllib.parse.quote(key, safe='')}")

    def cache_increment(self, name: str, key: str, by: int = 1):
        return self._req("POST", "/cache/increment", {"name": name, "key": key, "by": by})

    def counters_hit(self, name: str, event: str | None = None, by: int = 1):
        return self._req("POST", "/counters", {"name": name, "event": event, "by": by})

    def counters_list(self):
        return self._req("GET", "/counters")

    def counters_get(self, name: str):
        return self._req("GET", f"/counters/{urllib.parse.quote(name, safe='')}")

    def appconfig_list(self):
        return self._req("GET", "/appconfig")

    def appconfig_set(self, key: str, value, description: str | None = None):
        return self._req("POST", "/appconfig", {"key": key, "value": value, "description": description})

    def appconfig_get(self, key: str):
        return self._req("GET", f"/appconfig/{urllib.parse.quote(key, safe='')}")

    def appconfig_delete(self, key: str):
        return self._req("DELETE", f"/appconfig/{urllib.parse.quote(key, safe='')}")

    # ── stats / webhooks ────────────────────────────────────────────────────
    def stats(self):
        return self._req("GET", "/stats")

    def webhooks_list(self, deliveries: int | None = None):
        return self._req("GET", "/webhooks", params={"deliveries": deliveries})

    def webhooks_create(self, url: str, events: list[str] | None = None, secret: str | None = None, active: bool = True):
        return self._req("POST", "/webhooks", {"url": url, "events": events, "secret": secret, "active": active})

    def webhooks_test(self, webhook_id: str):
        return self._req("POST", f"/webhooks/{urllib.parse.quote(webhook_id, safe='')}")

    def webhooks_delete(self, webhook_id: str):
        return self._req("DELETE", f"/webhooks/{urllib.parse.quote(webhook_id, safe='')}")

    # ── AI ──────────────────────────────────────────────────────────────────
    def ai_models(self):
        return self._req("GET", "/ai/v1/models")

    def ai_chat(self, messages: list[dict], model: str = "onyx-astra", **kwargs):
        return self._req("POST", "/ai/v1/chat/completions", {"model": model, "messages": messages, **kwargs})

    def ai_image(self, prompt: str, model: str = "gpt-image-2", n: int = 1, size: str = "1024x1024"):
        return self._req("POST", "/ai/v1/images/generations", {"model": model, "prompt": prompt, "n": n, "size": size})

    # ── Vault (encrypted secrets, PRD §2) ────────────────────────────────────
    def vault_list(self, group: str | None = None):
        return self._req("GET", "/vault", params={"group": group} if group else None)

    def vault_seal(self, name: str, value: str, group: str | None = None):
        return self._req("POST", "/vault", {"name": name, "value": value, "group": group})

    def vault_reveal(self, name: str):
        return self._req("GET", "/vault", params={"reveal": name})

    def vault_rotate(self, name: str, value: str, new_name: str | None = None, new_group: str | None = None):
        return self._req("PUT", "/vault", {"name": name, "value": value, "newName": new_name, "newGroup": new_group})

    def vault_delete(self, name: str):
        return self._req("DELETE", "/vault", params={"name": name})

    # ── Realtime (SSE, PRD §2) ───────────────────────────────────────────────
    def realtime_stream(self, collection: str | None = None, key: str | None = None,
                        watch: list[str] | None = None, timeout: float = 30.0):
        """Yield SSE events (hello, change) from /api/realtime. Generator."""
        q = {}
        if collection: q["collection"] = collection
        if key: q["key"] = key
        if watch: q["watch"] = ",".join(watch)
        url = self.base_url + "/realtime"
        if q:
            url += "?" + urllib.parse.urlencode(q)
        headers = {}
        if self.using_share_token:
            headers["X-Share-Token"] = self.credential
        else:
            headers["Authorization"] = f"Bearer {self.credential}"
        req = urllib.request.Request(url, headers=headers)
        import json as _json, time as _time
        with urllib.request.urlopen(req, timeout=timeout) as res:
            buf = ""
            start = _time.time()
            while _time.time() - start < timeout:
                chunk = res.read(1)
                if not chunk:
                    break
                buf += chunk.decode("utf-8", errors="replace")
                while "\n\n" in buf:
                    frame, buf = buf.split("\n\n", 1)
                    event, data = "message", ""
                    for line in frame.split("\n"):
                        if line.startswith("event: "): event = line[7:]
                        if line.startswith("data: "): data = line[6:]
                    if data:
                        try: data = _json.loads(data)
                        except Exception: pass
                        yield {"event": event, "data": data}

    # ── CDN (file delivery, PRD §2) ─────────────────────────────────────────
    def cdn_list(self):
        return self._req("GET", "/cdn")

    def cdn_get(self, file_id: str):
        return self._req("GET", f"/cdn/{urllib.parse.quote(file_id, safe='')}")

    def cdn_signed_url(self, file_id: str, ttl_minutes: int | None = None):
        params = {"ttlMinutes": ttl_minutes} if ttl_minutes else None
        return self._req("GET", f"/cdn/{urllib.parse.quote(file_id, safe='')}/signed", params=params)

    def cdn_stats(self, file_id: str):
        return self._req("GET", f"/cdn/{urllib.parse.quote(file_id, safe='')}/stats")

    # ── Chronicle (activity history, PRD §2) ────────────────────────────────
    def chronicle_list(self, limit: int | None = None, offset: int | None = None,
                       action: str | None = None, since: str | None = None):
        params = {k: v for k, v in {"limit": limit, "offset": offset, "action": action, "since": since}.items() if v is not None}
        return self._req("GET", "/chronicle", params=params or None)

    def chronicle_stats(self):
        return self._req("GET", "/chronicle", params={"stats": "1"})

    def chronicle_key_trail(self, key: str):
        return self._req("GET", f"/chronicle/keys/{urllib.parse.quote(key, safe='')}")

    # ── Relations (document links, PRD §4) ───────────────────────────────────
    def relations_list(self):
        return self._req("GET", "/relations")

    def relations_set(self, collection: str, doc_id: str, targets: list[dict]):
        return self._req("PUT", f"/relations/{urllib.parse.quote(collection, safe='')}/{urllib.parse.quote(doc_id, safe='')}", {"targets": targets})

    def relations_link(self, collection: str, doc_id: str, target: dict):
        return self._req("POST", f"/relations/{urllib.parse.quote(collection, safe='')}/{urllib.parse.quote(doc_id, safe='')}", {"target": target})

    def relations_get(self, collection: str, doc_id: str):
        return self._req("GET", f"/relations/{urllib.parse.quote(collection, safe='')}/{urllib.parse.quote(doc_id, safe='')}")

    def relations_resolve(self, collection: str, doc_id: str):
        return self._req("GET", f"/relations/{urllib.parse.quote(collection, safe='')}/{urllib.parse.quote(doc_id, safe='')}/resolve")

    def relations_unlink(self, collection: str, doc_id: str, target: dict | None = None):
        params = {"target": f"{target['collection']}/{target['id']}"} if target else None
        return self._req("DELETE", f"/relations/{urllib.parse.quote(collection, safe='')}/{urllib.parse.quote(doc_id, safe='')}", params=params)

    def relations_referenced_by(self, collection: str, doc_id: str):
        return self._req("POST", "/relations/query", {"collection": collection, "id": doc_id})

    # ── Indexes (PRD §4) ─────────────────────────────────────────────────────
    def indexes_list(self):
        return self._req("GET", "/indexes")

    def indexes_create(self, collection: str, field: str, unique: bool = False):
        return self._req("POST", "/indexes", {"collection": collection, "field": field, "unique": unique})

    def indexes_delete(self, collection: str, field: str):
        return self._req("DELETE", "/indexes", params={"collection": collection, "field": field})

    def indexes_lookup(self, collection: str, field: str, value):
        return self._req("GET", f"/indexes/{urllib.parse.quote(collection, safe='')}/{urllib.parse.quote(field, safe='')}/lookup", params={"value": value})

    # ── Snapshots & backup (PRD §1 + §2) ─────────────────────────────────────
    def snapshots_list(self):
        return self._req("GET", "/snapshots")

    def snapshots_create(self, label: str | None = None, collections: list[str] | None = None):
        return self._req("POST", "/snapshots", {"label": label, "collections": collections})

    def snapshots_get(self, snapshot_id: str):
        return self._req("GET", f"/snapshots/{urllib.parse.quote(snapshot_id, safe='')}")

    def snapshots_download(self, snapshot_id: str):
        return self._req("GET", f"/snapshots/{urllib.parse.quote(snapshot_id, safe='')}/download")

    def snapshots_restore(self, snapshot_id: str):
        return self._req("POST", f"/snapshots/{urllib.parse.quote(snapshot_id, safe='')}/restore", {})

    def snapshots_delete(self, snapshot_id: str):
        return self._req("DELETE", f"/snapshots/{urllib.parse.quote(snapshot_id, safe='')}")

    def backup_export(self, collection: str | None = None):
        return self._req("GET", "/backup/export", params={"collection": collection} if collection else None)

    def backup_import(self, data: dict):
        return self._req("POST", "/backup/import", {"data": data})

    # ── Namespaces (PRD §1) ──────────────────────────────────────────────────
    def namespaces_list(self):
        return self._req("GET", "/namespaces")

    def namespaces_create(self, name: str, description: str | None = None):
        return self._req("POST", "/namespaces", {"name": name, "description": description})

    def namespaces_get(self, name: str):
        return self._req("GET", f"/namespaces/{urllib.parse.quote(name, safe='')}")

    def namespaces_transfer(self, name: str, collection: str):
        return self._req("POST", f"/namespaces/{urllib.parse.quote(name, safe='')}/transfer", {"collection": collection})

    def namespaces_delete(self, name: str, purge: bool = False):
        return self._req("DELETE", f"/namespaces/{urllib.parse.quote(name, safe='')}", params={"purge": "1"} if purge else None)

    # ── Transactions (PRD §1) ────────────────────────────────────────────────
    def transactions_capability(self):
        return self._req("GET", "/transactions")

    def transactions_run(self, operations: list[dict], mode: str = "atomic"):
        return self._req("POST", "/transactions", {"operations": operations, "mode": mode})

    # ── CORS manager (PRD §3) ────────────────────────────────────────────────
    def cors_list(self):
        return self._req("GET", "/cors")

    def cors_set(self, origins: list[str]):
        return self._req("PUT", "/cors", {"origins": origins})

    def cors_allow(self, origin: str):
        return self._req("POST", "/cors", {"origin": origin})

    def cors_disallow(self, origin: str):
        return self._req("DELETE", "/cors", params={"origin": origin})

    # ── Buckets (PRD §1 file-storage spaces) ────────────────────────────────
    def buckets_list(self):
        return self._req("GET", "/buckets")

    def buckets_create(self, name: str, access: str = "public"):
        return self._req("POST", "/buckets", {"name": name, "access": access})

    def buckets_get(self, name: str):
        return self._req("GET", f"/buckets/{urllib.parse.quote(name, safe='')}")

    def buckets_update_access(self, name: str, access: str):
        return self._req("PATCH", f"/buckets/{urllib.parse.quote(name, safe='')}", {"access": access})

    def buckets_delete(self, name: str):
        return self._req("DELETE", f"/buckets/{urllib.parse.quote(name, safe='')}")

    # ── Error Explorer (PRD §3) ──────────────────────────────────────────────
    def errors_list(self, limit: int | None = None, offset: int | None = None,
                    code: str | None = None, status: int | None = None,
                    since: str | None = None, path: str | None = None):
        params = {k: v for k, v in {"limit": limit, "offset": offset, "code": code,
                                    "status": status, "since": since, "path": path}.items() if v is not None}
        return self._req("GET", "/errors", params=params or None)

    def errors_stats(self):
        return self._req("GET", "/errors", params={"stats": "1"})

    def errors_by_request_id(self, request_id: str):
        return self._req("GET", f"/errors/{urllib.parse.quote(request_id, safe='')}")

    def errors_clear(self, before: str | None = None):
        return self._req("DELETE", "/errors", params={"before": before} if before else None)

    # ── Usage Analytics (PRD §3) ────────────────────────────────────────────
    def analytics_overview(self, days: int = 7):
        return self._req("GET", "/analytics", params={"days": days})

    def analytics_summary(self, days: int = 7):
        return self._req("GET", "/analytics", params={"days": days, "summary": "1"})

    # ── Access Rules (PRD §4) ──────────────────────────────────────────────
    def access_list(self):
        return self._req("GET", "/access")

    def access_get(self, collection: str):
        return self._req("GET", f"/access/{urllib.parse.quote(collection, safe='')}")

    def access_set(self, collection: str, access: str):
        return self._req("PUT", f"/access/{urllib.parse.quote(collection, safe='')}", {"access": access})

    def access_reset(self, collection: str):
        return self._req("DELETE", f"/access/{urllib.parse.quote(collection, safe='')}")
