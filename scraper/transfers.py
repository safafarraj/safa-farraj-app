"""Loans from the IFA "השאלות / החלפות / שחרורים" page of the player's team.

The last move of the player in the current season decides: "השאלה" -> on loan (mother club = lending club),
anything later (העברה / שחקן חדש / החזרה …) -> no longer on loan. A newly detected loan marks the player,
opens a "הסכם השאלה" card in his contracts and sends an alert to upload the loan agreement."""
from datetime import datetime


class Transfers:
    def __init__(self, sync, season_id: int, log):
        self.s, self.sid, self.log = sync, season_id, log

    def run(self) -> None:
        pages: dict[int, list[dict]] = {}
        for p in self.s.players:
            tid = p.get("ifa_team_id")
            if not tid:
                continue
            if tid not in pages:
                try:
                    from . import ifa
                    pages[tid] = ifa.parse_transfers(self.s.client.team_transfers(tid, self.sid))
                except Exception as e:
                    self.log(f"transfers page failed for team {tid}: {e}")
                    pages[tid] = []
            rows = sorted([r for r in pages[tid] if r["ifa_player_id"] == p["ifa_player_id"] and r.get("date")],
                          key=lambda r: r["date"])
            self.s.db.update("players", f"id=eq.{p['id']}", {"ifa_transfer_checked_at": datetime.utcnow().isoformat()})
            if not rows:
                continue
            last = rows[-1]
            if "השאל" in (last.get("action") or "") and "החזר" not in (last.get("action") or ""):
                self.loan(p, last)
            elif p.get("loan_start") and str(last["date"]) > str(p["loan_start"]):
                # a later move after the loan we recorded: the loan is over
                self.s.db.update("players", f"id=eq.{p['id']}", {"transfer_status": "permanent", "loan_start": None, "loan_to": None})
                p.update(transfer_status="permanent", loan_start=None)
                self.log(f"loan ended: {p['name']}")

    def loan(self, p: dict, r: dict) -> None:
        start = r["date"].isoformat()
        mother, to = r.get("mother") or r.get("releasing") or "", r.get("receiving") or ""
        if p.get("transfer_status") == "loan" and str(p.get("loan_start") or "") == start:
            return  # already recorded
        upd = {"transfer_status": "loan", "loan_from": mother or p.get("loan_from"), "loan_to": to, "loan_start": start}
        self.s.db.update("players", f"id=eq.{p['id']}", upd)
        p.update(upd)
        # the loan-agreement card: one per loan (an existing card from the same loan is kept)
        have = self.s.db.select("contracts", f"player_id=eq.{p['id']}&contract_type=eq.loan&select=id,start_date,file_path,end_date")
        same = [c for c in have if not c.get("end_date") or c["end_date"] >= start]
        if same:
            if not same[0].get("start_date"):
                self.s.db.update("contracts", f"id=eq.{same[0]['id']}", {"start_date": start, "loan_from_club": mother, "loan_to_club": to})
            has_file = bool(same[0].get("file_path"))
        else:
            self.s.db.upsert("contracts", {"player_id": p["id"], "contract_type": "loan", "start_date": start,
                                           "loan_from_club": mother, "loan_to_club": to, "confirmed": False}, "id", returning=False)
            has_file = False
        self.log(f"loan detected: {p['name']} {mother} -> {to} ({start})")
        if not has_file:
            self.s.notify("loan", f"🔄 השאלה · {p['name']}",
                          f"לפי ההתאחדות הושאל מ{mother} ל{to} ({r['date'].strftime('%d/%m/%Y')}). העלה את הסכם ההשאלה.",
                          f"loan:{p['id']}:{start}", p, f"/player/{p['id']}/contracts")
