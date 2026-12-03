"""Load the IFA regulation PDFs (regs/*.pdf, see regs/sources.txt) into reg_chunks: one row per section
(long sections split by sub-section), with regulation, chapter, section number, margin heading and page."""
import re, json, subprocess, os, sys
from .db import DB
NAMES = {'rishom': 'תקנון הרישום', 'ktinim': 'תקנון מעמד והעברות שחקנים קטינים', 'sochnim': 'תקנון סוכני כדורגל',
         'bakara': 'תקנון בקרת התקציבים', 'ligaa': "תקנון פיקוח ובקרה ליגה א'", 'mahloket': 'תקנון המוסד ליישוב מחלוקות'}
BIDI = re.compile('[‎‏‪-‮⁦-⁩]')
def norm_line(line):
    # "( .25א)" anywhere in the line: section 25, sub-section (א); the margin heading is the short part
    m = re.search(r'\(\s?\.(\d{1,3})\s?\d?([א-ת])\)', line)
    if m:
        rest = (line[:m.start()] + '   ' + line[m.end():]).strip()
        parts = [x.strip() for x in re.split(r'\s{3,}', rest) if x.strip()]
        if parts:
            body = max(parts, key=len)
            head = ' '.join(x for x in parts if x is not body and len(x) <= 30)
            return f"§{m.group(1)}|{head}|({m.group(2)}) " + body
    # "body   .7   heading"  (number in the margin column, heading after it)
    m = re.match(r'^(.*?\S)\s{2,}(?:\([א-ת]\)\s+)?\.(\d{1,3})(?:\s{2,}(.+))?$', line)
    if m and not re.search(r'[\d(]$', m.group(1)):
        sub = re.search(r'\s{2,}(\([א-ת]\))\s+\.\d', line)
        return f"§{m.group(2)}|{(m.group(3) or '').strip()}|" + (sub.group(1) + ' ' if sub else '') + m.group(1).strip()
    # "body   heading .9"
    m = re.match(r'^(.*?\S)\s{3,}([^\s].{1,40}?)\s*\.(\d{1,3})$', line)
    if m: return f"§{m.group(3)}|{m.group(2).strip()}|" + m.group(1).strip()
    # ".10בכפוף ...   heading"
    m = re.match(r'^\s*\.(\d{1,3})\s*([^\d\s].*?)(?:\s{3,}(.{2,30}))?$', line)
    if m: return f"§{m.group(1)}|{(m.group(3) or '').strip()}|" + m.group(2).strip()
    # "heading .12 body ..." (heading before the number)
    m = re.match(r'^(.{2,25}?)\s+\.(\d{1,3})\s*([^\d\s].*)$', line.strip())
    if m and len(m.group(1).split()) <= 4: return f"§{m.group(2)}|{m.group(1).strip()}|" + m.group(3).strip()
    return None
