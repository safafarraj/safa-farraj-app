"""Tiny Supabase REST client (PostgREST) using the server secret key."""
from __future__ import annotations

import os
import re
from typing import Any, Optional

import requests

SUPABASE_URL = os.environ.get("SUPABASE_URL", "https://pwrtyfpvzhafkwtjxcji.supabase.co")


class DB:
    def __init__(self, url: str = SUPABASE_URL, key: Optional[str] = None):
        key = key or os.environ["SUPABASE_SECRET_KEY"]
        self.base = url.rstrip("/") + "/rest/v1"
        self.s = requests.Session()
        self.s.headers.update({"apikey": key, "Content-Type": "application/json"})
        if key.startswith("eyJ"):  # legacy JWT service_role key
            self.s.headers["Authorization"] = f"Bearer {key}"

    def _check(self, r: requests.Response):
        if r.status_code >= 300:
            raise RuntimeError(f"DB {r.request.method} {r.url.split('?')[0]} -> {r.status_code}: {r.text[:300]}")
        return r

    def upload(self, bucket: str, path: str, data: bytes, content_type: str = "application/octet-stream") -> None:
        """Upload (or replace) a file in Supabase Storage."""
        url = self.base.replace("/rest/v1", "/storage/v1") + f"/object/{bucket}/{path}"
        self._check(self.s.post(url, data=data, headers={"Content-Type": content_type, "x-upsert": "true"}))

    def rpc(self, fn: str, args: dict | None = None):
        return self._check(self.s.post(f"{self.base}/rpc/{fn}", json=args or {}))

    def select(self, table: str, query: str = "select=*") -> list[dict]:
        """All matching rows: the API returns at most 1000 per request, so bigger results are read page by page."""
        if re.search(r"(^|&)limit=", query):
            return self._check(self.s.get(f"{self.base}/{table}?{query}")).json()
        out, page = [], 1000
        while True:
            r = self._check(self.s.get(f"{self.base}/{table}?{query}", headers={"Range-Unit": "items", "Range": f"{len(out)}-{len(out) + page - 1}"}))
            rows = r.json()
            out += rows
            if len(rows) < page:
                return out

    def upsert(self, table: str, rows: list[dict] | dict, on_conflict: str, returning: bool = True) -> list[dict]:
        if isinstance(rows, dict):
            rows = [rows]
        if not rows:
            return []
        prefer = "resolution=merge-duplicates," + ("return=representation" if returning else "return=minimal")
        r = self._check(self.s.post(f"{self.base}/{table}?on_conflict={on_conflict}", json=rows,
                                    headers={"Prefer": prefer}))
        return r.json() if returning else []

    def insert_ignore(self, table: str, rows: list[dict] | dict, on_conflict: str) -> list[dict]:
        """Insert; silently skip rows that already exist (used for de-duplicated notifications)."""
        if isinstance(rows, dict):
            rows = [rows]
        if not rows:
            return []
        r = self._check(self.s.post(f"{self.base}/{table}?on_conflict={on_conflict}", json=rows,
                                    headers={"Prefer": "resolution=ignore-duplicates,return=representation"}))
        return r.json()

    def update(self, table: str, match: str, values: dict) -> None:
        self._check(self.s.patch(f"{self.base}/{table}?{match}", json=values,
                                 headers={"Prefer": "return=minimal"}))

    def delete(self, table: str, match: str) -> None:
        self._check(self.s.delete(f"{self.base}/{table}?{match}"))

    # app_state helpers
    def get_state(self, key: str, default: Any = None) -> Any:
        rows = self.select("app_state", f"key=eq.{key}&select=value")
        return rows[0]["value"] if rows else default

    def set_state(self, key: str, value: Any) -> None:
        self.upsert("app_state", {"key": key, "value": value}, "key", returning=False)


def active_players(db: "DB") -> list[dict]:
    """Active players of agents who may use the app now (not stopped, access period not over)."""
    from datetime import datetime
    from zoneinfo import ZoneInfo
    today = datetime.now(ZoneInfo("Asia/Jerusalem")).date().isoformat()
    ok = {a["user_id"] for a in db.select("app_users", "select=user_id,disabled,access_until")
          if not a.get("disabled") and (not a.get("access_until") or a["access_until"] >= today)}
    return [p for p in db.select("players", "active=eq.true&select=*") if p.get("agent_id") in ok]


def game_after_added(p: dict, game_date, kickoff: str | None = None) -> bool:
    """Alerts about a player start from the moment the agent added him: a game that was over before that
    (kick-off + 3 hours, Israel time) brings no lineup / event / report / streak alert. Missing data → alert as usual."""
    from datetime import date as _d, datetime, timedelta
    from zoneinfo import ZoneInfo
    added = p.get("created_at")
    if not added or not game_date:
        return True
    try:
        added_at = datetime.fromisoformat(str(added).replace("Z", "+00:00").replace(" ", "T"))
        gd = game_date if isinstance(game_date, _d) else _d.fromisoformat(str(game_date)[:10])
        hh, mm = (int(x) for x in (kickoff or "23:59").split(":")[:2]) if kickoff and kickoff != "00:00" else (23, 59)
        start = datetime(gd.year, gd.month, gd.day, hh, mm, tzinfo=ZoneInfo("Asia/Jerusalem"))
        return start + timedelta(hours=3) >= added_at
    except (ValueError, TypeError):
        return True
