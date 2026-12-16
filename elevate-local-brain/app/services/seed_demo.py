"""Generates generic synthetic consulting demo files (.docx, .xlsx, .pdf)."""
from __future__ import annotations

from pathlib import Path

from docx import Document
from docx.shared import Pt, RGBColor
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.worksheet.datavalidation import DataValidation

from .. import config


# ------------------------------------------------------------------ minimal PDF writer
def _pdf_escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def make_pdf(pages: list[list[str]], title: str = "Document") -> bytes:
    """Zero-dependency PDF 1.4 writer: Helvetica text, one line per string, multi-page."""
    objs: list[bytes] = []
    n_pages = len(pages)
    # 1 catalog, 2 pages, 3 font, 4 info, then (page, content) pairs
    page_ids = [5 + i * 2 for i in range(n_pages)]
    objs.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objs.append(f"<< /Type /Pages /Kids [{' '.join(f'{p} 0 R' for p in page_ids)}] /Count {n_pages} >>".encode())
    objs.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    objs.append(f"<< /Title ({_pdf_escape(title)}) /Producer ({_pdf_escape(config.APP_NAME)}) >>".encode("cp1252", "replace"))
    for i, lines in enumerate(pages):
        ops = ["BT", "/F1 11 Tf", "15 TL", "56 790 Td"]
        for j, line in enumerate(lines):
            if j == 0:
                ops += ["/F1 15 Tf", f"({_pdf_escape(line)}) Tj", "/F1 11 Tf", "T*", "T*"]
            else:
                ops += [f"({_pdf_escape(line)}) Tj", "T*"]
        ops.append("ET")
        stream = "\n".join(ops).encode("cp1252", "replace")
        objs.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
                    f"/Resources << /Font << /F1 3 0 R >> >> /Contents {page_ids[i] + 1} 0 R >>".encode())
        objs.append(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream")
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for k, body in enumerate(objs, start=1):
        offsets.append(len(out))
        out += f"{k} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R /Info 4 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


# ------------------------------------------------------------------ content
PROPOSAL = [
    ("Title", "AI Readiness Program — Proposal for Example Water"),
    ("Normal", f"Prepared by {config.APP_NAME}, Level 9, 100 Example Street, Example City. Version 0.7 (draft for partner review)."),
    ("Heading 1", "1. Executive Summary"),
    ("Normal", f"Example Water has asked {config.APP_NAME} to assess its readiness to adopt generative AI across customer operations, asset management and corporate services. We propose a twelve-week AI Readiness Program that scores readiness at Sector, Organisation and Team levels and produces a prioritised Decision Register."),
    ("Normal", "The program is designed to respect the relevant government's information classification framework and keeps all sensitive asset data on-premises throughout the engagement."),
    ("Heading 1", "2. Scope of Work"),
    ("Normal", "Phase 1 (weeks 1–3) covers discovery interviews with twenty-four stakeholders across Example City, Riverbend and Northport, plus a review of current data governance and cyber controls."),
    ("Normal", "Phase 2 (weeks 4–8) runs readiness scoring workshops for each of the six business units and builds the AI Readiness Decision Register, rating every candidate use case on value, feasibility and risk."),
    ("Normal", "Phase 3 (weeks 9–12) delivers a 24-month roadmap, two prioritised pilot designs and a board-ready briefing pack."),
    ("Heading 1", "3. Commercials"),
    ("Normal", "Our fixed fee for the program is $186,000 excluding GST, invoiced in three milestone payments of 30%, 40% and 30% on completion of each phase."),
    ("Normal", "Travel to regional sites is included. Optional pilot build support is available at a blended rate of $1,850 per day."),
    ("Heading 1", "4. Team"),
    ("Normal", "The engagement will be led by Alex Morgan (Engagement Partner) with Jordan Lee as Delivery Lead and Sam Rivera as Data & AI Specialist. A change management consultant will join for Phase 3."),
    ("Heading 1", "5. Risks and Assumptions"),
    ("Normal", "We assume timely access to stakeholders and existing architecture documentation. The key delivery risk is workshop availability during the end-of-financial-year period, which we mitigate by scheduling Phase 2 sessions before 15 May."),
]

SOW = [
    ("Title", "Statement of Work — Digital Strategy Refresh, Example City Council"),
    ("Normal", f"{config.APP_NAME} Pty Ltd and Example City Council. SOW reference SOW-2026-041."),
    ("Heading 1", "Background"),
    ("Normal", "Example City Council is refreshing its 2023 digital strategy to reflect new expectations for online services, smart-precinct data and responsible use of AI in customer contact."),
    ("Heading 1", "Deliverables"),
    ("Normal", "D1: Current-state assessment report covering 38 customer-facing services, due 20 February 2027."),
    ("Normal", "D2: Future-state service blueprint and AI use-case shortlist, due 27 March 2027."),
    ("Normal", "D3: Implementation roadmap with investment profile and benefits register, due 1 May 2027."),
    ("Heading 1", "Acceptance"),
    ("Normal", "Each deliverable is accepted when the Council's Digital Steering Group confirms it in writing, or ten business days after submission if no written feedback is received."),
    ("Heading 1", "Fees and Payment"),
    ("Normal", "Total fees are $142,500 excluding GST. Invoices are payable within 30 days. Variations require a signed change request approved by both parties."),
]

POLICY_PDF = [
    [f"{config.APP_NAME} — Responsible AI Use Policy (v2.1)",
     "Effective 1 July 2026. Owner: Managing Partner. Applies to all staff and contractors.",
     "",
     "1. Purpose",
     "This policy sets the rules for using artificial intelligence tools on client and firm work.",
     "Client information must never be entered into public cloud AI services.",
     "Approved tools run on-device or inside the firm's Microsoft 365 tenant only.",
     "",
     "2. Data Classification",
     f"OFFICIAL: may be processed by approved on-device AI tools such as {config.APP_NAME}.",
     "OFFICIAL: Sensitive: on-device AI only, with partner approval recorded in the register.",
     "PROTECTED: no AI processing permitted without written client consent.",
     "",
     "3. Human Review",
     "All AI-generated edits must be reviewed by a consultant before they are saved.",
     "Original versions must be retained for at least seven years in Version Recovery."],
    ["Responsible AI Use Policy - Page 2",
     "4. AI Readiness Decision Register",
     "Every client AI use case must be scored for Sector, Organisation and Team readiness.",
     "Scores use a 1 to 5 scale where 1 is nascent and 5 is leading practice.",
     "Use cases with an overall score below 2.5 are classed as Not Ready.",
     "Scores from 2.5 to 3.5 are classed as Pilot With Guardrails.",
     "Scores above 3.5 are classed as Ready to Scale.",
     "",
     "5. Incident Reporting",
     "Report suspected AI data leakage to the Privacy Officer within 24 hours.",
     "Contact: privacy@example.com."],
]

BRIEF_PDF = [
    ["Client Brief - Example Health Network AI Triage Discovery",
     "Client: Example Health Network, Example Region.",
     "Sponsor: Dr Casey Nguyen, Chief Clinical Information Officer.",
     "",
     "The client wants to understand whether AI-assisted triage notes could reduce",
     "emergency department documentation time by 20 percent without clinical risk.",
     "Budget envelope is $95,000 for a six-week discovery.",
     "Key constraint: patient data must remain within the regional health network.",
     "Decision required by the Clinical Advisory Committee on 12 March 2027."],
]


def _write_docx(path: Path, paras: list[tuple[str, str]]) -> None:
    doc = Document()
    st = doc.styles["Normal"]
    st.font.name = "Calibri"
    st.font.size = Pt(11)
    for style, text in paras:
        p = doc.add_paragraph(style=style)
        run = p.add_run(text)
        if style == "Title":
            run.font.color.rgb = RGBColor(0x0F, 0x4C, 0x81)
    if "SOW" in path.name or "Statement" in paras[0][1]:
        t = doc.add_table(rows=4, cols=3)
        t.style = "Light Grid Accent 1"
        for r, row in enumerate([("Milestone", "Date", "Amount"), ("D1 accepted", "20 Feb 2027", "$42,750"),
                                 ("D2 accepted", "27 Mar 2027", "$49,875"), ("D3 accepted", "1 May 2027", "$49,875")]):
            for c, v in enumerate(row):
                t.cell(r, c).text = v
    doc.save(str(path))


def _write_xlsx(path: Path) -> None:
    wb = Workbook()
    head_font, head_fill = Font(bold=True, color="FFFFFF"), PatternFill("solid", fgColor="0F4C81")

    ws = wb.active
    ws.title = "Project Tracker"
    headers = ["Project", "Client", "Lead", "Budget", "Spent", "Remaining", "% Used", "Status"]
    rows = [
        ("AI Readiness Program", "Example Water", "Alex Morgan", 186000, 41200, "On track"),
        ("Digital Strategy Refresh", "Example City Council", "Jordan Lee", 142500, 63800, "On track"),
        ("AI Triage Discovery", "Example Health Network", "Sam Rivera", 95000, 12500, "Mobilising"),
        ("Grants Portal Review", "Example Education Department", "Taylor Brooks", 78000, 71900, "At risk"),
        ("Port Operations Analytics", "Example Ports", "Alex Morgan", 120000, 98000, "At risk"),
    ]
    ws.append(headers)
    for i, (proj, client, lead, bud, spent, status) in enumerate(rows, start=2):
        ws.append([proj, client, lead, bud, spent, f"=D{i}-E{i}", f"=E{i}/D{i}", status])
        for col in ("D", "E", "F"):
            ws[f"{col}{i}"].number_format = '"$"#,##0'
        ws[f"G{i}"].number_format = "0%"
    last = len(rows) + 1
    ws.append(["TOTAL", "", "", f"=SUM(D2:D{last})", f"=SUM(E2:E{last})", f"=SUM(F2:F{last})",
               f"=E{last + 1}/D{last + 1}", ""])
    for col in ("D", "E", "F"):
        ws[f"{col}{last + 1}"].number_format = '"$"#,##0'
    ws[f"G{last + 1}"].number_format = "0%"
    for c in ws[1]:
        c.font, c.fill = head_font, head_fill
    for col, w in zip("ABCDEFGH", (28, 26, 18, 12, 12, 12, 9, 12)):
        ws.column_dimensions[col].width = w

    ws2 = wb.create_sheet("AI Readiness Scores")
    ws2.append(["Register ID", "Client", "Use Case", "Sector Readiness (1-5)", "Organisation Readiness (1-5)",
                "Team Readiness (1-5)", "Overall", "Decision", "Owner"])
    scores = [
        ("DR-001", "Example Water", "Predictive pipe-burst maintenance", 4, 3, 3, "Alex Morgan"),
        ("DR-002", "Example Water", "Customer billing enquiry assistant", 3, 3, 2, "Sam Rivera"),
        ("DR-003", "Example City Council", "Smart-precinct parking forecasts", 4, 4, 3, "Jordan Lee"),
        ("DR-004", "Example City Council", "AI drafting for council reports", 2, 2, 2, "Jordan Lee"),
        ("DR-005", "Example Health Network", "ED triage note summarisation", 3, 2, 3, "Sam Rivera"),
        ("DR-006", "Example Ports", "Berth scheduling optimisation", 4, 4, 4, "Alex Morgan"),
    ]
    for i, (rid, client, uc, s, o, t, owner) in enumerate(scores, start=2):
        ws2.append([rid, client, uc, s, o, t, f"=ROUND(AVERAGE(D{i}:F{i}),2)",
                    f'=IF(G{i}<2.5,"Not Ready",IF(G{i}<=3.5,"Pilot With Guardrails","Ready to Scale"))', owner])
        ws2[f"G{i}"].number_format = "0.0"
    dv = DataValidation(type="whole", operator="between", formula1="1", formula2="5", showErrorMessage=True)
    ws2.add_data_validation(dv)
    dv.add(f"D2:F{len(scores) + 1}")
    for c in ws2[1]:
        c.font, c.fill = head_font, head_fill
        c.alignment = Alignment(wrap_text=True)
    for col, w in zip("ABCDEFGHI", (11, 24, 36, 14, 16, 14, 9, 22, 18)):
        ws2.column_dimensions[col].width = w

    ws3 = wb.create_sheet("Resourcing")
    ws3.append(["Consultant", "Role", "Day Rate", "Days Allocated (Dec)", "Cost"])
    team = [("Alex Morgan", "Engagement Partner", 2600, 6), ("Jordan Lee", "Delivery Lead", 1950, 14),
            ("Sam Rivera", "Data & AI Specialist", 1850, 16), ("Taylor Brooks", "Senior Consultant", 1500, 12)]
    for i, (n, r, rate, days) in enumerate(team, start=2):
        ws3.append([n, r, rate, days, f"=C{i}*D{i}"])
        ws3[f"C{i}"].number_format = '"$"#,##0'
        ws3[f"E{i}"].number_format = '"$"#,##0'
    for c in ws3[1]:
        c.font, c.fill = head_font, head_fill
    wb.save(str(path))


def seed(root: Path, force: bool = False) -> list[Path]:
    root.mkdir(parents=True, exist_ok=True)
    if not force and any(p.suffix.lower() in {".docx", ".xlsx", ".pdf"} for p in root.rglob("*")):
        return []
    (root / "Clients" / "Example Water").mkdir(parents=True, exist_ok=True)
    (root / "Clients" / "Example City Council").mkdir(parents=True, exist_ok=True)
    (root / "Clients" / "Example Health").mkdir(parents=True, exist_ok=True)
    (root / "Firm").mkdir(parents=True, exist_ok=True)
    files = {
        root / "Clients" / "Example Water" / "Example Water - AI Readiness Proposal.docx": lambda p: _write_docx(p, PROPOSAL),
        root / "Clients" / "Example City Council" / "Example City Council - SOW Digital Strategy.docx":
            lambda p: _write_docx(p, SOW),
        root / "Firm" / f"{config.APP_NAME} - Project Tracker & AI Readiness Register.xlsx": _write_xlsx,
        root / "Firm" / "Responsible AI Use Policy.pdf":
            lambda p: p.write_bytes(make_pdf(POLICY_PDF, "Responsible AI Use Policy")),
        root / "Clients" / "Example Health" / "Example Health - Client Brief.pdf":
            lambda p: p.write_bytes(make_pdf(BRIEF_PDF, "Client Brief")),
    }
    for p, fn in files.items():
        fn(p)
    return list(files)


if __name__ == "__main__":
    from app import config
    for f in seed(config.ONEDRIVE_DIR, force=True):
        print("seeded", f)
