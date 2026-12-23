"""One-off: crests of Israeli football clubs from English Wikipedia + Wikidata (official APIs).
Writes out/index.json [{src,title,he,label,img,file}] and out/img/<n>.<ext> thumbnails for review."""
import json, pathlib, re, time, requests
out = pathlib.Path("out"); (out / "img").mkdir(parents=True, exist_ok=True)
S = requests.Session(); S.headers["User-Agent"] = "SF-agents-app crest review (github.com/safafarraj/safa-farraj-app)"
API = "https://en.wikipedia.org/w/api.php"

def q(**p):
    p.update(format="json", formatversion=2)
    for k in range(6):
        time.sleep(1.0)
        r = S.get(API, params=p, timeout=30)
        if r.ok: return r.json()
        time.sleep(int(r.headers.get("retry-after") or 0) or 10 * (k + 1))
    r.raise_for_status()

titles = set()
# 1) every member of the Israeli football club categories (2 levels)
cats, seen = ["Category:Football clubs in Israel"], set()
for depth in range(3):
    nxt = []
    for c in cats:
        if c in seen: continue
        seen.add(c); cont = {}
        while True:
            d = q(action="query", list="categorymembers", cmtitle=c, cmlimit=500, **cont)
            for m in d["query"]["categorymembers"]:
                if m["ns"] == 14 and re.search(r"football clubs|clubs in", m["title"], re.I): nxt.append(m["title"])
                elif m["ns"] == 0: titles.add(m["title"])
            if "continue" not in d: break
            cont = {"cmcontinue": d["continue"]["cmcontinue"]}
    cats = nxt
# 2) links from the list page
cont = {}
while True:
    d = q(action="query", prop="links", titles="List of football clubs in Israel", pllimit=500, plnamespace=0, **cont)
    for pg in d["query"]["pages"]:
        for l in pg.get("links", []): titles.add(l["title"])
    if "continue" not in d: break
    cont = {"plcontinue": d["continue"]["plcontinue"]}
print("titles", len(titles))
rows = []
T = sorted(titles)
for i in range(0, len(T), 50):
    d = q(action="query", titles="|".join(T[i:i+50]), prop="pageimages|langlinks", piprop="thumbnail|name",
          pithumbsize=240, pilicense="any", lllang="he", redirects=1)
    for pg in d["query"]["pages"]:
        th = (pg.get("thumbnail") or {}).get("source")
        if not th: continue
        he = (pg.get("langlinks") or [{}])[0].get("title", "")
        rows.append({"src": "enwiki", "title": pg["title"], "he": he, "img": th, "name": pg.get("pageimage", "")})
# 3) Wikidata: Israeli association football clubs with a logo
sp = """SELECT ?c ?he ?en ?logo WHERE { ?c wdt:P31/wdt:P279* wd:Q476028; wdt:P17 wd:Q801; wdt:P154 ?logo.
 OPTIONAL{?c rdfs:label ?he FILTER(lang(?he)='he')} OPTIONAL{?c rdfs:label ?en FILTER(lang(?en)='en')} }"""
try:
    r = S.get("https://query.wikidata.org/sparql", params={"query": sp, "format": "json"}, timeout=90)
    for b in r.json()["results"]["bindings"]:
        f = b["logo"]["value"].rsplit("/", 1)[-1]
        rows.append({"src": "wikidata", "title": b.get("en", {}).get("value", ""), "he": b.get("he", {}).get("value", ""),
                     "img": f"https://commons.wikimedia.org/wiki/Special:FilePath/{f}?width=240", "name": f})
except Exception as e:
    print("wikidata", e)
for n, r in enumerate(rows):
    try:
        x = S.get(r["img"], timeout=30)
        ext = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp"}.get(x.headers.get("content-type", "").split(";")[0], "bin")
        if x.ok:
            (out / "img" / f"{n}.{ext}").write_bytes(x.content); r["file"] = f"img/{n}.{ext}"
    except Exception as e:
        r["err"] = repr(e)[:100]
    time.sleep(1.0)
(out / "index.json").write_text(json.dumps(rows, ensure_ascii=False, indent=0))
print("rows", len(rows), "files", sum(1 for r in rows if r.get("file")))
