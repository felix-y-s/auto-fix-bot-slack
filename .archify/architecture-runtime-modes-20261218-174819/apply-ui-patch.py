# Archify 출력에 모드 전환 탭과 큰 팝업 스타일을 덧씌웁니다. finalize를 다시 실행하면 패치가 사라지므로 그 뒤에 이 스크립트를 다시 실행합니다.
import pathlib
import re

HERE = pathlib.Path(__file__).parent
PAGES = [
    ("autofix-overview.html", "개요 (두 모드 비교)"),
    ("autofix-local.html", "local 모드"),
    ("autofix-docker.html", "docker 모드"),
]

STYLE = """<style id="ui-patch">
  .focus-chip {
    zoom: 1.5;
    position: fixed !important;
    top: 48px !important; right: 8px !important; left: auto !important; bottom: auto !important;
    width: min(22rem, calc((100vw - 24px) / 1.5)) !important;
    max-width: calc((100vw - 24px) / 1.5) !important;
    max-height: calc((100vh - 96px) / 1.5) !important;
    overflow-y: auto !important;
    overscroll-behavior: contain;
  }
  @media (max-width: 720px) {
    .focus-chip { zoom: 1.2; top: 8px !important; right: 6px !important;
      width: calc((100vw - 16px) / 1.2) !important; max-width: none !important;
      max-height: calc((100vh - 24px) / 1.2) !important; }
  }
  .step-badge circle { fill: #0f766e; stroke: #fff; stroke-width: 1.5; }
  .step-badge text { fill: #fff; font-size: 10px; font-weight: 700; font-family: Inter, system-ui, sans-serif; }
  .mode-tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 12px 0 4px; font-size: 14px; }
  .mode-tabs .mode-tabs-label { color: #64748b; margin-right: 4px; }
  .mode-tabs a { padding: 6px 14px; border-radius: 999px; border: 1px solid #cbd5e1;
    color: #0f172a; background: #fff; text-decoration: none; font-weight: 600; }
  .mode-tabs a:hover { border-color: #0f766e; color: #0f766e; }
  .mode-tabs a[aria-current="page"] { background: #0f172a; border-color: #0f172a; color: #fff; }
  @media (prefers-color-scheme: dark) {
    .mode-tabs a { background: #1e293b; border-color: #334155; color: #e2e8f0; }
    .mode-tabs a[aria-current="page"] { background: #e2e8f0; border-color: #e2e8f0; color: #0f172a; }
  }
</style>"""


# Archify ko 번역이 Outgoing/Incoming을 "출향/입향"으로 옮겨 뜻이 통하지 않으므로 뷰어 번역 문자열을 바로잡습니다.
KO_FIXES = [
    ('"viewer.passport.relationship.group.out":"출향"', '"viewer.passport.relationship.group.out":"나가는 연결"'),
    ('"viewer.passport.relationship.group.in":"입향"', '"viewer.passport.relationship.group.in":"들어오는 연결"'),
    ('"viewer.passport.relationship.direction.out":"출 →"', '"viewer.passport.relationship.direction.out":"보냄 →"'),
    ('"viewer.passport.relationship.direction.in":"← 입"', '"viewer.passport.relationship.direction.in":"← 받음"'),
    ('"출향 {out}개 · 입향 {in}개{loops}"', '"나가는 연결 {out}개 · 들어오는 연결 {in}개{loops}"'),
    ('출향 {out}개, 입향 {in}개', '나가는 연결 {out}개, 들어오는 연결 {in}개'),
    ('여기서 시작하는 출향 경로가', '여기서 시작하는 나가는 경로가'),
]


# Archify 아키텍처 애니메이션(relay)은 한 노드에서 나가는 화살표를 동시에 쏘므로, 코드의 실제 호출 순서(src/orchestrator.js, docker/entrypoint.js)대로 하나씩 재생하도록 바꿉니다.
SIGNAL_ORDER = {
    "autofix-local.html": [
        "webhook", "event", "orch-store", "lock", "history",
        "run", "query", "tools", "pr", "notify",
    ],
    "autofix-docker.html": [
        "webhook", "event", "orch-store", "lock", "history",
        "run", "spawn", "clone", "prepare", "mktestdb", "import",
        "query", "tools", "pr", "result", "notify",
    ],
    "autofix-overview.html": [
        "webhook", "event", "orch-store", "lock", "history",
        "run-local", "run-docker", "spawn", "clone", "mktestdb", "import",
        "query", "tools", "pr", "notify",
    ],
}


