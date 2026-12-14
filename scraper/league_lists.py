"""Team lists of the men's senior leagues (ליגת העל, לאומית, א', ב'), for picking a club in "דרושים".

One games page per league (its team drop-down). The youth leagues' teams come from the scouting scan.
Run: python -m scraper.league_lists   (env SUPABASE_SECRET_KEY, IL_PROXY)
"""
from __future__ import annotations

from . import ifa
from .contact_leagues import league_teams, senior_leagues
from .db import DB
from .sync import SEASON_ID

LEVEL = {0: "על", 1: "לאומית", 2: "א'", 3: "ב'"}


def main() -> None:
    db, c = DB(), ifa.IFAClient(delay=0.6)
    menu = c.get(f"/leagues/league/?league_id=40&season_id={SEASON_ID}")
    rows, seen = [], set()
    for rank, lid, name in senior_leagues(menu, SEASON_ID):
        if rank not in LEVEL or lid in seen:
            continue
        seen.add(lid)
        try:
            teams = league_teams(c.get(f"/leagues/games/?league_id={lid}&season_id={SEASON_ID}"))
        except Exception as e:
            print("league", lid, name, "failed:", e, flush=True); continue
        league = "ליגת העל" if rank == 0 else name
        print(f"{league} ({lid}): {len(teams)} teams", flush=True)
        rows += [{"season_id": SEASON_ID, "age": "בוגרים", "level": LEVEL[rank], "league_id": lid, "league": league, "team": t}
                 for t in dict.fromkeys(t for t in teams if t)]
    if not rows:
        raise SystemExit("no senior teams found")
    db.delete("league_teams_extra", f"season_id=eq.{SEASON_ID}&age=eq.בוגרים")
    db.upsert("league_teams_extra", rows, "season_id,league_id,team", returning=False)
    print("saved", len(rows), flush=True)


if __name__ == "__main__":
    main()
