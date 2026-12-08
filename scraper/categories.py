"""The IFA's official club classification for training compensation (תקנון מעמד והעברות שחקנים קטינים, סימן ב').
Reads the text of the published PDF (pdftotext -layout) and loads every club: place, club number, name, category,
total points and the points by criterion.

Usage:  SEASON=2026/27 U=<pdf url> python -m scraper.categories cat.txt
        python -m scraper.categories --discover     (finds new classification files on the IFA page and loads them)
"""
from __future__ import annotations

import os
import re
import sys

# the columns, from the right of the table (after place, club no., name, category)
COLS = ["seniors", "youth", "boys_c", "boys_b", "boys_a", "staff", "coaches", "players_count",
        "nat_senior", "nat_young", "hist_senior", "hist_young", "total"]
BIDI = re.compile("[‎‏‪-‮⁦-⁩]")


def parse(text: str) -> list[dict]:
    out = []
    for raw in text.splitlines():
        line = BIDI.sub("", raw).strip()
        # total + 12 criteria numbers, category, name, club no., place
        m = re.match(r"^((?:\d+\s+){12}\d+)\s+(\d)\s+(.+?)\s+(\d{2,6})\s+(\d{1,3})$", line)
        if not m:
            continue
        nums = [int(x) for x in m.group(1).split()]
        name = m.group(3).strip()
        name = re.sub(r"\)([^()]*)\(", r"(\1)", name)   # mirrored brackets in the PDF text: ")נוער(" → "(נוער)"
        name = re.sub(r"\s+", " ", name)
        crit = dict(zip(reversed(COLS), nums))   # the numbers run total → seniors when read left to right
        out.append({"rank": int(m.group(5)), "club_no": int(m.group(4)), "club": name, "category": m.group(2),
                    "total": crit.pop("total"), "details": crit})
    return out


COLS_BBOX = ["level", "total", "hist_senior", "hist_young", "academy", "nat_points", "players_count", "coaches", "staff",
             "boys_c", "boys_b", "boys_a", "youth", "seniors", "club_no"]   # left → right in the 2025/26 file


def parse_bbox(xml: str) -> list[dict]:
    """Files whose name column is clipped in the text view (2025/26): read the words with their positions.
    The letters of each Hebrew word come reversed, and the words run left → right."""
    import html as H
    out = []
    for page in re.split(r"<page ", xml)[1:]:
        ws = sorted((float(y), float(x), H.unescape(w)) for x, y, w in re.findall(r'<word xMin="([\d.]+)" yMin="([\d.]+)"[^>]*>([^<]*)</word>', page))
        lines, cur, cy = [], [], None
        for y, x, w in ws:
            if cy is not None and y - cy > 2.5:
                lines.append(cur); cur = []
            if not cur:
                cy = y
            cur.append((x, BIDI.sub("", w)))
        if cur:
            lines.append(cur)
        for ln in lines:
            ln.sort()
            nums = [int(w) for _, w in ln if re.fullmatch(r"\d+", w)]
            heb = [w for _, w in ln if not re.fullmatch(r"\d+", w) and re.search(r"[א-ת]", w)]
            if len(nums) < 14 or not heb:
                continue
            vals = dict(zip(reversed(COLS_BBOX), reversed(nums)))   # anchored on the right (club no.); the level may be missing
            name = " ".join(w[::-1] for w in heb[::-1])
            name = re.sub(r"\)([^()]*)\(", r"(\1)", name)
            out.append({"club_no": vals.pop("club_no"), "club": name, "category": str(vals.pop("level", "")) or "",
                        "total": vals.pop("total"), "details": vals})
    out.sort(key=lambda r: -r["total"])
    for i, r in enumerate(out):   # place by points (ties share the better place)
        r["rank"] = next(j for j, x in enumerate(out) if x["total"] == r["total"]) + 1
        if r["category"] not in ("1", "2", "3", "4"):
            r["category"] = "1" if r["rank"] <= 15 else "2" if r["rank"] <= 35 else "3" if r["rank"] <= 60 else "4"
    seen, uniq = set(), []
    for r in out:
        if r["club_no"] not in seen:
            seen.add(r["club_no"]); uniq.append(r)
    print("bbox rows:", len(uniq), [ (r["rank"], r["club_no"], r["club"], r["category"], r["total"]) for r in uniq[:3] ])
    return uniq


