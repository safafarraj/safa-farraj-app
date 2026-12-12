"""Build a player's highlights video: a short title intro (photo, name, position, year, team) followed by all of
his clips from the app, joined into one MP4 and uploaded to the public "highlights" bucket under the profile's
unguessable token. Run by .github/workflows/highlights.yml (ffmpeg is on the GitHub runner).

    python -m scraper.highlights <player_id>
"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

from PIL import Image, ImageDraw, ImageFont, ImageOps

from .db import DB

W, H, FPS = 1280, 720, 30
BG, LIME, WHITE, MUTED = (11, 19, 15), (212, 240, 67), (242, 245, 240), (159, 176, 166)
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
FONT_B = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
MAX_CLIPS = 25
# clips are grouped: all goals, then all assists, then the good actions (older types count as good actions)
GROUPS = [("שער", "GOALS"), ("בישול", "ASSISTS"), ("פעולה טובה", "BEST MOMENTS")]


def group_of(action: str | None) -> str:
    return action if action in ("שער", "בישול") else "פעולה טובה"


def title_card(path: str, text: str, count: int) -> None:
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    f = ImageFont.truetype(FONT_B, 92)
    tw = d.textlength(text, font=f)
    d.text(((W - tw) / 2, H / 2 - 118), text, font=f, fill=LIME)
    sub = f"{count} clip{'s' if count != 1 else ''}"
    f2 = ImageFont.truetype(FONT, 34)
    d.text(((W - d.textlength(sub, font=f2)) / 2, H / 2 + 40), sub, font=f2, fill=MUTED)
    d.rectangle([W / 2 - 60, H / 2 + 16, W / 2 + 60, H / 2 + 22], fill=LIME)
    im.save(path)


def ff(*args: str) -> None:
    r = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(r.stderr[-600:])


def fit(draw: ImageDraw.ImageDraw, text: str, font_path: str, size: int, max_w: int) -> ImageFont.FreeTypeFont:
    while size > 18:
        f = ImageFont.truetype(font_path, size)
        if draw.textlength(text, font=f) <= max_w:
            return f
        size -= 2
    return ImageFont.truetype(font_path, size)


def intro_image(path: str, prof: dict, player: dict, photo: bytes | None) -> None:
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    d.rectangle([0, H - 10, W, H], fill=LIME)
    x = 90
    if photo:
        try:
            ph = Image.open(__import__("io").BytesIO(photo)).convert("RGB")
            ph = ImageOps.fit(ph, (330, 420))
            mask = Image.new("L", ph.size, 0)
            ImageDraw.Draw(mask).rounded_rectangle([0, 0, *ph.size], 28, fill=255)
            im.paste(ph, (90, (H - 420) // 2), mask)
            x = 90 + 330 + 70
        except Exception:
            pass
    max_w = W - x - 80
    name = prof.get("name_en") or player["name"]
    year = (player.get("birth_date") or "")[:4] or (player.get("birth_month_year") or "")[-4:]
    lines = [
        (name, FONT_B, 76, WHITE),
        (prof.get("pos_long") or prof.get("pos_short") or "", FONT_B, 34, LIME),
        (" · ".join(x for x in [year, prof.get("nationality_en")] if x), FONT, 32, MUTED),
        (prof.get("team_en") or "", FONT, 34, WHITE),
    ]
    y = 205 if photo else 235
    for text, fp, size, color in lines:
        if not text:
            continue
        f = fit(d, text, fp, size, max_w)
        d.text((x, y), text, font=f, fill=color)
        y += int(size * 1.45)
    season = prof.get("season_label")
    tag = f"HIGHLIGHTS {season}" if season else "HIGHLIGHTS"
    f = ImageFont.truetype(FONT_B, 26)
    tw = d.textlength(tag, font=f)
    d.rounded_rectangle([x, y + 18, x + tw + 36, y + 18 + 50], 25, fill=LIME)
    d.text((x + 18, y + 27), tag, font=f, fill=BG)
    im.save(path)


def main(pid: int) -> None:
    db = DB()
    prof = (db.select("player_profiles", f"player_id=eq.{pid}&select=*") or [None])[0]
    player = db.select("players", f"id=eq.{pid}&select=id,name,birth_date,birth_month_year")[0]
    if not prof:
        raise SystemExit("no profile")
    db.update("player_profiles", f"player_id=eq.{pid}", {"highlights_status": "working", "highlights_error": None})
    try:
        clips = db.select("media", f"player_id=eq.{pid}&media_type=eq.video&select=file_path,taken_on,id,action_type&order=taken_on.desc.nullslast,id.desc")
        chosen = prof.get("highlight_clip_ids")
        if chosen:  # the agent picked clips (by season and one by one) – only those
            keep = set(chosen)
            clips = [c for c in clips if c["id"] in keep]
        built_ids = sorted(c["id"] for c in clips)   # what the video is made of: the app compares it with the current choice
        order = {g: i for i, (g, _) in enumerate(GROUPS)}
        clips = sorted(clips, key=lambda c: order[group_of(c.get("action_type"))])[:MAX_CLIPS]  # stable: newest first in a group
        if not clips:
            raise RuntimeError("אין סרטונים לשחקן")
        storage = db.base.replace("/rest/v1", "/storage/v1")
        tmp = tempfile.mkdtemp()
        photo = None
        for path in [prof.get("photo_path"), f"ifa/{pid}.jpg"]:
            if not path:
                continue
            r = db.s.get(f"{storage}/object/media/{path}")
            if r.status_code == 200 and len(r.content) > 500:
                photo = r.content
                break
        intro_png = os.path.join(tmp, "intro.png")
        intro_image(intro_png, prof, player, photo)
        parts = [os.path.join(tmp, "p000.mp4")]
        vf = f"scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black,fps={FPS},format=yuv420p,setsar=1"
        enc = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "27", "-pix_fmt", "yuv420p", "-an"]
        ff("-loop", "1", "-t", "3.2", "-i", intro_png, "-vf", f"fps={FPS},format=yuv420p,fade=t=in:st=0:d=0.4,fade=t=out:st=2.8:d=0.4", *enc, parts[0])
        ok = 0
        current = None
        for i, c in enumerate(clips, 1):
            g = group_of(c.get("action_type"))
            if g != current:  # a short title card before each group
                current = g
                n = sum(1 for x in clips if group_of(x.get("action_type")) == g)
                card = os.path.join(tmp, f"t{i:03d}.png")
                title_card(card, dict(GROUPS)[g], n)
                tout = os.path.join(tmp, f"p{i:03d}a.mp4")
                ff("-loop", "1", "-t", "1.4", "-i", card, "-vf", f"fps={FPS},format=yuv420p,fade=t=in:st=0:d=0.25,fade=t=out:st=1.15:d=0.25", *enc, tout)
                parts.append(tout)
            src = os.path.join(tmp, f"src{i}")
            r = db.s.get(f"{storage}/object/media/{c['file_path']}")
            if r.status_code != 200:
                continue
            open(src, "wb").write(r.content)
            pr = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_side_data=rotation:stream_tags=rotate",
                                 "-of", "json", src], capture_output=True, text=True).stdout
            print("probe", c["id"], pr.replace("\n", " ")[:300])
            out = os.path.join(tmp, f"p{i:03d}b.mp4")
            try:
                ff("-i", src, "-vf", vf, *enc, out)
                parts.append(out)
                ok += 1
            except RuntimeError as e:  # one broken clip does not stop the video
                print("skip clip", c["file_path"], e)
        if not ok:
            raise RuntimeError("לא הצלחתי לקרוא אף סרטון")
        lst = os.path.join(tmp, "list.txt")
        open(lst, "w").write("".join(f"file '{p}'\n" for p in parts))
        final = os.path.join(tmp, "highlights.mp4")
        ff("-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", "-movflags", "+faststart", final)
        size = os.path.getsize(final)
        if size > 50 * 1024 * 1024:
            raise RuntimeError("הסרטון גדול מ-50MB – כדאי להעלות פחות או קצרים יותר")
        if os.environ.get("SNAP_DIR"):   # frames for checking the result (workflow artifact)
            os.makedirs(os.environ["SNAP_DIR"], exist_ok=True)
            for t in (1, 4, 6, 9, 14):
                subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-ss", str(t), "-i", final, "-frames:v", "1", os.path.join(os.environ["SNAP_DIR"], f"t{t:02d}.jpg")])
        name = f"{prof['token']}.mp4"
        db.upload("highlights", name, open(final, "rb").read(), "video/mp4")
        db.update("player_profiles", f"player_id=eq.{pid}", {
            "highlights_status": "ready", "highlights_path": name, "highlights_clips": ok, "highlights_built_ids": built_ids,
            "highlights_updated_at": datetime.now(timezone.utc).isoformat()})
        print(f"done: {ok} clips, {size / 1e6:.1f} MB")
    except Exception as e:
        db.update("player_profiles", f"player_id=eq.{pid}", {"highlights_status": "error", "highlights_error": str(e)[:300]})
        raise


if __name__ == "__main__":
    main(int(sys.argv[1]))