def parse(code, path):
    pages = subprocess.run(['pdftotext', '-layout', path, '-'], capture_output=True, text=True).stdout.split('\f')
    chunks, cur, chapter, appendix, cols, sub = [], None, '', '', None, ''
    def new(sec, head, page):
        return {'reg': code, 'reg_name': NAMES[code], 'chapter': chapter, 'section': sec, 'title': head, 'page': page, 'text': ''}
    for pno, page in enumerate(pages, 1):
        for raw in page.split('\n'):
            line = BIDI.sub('', raw).rstrip(); s = line.strip()
            if not s or re.fullmatch(r'\d+', s): continue
            if re.search(r'\.{5,}', s): continue  # table of contents line (dot leaders)
            if re.match(r'^תקנון .*(גרסת|עדכון).*\d+$', s) or re.match(r'^\d+\s*תיקון מס', s) or re.search(r"תיקון מס'.*20\d\d\.?$", s) and len(s) < 60: continue
            m = re.match(r'^(פרק\s*:?\s*\d+\s*:?.*|נספח\s+\S+.*|(ה)?תוספת\s+\S+.*)$', s)
            # a heading stands alone; a body line that merely mentions an appendix has punctuation ("התוספת הראשונה); (64ב)…")
            if m and len(s) < 90 and not re.search(r'[;,]', s):
                chapter = re.sub(r'\s+', ' ', re.sub(r'\s*\d+$', '', s))
                # appendices number their own paragraphs: never call them sections (a table of contents before
                # the first section also lists the appendices – that is not where they start)
                if re.match(r'^(נספח|(ה)?תוספת)', chapter) and any(c['section'].isdigit() for c in chunks):
                    appendix = re.split(r'\s+[–-]\s+|\(', chapter)[0].strip(); sub = ''
                cur = new('', '', pno); chunks.append(cur); cur['text'] = chapter; continue
            # tables "סך הכול 17 16 … 12" + rows "₪ 187,500 ₪ 58,250 … קטגוריה 1": spell every cell out
            if re.fullmatch(r'סך הכול(\s+\d{1,2}){2,}', s):
                cols = ['סך הכול'] + [f'גיל {x}' for x in s.split()[2:]]
                if cur is not None: cur['text'] += '\n(טבלה)'
                continue
            if cols and '₪' in s:
                vals = re.findall(r'\d{1,3}(?:,\d{3})+', s)
                lm = re.search(r'\d{1,3}(?:,\d{3})+\s*₪?\s*([^\d₪,\s][^₪]*)$', s)
                label = lm.group(1).strip() if lm else ''
                if len(vals) == len(cols) and label and cur is not None:
                    cur['text'] += f'\n{label}: ' + ', '.join(f'{c} – {v} ₪' for c, v in reversed(list(zip(cols, vals))))
                    continue
            elif cols: cols = None
            # a heading inside an appendix ("אופן חישוב הפיצוי בגילים 12 עד 15"): the paragraphs after it belong to it
            if appendix and re.match(r'^(אופן חישוב|הוראות כלליות|מענק השתלבות|מענק סולידריות|פיצוי בגין)', s) and len(s) < 70 and not s.endswith('.'):
                sub = re.sub(r'(\d)(עד)', r'\1 \2', re.sub(r'\s+', ' ', s)); cur = new('', '', pno); chunks.append(cur); cur['text'] = sub; cur['section'] = f'{appendix} – {sub}'; continue
            n = norm_line(line)
            if n:
                sec, head, body = n[1:].split('|', 2)
                if appendix: sec = f"{appendix}{' – ' + sub if sub else ''}, פסקה {sec}"
                if sub: body = f'[{sub}] ' + body
                cur = new(sec, head, pno); chunks.append(cur); cur['text'] = body; continue
            if cur is None: cur = new('', '', pno); chunks.append(cur)
            cur['text'] += '\n' + re.sub(r'\s{2,}', '  ', s)
    out = []
    for c in chunks:
        t = c['text'].strip()
        if len(t) < 15: continue
        parts = [t] if len(t) <= 1800 else re.split(r'\n(?=\([א-ת]{1,2}\))', t)
        buf = ''
        for p in parts:
            if buf and len(buf) + len(p) > 1600:
                out.append({**c, 'text': buf}); buf = ''
            buf = (buf + '\n' + p).strip()
        if buf: out.append({**c, 'text': buf})
    return out

def main():
    db = DB()
    # regulations no longer in the list are removed from the app
    db.delete('reg_chunks', 'reg=not.in.(' + ','.join(NAMES) + ')')
    urls = {}
    for line in open('regs/sources.txt'):
        parts = line.split()
        if len(parts) >= 2: urls[parts[0]] = parts[1]
    for code in NAMES:
        path = f'regs/{code}.pdf'
        if not os.path.exists(path):
            print('missing', path); continue
        rows = parse(code, path)
        if len(rows) < 10:
            print(code, 'too few sections, keeping the old text'); continue
        # keep the topic line of every section whose text did not change (the index is built once by the bot)
        old = {(o['section'], (o['text'] or '')[:300]): o['summary'] for o in db.select('reg_chunks', f'select=section,text,summary&reg=eq.{code}&summary=not.is.null')}
        for r in rows:
            r['url'] = urls.get(code)
            r['summary'] = old.get((r['section'], r['text'][:300]))
        db.delete('reg_chunks', f'reg=eq.{code}')
        for i in range(0, len(rows), 100):
            db.upsert('reg_chunks', rows[i:i + 100], on_conflict='id', returning=False)
        print(code, len(rows), 'sections')

if __name__ == '__main__':
    main()
