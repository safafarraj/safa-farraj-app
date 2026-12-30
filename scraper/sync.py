"""Synchronise players, schedules, games and line-ups from the IFA site into Supabase,
and create notifications for anything new.

Usage:  python -m scraper.sync [--full]

Logs deliberately avoid names and personal details (counts only).
"""
from __future__ import annotations

import argparse
import re
import sys
from datetime import date, datetime, timedelta
from typing import Optional

from . import ifa
from .db import DB, active_players, game_after_added

UNPLAYED_NOTE = "⚠️ ייתכן שהמשחק לא התקיים (נדחה או הופסק): באתר ההתאחדות יש הרכבים, אבל שעות אחרי שעת הפתיחה אין שום שער, כרטיס או חילוף"
GAME_WINDOW_BEFORE = 60  # minutes before kick-off when the 5-minute checks start
SEASON_ID = 28
SEASON_LABEL = "2026/2027"


def log(msg: str) -> None:
    print(f"[{ifa.now_il():%H:%M:%S}] {msg}", flush=True)


def age_by_birth(birth_year: int | None, today: date | None = None):
    """The IFA age group by year of birth, for the season under way (it starts in July): age = season start year - birth year."""
    if not birth_year:
        return None
    t = today or date.today()
    a = (t.year if t.month >= 7 else t.year - 1) - birth_year
    return {11: "ילדים ג'", 12: "ילדים ב'", 13: "ילדים א'", 14: "נערים ג'", 15: "נערים ב'", 16: "נערים א'", 17: "נוער", 18: "נוער"}.get(a) \
        or ("בוגרים" if a >= 19 else "ילדים טרום א'" if a == 10 else None)


def birth_year(p: dict):
    b = str(p.get("birth_date") or "")[:4] or str(p.get("birth_month_year") or "")[-4:]
    return int(b) if b.isdigit() else None


AGES = ["בוגרים", "נוער", "נערים א'", "נערים ב'", "נערים ג'", "ילדים א'", "ילדים ב'", "ילדים ג'", "ילדים טרום א'"]


def recent_apps(db, ids: list) -> dict:
    """player id -> age groups of the games he actually played this season, newest first."""
    out: dict = {}
    if not ids:
        return out
    rows = db.select("game_players", f"player_id=in.({','.join(map(str, ids))})&select=player_id,minutes,status,"
                                     f"games!inner(competition_name,game_date,season_id)&games.season_id=eq.{SEASON_ID}")
    for r in sorted(rows, key=lambda r: r["games"]["game_date"] or "", reverse=True):
        if (r.get("minutes") or 0) > 0 or r.get("status") == "played":
            a = age_group(r["games"].get("competition_name") or "")
            if a:
                out.setdefault(r["player_id"], []).append(a)
    return out


def placed_age(p: dict, apps: list, today: date | None = None):
    """Where the player is placed: his own age group (by year of birth) as long as he plays in it this season, or
    started the season in it. Only a player who this season played only in an older age group is placed there.
    (The schedule marks his games with an older age group in yellow.)"""
    born = age_by_birth(birth_year(p), today)
    if not born:
        return age_group(p.get("league_name") or "")
    if not apps:
        return born
    if any(a in AGES and AGES.index(a) >= AGES.index(born) for a in apps):
        return born
    up = [a for a in apps if a in AGES]
    return max(set(up), key=up.count) if up else born


def age_group(league: str):
    lg = (league or "").replace("ילד.טר.", "ילדים טרום ").replace("ילד.", "ילדים ").replace("נער.", "נערים ")
    for key in ("נערים א", "נערים ב", "נערים ג", "ילדים טרום א", "ילדים א", "ילדים ב", "ילדים ג", "נוער", "בוגרים"):
        if key in lg:
            return key + ("'" if key[-1] in "אבג" else "")
    return None


