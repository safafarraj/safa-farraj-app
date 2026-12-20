"""Team lists of the leagues in "דרושים", from the IFA site, every day.

Youth (נוער, נערים א'–ג': על / לאומית / ארצית) and men's seniors (העל, לאומית, א', ב').
One games page per league (its team drop-down). The next season is checked first: once the IFA
publishes its leagues with teams (before the season starts), the lists switch to the new season.
Run: python -m scraper.league_lists   (env SUPABASE_SECRET_KEY, IL_PROXY)
"""
from __future__ import annotations

import html as H
import os
import re
from datetime import date

from . import ifa
from .contact_leagues import league_team_ids, league_teams, menu_leagues, norm_age, senior_leagues
from .db import DB
from .sync import SEASON_ID

YOUTH = ("נוער", "נערים א'", "נערים ב'", "נערים ג'")
YOUTH_LEVELS = ("על", "לאומית", "ארצית")
SENIOR_LEVEL = {0: "על", 1: "לאומית", 2: "א'", 3: "ב'"}


def log(*a):
    print(*a, flush=True)


REGIONAL_AGES = ("נוער", "נערים א'", "נערים ב'", "נערים ג'", "ילדים א'", "ילדים ב'", "ילדים ג'")
SKIP = ("נשים", "נערות", "ילדות", "ותיקים", "אולמות", "פיתוח")


def regional_of(menu: str, sid: int, seen: set) -> list[tuple[str, str, int, str]]:
    """The youth leagues below ארצית (regional) – they hold most of the clubs (e.g. בני דבוריה)."""
    out = []
    for lid, txt in re.findall(rf'href="/leagues/league/\?league_id=(\d+)&(?:amp;)?season_id={sid}"[^>]*>\s*(?:<span>)?([^<]+)<', menu):
        name, lid = re.sub(r"\s+", " ", H.unescape(txt)).strip(), int(lid)
        if lid in seen or any(x in name for x in SKIP):
            continue
        age = norm_age(name)
        if age in REGIONAL_AGES:
            seen.add(lid); out.append((age, "אזורית", lid, name))
    return out


def leagues_of(menu: str, sid: int, regional: bool = False) -> list[tuple[str, str, int, str]]:
    """[(age, level, league_id, name)]"""
    out, seen = [], set()
    for rank, lid, name in senior_leagues(menu, sid):
        if rank in SENIOR_LEVEL and lid not in seen:
            seen.add(lid); out.append(("בוגרים", SENIOR_LEVEL[rank], lid, "ליגת העל" if rank == 0 else name))
    m = menu_leagues(menu, sid)
    for age in YOUTH:
        for level in YOUTH_LEVELS:
            for lid, name in m.get(age, {}).get(level, []):
                if lid not in seen:
                    seen.add(lid); out.append((age, level, lid, name))
    if regional:
        out += regional_of(menu, sid, seen)
    return out


def table_of(c, lid: int, sid: int) -> list[dict]:
    """The league table (some leagues load it separately after the page opens)."""
    page = c.league_page(lid, sid)
    st = ifa.parse_standings(page)
    if not st:
        params = ifa.league_table_params(page)
        if params:
            st = ifa.parse_league_table_xml(c.league_table(lid, sid, *params))
    return st


def read_season(c, sid: int, tables: dict | None = None, regional: bool = False) -> list[dict]:
    menu = c.get(f"/leagues/league/?league_id=40&season_id={sid}")
    rows = []
    for age, level, lid, name in leagues_of(menu, sid, regional):
        if level == "אזורית":  # regional leagues: their teams only (for the club search), no table
            try:
                teams = team_list(c, lid, sid)
            except Exception as e:
                log("  ", name, lid, "failed:", e); continue
            rows += [{"season_id": sid, "age": age, "level": level, "league_id": lid, "league": name, "team": t, "team_id": i} for t, i in teams.items()]
            continue
        try:
            teams = team_list(c, lid, sid)
        except Exception as e:
            log("  ", name, lid, "failed:", e); continue
        if tables is not None and teams:
            try:
                tables[lid] = table_of(c, lid, sid)
            except Exception as e:
                log("  table", lid, "failed:", e)
        log(f"  {age} · {name} ({lid}): {len(teams)} teams" + (f", table {len((tables or {}).get(lid) or [])}" if tables is not None else ""))
        rows += [{"season_id": sid, "age": age, "level": level, "league_id": lid, "league": name, "team": t, "team_id": i} for t, i in teams.items()]
    return rows


def team_list(c, lid: int, sid: int) -> dict:
    """name -> IFA team id (the team page of that age group) for one league."""
    out: dict = {}
    for i, t in league_team_ids(c.get(f"/leagues/games/?league_id={lid}&season_id={sid}")):
        if t and t not in out:
            out[t] = i
    return out


def main() -> None:
    db, c = DB(), ifa.IFAClient(delay=0.6)
    have = max([r["season_id"] for r in db.select("league_teams_extra", "select=season_id&order=season_id.desc&limit=1")] or [SEASON_ID])
    for sid in sorted({have + 1, max(have, SEASON_ID)}, reverse=True):
        log("season", sid)
        tables: dict = {}
        # the regional youth leagues (many pages) once a week, and whenever they are missing for the season
        have_reg = bool(db.select("league_teams_extra", f"select=league_id&season_id=eq.{sid}&level=eq.אזורית&limit=1"))
        regional = date.today().weekday() == 0 or not have_reg or os.environ.get("REGIONAL") == "1"
        rows = read_season(c, sid, tables, regional)
        leagues = {r["league_id"] for r in rows}
        # a season counts once most of its leagues list their teams
        main = {r["league_id"] for r in rows if r["level"] != "אזורית"}
        if len(main) >= 10 and len([r for r in rows if r["league_id"] in main]) >= 10 * len(main):
            for lid in leagues:  # teams that left a league are dropped; leagues that failed today keep yesterday's list
                db.delete("league_teams_extra", f"season_id=eq.{sid}&league_id=eq.{lid}")
            db.upsert("league_teams_extra", rows, "season_id,league_id,team", returning=False)
            t = [{"season_id": sid, "league_id": lid, "standings": st, "updated_at": ifa.now_il().isoformat()} for lid, st in tables.items() if st]
            db.upsert("league_tables", t, "season_id,league_id", returning=False)
            log("saved", len(rows), "teams in", len(leagues), "leagues, season", sid, "·", len(t), "tables")
            return
        log("season", sid, "not published yet" if sid > have else "too few teams read")
    raise SystemExit("nothing saved")


if __name__ == "__main__":
    main()
