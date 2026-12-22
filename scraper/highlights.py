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


def title_card(path: str, text: str) -> None:
    """A short card before each group: just its name (GOALS / ASSISTS / BEST MOMENTS)."""
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    f = fit(d, text, FONT_B, 110 if W > H else 96, W - 120)
    tw = d.textlength(text, font=f)
    d.text(((W - tw) / 2, H / 2 - 80), text, font=f, fill=LIME)
    d.rectangle([W / 2 - 70, H / 2 + 60, W / 2 + 70, H / 2 + 68], fill=LIME)
    im.save(path)


def probe_size(path: str) -> tuple[int, int]:
    """Width and height as the clip is shown (a phone clip stored sideways with a rotation flag counts as upright)."""
    import json
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                        "stream=width,height:stream_side_data=rotation:stream_tags=rotate", "-of", "json", path], capture_output=True, text=True)
    try:
        st = json.loads(r.stdout)["streams"][0]
        w, h = int(st["width"]), int(st["height"])
        rot = abs(int(float((st.get("tags") or {}).get("rotate") or next((x.get("rotation") for x in st.get("side_data_list") or [] if "rotation" in x), 0) or 0)))
        return (h, w) if rot % 180 == 90 else (w, h)
    except (KeyError, IndexError, ValueError):
        return 0, 0


def probe_dur(path: str) -> float:
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path], capture_output=True, text=True)
    try:
        return max(0.0, float(r.stdout.strip()))
    except ValueError:
        return 0.0


# storage takes a file of up to 50MB (Supabase's limit, free plan): the video is made to fit, whatever the clips
LIMIT = 50 * 1024 * 1024
BUDGET = 46 * 1024 * 1024   # room for the mp4 container and the encoder overshooting a little