class Sync:
    def __init__(self, full: bool):
        self.full = full
        self.client = ifa.IFAClient()
        self.db = DB()
        self.today = ifa.now_il().date()
        self.now = ifa.now_il()
        self.initialized = bool(self.db.get_state("initialized", False))
        self.players = active_players(self.db)
        # the age group: where he plays now (see placed_age); it moves up by itself when a new season starts in July
        apps = recent_apps(self.db, [p["id"] for p in self.players])
        for p in self.players:
            want = placed_age(p, apps.get(p["id"], []), self.now.date())
            if want and want != p.get("age_group"):
                self.db.update("players", f"id=eq.{p['id']}", {"age_group": want})
                p["age_group"] = want
        self.leagues = {l["ifa_league_id"]: l for l in self.db.select("leagues", f"season_id=eq.{SEASON_ID}&select=*")}
        self.teams = {t["ifa_team_id"]: t for t in self.db.select("teams", f"season_id=eq.{SEASON_ID}&select=*")}
        self.new_notifications = 0

    # ------------------------------------------------------------------
    def notify(self, kind: str, title: str, body: str, dedupe: str, player: Optional[dict] = None,
               url: str = "/", payload: Optional[dict] = None) -> None:
        if not self.initialized:
            return  # first run = back-fill, no alerts for old events
        row = {"kind": kind, "title": title, "body": body, "dedupe_key": dedupe, "url": url,
               "audience": (player or {}).get("kind", "mine"), "player_id": (player or {}).get("id"),
               "payload": payload or {}}
        if (player or {}).get("agent_id"):  # the alert belongs to this agent only (a player row is always one agent's)
            row["agent_id"] = player["agent_id"]
        if self.db.insert_ignore("notifications", row, "agent_id,dedupe_key"):
            self.new_notifications += 1

    def game_length(self, league_id: Optional[int]) -> int:
        lg = self.leagues.get(league_id or -1)
        return (lg or {}).get("game_length_min") or 90

    # ------------------------------------------------------------------
    # a copy of the IFA photo in the app's storage (media/ifa/<player>.jpg): the shared profile page uses it for the
    # WhatsApp link preview, since the IFA site does not serve images to servers abroad
    def cache_photo(self, p: dict, url: Optional[str]) -> None:
        if not url or self.db.get_state(f"ifa_photo:{p['id']}") == url:
            return
        try:
            r = self.client.s.get(url, timeout=45)
            if r.status_code == 200 and r.headers.get("content-type", "").startswith("image") and len(r.content) > 500:
                self.db.upload("media", f"ifa/{p['id']}.jpg", r.content, r.headers["content-type"])
                self.db.set_state(f"ifa_photo:{p['id']}", url)
        except Exception as e:  # a photo is never worth failing the sync
            print("photo cache", p["id"], e)

    def sync_profiles(self) -> None:
        for p in self.players:
            prof = ifa.parse_player_page(self.client.player_page(p["ifa_player_id"], SEASON_ID))
            self.cache_photo(p, prof.photo_url or p.get("photo_url"))
            upd = {"name": prof.name or p["name"], "photo_url": prof.photo_url or p.get("photo_url"),
                   "birth_month_year": prof.birth_month_year, "citizenship": prof.citizenship,
                   "current_season_id": SEASON_ID, "updated_at": datetime.utcnow().isoformat()}
            if prof.team_name:
                if p.get("team_name") and prof.team_name != p["team_name"]:
                    self.notify("team_change", f"🔁 החלפת קבוצה · {upd['name']}",
                                f"רשום עכשיו ב{prof.team_name} ({prof.league_name}). קודם: {p['team_name']}",
                                f"team:{p['id']}:{prof.team_name}", p, f"/player/{p['id']}")
                if prof.team_name != p.get("team_name") or not p.get("ifa_team_id"):
                    upd.update(self.resolve_team(p, prof))
                upd["team_name"], upd["league_name"] = prof.team_name, prof.league_name
                # a player registered twice (e.g. "דיר חנא (נער.ג צפון), דיר חנא (ילד.א צפון 1)"):
                # the league is the one of the team he actually plays for
                lid = upd.get("ifa_league_id") or p.get("ifa_league_id")
                lgn = (self.leagues.get(lid) or {}).get("name") if lid else None
                if lgn:
                    upd["league_name"] = lgn
            self.db.update("players", f"id=eq.{p['id']}", upd)
            p.update(upd)

            # season history (only fetch seasons we don't have yet; current season always refreshed)
            have = {r["season_id"] for r in self.db.select("player_seasons", f"player_id=eq.{p['id']}&select=season_id")}
            rows = [{"player_id": p["id"], "season_id": SEASON_ID, "season_label": SEASON_LABEL,
                     "team_name": prof.team_name, "league_name": prof.league_name, "goals": prof.goals_total}]
            for sid, label in prof.seasons[:6]:
                if sid == SEASON_ID or sid in have:
                    continue
                old = ifa.parse_player_page(self.client.player_page(p["ifa_player_id"], sid))
                rows.append({"player_id": p["id"], "season_id": sid, "season_label": label,
                             "team_name": old.team_name, "league_name": old.league_name, "goals": old.goals_total})
            self.db.upsert("player_seasons", rows, "player_id,season_id", returning=False)
        log(f"profiles synced: {len(self.players)}")

    def resolve_team(self, p: dict, prof: ifa.PlayerProfile) -> dict:
        """Find the IFA team_id / league_id of the player's current team (new player or team change)."""
        from .backfill import Backfill
        team_id = None
        for r in ifa.parse_player_games(self.client.player_games(p["ifa_player_id"], SEASON_ID))[-4:][::-1]:
            g = ifa.parse_game_page(self.client.game_page(r.game_id, SEASON_ID), r.game_id)
            for gp in g.players:
                if gp.ifa_player_id == p["ifa_player_id"]:
                    team_id = g.home_team_id if gp.side == "home" else g.away_team_id
            if not team_id and prof.team_name:
                team_id = g.home_team_id if prof.team_name in (g.home_team or "") else g.away_team_id if prof.team_name in (g.away_team or "") else None
            if team_id:
                break
        if not team_id:
            log("team not resolved yet (no games this season)")
            return {}
        out = {"ifa_team_id": team_id}
        league_id = Backfill.league_id(SEASON_ID, self.client.team_page(team_id, SEASON_ID))
        if league_id:
            out["ifa_league_id"] = league_id
            if league_id not in self.leagues:
                lhtml = self.client.league_page(league_id, SEASON_ID)
                length = ifa.parse_game_length(lhtml)
                row = {"ifa_league_id": league_id, "season_id": SEASON_ID, "name": ifa.parse_league_title(lhtml) or prof.league_name,
                       "game_length_min": length, "updated_at": datetime.utcnow().isoformat()}
                self.db.upsert("leagues", row, "ifa_league_id,season_id", returning=False)
                self.leagues[league_id] = row
        self.db.upsert("teams", {"ifa_team_id": team_id, "season_id": SEASON_ID, "name": prof.team_name,
                                 "ifa_league_id": league_id}, "ifa_team_id,season_id", returning=False)
        lg = prof.league_name or ""
        # by year of birth (the player page's league may be an older age group he played in once)
        out["age_group"] = placed_age({**p, "league_name": lg, "birth_month_year": getattr(prof, "birth_month_year", None) or p.get("birth_month_year")},
                                      recent_apps(self.db, [p["id"]]).get(p["id"], [])) or age_group(lg)
        return out

    # ------------------------------------------------------------------
    def sync_team(self, team_id: int, league_id: Optional[int], schedule_only: bool = False) -> list[ifa.ScheduleRow]:
        sched = ifa.parse_team_games(self.client.team_games(team_id, SEASON_ID))
        # schedule_only: the quick reads around a game (cancelled / postponed / new time) skip the league table
        standings = [] if schedule_only else ifa.parse_standings(self.client.team_page(team_id, SEASON_ID))
        if schedule_only:
            league_id = None
        if not standings and league_id:
            # some leagues (e.g. נערים ג' על) load the table separately after the page opens
            try:
                params = ifa.league_table_params(self.client.league_page(league_id, SEASON_ID))
                if params:
                    standings = ifa.parse_league_table_xml(self.client.league_table(league_id, SEASON_ID, *params))
                    log(f"league {league_id}: table from LeagueTable ({len(standings)} teams)")
            except Exception as e:
                log(f"league {league_id}: LeagueTable failed: {e}")
        if league_id:
            vals = {"standings": standings, "updated_at": datetime.utcnow().isoformat()}
            lg = self.leagues.get(league_id)
            if lg and (self.full or not lg.get("game_length_min")):
                lhtml = self.client.league_page(league_id, SEASON_ID)
                length = ifa.parse_game_length(lhtml)
                if length:
                    vals["game_length_min"] = length
                    lg["game_length_min"] = length
                title = ifa.parse_league_title(lhtml)
                if title:  # the official name (a player's own page may show another registration)
                    vals["name"] = title
                    lg["name"] = title
            self.db.update("leagues", f"ifa_league_id=eq.{league_id}&season_id=eq.{SEASON_ID}", vals)

        # upsert everything (keeps row ids, so the agent's "my schedule" picks survive), then drop
        # not-yet-numbered fixtures that disappeared from the team's schedule
        with_id, without_id = [], []
        for r in sched:
            if r.is_bye or not r.game_date:
                continue
            row = {"season_id": SEASON_ID, "ifa_team_id": team_id, "competition": "league",
                   "game_date": r.game_date.isoformat(), "kickoff_time": r.kickoff, "venue": r.venue or None,
                   "home_team": r.home_team, "away_team": r.away_team, "site_note": r.note}
            if r.game_id:
                row["ifa_game_id"] = r.game_id
                with_id.append(row)
            else:
                without_id.append(row)
        nk = lambda r: (r["game_date"], r["home_team"], r["away_team"])
        unnumbered = {nk(g): g["id"] for g in self.db.select(
            "games", f"ifa_team_id=eq.{team_id}&season_id=eq.{SEASON_ID}&ifa_game_id=is.null&select=id,game_date,home_team,away_team")}
        # a fixture that just got its IFA number: give the number to the existing row (same id)
        for r in with_id:
            gid = unnumbered.pop(nk(r), None)
            if gid:
                try:
                    self.db.update("games", f"id=eq.{gid}", {"ifa_game_id": r["ifa_game_id"]})
                except Exception:  # the numbered game is already stored: drop the duplicate
                    self.db.delete("games", f"id=eq.{gid}")
        # a fixture that moved to another date: move the stored row (same id, so the agent's picks stay
        # and the alert says "moved" and not "cancelled")
        now_keys = {nk(r) for r in without_id}
        for r in without_id:
            if nk(r) in unnumbered:
                continue
            gone = [k for k in unnumbered if k not in now_keys and k[1:] == nk(r)[1:]]
            if not gone:
                continue
            k = min(gone, key=lambda k: abs((date.fromisoformat(k[0]) - date.fromisoformat(r["game_date"])).days))
            gid = unnumbered.pop(k)
            try:
                self.db.update("games", f"id=eq.{gid}", {x: r[x] for x in ("game_date", "kickoff_time", "venue", "site_note")})
                unnumbered[nk(r)] = gid
            except Exception:  # a row for the new date already exists: the old one is dropped below
                unnumbered[k] = gid
        self.db.upsert("games", with_id, "ifa_game_id", returning=False)
        self.db.upsert("games", without_id, "ifa_team_id,game_date,home_team,away_team", returning=False)
        keep = {nk(r) for r in without_id}
        for key, gid in unnumbered.items():  # fixtures that left the schedule (moved / cancelled)
            if key not in keep:
                self.db.delete("games", f"id=eq.{gid}&status=eq.scheduled")
        log(f"team schedule: {len(sched)} rows, standings: {len(standings)} teams")
        return sched

    # ------------------------------------------------------------------
    def _due(self, g: dict) -> bool:
        """Decide whether a known game needs (re)reading now — keeps proxy traffic low."""
        gd = date.fromisoformat(g["game_date"])
        if gd > self.today:
            return False
        upd = datetime.fromisoformat(g["updated_at"].replace("Z", "+00:00")).astimezone(self.now.tzinfo)
        age = self.now - upd
        if g["details_complete"]:
            if not g.get("details_at") and gd >= self.today - timedelta(days=14):
                return True  # one read to store the full game page (line-ups etc.) for the app's game screen
            return gd >= self.today - timedelta(days=2) and age > timedelta(hours=6)
        if gd < self.today:
            return gd >= self.today - timedelta(days=7) and age > timedelta(minutes=30)
        # today
        if g.get("kickoff_time"):
            ko = datetime.combine(self.today, datetime.strptime(g["kickoff_time"][:5], "%H:%M").time(), self.now.tzinfo)
            if ko - timedelta(minutes=GAME_WINDOW_BEFORE) <= self.now <= ko + timedelta(hours=4):
                return True  # game window: every run (every 5 minutes)
            return self.now > ko and age > timedelta(minutes=30)
        return 8 <= self.now.hour <= 23 and age > timedelta(minutes=60)

    def game_ids_to_fetch(self) -> dict[int, dict]:
        """Map ifa_game_id -> context for games whose details we need now."""
        team_ids = {p["ifa_team_id"] for p in self.players if p.get("ifa_team_id")}
        known = {g["ifa_game_id"]: g for g in self.db.select(
            "games", f"season_id=eq.{SEASON_ID}&ifa_game_id=not.is.null&select=id,ifa_game_id,ifa_team_id,game_date,kickoff_time,status,details_complete,competition,updated_at,details_at")}
        wanted: dict[int, dict] = {}
        # a player added in the last days: his team's past games are read right away (coach, shirt number, minutes),
        # not only in the daily full run
        cutoff = (datetime.utcnow() - timedelta(days=3)).isoformat()
        fresh = [p for p in self.players if (p.get("created_at") or "") >= cutoff]
        fresh_teams = {p.get("ifa_team_id") for p in fresh if p.get("ifa_team_id")}
        for gid, g in known.items():
            past_open = not g["details_complete"] and g["game_date"] <= self.today.isoformat()
            if g["ifa_team_id"] in team_ids and ((self.full or g["ifa_team_id"] in fresh_teams) and past_open or self._due(g)):
                wanted[gid] = {"team_id": g["ifa_team_id"], "competition": g["competition"]}
        if self.full or not self.initialized or fresh:
            # a player added after his team's games were already processed has no row for them (did he play? was he in the squad?):
            # fetch those games again (on loan: only games from the loan start)
            by_db_id = {g["id"]: g for g in known.values()}
            ps = self.players if (self.full or not self.initialized) else fresh
            have = {(r["game_id"], r["player_id"]) for r in self.db.select("game_players", "select=game_id,player_id")}
            for p in ps:
                since = p.get("loan_start") if p.get("transfer_status") == "loan" else None
                for g in by_db_id.values():
                    if (g["ifa_team_id"] == p.get("ifa_team_id") and g["details_complete"] and (g["id"], p["id"]) not in have
                            and g["game_date"] <= self.today.isoformat() and (not since or g["game_date"] >= since)):
                        wanted.setdefault(g["ifa_game_id"], {"team_id": g["ifa_team_id"], "competition": g["competition"]})
            # cup / other games the players took part in (not in the league schedule); a new player: in his first hours
            new12 = (datetime.utcnow() - timedelta(hours=12)).isoformat()
            for p in (ps if ps is self.players else [p for p in fresh if (p.get("created_at") or "") >= new12]):
                for row in ifa.parse_player_games(self.client.player_games(p["ifa_player_id"], SEASON_ID)):
                    if row.game_id not in known or not known[row.game_id]["details_complete"]:
                        wanted.setdefault(row.game_id, {"team_id": p.get("ifa_team_id"),
                                                        "competition": "cup" if row.is_cup else "league",
                                                        "competition_name": row.competition_name,
                                                        "player_ifa": p["ifa_player_id"]})
        return wanted

    def sync_games(self) -> None:
        wanted = self.game_ids_to_fetch()
        for gid, ctx in wanted.items():
            self.sync_game(gid, ctx)
        log(f"games refreshed: {len(wanted)}")

    def sync_game(self, gid: int, ctx: dict) -> None:
        g = ifa.parse_game_page(self.client.game_page(gid, SEASON_ID), gid)
        if not g.game_date:
            return
        team_id = ctx.get("team_id")
        # a game from the player's own games list that is not his team's: he played for another team of the club
        # (an older age group, a second team). The game belongs to that team, not to his team's schedule.
        pifa = ctx.get("player_ifa")
        if pifa and team_id not in (g.home_team_id, g.away_team_id):
            mine = next((p for p in self.players if p.get("ifa_team_id") == team_id), None)
            nm = ((mine or {}).get("team_name") or "").strip()
            if not (nm and nm in ((g.home_team or "").strip(), (g.away_team or "").strip())):
                me = next((x for x in g.players if x.ifa_player_id == pifa), None)
                if me:
                    team_id = g.home_team_id if me.side == "home" else g.away_team_id
        played_out = g.home_score is not None and (
            g.game_date < self.today or
            (g.game_date == self.today and g.kickoff and
             self.now >= datetime.combine(self.today, datetime.strptime(g.kickoff, "%H:%M").time(), self.now.tzinfo) + timedelta(hours=2)))
        has_moves = any(k in ("sub_in", "sub_out") for x in g.players for k, _ in x.events)
        team_players = [p for p in self.players if p.get("ifa_team_id") == team_id]
        lg_name = ((self.leagues.get(team_players[0].get("ifa_league_id")) or {}).get("name") or team_players[0].get("league_name") or "") if team_players else ""
        kids = lg_name.startswith(("ילד", "טרום"))  # children leagues publish no result at all
        no_result = g.home_score is None and kids
        if no_result and g.has_lineups:
            # children leagues publish no result: the game is over by the clock (kick-off + length + break),
            # the report waits for the substitutions to be uploaded (or 12 hours, if the site never adds them)
            length = self.game_length(team_players[0].get("ifa_league_id") if team_players else None)
            if g.kickoff:
                end = datetime.combine(g.game_date, datetime.strptime(g.kickoff, "%H:%M").time(), self.now.tzinfo) \
                    + timedelta(minutes=length + 15)
            else:
                end = datetime.combine(g.game_date, datetime.max.time(), self.now.tzinfo)
            played_out = self.now >= end
            complete = played_out and (has_moves or self.now >= end + timedelta(hours=12))
        else:
            # the site often publishes the score first and the substitutions hours later (19/12: score at 13:46,
            # subs at 19:50). A report written before that says "לא שותף" / full minutes wrongly. So the game is
            # complete only once our team's substitutions are in, or 12 hours after kick-off (a game without subs).
            ko_dt = (datetime.combine(g.game_date, datetime.strptime(g.kickoff, "%H:%M").time(), self.now.tzinfo)
                     if g.kickoff else datetime.combine(g.game_date, datetime.max.time(), self.now.tzinfo))
            late = self.now >= ko_dt + timedelta(hours=12)
            our_side = "home" if team_id == g.home_team_id else "guest" if team_id == g.away_team_id else None
            if our_side is None and team_players:
                nm = (team_players[0].get("team_name") or "").strip()
                our_side = "home" if nm and nm == (g.home_team or "").strip() else "guest" if nm and nm == (g.away_team or "").strip() else None
            side_moves = {x.side for x in g.players if any(k in ("sub_in", "sub_out") for k, _ in x.events)}
            subs_in = (our_side in side_moves) if our_side else has_moves
            complete = bool(played_out and g.has_lineups and (subs_in or late))
        status = "final" if played_out else ("live" if g.home_score is not None else "scheduled")
        # (line-ups may have been entered before the game) hours after kick-off there is not a single goal, card or
        # substitution, and the score is the 0:0 the site shows before a game starts: the game most likely did not
        # take place (postponed / abandoned) or its details were not uploaded yet. It is not counted as played
        # (no minutes, no report) until real events appear; after 3 hours the agent gets a "maybe not played" alert.
        unplayed_note = None
        if (not kids and played_out and not any(x.events for x in g.players)
                and (g.home_score or 0) == 0 and (g.away_score or 0) == 0):
            status, complete = "scheduled", False
            ko = datetime.combine(g.game_date, datetime.strptime(g.kickoff, "%H:%M").time(), self.now.tzinfo) if g.kickoff else None
            if g.game_date < self.today or (ko and self.now >= ko + timedelta(hours=3)):
                unplayed_note = UNPLAYED_NOTE
        no_minutes = no_result and played_out and not has_moves  # took part, but the site published no minutes
        competition = "cup" if ifa.is_cup(g.competition_title) else ctx.get("competition", "league")
        row = {"ifa_game_id": gid, "season_id": SEASON_ID, "ifa_team_id": team_id, "competition": competition,
               "competition_name": g.competition_title, "game_date": g.game_date.isoformat(),
               "kickoff_time": g.kickoff, "venue": g.venue or None, "home_team": g.home_team, "away_team": g.away_team,
               "home_score": g.home_score, "away_score": g.away_score, "status": status, "details_complete": complete,
               "home_coach": g.home_coach or None, "away_coach": g.away_coach or None,
               "updated_at": datetime.utcnow().isoformat()}
        if unplayed_note:
            row["site_note"] = unplayed_note
        if g.venue:   # the venue list (מגרשים): its IFA page / what the game page shows; addresses are added and verified apart
            try:
                v = {"name": g.venue.strip(), "ifa_html": g.venue_html or None, "seen_at": datetime.utcnow().isoformat()}
                if g.venue_url:
                    v["ifa_url"] = g.venue_url
                self.db.upsert("venues", v, "name", returning=False)
            except Exception as e:  # never stop the sync for this
                log(f"venue save failed: {e}")
        if g.players or g.home_coach or g.away_coach:
            # everything the IFA game page shows (both line-ups, benches, goals, cards, subs, coaches) for the game screen in the app
            row["details"] = {
                "title": g.competition_title,
                "home": {"team_id": g.home_team_id, "coach": g.home_coach or None},
                "guest": {"team_id": g.away_team_id, "coach": g.away_coach or None},
                "players": [{"id": x.ifa_player_id, "side": x.side, "st": x.status, "no": x.shirt, "name": x.name,
                             "c": x.captain, "ev": [[k, m] for k, m in x.events]} for x in g.players]}
            row["details_at"] = datetime.utcnow().isoformat()
        saved = self.db.upsert("games", row, "ifa_game_id")
        game_row_id = saved[0]["id"]

        # both teams may be ours (two of our players playing each other)
        our_teams = {p.get("ifa_team_id") for p in self.players}
        for tid, coach in ((g.home_team_id, g.home_coach), (g.away_team_id, g.away_coach)):
            if tid in our_teams:
                self.check_coach(tid, coach, g, status)

        if not g.has_lineups:
            return
        by_ifa = {gp.ifa_player_id: gp for gp in g.players}
        sides = {g.home_team_id, g.away_team_id}
        if team_id not in sides and team_players:
            # the site sometimes lists a team under another id in a single game (e.g. a cup game): match by name
            nm = (team_players[0].get("team_name") or "").strip()
            if nm and nm in (g.home_team.strip(), g.away_team.strip()):
                sides.add(team_id)
        lineups = []   # (player, status, "X נגד Y", team) - sent after the loop, one alert per team (see lineup_alerts)
        for p in self.players:
            gp = by_ifa.get(p["ifa_player_id"])
            if p.get("ifa_team_id") not in sides and gp is None:
                continue
            p_team = p["ifa_team_id"]
            played_for = None
            if p_team not in sides:   # he is listed in this game with another team (e.g. a year older)
                p_team = g.home_team_id if gp.side == "home" else g.away_team_id
                played_for = (g.home_team if gp.side == "home" else g.away_team).strip()
            length = self.game_length(p.get("ifa_league_id"))
            if gp is None:
                status_p, mins, m_in, m_out, shirt, cap, events = "not_in_squad", 0, None, None, None, False, []
            else:
                mins, m_in, m_out = ifa.minutes_played(gp, length)
                status_p = gp.status
                if no_minutes and status_p in ("starter", "sub_in"):
                    status_p, mins, m_in, m_out = "played", 0, None, None
                elif gp.status == "sub_in" and m_in is None:
                    status_p, mins = "bench", 0  # listed as a substitute but never came on
                shirt, cap, events = gp.shirt, gp.captain, gp.events
            goals = sum(1 for k, _ in events if k in ("goal", "penalty_goal"))
            gprow = {"game_id": game_row_id, "player_id": p["id"], "status": status_p, "shirt_number": shirt,
                     "is_captain": cap, "minute_in": m_in, "minute_out": m_out, "minutes": mins, "goals": goals,
                     "yellow_cards": sum(1 for k, _ in events if k == "yellow"),
                     "red_cards": sum(1 for k, _ in events if k in ("red", "second_yellow")),
                     "played_for": played_for, "updated_at": datetime.utcnow().isoformat()}
            self.db.upsert("game_players", gprow, "game_id,player_id", returning=False)
            if shirt and shirt != p.get("shirt_number"):
                self.db.update("players", f"id=eq.{p['id']}", {"shirt_number": shirt})

            # only games from when the agent added the player (not yesterday's game of a player added today)
            fresh = g.game_date >= self.today - timedelta(days=1) and game_after_added(p, g.game_date, g.kickoff)
            inserted = self.save_events(game_row_id, p["id"], events)
            home_side = g.home_team_id == p_team or (p_team not in (g.home_team_id, g.away_team_id) and g.home_team.strip() == (p.get("team_name") or "").strip())
            if played_for:
                home_side = gp.side == "home"
            opp = g.away_team if home_side else g.home_team
            # "הפועל עכו נגד בית\"ר חיפה": the agent sees which team the player is in and who they play
            vs = f"{(g.home_team if home_side else g.away_team).strip()} נגד {opp}"
            if fresh:
                for e in inserted:
                    self.event_notification(p, e, vs, gid)
                if status != "final":
                    lineups.append((p, status_p, vs, p_team))
            # the report goes out with the result; until our team's substitutions are on the site it says so
            # (and is corrected, marked 'עודכן', once they are)
            if fresh and (complete or (status == "final" and g.has_lineups and g.home_score is not None)):
                self.report_notification(p, g, p_team, status_p, mins, goals, gprow, gid, pending=not complete)
        self.lineup_alerts(lineups, g, gid, game_row_id)

    def save_events(self, game_row_id: int, player_id: int, events: list) -> list[dict]:
        """Store the player's events and return only the truly new ones.
        The site sometimes corrects an event's minute during the game (e.g. a goal first shown at minute 5,
        later at minute 1). That is the same event: its stored minute is updated and no second alert goes out."""
        old = self.db.select("game_events", f"select=id,event_type,minute&game_id=eq.{game_row_id}&player_id=eq.{player_id}")
        new_rows = []
        for k in {t for t, _ in events} | {e["event_type"] for e in old}:
            want = [m for t, m in events if t == k]
            have = [e for e in old if e["event_type"] == k]
            keep = list(want)
            stale = []
            for e in have:  # rows that still match the site stay as they are
                if e["minute"] in keep:
                    keep.remove(e["minute"])
                else:
                    stale.append(e)
            for m in list(keep):  # a stale row + a new minute of the same type = a corrected minute
                if not stale:
                    break
                e = stale.pop(0)
                self.db.update("game_events", f"id=eq.{e['id']}", {"minute": m})
                keep.remove(m)
            new_rows += [{"game_id": game_row_id, "player_id": player_id, "minute": m, "event_type": k} for m in keep]
        if not new_rows:
            return []
        return self.db.insert_ignore("game_events", new_rows, "game_id,player_id,event_type,minute")

    # ------------------------------------------------------------------
    EVENT_TITLES = {"goal": "⚽ שער!", "penalty_goal": "⚽ שער מפנדל!", "own_goal": "שער עצמי",
                    "yellow": "🟨 כרטיס צהוב", "second_yellow": "🟥 צהוב שני", "red": "🟥 כרטיס אדום",
                    "sub_in": "🔄 נכנס כמחליף", "sub_out": "🔄 הוחלף"}

    def event_notification(self, p: dict, e: dict, vs: str, gid: int) -> None:
        t = e["event_type"]
        minute = f"דקה {e['minute']}" if e.get("minute") is not None else ""
        self.notify("event", f"{self.EVENT_TITLES.get(t, t)} · {p['name']}", f"{minute} · {vs}".strip(" ·"),
                    f"event:{gid}:{p['id']}:{t}:{e.get('minute')}", p, f"/player/{p['id']}/games")

    # status -> (emoji, words); the same emoji for one player and for a team's line
    LINEUP_ST = {"starter": ("✅", "בהרכב הפותח"), "played": ("✅", "בסגל"), "sub_in": ("🪑", "על הספסל"),
                 "bench": ("🪑", "על הספסל"), "not_in_squad": ("❌", "לא בסגל")}

    def lineup_alerts(self, lineups: list, g: ifa.GameDetails, gid: int, game_row_id: int) -> None:
        """One alert per player; players of the same agent and list (mine / tracked) in the SAME team get one alert
        together, so none of them hides under another on the phone (alerts that arrive together are stacked)."""
        groups: dict = {}
        for p, st, vs, team in lineups:
            groups.setdefault((p.get("agent_id"), p.get("kind"), team), []).append((p, st, vs))
        for (agent, kind, team), items in groups.items():
            if len(items) > 1:  # a player already alerted alone (an earlier run) is not alerted again
                keys = ",".join(f'"lineup:{gid}:{p["id"]}"' for p, _, _ in items)
                done = {r["dedupe_key"] for r in self.db.select(
                    "notifications", f"dedupe_key=in.({keys})&select=dedupe_key" + (f"&agent_id=eq.{agent}" if agent else ""))}
                items = [x for x in items if f'lineup:{gid}:{x[0]["id"]}' not in done]
            if len(items) == 1:
                self.lineup_notification(*items[0], g, gid)
            elif items:
                self.lineup_group_notification(items, team, g, gid, game_row_id)

    # Title: only "הרכב פורסם" (short, so the phone never cuts it); the game ("X נגד Y", the players' team first) is the
    # first line of the text, whole, so it is seen without opening the alert.
    def lineup_group_notification(self, items: list, team, g: ifa.GameDetails, gid: int, game_row_id: int) -> None:
        """Players of one team: one line per status with the players in it."""
        p0, _, vs = items[0]
        rows = [vs]
        for st in ("starter", "played", "sub_in", "not_in_squad"):
            names = [p["name"] for p, s2, _ in items if (s2 if s2 != "bench" else "sub_in") == st]
            if names:
                emo, words = self.LINEUP_ST[st]
                rows.append(f"{emo} {words}: {', '.join(names)}")
        rows.append(self.lineup_when(g))
        self.notify("lineup", self.lineup_title(p0, vs), "\n".join(r for r in rows if r),
                    f"lineup:{gid}:team{team}:{p0.get('kind')}", p0, f"/game/{game_row_id}")

    @staticmethod
    def lineup_title(p: dict, vs: str) -> str:
        return "📋 הרכב פורסם" + (" · במעקב" if p.get("kind") == "tracked" else "")

    @staticmethod
    def lineup_when(g: ifa.GameDetails) -> str:
        return " · ".join(x for x in (g.kickoff, g.venue and f"🏟️ {g.venue}") if x)

    def lineup_notification(self, p: dict, status_p: str, vs: str, g: ifa.GameDetails, gid: int) -> None:
        """One player: his name first, then his status."""
        emo, words = self.LINEUP_ST[status_p]
        body = "\n".join(r for r in (vs, f"{emo} {p['name']} – {words}", self.lineup_when(g)) if r)
        self.notify("lineup", self.lineup_title(p, vs), body, f"lineup:{gid}:{p['id']}", p, f"/player/{p['id']}/games")

    def report_notification(self, p, g: ifa.GameDetails, team_id, status_p, mins, goals, gprow, gid, pending=False) -> None:
        home = g.home_team_id == team_id
        ours, theirs = (g.home_score, g.away_score) if home else (g.away_score, g.home_score)
        opp = g.away_team if home else g.home_team
        team = (g.home_team if home else g.away_team).strip()
        # played for another team of the club (e.g. a year older): that game's league, and say so
        league = p.get('league_name') or ''
        if gprow.get("played_for"):
            from .alerts import played_up
            up = played_up(p, {"competition_name": g.competition_title})
            league = ("⬆️ " if up else "") + "במדי " + gprow["played_for"] + " · " + re.sub(r"\s*מחזור\s*\d+\s*$", "", g.competition_title or "").strip()
        role = {"starter": "פתח בהרכב", "sub_in": f"נכנס בדקה {gprow['minute_in']}", "bench": "לא שותף (ספסל)",
                "not_in_squad": "לא היה בסגל", "played": "שיחק"}[status_p]
        if ours is None:  # children league: the site publishes no result
            extra = f" · ⚽ {goals} שערים" if goals > 1 else (" · ⚽ שער" if goals == 1 else "")
            mins_txt = "" if status_p in ("played", "not_in_squad", "bench") else f" · {mins} דק'"
            self.report_or_fix(p, f"📊 דוח משחק · {p['name']}{extra}",
                               f"{league} · {team} נגד {opp} ({'בית' if home else 'חוץ'}, {g.venue}) · {role}{mins_txt}{extra} · ללא תוצאה (ליגת ילדים)",
                               f"report:{gid}:{p['id']}", f"/g/{gid}", {"result": None, "ifa_game_id": gid})
            return
        mins_txt = f" · {mins} דק'"
        if pending and status_p in ("bench", "starter") and not gprow.get("minute_out"):
            # the site has the result but not the substitutions yet: neither 'לא שותף' nor full minutes is known
            role = {"bench": "ספסל", "starter": "פתח בהרכב"}[status_p] + " · החילופים טרם עלו לאתר, הדוח יתעדכן"
            mins_txt = ""
        res = "ניצחון" if ours > theirs else "הפסד" if ours < theirs else "תיקו"
        extra = f" · ⚽ {goals} שערים" if goals > 1 else (" · ⚽ שער" if goals == 1 else "")
        cards = (" · 🟨" if gprow["yellow_cards"] else "") + (" · 🟥" if gprow["red_cards"] else "")
        self.report_or_fix(p, f"📊 דוח משחק · {p['name']} · {res} {ours}:{theirs}{extra}",
                           f"{league} · {team} נגד {opp} ({'בית' if home else 'חוץ'}, {g.venue}) · {role}{mins_txt}{extra}{cards}",
                           f"report:{gid}:{p['id']}", f"/g/{gid}",
                           {"result": res, "ours": ours, "theirs": theirs, "ifa_game_id": gid})

    def report_or_fix(self, p, title, body, key, url, payload) -> None:
        """A game report; if one went out already and the site changed the facts since (late substitutions, a
        corrected minute), the same alert is corrected and sent again, marked as updated."""
        if not self.initialized:
            return
        old = self.db.select("notifications", f"agent_id=eq.{p['agent_id']}&dedupe_key=eq.{key}&select=id,body")
        if not old:
            self.notify("report", title, body, key, p, url, payload)
            return
        if old[0]["body"] != body:
            self.db.update("notifications", f"id=eq.{old[0]['id']}", {
                "title": title.replace("📊 דוח משחק", "📊 דוח משחק (עודכן)", 1), "body": body, "payload": payload,
                "read_at": None, "sent_at": None, "created_at": datetime.utcnow().isoformat() + "+00:00"})
            self.new_notifications += 1

    def check_coach(self, team_id: int, coach: str, g: ifa.GameDetails, status: str) -> None:
        if not coach or status == "scheduled" or "*" in coach:  # the site hides some names as *****
            return
        t = self.teams.get(team_id)
        if not t:
            t = self.teams[team_id] = {"ifa_team_id": team_id, "name": "", "coach_name": None}
        last_date = t.get("_coach_date")
        if last_date and g.game_date <= last_date:
            return
        if t.get("coach_name") and t["coach_name"] != coach and g.game_date >= self.today - timedelta(days=7):
            told = set()  # one alert for every agent who has a player in this team
            for p in self.players:
                if p.get("ifa_team_id") == team_id and p.get("agent_id") not in told:
                    told.add(p.get("agent_id"))
                    self.notify("coach_change", f"👔 החלפת מאמן · {t['name']}",
                                f"{coach} במקום {t['coach_name']} (משחק {g.game_date:%d/%m})",
                                f"coach:{team_id}:{coach}", p, f"/player/{p['id']}")
        t["coach_name"], t["_coach_date"] = coach, g.game_date
        self.db.update("teams", f"ifa_team_id=eq.{team_id}&season_id=eq.{SEASON_ID}", {"coach_name": coach})
        for p in self.players:
            if p.get("ifa_team_id") == team_id and p.get("coach_name") != coach:
                self.db.update("players", f"id=eq.{p['id']}", {"coach_name": coach})
                p["coach_name"] = coach

    # ------------------------------------------------------------------
    def teams_in_game_window(self) -> list[tuple]:
        """Our teams with a game today from GAME_WINDOW_BEFORE minutes before kick-off until 2.5 hours after it
        (or while the site shows it live)."""
        out = []
        team_league = {p["ifa_team_id"]: p.get("ifa_league_id") for p in self.players if p.get("ifa_team_id")}
        for g in self.db.select("games", f"game_date=eq.{self.today}&select=ifa_team_id,team_ids,kickoff_time,status,site_note"):
            inside = g["status"] == "live"
            if g.get("kickoff_time") and g["kickoff_time"][:5] != "00:00":
                ko = datetime.combine(self.today, datetime.strptime(g["kickoff_time"][:5], "%H:%M").time(), self.now.tzinfo)
                inside = inside or ko - timedelta(minutes=GAME_WINDOW_BEFORE) <= self.now <= ko + timedelta(minutes=150)
            if not inside:
                continue
            for tid in set(g.get("team_ids") or []) | {g["ifa_team_id"]}:  # both teams when two of ours play each other
                if tid in team_league and not any(t == tid for t, _ in out):
                    out.append((tid, team_league[tid]))
        return out

    def _older_than(self, key: str, delta: timedelta) -> bool:
        v = self.db.get_state(key)
        if not v:
            return True
        return self.now - datetime.fromisoformat(v).astimezone(self.now.tzinfo) > delta

    def run(self) -> None:
        # once a day (from 05:00) do a full refresh of profiles, history and cup games
        if not self.full and (not self.initialized or (self.now.hour >= 5 and self._older_than("last_full", timedelta(hours=20)))):
            self.full = True
        new_players = [p for p in self.players if not p.get("current_season_id")]
        if new_players:
            self.full = True  # a player was just added (e.g. from the in-app bot)
        if self.full:
            self.sync_profiles()
        if self.full or any(not p.get("ifa_transfer_checked_at") for p in self.players):
            try:  # loans from the club's "השאלות / החלפות / שחרורים" page
                from .transfers import Transfers
                Transfers(self, SEASON_ID, log).run()
            except Exception as e:
                log(f"transfers failed: {e}")
        game_day = bool(self.db.select("games", f"game_date=eq.{self.today}&select=id&limit=1"))
        # from an hour before kick-off until the game is over: every run (every 5 minutes) read the team's schedule
        # page too – a cancellation / postponement / new time often shows only there ("מבוטלת"), not on the game page
        window_teams = self.teams_in_game_window()
        # every team's schedule (where kick-off times are set and changed): every half hour from Wednesday to Saturday,
        # when the weekend's times are set; every two hours on the other days (a little under, so a run is never skipped)
        busy = self.now.weekday() in (2, 3, 4, 5)   # Wed, Thu, Fri, Sat (Israel time)
        if self.full or self._older_than("last_schedule", timedelta(minutes=25 if busy else 115)):
            teams = {(p["ifa_team_id"], p.get("ifa_league_id")) for p in self.players if p.get("ifa_team_id")}
            for team_id, league_id in teams:
                self.sync_team(team_id, league_id)
            self.db.set_state("last_schedule", self.now.isoformat())
            self.db.set_state("last_schedule_near", self.now.isoformat())
        elif window_teams:
            for team_id, league_id in window_teams:
                self.sync_team(team_id, league_id, schedule_only=True)
            log(f"game window: schedule of {len(window_teams)} team(s) checked")
        if game_day and not self.full and self._older_than("last_schedule_near", timedelta(minutes=30)):
            # teams that play today or tomorrow: their schedule page shows a cancellation / postponement / new time
            # ("מבוטלת", "נדחה") – read it every half hour so the alert comes early
            soon = {g["ifa_team_id"] for g in self.db.select("games", f"game_date=gte.{self.today}&game_date=lte.{self.today + timedelta(days=1)}&select=ifa_team_id")}
            teams = {(p["ifa_team_id"], p.get("ifa_league_id")) for p in self.players if p.get("ifa_team_id") in soon} - set(window_teams)
            for team_id, league_id in teams:
                self.sync_team(team_id, league_id, schedule_only=True)
            self.db.set_state("last_schedule_near", self.now.isoformat())
        self.sync_games()
        if self.full:
            self.db.set_state("last_full", self.now.isoformat())
        if new_players:
            from .backfill import Backfill
            bf = Backfill(force=False)
            bf.client = self.client
            ids = {p["id"] for p in new_players}
            bf.players = [p for p in bf.players if p["id"] in ids]
            bf.run()
        if not self.initialized:
            self.db.set_state("initialized", True)
            log("first run: back-fill done, alerts enabled from now on")
        else:
            from .alerts import Alerts
            Alerts(self.db, self.now, self.notify).run()
        from .alerts import send_pushes
        pushed = send_pushes(self.db)
        try:  # league level of new / edited contacts, from the IFA league lists
            from .contact_leagues import ContactLeagues
            ContactLeagues(self.db, self.client, SEASON_ID, log).run()
        except Exception as e:
            log(f"contact leagues failed: {e}")
        try:
            self.db.rpc("refresh_shirt_numbers", {"p_season": SEASON_ID})  # shirt number = the one he wears in games
        except Exception as e:
            log(f"shirt refresh failed: {e}")
        self.db.set_state("last_sync", {"at": datetime.utcnow().isoformat(), "full": self.full,
                                        "requests": self.client.requests_made,
                                        "kb": round(self.client.bytes_received / 1024)})
        log(f"done · full={self.full} · requests={self.client.requests_made} · traffic={self.client.bytes_received / 1024:.0f}KB"
            f" · new notifications={self.new_notifications} · pushes={pushed}")


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--full", action="store_true")
    args = ap.parse_args(argv)
    Sync(full=args.full).run()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
