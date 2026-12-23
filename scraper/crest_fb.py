"""One-off: for each club, find its Facebook page via Bing and fetch the page's profile picture (Graph API picture
endpoint) for manual review. Input QUEUE json: [[root, query], ...]. Output out/index.json + out/img/*."""
import base64, json, os, pathlib, re, time, urllib.parse as up, requests
out = pathlib.Path("out"); (out / "img").mkdir(parents=True, exist_ok=True)
S = requests.Session()
S.headers.update({"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
                  "Accept-Language": "he-IL,he;q=0.9,en;q=0.7"})
SKIP = {"groups", "events", "watch", "photo", "photos", "public", "pages", "sharer", "share", "hashtag", "story.php", "people", "reel", "marketplace", "login", "profile.php", "permalink.php", "media", "help", "policies"}

def bing(q):
    r = S.get("https://www.bing.com/search", params={"q": q, "setlang": "he", "cc": "IL", "count": 15}, timeout=25)
    res = []
    for m in re.finditer(r'<li class="b_algo".*?<h2[^>]*><a[^>]*href="([^"]+)"[^>]*>(.*?)</a>', r.text, re.S):
        href, title = m.group(1).replace("&amp;", "&"), re.sub("<[^>]+>", "", m.group(2))
        if "bing.com/ck/a" in href:
            u = up.parse_qs(up.urlparse(href).query).get("u", [""])[0]
            if u.startswith("a1"):
                try: href = base64.urlsafe_b64decode(u[2:] + "==").decode("utf-8", "ignore")
                except Exception: pass
        res.append((href, title))
    return res, r.status_code

def fb_page(url):
    p = up.urlparse(url)
    if "facebook.com" not in p.netloc: return None
    parts = [x for x in p.path.split("/") if x]
    if p.path.startswith("/profile.php"):
        i = up.parse_qs(p.query).get("id", [""])[0]; return i or None
    if not parts: return None
    if parts[0] == "p" and len(parts) > 1:      # /p/Name-123456/
        m = re.search(r"(\d{6,})$", parts[1]); return m.group(1) if m else None
    if parts[0] == "pages" and len(parts) > 2 and parts[-1].isdigit(): return parts[-1]
    if parts[0].lower() in SKIP: return None
    return parts[0]

queue = json.loads(pathlib.Path(os.environ["QUEUE"]).read_text())
part = os.environ.get("PART") or ""
if part:
    k, n = map(int, part.split("/")); queue = queue[k - 1::n]
rows = []
for root, q in queue:
    try:
        res, st = bing(f"{q} כדורגל site:facebook.com")
    except Exception as e:
        rows.append({"root": root, "err": repr(e)[:100]}); continue
    pages = []
    for href, title in res:
        pg = fb_page(href)
        if pg and pg not in [x[0] for x in pages]: pages.append((pg, title, href))
    row = {"root": root, "q": q, "status": st, "cands": []}
    for pg, title, href in pages[:3]:
        c = {"page": pg, "title": title[:120], "url": href[:200]}
        try:
            x = S.get(f"https://graph.facebook.com/{up.quote(pg)}/picture", params={"type": "large", "width": 300, "height": 300}, timeout=25)
            if x.ok and x.headers.get("content-type", "").startswith("image/") and len(x.content) > 1500:
                fn = f"img/{len(rows)}_{len(row['cands'])}.jpg"; (out / fn).write_bytes(x.content); c["file"] = fn
            else:
                c["pic"] = x.status_code
        except Exception as e:
            c["pic"] = repr(e)[:80]
        row["cands"].append(c); time.sleep(0.5)
    rows.append(row)
    time.sleep(2.5)
(out / "index.json").write_text(json.dumps(rows, ensure_ascii=False, indent=0))
print(len(rows), "clubs,", sum(1 for r in rows for c in r.get("cands", []) if c.get("file")), "pictures")