def kbps_for(seconds: float, budget: int = BUDGET) -> int:
    """The video bitrate that keeps that many seconds inside the budget: at most 2500k (sharp on a phone), at least 450k."""
    if seconds <= 0:
        return 2500
    return int(max(450, min(2500, budget * 8 / seconds / 1000 * 0.93)))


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
    """The opening card, in English: photo, name, position, team, year of birth, strong foot."""
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    d.rectangle([0, H - 12, W, H], fill=LIME)
    name = prof.get("name_en") or player["name"]
    year = (player.get("birth_date") or "")[:4] or (player.get("birth_month_year") or "")[-4:]
    lines = [
        (name, FONT_B, 84, WHITE),
        (f"{prof['pos_long']} ({prof['pos_short']})" if prof.get("pos_long") and prof.get("pos_short") else prof.get("pos_long") or prof.get("pos_short") or "", FONT_B, 46, LIME),
        (prof.get("team_en") or "", FONT_B, 40, WHITE),
        (prof.get("league_en") or "", FONT, 32, MUTED),
        (" · ".join(x for x in [year and f"Born {year}", prof.get("nationality_en")] if x), FONT, 34, MUTED),
        (prof.get("foot_en") and f"{prof['foot_en']} foot", FONT, 34, MUTED),
    ]
    ph = None
    if photo:
        try:
            ph = Image.open(__import__("io").BytesIO(photo)).convert("RGB")
        except Exception:
            ph = None
    portrait = H > W
    if portrait:   # photo on top, the details under it, centred
        y = 110
        if ph:
            pw, phh = 440, 550
            ph = ImageOps.fit(ph, (pw, phh))
            mask = Image.new("L", ph.size, 0)
            ImageDraw.Draw(mask).rounded_rectangle([0, 0, *ph.size], 36, fill=255)
            im.paste(ph, ((W - pw) // 2, y), mask)
            y += phh + 55
        else:
            y = 460
        for text, fp, size, color in lines:
            if not text:
                continue
            f = fit(d, text, fp, size, W - 100)
            d.text(((W - d.textlength(text, font=f)) / 2, y), text, font=f, fill=color)
            y += int(size * 1.5)
        x0 = None
    else:          # photo on the left, the details beside it
        x = 90
        if ph:
            ph = ImageOps.fit(ph, (330, 420))
            mask = Image.new("L", ph.size, 0)
            ImageDraw.Draw(mask).rounded_rectangle([0, 0, *ph.size], 28, fill=255)
            im.paste(ph, (90, (H - 420) // 2), mask)
            x = 90 + 330 + 70
        y = 120
        for text, fp, size, color in lines:
            if not text:
                continue
            f = fit(d, text, fp, int(size * 0.85), W - x - 80)
            d.text((x, y), text, font=f, fill=color)
            y += int(size * 0.85 * 1.45)
        x0 = x
    season = prof.get("season_label")
    tag = f"HIGHLIGHTS {season}" if season else "HIGHLIGHTS"
    f = ImageFont.truetype(FONT_B, 30)
    tw = d.textlength(tag, font=f)
    tx = (W - tw - 40) / 2 if x0 is None else x0
    d.rounded_rectangle([tx, y + 24, tx + tw + 40, y + 24 + 58], 29, fill=LIME)
    d.text((tx + 20, y + 35), tag, font=f, fill=BG)
    im.save(path)


def main(pid: int) -> None:
    db = DB()
    prof = (db.select("player_profiles", f"player_id=eq.{pid}&select=*") or [None])[0]
    player = db.select("players", f"id=eq.{pid}&select=id,name,birth_date,birth_month_year,agent_id,kind")[0]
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
        # download the clips first: their shape decides the video's shape (phone clips → an upright video that fills the phone)
        srcs = []
        for i, c in enumerate(clips, 1):
            r = db.s.get(f"{storage}/object/media/{c['file_path']}")
            if r.status_code != 200:
                continue
            src = os.path.join(tmp, f"src{i}")
            open(src, "wb").write(r.content)
            w, h = probe_size(src)
            print("clip", c["id"], w, "x", h)
            srcs.append((c, src, w, h))
        if not srcs:
            raise RuntimeError("לא הצלחתי לקרוא אף סרטון")
        upright = sum(1 for _, _, w, h in srcs if h > w) * 2 >= len(srcs)
        global W, H
        W, H = (720, 1280) if upright else (1280, 720)
        intro_png = os.path.join(tmp, "intro.png")
        intro_image(intro_png, prof, player, photo)
        parts = [os.path.join(tmp, "p000.mp4")]
        # each clip fills the frame: as large as it fits, on a blurred copy of itself (no small box on black)
        fc = (f"[0:v]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},boxblur=24:2,eq=brightness=-0.10[bg];"
              f"[0:v]scale={W}:{H}:force_original_aspect_ratio=decrease:flags=lanczos[fg];"
              f"[bg][fg]overlay=(W-w)/2:(H-h)/2,fps={FPS},format=yuv420p,setsar=1[v]")
        # sharp on a phone, light enough to open fast from a WhatsApp link (≈2.5 Mbit/s at most) – and, with many or long
        # clips, a lower ceiling so the whole video stays under the 50MB storage limit
        total = 3.6 + sum(probe_dur(src) for _, src, _, _ in srcs) + 1.4 * len({group_of(c.get("action_type")) for c, *_ in srcs})
        kb = kbps_for(total)
        print(f"length {total:.0f}s -> up to {kb}k")
        enc = ["-c:v", "libx264", "-preset", "medium", "-crf", "23", "-maxrate", f"{kb}k", "-bufsize", f"{kb * 2}k", "-profile:v", "high", "-pix_fmt", "yuv420p", "-an"]
        ff("-loop", "1", "-t", "3.6", "-i", intro_png, "-vf", f"fps={FPS},format=yuv420p,fade=t=in:st=0:d=0.4,fade=t=out:st=3.2:d=0.4", *enc, parts[0])
        ok = 0
        current = None
        for i, (c, src, w, h) in enumerate(srcs, 1):
            g = group_of(c.get("action_type"))
            if g != current:  # a short title card before each group: GOALS / ASSISTS / BEST MOMENTS
                current = g
                card = os.path.join(tmp, f"t{i:03d}.png")
                title_card(card, dict(GROUPS)[g])
                tout = os.path.join(tmp, f"p{i:03d}a.mp4")
                ff("-loop", "1", "-t", "1.4", "-i", card, "-vf", f"fps={FPS},format=yuv420p,fade=t=in:st=0:d=0.25,fade=t=out:st=1.15:d=0.25", *enc, tout)
                parts.append(tout)
            out = os.path.join(tmp, f"p{i:03d}b.mp4")
            try:
                ff("-i", src, "-filter_complex", fc, "-map", "[v]", *enc, out)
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
        # still too big (the encoder overshot): squeeze the joined video to a bitrate that fits, up to 3 times
        for attempt in range(3):
            if size <= LIMIT:
                break
            dur = probe_dur(final) or total
            kb = kbps_for(dur, int(BUDGET * (0.9 - 0.12 * attempt)))
            print(f"{size / 1e6:.1f} MB is over the limit -> again at {kb}k")
            small = os.path.join(tmp, f"small{attempt}.mp4")
            ff("-i", final, "-c:v", "libx264", "-preset", "medium", "-b:v", f"{kb}k", "-maxrate", f"{kb}k", "-bufsize", f"{kb * 2}k",
               "-profile:v", "high", "-pix_fmt", "yuv420p", "-an", "-movflags", "+faststart", small)
            final, size = small, os.path.getsize(small)
        if size > LIMIT:
            raise RuntimeError("הסרטון ארוך מדי גם אחרי הקטנה – כדאי לבחור פחות קטעים")
        name = f"{prof['token']}.mp4"
        db.upload("highlights", name, open(final, "rb").read(), "video/mp4")
        db.update("player_profiles", f"player_id=eq.{pid}", {
            "highlights_status": "ready", "highlights_path": name, "highlights_clips": ok, "highlights_built_ids": built_ids,
            "highlights_updated_at": datetime.now(timezone.utc).isoformat()})
        print(f"done: {ok} clips, {size / 1e6:.1f} MB")
        tell(db, player, "🎬 " + player["name"] + " · הפרופיל מוכן לשליחה",
             "סרטון ההיילייטס מוכן – לחיצה פותחת את מסך השליחה", "ready")
    except Exception as e:
        db.update("player_profiles", f"player_id=eq.{pid}", {"highlights_status": "error", "highlights_error": str(e)[:300]})
        tell(db, player, "⚠️ " + player["name"] + " · הכנת הפרופיל נכשלה", str(e)[:200] + " · אפשר לנסות שוב ממסך הפרופיל", "error")
        raise


def tell(db, player: dict, title: str, body: str, what: str) -> None:
    """The agent is told when the video is ready (or failed), also when he closed the app while it was being made.
    scheduled_for = now: the push-send function sends it within a minute."""
    try:
        now = datetime.now(timezone.utc).isoformat()
        db.insert_ignore("notifications", {
            "kind": "profile_ready", "title": title, "body": body, "url": f"/share/{player['id']}",
            "dedupe_key": f"profile:{player['id']}:{what}:{now}", "player_id": player["id"], "agent_id": player.get("agent_id"),
            "audience": player.get("kind") or "mine", "scheduled_for": now, "payload": {"status": what}}, "agent_id,dedupe_key")
    except Exception as e:  # the video itself is what matters
        print("notify failed:", e)


if __name__ == "__main__":
    main(int(sys.argv[1]))
