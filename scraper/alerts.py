"""Time-based alerts (run on every cycle, cheap: database only) and push delivery."""
from __future__ import annotations

import json
import re
from datetime import date, datetime, timedelta
from typing import Optional

from .db import DB, active_players, game_after_added

AGENT_OFFSETS = [120, 60, 30, 7, 1]      # 4 months, 2 months, 1 month, week, day
CLUB_OFFSETS = [182, 91, 30, 7, 1]       # half year, 3 months, 1 month, week, day
WEEKDAY_WED, WEEKDAY_FRI, WEEKDAY_SAT, WEEKDAY_SUN = 2, 4, 5, 6


CANCEL_RE = re.compile(r"נדח|בוטל|מבוטל|לא התקיים|הופסק|⚠️")


def not_played(g: dict) -> bool:
    """A game the site marks as cancelled / postponed (or that we found was most likely not played)."""
    return bool(CANCEL_RE.search(g.get("site_note") or ""))


def player_minutes(db: DB, player: dict, length: int) -> dict:
    """Minutes played vs possible this season, over the team's finished games (excluded games removed)."""
    since = player.get("loan_start") if player.get("transfer_status") == "loan" else None  # on loan: from the loan start
    games = db.select("games", f"team_ids=cs.{{{player['ifa_team_id']}}}&status=eq.final&season_id=eq.{player['current_season_id']}"
                               + (f"&game_date=gte.{since}" if since else "") + "&select=id")
    gp = {r["game_id"]: r for r in db.select("game_players", f"player_id=eq.{player['id']}&select=game_id,minutes,excluded_from_contract")}
    counted = [g["id"] for g in games if not (gp.get(g["id"]) or {}).get("excluded_from_contract")]
    played = sum((gp.get(i) or {}).get("minutes", 0) for i in counted)
    possible = len(counted) * length
    return {"played": played, "possible": possible, "pct": (100.0 * played / possible) if possible else None}


AGE_ORDER = ["בוגרים", "נוער", "נערים א'", "נערים ב'", "נערים ג'", "ילדים א'", "ילדים ב'", "ילדים ג'", "טרום"]


def age_of(text: str | None) -> str | None:
    t = (text or "").replace("׳", "'").replace("’", "'")
    return next((a for a in AGE_ORDER if a in t), "נוער" if "נוער" in t else None)


def played_up(p: dict, g: dict) -> bool:
    """The game is of an older age group than the player's."""
    a, mine = age_of(g.get("competition_name")), p.get("age_group") or age_of(p.get("league_name"))
    return bool(a and mine and a in AGE_ORDER and mine in AGE_ORDER and AGE_ORDER.index(a) < AGE_ORDER.index(mine))


