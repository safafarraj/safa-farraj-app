"""Club logos from the IFA site: each team page shows its club's logo. Usage:
  python -m scraper.team_logos probe <team_id>        -> print every image on the page
  python -m scraper.team_logos save                   -> logos of all teams the app shows, into the team_logos table
"""
import re
import sys

from . import ifa

SEASON = 28


def images(html: str) -> list[str]:
    return re.findall(r'<img[^>]*\ssrc="([^"]+)"', html, re.I) + re.findall(r'url\(["\']?([^)"\']+\.(?:png|jpg|jpeg|svg|gif)[^)"\']*)', html, re.I)


if __name__ == "__main__":
    c = ifa.IFAClient()
    if sys.argv[1] == "probe":
        h = c.get(f"/team-details/?season_id={SEASON}&team_id={sys.argv[2]}")
        for s in dict.fromkeys(images(h)):
            print("IMG", s)
        for m in re.finditer(r"(?i)(logo|semel|סמל)", h):
            print("CTX", re.sub(r"\s+", " ", h[max(0, m.start() - 200): m.start() + 200]))
