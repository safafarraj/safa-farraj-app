"""One-off: find crests on Hebrew Wikipedia for every club in the app's pick lists that has none yet.

Reads scraper/data/crest_queue.json ([{base, names, cands}] – base is the app's clubKey of the team name, cands the
keys from full to 2 words). For each club tries the candidates in order and stores what it finds in club_crests under
that key (the app looks a team up by its key, then by its shorter keys). A page is taken only when its title, cleaned
the same way, is the start of the club's name – so "הפועל באר שבע" is never given to "הפועל באר יעקב", "אחווה עראבה"
never to "הפועל עירוני עראבה". A candidate searched with no result is stored empty, so it is not searched again.
Usage: python -m scraper.crests_bulk
"""
import json
import os
import re
import time

import requests

from .db import DB

WIKI = "https://he.wikipedia.org/w/api.php"
UA = {"User-Agent": "safa-farraj-app/1.0 (club crest lookup)"}


def wiki(**params):
    for attempt in range(3):
        r = requests.get(WIKI, params={"format": "json", "formatversion": "2", **params}, headers=UA, timeout=30)
        if r.status_code == 429:
            time.sleep(5 * (attempt + 1)); continue
        r.raise_for_status()
        return r.json()
    return {}


def title_key(t: str) -> str:
    """A page title as the app would key it: no '(כדורגל)', no quotes / dots / hyphens, no 'מועדון ספורט'."""
    t = re.sub(r"\([^)]*\)", " ", t)
    t = re.sub(r"(^|\s)(מועדון ספורט|מועדון כדורגל)(?=\s|$)", " ", t)
    t = re.sub(r"[״\"׳'.\-–]", "", t).replace("קריית", "קרית")
    return re.sub(r"\s+", " ", t).strip()


def infobox_image(title: str):
    p = wiki(action="parse", page=title, prop="text|categories", section="0", redirects="1").get("parse") or {}
    html = p.get("text") or ""
    cats = " ".join(c.get("category", "") for c in p.get("categories") or [])
    if "כדורגל" not in html + cats:
        return None
    box = re.search(r'<table[^>]*class="[^"]*infobox[^"]*"[\s\S]*?</table>', html)
    if not box:
        return None
    for m in re.finditer(r'<img[^>]*src="([^"]+)"[^>]*>', box.group(0)):
        w = re.search(r'width="(\d+)"', m.group(0))
        if w and int(w.group(1)) < 50:
            continue
        src = m.group(1)
        if src.startswith("//"):
            src = "https:" + src
        if "wikimedia.org/" not in src or re.search(r"Flag_of|Disambig|Edit-clear", src, re.I):
            continue
        src = re.sub(r"/(\d+)px-", "/120px-", src.replace("&amp;", "&").split("?")[0])
        return src, p.get("title", title)
    return None


def find(cand: str, base: str):
    seen = set()
    for q in ((f"{cand} (כדורגל)", f"{cand} כדורגל") if os.environ.get("THOROUGH") else (f"{cand} כדורגל",)):
        for hit in (wiki(action="query", list="search", srsearch=q, srlimit="6", srnamespace="0").get("query") or {}).get("search", []):
            t = hit["title"]
            if t in seen:
                continue
            seen.add(t)
            # a page of another sport / the women's team ("(כדוריד)", "(כדורגל חופים)", "(כדורגל נשים)") is not the club
            par = re.findall(r"\(([^)]*)\)", t)
            if any(x.strip() != "כדורגל" for x in par):
                continue
            tk = title_key(t)
            # the page's club name must be the start of the name searched, whole words
            if not tk or not (cand == tk or cand.startswith(tk + " ")) or len(tk.split()) < min(2, len(base.split())):
                continue
            img = infobox_image(t)
            if img:
                return img[0], img[1], tk
    return None


def main():
    db = DB()
    queue = json.load(open(os.environ.get("QUEUE") or "scraper/data/crest_queue.json", encoding="utf-8"))
    part = os.environ.get("PART") or ""            # "k/n": only every n-th club, from the k-th (parallel runs)
    if re.fullmatch(r"\d+/\d+", part):
        k, n = map(int, part.split("/"))
        queue = queue[k::n]
    known = {r["key"]: r.get("image_url") for r in db.select("club_crests", "select=key,image_url")}
    found = 0
    for i, item in enumerate(queue):
        base, names = item["base"], item["names"]
        if any(known.get(c) for c in item["cands"]) or item.get("skip"):
            continue
        for c in dict.fromkeys([item["cands"][0], item["cands"][-1]]):
            if c in known and not os.environ.get("RETRY"):   # searched before, nothing
                continue
            try:
                hit = find(c, base)
            except Exception as e:
                print("error", c, e); time.sleep(3); continue
            # found: stored under the club's own name as the page has it ("מכבי נתניה"), so every team of it gets it
            row = {"key": hit[2] if hit else c, "club": names[0][:80], "image_url": hit[0] if hit else None, "page_title": hit[1] if hit else None}
            db.upsert("club_crests", row, "key", returning=False)
            known[row["key"]] = row["image_url"]
            known[c] = row["image_url"]
            if hit:
                found += 1
                print(f"FOUND {base} -> {hit[1]}")
                break
        if i % 50 == 0:
            print(f"... {i}/{len(queue)} · found {found}")
    print(f"done · found {found} of {len(queue)}")


if __name__ == "__main__":
    main()