class Alerts:
    def __init__(self, db: DB, now: datetime, notify):
        self.db, self.now, self.today, self.notify = db, now, now.date(), notify
        self.players = active_players(db)
        self.leagues = {l["ifa_league_id"]: l for l in db.select("leagues", "select=ifa_league_id,game_length_min")}

    def run(self) -> None:
        # pregame (30 min before) is scheduled in the database: schedule_game_alerts() + push-send
        # contract expiry alerts are scheduled in the database too: schedule_contract_alerts() at 09:00
        # Wednesday schedule, Friday/Saturday "reports ready" and birthdays are made in the database
        # (fixed_time_alerts), one per agent
        for fn in (self.minutes_color, self.two_missed, self.weekly_summary):
            try:
                fn()
            except Exception as e:  # one failing alert type must not block the others
                print(f"alert {fn.__name__} failed: {type(e).__name__}: {str(e)[:200]}")

    def at_least(self, hour: int, minute: int = 0) -> bool:
        return (self.now.hour, self.now.minute) >= (hour, minute)

    # (1) Wednesday 20:00 — two separate alerts
    def weekly_schedule(self) -> None:
        if self.today.weekday() != WEEKDAY_WED or not self.at_least(20):
            return
        kinds = {p["kind"] for p in self.players}
        for aud, label in (("mine", "שחקנים שלי"), ("tracked", "שחקנים במעקב")):
            if aud in kinds:
                self.notify("weekly_schedule", label, "לוח המשחקים לסופ״ש הקרוב מוכן",
                            f"weekly:{self.today}:{aud}", {"kind": aud}, f"/schedule?aud={aud}")

    # (5) Friday + Saturday 20:00 — today's reports are ready
    def reports_ready(self) -> None:
        if self.today.weekday() not in (WEEKDAY_FRI, WEEKDAY_SAT) or not self.at_least(20):
            return
        from urllib.parse import quote
        start = quote(datetime.combine(self.today, datetime.min.time(), self.now.tzinfo).isoformat())
        reps = self.db.select("notifications", f"kind=eq.report&created_at=gte.{start}&select=audience")
        for aud in sorted({r["audience"] for r in reps}):
            label = "שחקנים שלי" if aud == "mine" else "שחקנים במעקב"
            self.notify("reports_ready", f"📊 כל הדוחות של היום מוכנים · {label}", f"{sum(1 for r in reps if r['audience'] == aud)} דוחות משחק",
                        f"ready:{self.today}:{aud}", {"kind": aud}, f"/reports?aud={aud}")

    # (2) 30 minutes before kick-off
    def pregame(self) -> None:
        games = self.db.select("games", f"game_date=eq.{self.today}&kickoff_time=not.is.null&status=neq.final&select=*")
        for g in games:
            ko = datetime.combine(self.today, datetime.strptime(g["kickoff_time"][:5], "%H:%M").time(), self.now.tzinfo)
            if not (ko - timedelta(minutes=30) <= self.now < ko):
                continue
            for p in self.players:
                if p.get("ifa_team_id") != g["ifa_team_id"]:
                    continue
                home = g["home_team"] == p.get("team_name")
                opp = g["away_team"] if home else g["home_team"]
                gp = self.db.select("game_players", f"game_id=eq.{g['id']}&player_id=eq.{p['id']}&select=status")
                lineup = {"starter": "בהרכב ✅", "sub_in": "על הספסל", "bench": "על הספסל",
                          "not_in_squad": "לא בסגל ❌"}.get(gp[0]["status"], "") if gp else "הרכב טרם פורסם"
                self.notify("pregame", f"⏰ בעוד 30 דק' · {p['name']}",
                            f"נגד {opp} · {g['kickoff_time'][:5]} · {g.get('venue') or 'מגרש טרם נקבע'} · {lineup}",
                            f"pre:{g['id']}:{p['id']}", p, f"/player/{p['id']}/games")

    # (8) birthdays at 08:00 (player or his coach) — dates are entered manually
    def birthdays(self) -> None:
        if not self.at_least(8):
            return
        for p in self.players:
            for field, who in (("birth_date", p["name"]), ("coach_birth_date", f"המאמן {p.get('coach_name') or ''} של {p['name']}")):
                d = p.get(field)
                if d and d[5:] == self.today.isoformat()[5:]:
                    self.notify("birthday", "🎂 יום הולדת היום", who, f"bday:{field}:{p['id']}:{self.today.year}", p, f"/player/{p['id']}")

    # (6) contract end reminders
    def contracts(self) -> None:
        byid = {p["id"]: p for p in self.players}
        for c in self.db.select("contracts", "end_date=not.is.null&select=*"):
            p = byid.get(c["player_id"])
            if not p:
                continue
            end = date.fromisoformat(c["end_date"])
            offsets = c.get("alert_offsets_days") or (AGENT_OFFSETS if c["contract_type"] == "agent" else CLUB_OFFSETS)
            left = (end - self.today).days
            if left in offsets:
                label = "חוזה עם הסוכן" if c["contract_type"] == "agent" else "חוזה עם המועדון"
                self.notify("contract", f"📄 {label} · {p['name']}", f"מסתיים בעוד {left} ימים ({end:%d/%m/%Y})",
                            f"contract:{c['id']}:{left}", p, f"/player/{p['id']}/contracts")

    # (7) minutes colour change vs contract commitment
    def minutes_color(self) -> None:
        clubs = {c["player_id"]: c for c in self.db.select("contracts", "contract_type=eq.club&confirmed=eq.true&minutes_commitment_pct=not.is.null&select=*")}
        for p in self.players:
            c = clubs.get(p["id"])
            if not c or not p.get("ifa_team_id"):
                continue
            length = (self.leagues.get(p.get("ifa_league_id")) or {}).get("game_length_min") or 90
            m = player_minutes(self.db, p, length)
            if m["pct"] is None:
                continue
            color = "green" if m["pct"] >= float(c["minutes_commitment_pct"]) else "red"
            key = f"color:{p['id']}"
            prev = self.db.get_state(key)
            if prev and prev != color:
                word = "חזר לירוק ✅" if color == "green" else "ירד לאדום ⚠️"
                self.notify("minutes_color", f"⏱️ {p['name']} {word}",
                            f"{m['pct']:.1f}% דקות מתוך {float(c['minutes_commitment_pct']):g}% בחוזה",
                            f"color:{p['id']}:{color}:{self.today}", p, f"/player/{p['id']}/stats")
            if prev != color:
                self.db.set_state(key, color)

    # important: a finished game without a single minute (bench / not in squad). One alert per streak:
    # while the streak goes on, the same alert is updated to the number of games in a row (and pushed again).
    def two_missed(self) -> None:
        for p in self.players:
            rows = self.db.select("game_players", f"player_id=eq.{p['id']}&select=status,minutes,games!inner(id,game_date,status,site_note,details_complete)&games.status=eq.final")
            # a false alert from before the site's late substitutions: the game where the "streak" began shows he played
            played = {r["games"]["id"] for r in rows if r["status"] in ("starter", "sub_in", "played") and (r.get("minutes") or r["status"] == "played")}
            for n in self.db.select("notifications", f"agent_id=eq.{p['agent_id']}&dedupe_key=like.dnp:{p['id']}:*&select=id,dedupe_key"):
                if int(n["dedupe_key"].rsplit(":", 1)[1]) in played:
                    self.db.delete("notifications", f"id=eq.{n['id']}")
            # only games whose details are complete (the site may add the substitutions hours after the score)
            rows = [r for r in rows if r["games"].get("details_complete")]
            rows = [r for r in rows if not not_played(r["games"])]  # a cancelled game is not a game he missed
            rows = [r for r in rows if game_after_added(p, r["games"]["game_date"])]  # only games since the agent added him
            rows = sorted(rows, key=lambda r: r["games"]["game_date"], reverse=True)
            if rows and all(r["status"] == "played" for r in rows[:3]):
                continue  # children's leagues: the site has no minutes
            streak = []
            for r in rows:
                if r["status"] in ("bench", "not_in_squad") or (r["status"] in ("starter", "sub_in") and not r.get("minutes")):
                    streak.append(r)
                else:
                    break
            if not streak:
                continue
            n, first = len(streak), streak[-1]["games"]
            nis = sum(1 for r in streak if r["status"] == "not_in_squad")
            title = f"⚠️ {p['name']} לא שותף " + ("במשחק האחרון" if n == 1 else f"{n} משחקים ברצף")
            body = ("לא שיחק אף דקה" if n == 1 else f"אף דקה ב-{n} המשחקים האחרונים") + \
                   (" (לא היה בסגל)" if n == 1 and nis else f" ({nis} מהם לא בסגל)" if nis else "") + " · כדאי לבדוק מול המאמן"
            key = f"dnp:{p['id']}:{first['id']}"          # the streak's first game: same streak = same alert
            old = self.db.select("notifications", f"agent_id=eq.{p['agent_id']}&dedupe_key=eq.{key}&select=id,title")
            if not old:
                self.notify("missed_two", title, body, key, p, f"/player/{p['id']}/games", {"games": n})
            elif old[0]["title"] != title:
                self.db.update("notifications", f"id=eq.{old[0]['id']}", {
                    "title": title, "body": body, "payload": {"games": n}, "read_at": None, "sent_at": None,
                    "created_at": self.now.isoformat()})

    # Sunday morning weekly summary
    def weekly_summary(self) -> None:
        """One summary per audience (mine / tracked), sent right after the last game of the week (Mon–Sun) is
        finished — e.g. Sunday evening if there is a Sunday afternoon game. No games → Sunday 08:00.
        Fallback: if a game's data is still incomplete, send Monday 08:00 anyway."""
        wd = self.today.weekday()                      # Mon=0 … Sun=6
        if wd in (WEEKDAY_FRI, WEEKDAY_SAT, WEEKDAY_SUN):
            monday = self.today - timedelta(days=wd)
        elif wd == 0:
            monday = self.today - timedelta(days=7)    # Monday morning fallback for last week
        else:
            return
        sunday = monday + timedelta(days=6)
        for agent in sorted({p["agent_id"] for p in self.players}):
            self.weekly_summary_for(agent, monday, sunday, wd)

    def weekly_summary_for(self, agent: str, monday: date, sunday: date, wd: int) -> None:
        for aud, label in (("mine", "שחקנים שלי"), ("tracked", "שחקנים במעקב")):
            players = [p for p in self.players if p["agent_id"] == agent and p["kind"] == aud and p.get("ifa_team_id")]
            if not players:
                continue
            # players of the same team one after the other (teams by name, players by name)
            players.sort(key=lambda p: ((p.get("team_name") or "").strip(), p.get("ifa_team_id") or 0, p["name"]))
            dedupe = f"summary:{sunday}:{aud}"
            if self.db.select("notifications", f"agent_id=eq.{agent}&dedupe_key=eq.{dedupe}&select=id"):
                continue
            teams = ",".join(str(t) for t in {p["ifa_team_id"] for p in players})
            games = self.db.select("games", f"team_ids=ov.{{{teams}}}&game_date=gte.{monday}&game_date=lte.{sunday}"
                                            f"&status=neq.postponed&select=*&order=game_date,kickoff_time")
            if wd == 0:
                ready = self.at_least(8)
            elif not games:
                ready = wd == WEEKDAY_SUN and self.at_least(8)
            else:
                last = max(g["game_date"] for g in games)
                pending = [g for g in games if not (g["status"] == "final" and g["details_complete"]) and not not_played(g)]
                ready = self.today.isoformat() >= last and not pending
            if not ready:
                continue
            # one line per game: the players in it, each with his minutes, then the result
            #   "סלים עדוי (80') ⚽, פואד סאלח (↓47') · 2:1 מול מכבי חיפה (בית)"
            pids = ",".join(str(p["id"]) for p in players)
            week_ids = [g["id"] for g in games]
            gps = self.db.select("game_players", f"player_id=in.({pids})&game_id=in.({','.join(map(str, week_ids))})&select=*") if week_ids else []
            # games he played for another team of the club (e.g. a year older) are not in his team's list
            up = [r for r in self.db.select("game_players", f"player_id=in.({pids})&played_for=not.is.null&select=*") if r["game_id"] not in week_ids]
            if up:
                extra_games = self.db.select("games", f"id=in.({','.join(str(r['game_id']) for r in up)})&game_date=gte.{monday}&game_date=lte.{sunday}&select=*")
                games = sorted(games + extra_games, key=lambda g: (g["game_date"], g.get("kickoff_time") or ""))
                gps += [r for r in up if r["game_id"] in {g["id"] for g in extra_games}]
            by = {(r["game_id"], r["player_id"]): r for r in gps}

            def who(p: dict, r: dict | None) -> str:
                if not r or r["status"] == "not_in_squad":
                    txt = "לא בסגל"
                elif r["status"] == "bench":
                    txt = "ספסל"
                elif r["status"] == "played":
                    txt = "שיחק"
                elif r["status"] == "sub_in":
                    txt = f"↑{r['minute_in']}'" + (f" ↓{r['minute_out']}'" if r.get("minute_out") else "")
                else:  # started
                    txt = f"↓{r['minute_out']}'" if r.get("minute_out") else f"{r['minutes']}'"
                return f"{p['name']} ({txt})" + (" " + "⚽" * int(r["goals"]) if r and r.get("goals") else "")

            lines, seen = [], set()
            for g in games:
                sides: dict[bool, list] = {}
                for p in players:
                    r = by.get((g["id"], p["id"]))
                    if r and r.get("played_for"):
                        home = (g["home_team"] or "").strip() == r["played_for"]
                    elif p["ifa_team_id"] in (g.get("team_ids") or [g["ifa_team_id"]]):
                        home = g["home_team"] == p.get("team_name") or (g["home_team"] or "").startswith(p.get("team_name") or "~")
                    else:
                        continue
                    sides.setdefault(home, []).append((p, r))
                    seen.add(p["id"])
                for home, ps in sides.items():
                    opp = g["away_team"] if home else g["home_team"]
                    where = "בית" if home else "חוץ"
                    upmark = "⬆️ " if any(r and r.get("played_for") and played_up(p, g) for p, r in ps) else ""   # a year older (not a second team of his age)
                    if not_played(g):
                        res = f"מול {opp} ({where}): " + ("ייתכן שלא התקיים" if (g.get("site_note") or "").startswith("⚠️") else "המשחק בוטל / נדחה")
                        lines.append(f"{', '.join(p['name'] for p, _ in ps)} · {res}")
                        continue
                    names = ", ".join(who(p, r) for p, r in ps)
                    if g["home_score"] is None:
                        res = f"מול {opp} ({where}), ללא תוצאה" if g["status"] == "final" else f"מול {opp}: אין תוצאה עדיין"
                    else:
                        ours, theirs = (g["home_score"], g["away_score"]) if home else (g["away_score"], g["home_score"])
                        res = f"{ours}:{theirs} מול {opp} ({where})"
                    lines.append(f"{upmark}{names} · {res}")
            for p in players:
                if p["id"] not in seen:
                    lines.append(f"{p['name']}: אין משחק השבוע")
            ids = [g["id"] for g in games]
            self.notify("weekly_summary", f"🗓️ סיכום שבועי · {label}", "\n".join(lines), dedupe, {"kind": aud, "agent_id": agent}, "/", {"game_ids": ids})


