"""Scouting: every player of the youth leagues (נוער to נערים ג', levels על / לאומית / ארצית).

For each league: the league's games page (all games played so far, one page), then every game
page not read yet -> appearances, minutes and goals of every player. Birth years are read only
for the standout players (most minutes / goals), because a player page costs ~120KB of proxy traffic.

Run: python -m scraper.scout   (env SUPABASE_SECRET_KEY, IL_PROXY; optional SCOUT_MAX_MB)
"""
from __future__ import annotations

import os
import re
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone

from . import ifa
from .contact_leagues import menu_leagues
from .db import DB
from .sync import SEASON_ID

AGES = ("נוער", "נערים א'", "נערים ב'", "נערים ג'", "ילדים א'")
# children's leagues are regional only (no על / לאומית / ארצית): every one of them is read
REGIONAL_AGES = ("ילדים א'",)
LEVELS = ("על", "לאומית", "ארצית")
DEFAULT_LEN = {"נוער": 90, "נערים א'": 80, "נערים ב'": 80, "נערים ג'": 80, "ילדים א'": 80}
BIRTH_TOP = 25          # standout players per league whose birth year is read
MAX_BYTES = int(float(os.environ.get("SCOUT_MAX_MB", "450")) * 1_000_000)


def log(*a):
    print(*a, flush=True)