def apply_signal_order(html: str, order: list[str]) -> str:
    html = re.sub(r'(<svg [^>]*?data-animation="trace")(?: data-motion-choreography="[^"]*")?',
                  r'\1 data-motion-choreography="sequence"', html, count=1)
    for step, edge_id in enumerate(order):
        pattern = r'(<path [^>]*data-edge-id="%s"[^>]*data-animate="edge" style="--step:)[\d.]+' % re.escape(edge_id)
        html, count = re.subn(pattern, r'\g<1>%d' % step, html)
        if count != 1:
            raise SystemExit(f"화살표 {edge_id}의 애니메이션 요소를 정확히 하나 찾지 못했습니다 ({count}개)")
    return html


def add_step_badges(html: str, order: list[str]) -> str:
    html = re.sub(r'<g class="step-badge".*?</g>', "", html, flags=re.S)
    for step, edge_id in enumerate(order, start=1):
        pattern = (r'(<g data-detail="context" [^>]*data-edge-id="%s">\s*'
                   r'<rect x="([\d.]+)" y="([\d.]+)" width="[\d.]+" height="([\d.]+)"[^>]*class="c-mask"/>)'
                   % re.escape(edge_id))
        match = re.search(pattern, html)
        if not match:
            raise SystemExit(f"화살표 {edge_id}의 라벨을 찾지 못했습니다")
        x, y, h = (float(v) for v in match.group(2, 3, 4))
        cx, cy = x - 9, y + h / 2
        badge = (f'<g class="step-badge" aria-hidden="true"><circle cx="{cx:.1f}" cy="{cy:.1f}" r="8"/>'
                 f'<text x="{cx:.1f}" y="{cy + 3.4:.1f}" text-anchor="middle">{step}</text></g>')
        html = html[:match.end()] + badge + html[match.end():]
    return html


# 자동 배치가 local의 5번 라벨을 영역 이름표 바로 옆에 두므로, 선 경로는 그대로 두고 라벨만 같은 세로선 위로 옮깁니다.
LABEL_SHIFT = {"autofix-local.html": {"history": (18, -44)}}


def shift_labels(html: str, shifts: dict) -> str:
    for edge_id, (dx, dy) in shifts.items():
        html = re.sub(r'(<g data-detail="context" [^>]*data-edge-id="%s")( transform="[^"]*")?>' % re.escape(edge_id),
                      r'\1 transform="translate(%d,%d)">' % (dx, dy), html, count=1)
    return html


def tabs_html(current: str) -> str:
    links = "".join(
        f'<a href="{href}"{" aria-current=\"page\"" if href == current else ""}>{label}</a>'
        for href, label in PAGES
    )
    return f'<nav class="mode-tabs" aria-label="실행 모드별 다이어그램"><span class="mode-tabs-label">다이어그램 보기:</span>{links}</nav>'


for href, _ in PAGES:
    path = HERE / href
    html = path.read_text(encoding="utf-8")
    html = re.sub(r'<style id="ui-patch">.*?</style>', "", html, flags=re.S)
    html = re.sub(r'<nav class="mode-tabs".*?</nav>', "", html, flags=re.S)
    html = re.sub(r"<script>\(function\(\)\{var r=document.querySelector\('.header-row'\).*?</script>", "", html, flags=re.S)
    for before, after in KO_FIXES:
        html = html.replace(before, after)
    html = re.sub(r'(<g data-detail="context" [^>]*data-edge-id="[^"]+") transform="translate\([^"]*\)">', r'\1>', html)
    html = apply_signal_order(html, SIGNAL_ORDER[href])
    html = add_step_badges(html, SIGNAL_ORDER[href])
    html = shift_labels(html, LABEL_SHIFT.get(href, {}))
    html = html.replace("</head>", STYLE + "</head>", 1)
    # 제목 줄(.header-row)은 좁은 flex 행이라 탭을 그 바로 다음 형제로 넣어 한 줄을 따로 차지하게 합니다.
    js = "<script>(function(){var r=document.querySelector('.header-row');if(r)r.insertAdjacentHTML('afterend',%r);})();</script>" % tabs_html(href)
    html = html.replace("</body>", js + "</body>", 1)
    path.write_text(html, encoding="utf-8")
    print("패치 적용:", href)