# ---------------------------------------------------------------------------
# push delivery (Web Push / VAPID)

def ensure_vapid(db: DB) -> tuple[str, str]:
    rows = db.select("server_secrets", "key=eq.vapid_private_pem&select=value")
    if rows:
        priv = rows[0]["value"]
        pub = db.get_state("vapid_public_key")
        return priv, pub
    from py_vapid import Vapid01
    from py_vapid.utils import b64urlencode
    from cryptography.hazmat.primitives import serialization
    v = Vapid01()
    v.generate_keys()
    priv = v.private_pem().decode()
    raw = v.public_key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    pub = b64urlencode(raw)
    db.upsert("server_secrets", {"key": "vapid_private_pem", "value": priv}, "key", returning=False)
    db.set_state("vapid_public_key", pub)
    return priv, pub


def send_pushes(db: DB) -> int:
    ensure_vapid(db)  # make sure the app can subscribe even before the first alert
    # time-based alerts (scheduled_for set) are sent on the minute by the push-send function in Supabase
    pending = db.select("notifications", "sent_at=is.null&scheduled_for=is.null&order=created_at.asc&limit=50&select=*")
    if not pending:
        return 0
    subs = db.select("push_subscriptions", "select=*")
    sent = 0
    if subs:
        from pywebpush import webpush, WebPushException
        from py_vapid import Vapid01
        priv_pem, _ = ensure_vapid(db)
        priv = Vapid01.from_pem(priv_pem.encode())
        for n in pending:
            payload = json.dumps({"title": n["title"], "body": n.get("body") or "", "url": n.get("url") or "/",
                                  "tag": n.get("dedupe_key") or str(n["id"])}, ensure_ascii=False)
            for s in (x for x in subs if x.get("agent_id") == n.get("agent_id")):  # only the alert's own agent
                try:
                    webpush({"endpoint": s["endpoint"], "keys": s["keys"]}, payload, vapid_private_key=priv,
                            vapid_claims={"sub": "https://safa-farraj-app.vercel.app"}, ttl=86400)
                    sent += 1
                except WebPushException as e:
                    code = getattr(e.response, "status_code", None)
                    body = getattr(e.response, "text", "")[:200] if e.response is not None else str(e)[:200]
                    print(f"push failed: status={code} {body}")
                    if code in (404, 410):  # subscription expired / removed on the phone
                        db.delete("push_subscriptions", f"id=eq.{s['id']}")
    ids = ",".join(str(n["id"]) for n in pending)
    db.update("notifications", f"id=in.({ids})", {"sent_at": datetime.utcnow().isoformat()})
    return sent