class Scout:
    def __init__(self):
        self.db = DB()
        self.c = ifa.IFAClient(delay=0.6, memo=False)  # thousands of pages: nothing kept in memory
        self.today = ifa.now_il().date()

    def over_budget(self) -> bool:
        return self.c.bytes_received >= MAX_BYTES

    def leagues(self) -> list[dict]:
        page = self.c.get(f"/leagues/league/?league_id=40&season_id={SEASON_ID}")
        menu = menu_leagues(page, SEASON_ID)
        import html as H
        for lid, txt in re.findall(rf'href="/leagues/league/\?league_id=(\d+)&(?:amp;)?season_id={SEASON_ID}"[^>]*>\s*(?:<span>)?([^<]+)<', page):
            name = re.sub(r"\s+", " ", H.unescape(txt)).strip()
            for age in REGIONAL_AGES:
                base = age.split()[0]  # "ילדים"
                if re.search(rf"{base}\s*{age.split()[1][0]}['׳]?(\s|$)", name) and "טרום" not in name and "ילדות" not in name:
                    lst = menu.setdefault(age, {}).setdefault("אזורית", [])
                    if int(lid) not in [x[0] for x in lst]:
                        lst.append((int(lid), name))
        have = {l["league_id"]: l for l in self.db.select("scout_leagues", f"season_id=eq.{SEASON_ID}&select=*")}
        out, seen = [], set()
        for age in AGES:
            for level in (("אזורית",) if age in REGIONAL_AGES else LEVELS):
                for lid, name in menu.get(age, {}).get(level, []):
                    if lid in seen:  # the site menu lists every league twice
                        continue
                    seen.add(lid)
                    row = have.get(lid) or {"league_id": lid, "season_id": SEASON_ID, "name": name, "age": age, "level": level}
                    if not re.search(r"[א-ת]{2}", row["name"]):
                        row["name"] = name if re.search(r"[א-ת]{2}", name) else f"{age} {level}"
                    out.append(row)
        log("leagues:", len(out))
        return out

    def scan_league(self, lg: dict) -> None:
        lid = lg["league_id"]
        html = self.c.get(f"/leagues/games/?league_id={lid}&season_id={SEASON_ID}")
        if not lg.get("game_length"):
            try:
                lg["game_length"] = ifa.parse_game_length(self.c.get(f"/leagues/league/?league_id={lid}&season_id={SEASON_ID}")) or DEFAULT_LEN.get(lg["age"], 80)
            except Exception:
                lg["game_length"] = DEFAULT_LEN.get(lg["age"], 80)
        rows = [r for r in ifa.parse_team_games(html) if r.game_id and not r.is_bye and r.game_date and r.game_date <= self.today]
        done = {g["game_id"]: g for g in self.db.select("scout_games", f"league_id=eq.{lid}&season_id=eq.{SEASON_ID}&select=game_id,processed_at,game_date")}
        todo = [r for r in rows if not (done.get(r.game_id) or {}).get("processed_at")]
        log(f"{lg['name']} ({lid}): {len(rows)} games, {len(todo)} to read")
        for r in sorted(todo, key=lambda x: x.game_date):
            if self.over_budget():
                log("traffic budget reached"); break
            try:
                g = ifa.parse_game_page(self.c.game_page(r.game_id, SEASON_ID), r.game_id)
            except Exception as e:
                log("  game", r.game_id, "failed:", e); continue
            played = [p for p in g.players if p.status in ("starter", "sub_in")]
            # not reported yet: try again next run (a week-old game without a line-up never will be)
            fresh = (self.today - r.game_date).days <= 10
            row = {"game_id": r.game_id, "league_id": lid, "season_id": SEASON_ID, "game_date": r.game_date.isoformat(),
                   "home_team": g.home_team or r.home_team, "away_team": g.away_team or r.away_team,
                   "home_team_id": g.home_team_id, "away_team_id": g.away_team_id,
                   "home_score": g.home_score, "away_score": g.away_score,
                   "processed_at": None if (not played and fresh) else datetime.now(timezone.utc).isoformat()}
            self.db.upsert("scout_games", row, "game_id", returning=False)
            if not played:
                continue
            apps, people = [], []
            for p in g.players:
                mins, _, _ = ifa.minutes_played(p, lg["game_length"])
                ev = [k for k, _ in p.events]
                apps.append({"game_id": r.game_id, "player_id": p.ifa_player_id,
                             "team_id": g.home_team_id if p.side == "home" else g.away_team_id,
                             "team_name": g.home_team if p.side == "home" else g.away_team,
                             "status": p.status, "minutes": mins, "shirt": p.shirt or None,
                             "goals": sum(1 for k in ev if k in ("goal", "penalty_goal")),
                             "yellow": sum(1 for k in ev if k in ("yellow", "second_yellow")),
                             "red": sum(1 for k in ev if k in ("red", "second_yellow"))})
                people.append({"player_id": p.ifa_player_id, "name": p.name})
            self.db.upsert("scout_apps", apps, "game_id,player_id", returning=False)
            self.db.upsert("scout_people", list({x["player_id"]: x for x in people}.values()), "player_id", returning=False)
        lg["last_scan"] = datetime.now(timezone.utc).isoformat()
        self.db.upsert("scout_leagues", {k: lg.get(k) for k in ("league_id", "season_id", "name", "age", "level", "game_length", "last_scan")},
                       "league_id,season_id", returning=False)

    def birth_years(self, leagues: list[dict]) -> None:
        """Birth year of the standout players of every league (most minutes, most goals)."""
        checked = {p["player_id"] for p in self.db.select("scout_people", "birth_checked_at=not.is.null&select=player_id")}
        want = []
        for lg in leagues:
            games = [g["game_id"] for g in self.db.select("scout_games", f"league_id=eq.{lg['league_id']}&season_id=eq.{SEASON_ID}&select=game_id")]
            tot = defaultdict(lambda: [0, 0])
            for i in range(0, len(games), 150):
                ids = ",".join(map(str, games[i:i + 150]))
                for a in self.db.select("scout_apps", f"game_id=in.({ids})&select=player_id,minutes,goals"):
                    tot[a["player_id"]][0] += a["minutes"]; tot[a["player_id"]][1] += a["goals"]
            by_min = sorted(tot, key=lambda k: -tot[k][0])[:BIRTH_TOP]
            by_goal = [k for k in sorted(tot, key=lambda k: -tot[k][1])[:12] if tot[k][1] > 0]
            want += [k for k in dict.fromkeys(by_min + by_goal) if k not in checked]
        log("birth years to read:", len(want))
        for pid in dict.fromkeys(want):
            if self.over_budget():
                log("traffic budget reached"); break
            try:
                h = self.c.get(f"/en/players/player/?player_id={pid}&season_id={SEASON_ID}")
            except Exception as e:
                log("  player", pid, "failed:", e); continue
            # the first month/year on the page that is a plausible youth birth year (not a season like 26/2027)
            yrs = [int(y) for y in re.findall(r"\b\d{2}/((?:19|20)\d{2})\b", h) if 1995 <= int(y) <= self.today.year - 9]
            self.db.upsert("scout_people", {"player_id": pid, "birth_year": yrs[0] if yrs else None,
                                            "birth_checked_at": datetime.now(timezone.utc).isoformat()}, "player_id", returning=False)

    def reread_players(self, ids: list[int]) -> None:
        """Read again the games of these players (shirt numbers of games read before the field existed)."""
        gids = sorted({a["game_id"] for a in self.db.select("scout_apps", f"player_id=in.({','.join(map(str, ids))})&select=game_id")})
        lens = {l["league_id"]: l["game_length"] for l in self.db.select("scout_leagues", f"season_id=eq.{SEASON_ID}&select=league_id,game_length")}
        games = {g["game_id"]: g for g in self.db.select("scout_games", f"game_id=in.({','.join(map(str, gids))})&select=game_id,league_id")} if gids else {}
        log("games to read again:", len(gids))
        for gid in gids:
            g = ifa.parse_game_page(self.c.game_page(gid, SEASON_ID), gid)
            rows = []
            for p in g.players:
                mins, _, _ = ifa.minutes_played(p, lens.get(games[gid]["league_id"], 80))
                ev = [k for k, _ in p.events]
                rows.append({"game_id": gid, "player_id": p.ifa_player_id, "team_id": g.home_team_id if p.side == "home" else g.away_team_id,
                             "team_name": g.home_team if p.side == "home" else g.away_team, "status": p.status, "minutes": mins, "shirt": p.shirt or None,
                             "goals": sum(1 for k in ev if k in ("goal", "penalty_goal")),
                             "yellow": sum(1 for k in ev if k in ("yellow", "second_yellow")), "red": sum(1 for k in ev if k in ("red", "second_yellow"))})
            self.db.upsert("scout_apps", rows, "game_id,player_id", returning=False)

    def run(self) -> None:
        if os.environ.get("SCOUT_PLAYERS"):
            self.reread_players([int(x) for x in os.environ["SCOUT_PLAYERS"].split(",") if x.strip().isdigit()])
            log(f"traffic: {self.c.bytes_received / 1e6:.1f} MB")
            return
        lgs = self.leagues()
        only = os.environ.get("SCOUT_LEAGUE")
        if only:
            lgs = [l for l in lgs if str(l["league_id"]) == only]
        for lg in lgs:
            if self.over_budget():
                break
            try:
                self.scan_league(lg)
            except Exception as e:
                log("league", lg["league_id"], "failed:", e)
        if not self.over_budget():
            self.birth_years(lgs)
        mb = self.c.bytes_received / 1e6
        log(f"traffic: {mb:.1f} MB in {self.c.requests_made} requests")
        hist = self.db.get_state("scout_traffic", []) or []
        hist.append({"at": datetime.now(timezone.utc).isoformat(), "mb": round(mb, 1), "requests": self.c.requests_made})
        self.db.set_state("scout_traffic", hist[-30:])


if __name__ == "__main__":
    Scout().run()
    sys.exit(0)