PAGE = "/?itemid=%7B7668CA21-5279-44A9-9321-422ABDC938FB%7D"   # "מעמד והעברות של שחקנים קטינים: דף מידע ותקנון"
REG_START = "2025-06-04"   # the regulation took effect (the first classification ran from this day)


def validity(season: str) -> tuple[str, str]:
    """A classification is in force for the season: 1.7 – 30.6 (the IFA's wording); the first one from the start of the regulation."""
    y = int(season[:4])
    start = f"{y}-07-01" if f"{y}-07-01" > REG_START else REG_START
    return (REG_START if y == 2025 else start), f"{y + 1}-06-30"


def season_of(text: str) -> str | None:
    """'סיווג סופי עונת 25-26' / '26-27' / '2026/27' → '2025/26' style label."""
    m = re.search(r"(?<!\d)(20)?(\d{2})\s*[-/]\s*(20)?(\d{2})(?!\d)", text)
    if not m:
        return None
    a, b = int(m.group(2)), int(m.group(4))
    return f"20{a:02d}/{b:02d}" if b == (a + 1) % 100 else None


def load(db, rows: list[dict], season: str, url: str) -> None:
    vf, vt = validity(season)
    for r in rows:
        r.update(season=season, src_url=url, valid_from=vf, valid_to=vt)
    db.delete("club_categories_official", f"season=eq.{season}")
    for i in range(0, len(rows), 200):
        db.upsert("club_categories_official", rows[i:i + 200], "season,club_no", returning=False)
    print("loaded", season, len(rows), {c: sum(r["category"] == c for r in rows) for c in "1234"})


def discover() -> None:
    """Weekly: the IFA page lists the classification PDFs; load each season once (a newer file for a season replaces it)."""
    import html as H
    import subprocess
    import tempfile
    from urllib.parse import quote, unquote, urljoin
    from . import ifa
    from .db import DB
    c, db = ifa.IFAClient(), DB()
    page = c.get(PAGE)
    links = {}
    for href, txt in re.findall(r'<a[^>]+href=["\']([^"\']+\.pdf)["\'][^>]*>(.*?)</a>', page, re.S | re.I):
        href = H.unescape(href)
        name = href.rsplit("/", 1)[-1]
        if "סיווג" not in name and "%D7%A1%D7%99%D7%95%D7%95%D7%92" not in name:
            continue
        season = season_of(unquote(name))
        if season:
            links[season] = urljoin("https://www.football.org.il/", href if "%" in href else quote(href, safe="/:"))   # last one on the page wins
    print("on the page:", links)
    for season, url in sorted(links.items()):
        # read every week, also when the file name stays the same: the IFA may fix a file in place
        with tempfile.TemporaryDirectory() as d:
            pdf = f"{d}/c.pdf"
            r = c.s.get(url, timeout=90); r.raise_for_status(); open(pdf, "wb").write(r.content)
            txt = subprocess.run(["pdftotext", "-layout", pdf, "-"], capture_output=True, text=True).stdout
            rows = parse(txt)
            if len(rows) < 50:   # some files clip the name column in the layout view → read the words with their positions
                bbox = subprocess.run(["pdftotext", "-bbox", pdf, "-"], capture_output=True, text=True).stdout
                rows = parse_bbox(bbox)
                if len(rows) < 50:
                    print("bbox sample:", bbox[:3000])
        if len(rows) < 50:
            print("skip", season, "– only", len(rows), "rows parsed. sample:")
            for ln in [x for x in txt.splitlines() if x.strip()][:40]:
                print("  |", BIDI.sub("", ln)[:220])
            continue
        sig = lambda rs: sorted((r["club_no"], r["category"], r["rank"], r["total"]) for r in rs)
        old = db.select("club_categories_official", f"season=eq.{season}&select=club_no,category,rank,total")
        if old and sig(old) == sig(rows):
            print("unchanged", season); continue
        changed = [r for r in rows if {o["club_no"]: o["category"] for o in old}.get(r["club_no"]) not in (None, r["category"])]
        load(db, rows, season, url)
        title = f"עודכן הסיווג הרשמי של המועדונים ({season})" if old else f"התפרסם סיווג מועדונים חדש ({season})"
        body = (f"השתנתה הקטגוריה של {len(changed)} מועדונים" + (": " + ", ".join(f"{r['club']} → {r['category']}" for r in changed[:6]) if changed else "") + ". מחשבון דמי ההשבחה כבר מעודכן."
                if old else f"{len(rows)} מועדונים. מחשבון דמי ההשבחה כבר מעודכן לפיו.")
        notify(db, title, body, f"cats:{season}:" + __import__("hashlib").sha1(str(sig(rows)).encode()).hexdigest()[:12])
    check_regulation(c, db)


