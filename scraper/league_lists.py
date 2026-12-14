"""Team lists of the leagues in "דרושים", from the IFA site, every day.

Youth (נוער, נערים א'–ג': על / לאומית / ארצית) and men's seniors (העל, לאומית, א', ב').
One games page per league (its team drop-down). The next season is checked first: once the IFA
publishes its leagues with teams (before the season starts), the lists switch to the new season.
Run: python -m scraper.league_lists   (env SUPABASE_SECRET_KEY, IL_PROXY)
"""
from __future__ import annotations

from . import ifa
from .contact_leagues import league_teams, menu_leagues, senior_leagues
from .db import DB
from .sync import SEASON_ID

YOUTH = ("נוער", "נערים א'", "נערים ב'", "נערים ג'")
YOUTH_LEVELS = ("על", "לאומית", "ארצית")
SENIOR_LEVEL = {0: "על", 1: "לאומית", 2: "א'", 3: "ב'"}


def log(*a):
    print(*a, flush=True)


def leagues_of(menu: str, sid: int) -> list[tuple[str, str, int, str]]:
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


def read_season(c, sid: int, tables: dict | None = None) -> list[dict]:
    menu = c.get(f"/leagues/league/?league_id=40&season_id={sid}")
    rows = []
    for age, level, lid, name in leagues_of(menu, sid):
        try:
            teams = [t for t in dict.fromkeys(league_teams(c.get(f"/leagues/games/?league_id={lid}&season_id={sid}"))) if t]
        except Exception as e:
            log("  ", name, lid, "failed:", e); continue
        if tables is not None and teams:
            try:
                tables[lid] = table_of(c, lid, sid)
            except Exception as e:
                log("  table", lid, "failed:", e)
        log(f"  {age} · {name} ({lid}): {len(teams)} teams" + (f", table {len((tables or {}).get(lid) or [])}" if tables is not None else ""))
        rows += [{"season_id": sid, "age": age, "level": level, "league_id": lid, "league": name, "team": t} for t in teams]
    return rows


def main() -> None:
    db, c = DB(), ifa.IFAClient(delay=0.6)
    have = max([r["season_id"] for r in db.select("league_teams_extra", "select=season_id&order=season_id.desc&limit=1")] or [SEASON_ID])
    for sid in sorted({have + 1, max(have, SEASON_ID)}, reverse=True):
        log("season", sid)
        tables: dict = {}
        rows = read_season(c, sid, tables)
        leagues = {r["league_id"] for r in rows}
        # a season counts once most of its leagues list their teams
        if len(leagues) >= 10 and len(rows) >= 10 * len(leagues):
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
