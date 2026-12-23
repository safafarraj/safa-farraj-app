"""One-off: fetch a list of URLs (crest sources) slowly, no proxy. Writes out/<i>.<ext> + out/log.tsv."""
import json, os, pathlib, time, requests
out = pathlib.Path("out"); out.mkdir(exist_ok=True)
H = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
     "Accept-Language": "en,he;q=0.8"}
items = json.loads(pathlib.Path(os.environ["URLS"]).read_text())
log = []
for i, it in enumerate(items):
    name, url = (it["name"], it["url"]) if isinstance(it, dict) else (str(i), it)
    try:
        r = requests.get(url, headers=H, timeout=25)
        ct = r.headers.get("content-type", "").split(";")[0]
        ext = {"application/json": "json", "text/html": "html", "image/png": "png", "image/jpeg": "jpg",
               "image/webp": "webp", "image/svg+xml": "svg", "image/gif": "gif"}.get(ct, "bin")
        (out / f"{i}.{ext}").write_bytes(r.content[:5_000_000])
        log.append(f"{i}\t{r.status_code}\t{ct}\t{len(r.content)}\t{name}\t{r.url[:200]}")
    except Exception as e:
        log.append(f"{i}\tERR\t\t0\t{name}\t{e!r:.150}")
    time.sleep(1.0)
(out / "log.tsv").write_text("\n".join(log))
print("\n".join(log[:50]))