def notify(db, title: str, body: str, key: str, admins_only: bool = False) -> None:
    """An alert to every active agent (or only the admins), once per key; sent with the next push round."""
    from datetime import date
    users = db.select("app_users", "disabled=eq.false&select=user_id,is_admin,access_until")
    for u in users:
        if admins_only and not u.get("is_admin"):
            continue
        if u.get("access_until") and u["access_until"][:10] < date.today().isoformat():
            continue
        if db.select("notifications", f"agent_id=eq.{u['user_id']}&dedupe_key=eq.{key}&select=id"):
            continue
        db.upsert("notifications", {"agent_id": u["user_id"], "kind": "regs", "audience": "all", "title": title, "body": body,
                                    "url": "/#/comp", "dedupe_key": key}, "id", returning=False)
    print("alert:", title)


def check_regulation(c, db) -> None:
    """A new version of the minors regulation (its amounts and rules are in the app's code) → an alert to the admins to review it."""
    from urllib.parse import unquote
    import html as H
    page = c.get("/association/aboutassociation/rules/")
    m = [H.unescape(h) for h, t in re.findall(r'<a[^>]+href=["\']([^"\']+\.pdf)["\'][^>]*>(.*?)</a>', page, re.S | re.I)
         if "קטינים" in re.sub("<[^>]+>", "", t) and "שחקניות" not in re.sub("<[^>]+>", "", t)]
    if not m:
        print("regulation link not found"); return
    now = unquote(m[0]).rsplit("/", 1)[-1].strip()
    src = next((ln.split()[1] for ln in open("regs/sources.txt", encoding="utf-8") if ln.startswith("ktinim ")), "")
    have = unquote(src).rsplit("/", 1)[-1].strip()
    print("regulation on the site:", now, "· in the app:", have)
    if re.sub(r"\s+", " ", now) != re.sub(r"\s+", " ", have):
        notify(db, "התפרסמה גרסה חדשה של תקנון הקטינים", f"באתר ההתאחדות: {now}. צריך לבדוק אם השתנו הסכומים או כללי החישוב של דמי ההשבחה.",
               f"reg:{now}", admins_only=True)


def main() -> None:
    if sys.argv[1:] == ["--discover"]:
        return discover()
    rows = parse(open(sys.argv[1], encoding="utf-8").read())
    season, url = os.environ["SEASON"], os.environ.get("U", "")
    print(len(rows), "clubs")
    if len(rows) < 50:
        raise SystemExit("too few rows – the file format may have changed")
    from .db import DB
    load(DB(), rows, season_of(season) or season, url)


if __name__ == "__main__":
    main()
