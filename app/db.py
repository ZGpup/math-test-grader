"""SQLite storage, roster parsing, and score computation."""

import json
import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

SCHEMA = """
CREATE TABLE IF NOT EXISTS courses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    roster_text TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS students (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL,
    position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS assignments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    blank_key TEXT,                        -- uploads/<key>.pdf, pages/<key>/
    blank_pages INTEGER NOT NULL DEFAULT 0,
    cover_page INTEGER NOT NULL DEFAULT 0, -- 0-based blank page index; -1 for no cover page
    answer_key TEXT,                       -- worked solutions, shown beside a student's work
    answer_key_pages INTEGER NOT NULL DEFAULT 0,
    anonymous INTEGER NOT NULL DEFAULT 0    -- grade without names, in scan order
);
CREATE TABLE IF NOT EXISTS problems (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
    page INTEGER NOT NULL,                 -- 0-based blank page it starts on; a page holds any number
    label TEXT NOT NULL,
    max_points REAL NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,   -- order within that page
    key_page INTEGER NOT NULL DEFAULT -1,  -- answer key page; -1 follows the page in the test
    more_pages TEXT NOT NULL DEFAULT '[]'  -- JSON: later blank pages it runs onto, ascending
);
CREATE TABLE IF NOT EXISTS batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    filename TEXT NOT NULL,
    page_count INTEGER NOT NULL,
    pages_per_test INTEGER NOT NULL,
    page_map TEXT NOT NULL,                -- JSON: blank page index -> scan page offset in a test
    checked INTEGER NOT NULL DEFAULT 0,    -- the page order has been confirmed on the organize screen
    spare TEXT NOT NULL DEFAULT '[]'       -- JSON: pages past the last full test, in their order
);
CREATE TABLE IF NOT EXISTS submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
    first_page INTEGER NOT NULL,           -- where this test starts in the batch's page list (sort key)
    page_count INTEGER NOT NULL,           -- pages per test, plus the scratch paper on its end
    student_id INTEGER REFERENCES students(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS submission_pages (
    submission_id INTEGER NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,             -- page offset within the test
    scan_page INTEGER NOT NULL,            -- 0-based page index in the scan PDF
    upside_down INTEGER NOT NULL DEFAULT 0,
    mirrored INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (submission_id, position)
);
CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    deduction REAL NOT NULL DEFAULT 0,     -- points off; negative adds points (bonus)
    position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS annotations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id INTEGER NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
    comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
    page INTEGER NOT NULL,                 -- page offset within the submission
    x REAL NOT NULL,                       -- top-left corner, 0-1 page coordinates
    y REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS graded (
    submission_id INTEGER NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
    problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
    PRIMARY KEY (submission_id, problem_id)
);
-- How the screens are laid out (column widths), as JSON. Kept here rather than in the browser
-- because the app's window forgets its storage on quitting and gets a new port every launch.
CREATE TABLE IF NOT EXISTS prefs (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_students_course ON students(course_id);
CREATE INDEX IF NOT EXISTS idx_problems_assignment ON problems(assignment_id);
CREATE INDEX IF NOT EXISTS idx_submission_pages ON submission_pages(submission_id);
CREATE INDEX IF NOT EXISTS idx_submissions_batch ON submissions(batch_id);
CREATE INDEX IF NOT EXISTS idx_comments_problem ON comments(problem_id);
CREATE INDEX IF NOT EXISTS idx_annotations_submission ON annotations(submission_id);
CREATE INDEX IF NOT EXISTS idx_annotations_comment ON annotations(comment_id);
"""

_initialized: set[Path] = set()


def data_dir() -> Path:
    path = Path(os.environ.get("GRADER_DATA", ROOT / "data")).resolve()
    path.mkdir(parents=True, exist_ok=True)
    return path


def rendered_pages(key: str) -> int:
    """How many pages an upload has, counted from the page images rendered for it."""
    return sum(1 for p in (data_dir() / "pages" / key).glob("*.png") if p.stem.isdigit())


def connect() -> sqlite3.Connection:
    path = data_dir() / "grader.db"
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    if path not in _initialized:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(SCHEMA)
        migrate(conn)
        conn.commit()
        _initialized.add(path)
    return conn


COMMENTS_REBUILD = """
CREATE TABLE comments_new (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    problem_id INTEGER NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    deduction REAL NOT NULL DEFAULT 0,
    position INTEGER NOT NULL
);
INSERT INTO comments_new (id, problem_id, text, deduction, position)
    SELECT id, problem_id, text, deduction, position FROM comments;
DROP TABLE comments;
ALTER TABLE comments_new RENAME TO comments;
CREATE INDEX IF NOT EXISTS idx_comments_problem ON comments(problem_id);
"""

PROBLEMS_REBUILD = """
CREATE TABLE problems_new (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assignment_id INTEGER NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
    page INTEGER NOT NULL,
    label TEXT NOT NULL,
    max_points REAL NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    key_page INTEGER NOT NULL DEFAULT -1
);
INSERT INTO problems_new (id, assignment_id, page, label, max_points, position, key_page)
    SELECT id, assignment_id, page, label, max_points, 0, -1 FROM problems;
DROP TABLE problems;
ALTER TABLE problems_new RENAME TO problems;
CREATE INDEX IF NOT EXISTS idx_problems_assignment ON problems(assignment_id);
"""


def migrate(conn: sqlite3.Connection) -> None:
    """Bring a database written by an older version up to date. A new one needs nothing."""
    comments_sql = conn.execute("SELECT sql FROM sqlite_master WHERE name = 'comments'").fetchone()
    if comments_sql and "CHECK" in comments_sql[0]:
        # Drop the "deduction >= 0" check so a comment can add points. SQLite only lets you
        # do that by rebuilding the table, and the rebuild must not cascade into annotations.
        conn.commit()
        conn.execute("PRAGMA foreign_keys = OFF")
        conn.executescript(COMMENTS_REBUILD)
        conn.execute("PRAGMA foreign_keys = ON")
    problem_columns = {r["name"] for r in conn.execute("PRAGMA table_info(problems)")}
    if "position" not in problem_columns:
        # Drop "UNIQUE (assignment_id, page)" so a page can hold several problems, and add the
        # order they sit in on it. Rebuilding is the only way, and it must not cascade into the
        # comments and graded rows that point at these problems, which keep their ids.
        conn.commit()
        conn.execute("PRAGMA foreign_keys = OFF")
        conn.executescript(PROBLEMS_REBUILD)
        conn.execute("PRAGMA foreign_keys = ON")
        problem_columns = {r["name"] for r in conn.execute("PRAGMA table_info(problems)")}
    if "key_page" not in problem_columns:
        # A problem written before the answer key could be mapped follows the test, which is how
        # its key was read until now.
        conn.execute("ALTER TABLE problems ADD COLUMN key_page INTEGER NOT NULL DEFAULT -1")
    if "more_pages" not in problem_columns:
        # Until a problem could run over several pages, every one sat on its single page.
        conn.execute("ALTER TABLE problems ADD COLUMN more_pages TEXT NOT NULL DEFAULT '[]'")
    columns = {r["name"] for r in conn.execute("PRAGMA table_info(assignments)")}
    if "answer_key" not in columns:
        conn.execute("ALTER TABLE assignments ADD COLUMN answer_key TEXT")
    if "answer_key_pages" not in columns:
        conn.execute("ALTER TABLE assignments ADD COLUMN answer_key_pages INTEGER NOT NULL DEFAULT 0")
        # A key uploaded before the count was stored would otherwise read as having no pages.
        for a in conn.execute("SELECT id, answer_key FROM assignments WHERE answer_key IS NOT NULL").fetchall():
            conn.execute(
                "UPDATE assignments SET answer_key_pages = ? WHERE id = ?", (rendered_pages(a["answer_key"]), a["id"])
            )
    if "anonymous" not in columns:
        # An assignment graded before there was a choice was graded with names, so that stays the default.
        conn.execute("ALTER TABLE assignments ADD COLUMN anonymous INTEGER NOT NULL DEFAULT 0")
    batch_columns = {r["name"] for r in conn.execute("PRAGMA table_info(batches)")}
    if "checked" not in batch_columns:
        conn.execute("ALTER TABLE batches ADD COLUMN checked INTEGER NOT NULL DEFAULT 0")
        # Scans uploaded before there was a page order screen count as already checked.
        conn.execute("UPDATE batches SET checked = 1")
    if "spare" not in batch_columns:
        # Empty is right: spare_pages fills in every page no test holds, in scan order.
        conn.execute("ALTER TABLE batches ADD COLUMN spare TEXT NOT NULL DEFAULT '[]'")
    missing = conn.execute(
        """SELECT id, first_page, page_count FROM submissions s
           WHERE NOT EXISTS (SELECT 1 FROM submission_pages p WHERE p.submission_id = s.id)"""
    ).fetchall()
    for s in missing:
        set_pages(conn, s["id"], [(s["first_page"] + i, 0, 0) for i in range(s["page_count"])])


@contextmanager
def session():
    """A connection that commits on success, rolls back on error, and always closes."""
    conn = connect()
    try:
        yield conn
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


# ---------------------------------------------------------------- roster


def parse_roster(text: str) -> list[tuple[str, str]]:
    """Parse one student per line as "First Last" (split on the last space) or "Last, First"."""
    names = []
    for raw in text.splitlines():
        line = " ".join(raw.split())
        if not line:
            continue
        if "," in line:
            last, _, first = line.partition(",")
            names.append((first.strip(), last.strip()))
        elif " " in line:
            first, _, last = line.rpartition(" ")
            names.append((first, last))
        else:
            names.append(("", line))
    return names


def set_roster(conn: sqlite3.Connection, course_id: int, text: str) -> None:
    """Replace a course roster while keeping student ids (and their matches) stable.

    Lines whose name is unchanged keep their student. A line whose name changed
    reuses the student previously on that line (a typo fix). Students no longer
    listed are deleted, which unmatches their submissions.
    """
    names = parse_roster(text)
    existing = conn.execute(
        "SELECT id, first_name, last_name, position FROM students WHERE course_id = ? ORDER BY position, id",
        (course_id,),
    ).fetchall()
    unused = {r["id"]: r for r in existing}
    assigned: list[int | None] = [None] * len(names)
    for i, (first, last) in enumerate(names):
        for sid, r in unused.items():
            if (r["first_name"], r["last_name"]) == (first, last):
                assigned[i] = sid
                del unused[sid]
                break
    by_position = {r["position"]: sid for sid, r in unused.items()}
    for i in range(len(names)):
        sid = by_position.get(i)
        if assigned[i] is None and sid in unused:
            assigned[i] = sid
            del unused[sid]
    for sid in unused:
        conn.execute("DELETE FROM students WHERE id = ?", (sid,))
    for i, ((first, last), sid) in enumerate(zip(names, assigned)):
        if sid is None:
            conn.execute(
                "INSERT INTO students (course_id, first_name, last_name, position) VALUES (?, ?, ?, ?)",
                (course_id, first, last, i),
            )
        else:
            conn.execute(
                "UPDATE students SET first_name = ?, last_name = ?, position = ? WHERE id = ?",
                (first, last, i, sid),
            )
    conn.execute("UPDATE courses SET roster_text = ? WHERE id = ?", (text, course_id))


def students(conn: sqlite3.Connection, course_id: int) -> list[dict]:
    rows = conn.execute(
        "SELECT id, first_name, last_name FROM students WHERE course_id = ? ORDER BY position, id",
        (course_id,),
    )
    return [dict(r) for r in rows]


# ---------------------------------------------------------------- submissions


def create_submissions(conn: sqlite3.Connection, batch_id: int, ranges: list[tuple[int, int]]) -> None:
    """Create the tests of a batch, each holding its scan pages in scan order."""
    for first, count in ranges:
        cur = conn.execute(
            "INSERT INTO submissions (batch_id, first_page, page_count) VALUES (?, ?, ?)", (batch_id, first, count)
        )
        set_pages(conn, cur.lastrowid, [(first + i, 0, 0) for i in range(count)])


def set_pages(conn: sqlite3.Connection, submission_id: int, pages: list[tuple[int, int, int]]) -> None:
    """Replace a test's page list with [(scan_page, upside_down, mirrored), ...]."""
    conn.execute("DELETE FROM submission_pages WHERE submission_id = ?", (submission_id,))
    conn.executemany(
        """INSERT INTO submission_pages (submission_id, position, scan_page, upside_down, mirrored)
           VALUES (?, ?, ?, ?, ?)""",
        [(submission_id, i, page, upside_down, mirrored) for i, (page, upside_down, mirrored) in enumerate(pages)],
    )


def page_lists(conn: sqlite3.Connection, assignment_id: int) -> dict[int, list[dict]]:
    """submission id -> its pages in order."""
    rows = conn.execute(
        """SELECT p.submission_id, p.scan_page, p.upside_down, p.mirrored
           FROM submission_pages p
           JOIN submissions s ON s.id = p.submission_id
           JOIN batches b ON b.id = s.batch_id
           WHERE b.assignment_id = ?
           ORDER BY p.submission_id, p.position""",
        (assignment_id,),
    )
    pages: dict[int, list[dict]] = {}
    for r in rows:
        pages.setdefault(r["submission_id"], []).append(
            {"scan_page": r["scan_page"], "upside_down": r["upside_down"], "mirrored": r["mirrored"]}
        )
    return pages


def batch_pages(conn: sqlite3.Connection, batch_id: int) -> list[dict]:
    """Every page of a batch as one flat list, test by test, in the order they will be graded."""
    rows = conn.execute(
        """SELECT p.scan_page, p.upside_down, p.mirrored FROM submission_pages p
           JOIN submissions s ON s.id = p.submission_id
           WHERE s.batch_id = ? ORDER BY s.first_page, s.id, p.position""",
        (batch_id,),
    )
    return [dict(r) for r in rows]


def spare_pages(conn: sqlite3.Connection, batch_id: int) -> list[dict]:
    """The pages of a batch that no test holds, in the order they were left in.

    Stored pages a test has since taken are dropped, and pages stored nowhere (a scan uploaded
    before spares were kept, or a PDF just appended) follow in scan order.
    """
    b = conn.execute("SELECT page_count, spare FROM batches WHERE id = ?", (batch_id,)).fetchone()
    held = {p["scan_page"] for p in batch_pages(conn, batch_id)}
    spare = []
    for p in json.loads(b["spare"]):
        if p["scan_page"] < b["page_count"] and p["scan_page"] not in held:
            held.add(p["scan_page"])
            spare.append(p)
    spare += [{"scan_page": i, "upside_down": 0, "mirrored": 0} for i in range(b["page_count"]) if i not in held]
    return spare


def set_spare_pages(conn: sqlite3.Connection, batch_id: int, pages: list[tuple[int, int, int]]) -> None:
    spare = [{"scan_page": page, "upside_down": up, "mirrored": mir} for page, up, mir in pages]
    conn.execute("UPDATE batches SET spare = ? WHERE id = ?", (json.dumps(spare), batch_id))


def set_batch_pages(
    conn: sqlite3.Connection, batch_id: int, flat: list[tuple[int, int, int]], sizes: list[int] | None = None
) -> int:
    """Deal a flat page list back out to the tests of a batch, in order, and return how many new tests that made.

    Each test takes its own number of pages: `sizes`, in test order, or the number it has. A test
    longer than pages per test carries scratch paper on its end, so one pulled longer pushes every
    test after it along, and they keep their own lengths. Should the pages run short, a test takes
    what is left, and one left without a whole test's worth is dropped. Pages a test gives up lose
    the comments placed on them. Whole tests' worth of the pages left over become new tests, as
    the next PDF's pages do; what is left after that is spare.
    """
    ppt = conn.execute("SELECT pages_per_test FROM batches WHERE id = ?", (batch_id,)).fetchone()[0]
    subs = conn.execute(
        "SELECT id, page_count FROM submissions WHERE batch_id = ? ORDER BY first_page, id", (batch_id,)
    ).fetchall()
    at = 0
    for s, want in zip(subs, sizes or [s["page_count"] for s in subs]):
        size = min(want, len(flat) - at)
        if size < ppt:
            conn.execute("DELETE FROM submissions WHERE id = ?", (s["id"],))
            continue
        conn.execute("UPDATE submissions SET first_page = ?, page_count = ? WHERE id = ?", (at, size, s["id"]))
        conn.execute("DELETE FROM annotations WHERE submission_id = ? AND page >= ?", (s["id"], size))
        set_pages(conn, s["id"], flat[at : at + size])
        at += size
    made = 0
    while len(flat) - at >= ppt:
        cur = conn.execute(
            "INSERT INTO submissions (batch_id, first_page, page_count) VALUES (?, ?, ?)", (batch_id, at, ppt)
        )
        set_pages(conn, cur.lastrowid, flat[at : at + ppt])
        at += ppt
        made += 1
    set_spare_pages(conn, batch_id, flat[at:])
    return made


def submissions(conn: sqlite3.Connection, assignment_id: int, roster_order: bool = False) -> list[dict]:
    """All submissions of an assignment, in scan order or roster order (unmatched last)."""
    order = "st.id IS NULL, st.position, b.id, s.first_page" if roster_order else "b.id, s.first_page"
    rows = conn.execute(
        f"""SELECT s.id, s.batch_id, s.first_page, s.page_count, s.student_id,
                   st.first_name, st.last_name, b.key, b.page_map, b.pages_per_test
            FROM submissions s
            JOIN batches b ON b.id = s.batch_id
            LEFT JOIN students st ON st.id = s.student_id
            WHERE b.assignment_id = ?
            ORDER BY {order}""",
        (assignment_id,),
    )
    pages = page_lists(conn, assignment_id)
    result = []
    for r in rows:
        d = dict(r)
        d["page_map"] = json.loads(d["page_map"])
        d["pages"] = pages.get(d["id"], [])
        result.append(d)
    return result


def assign_student(conn: sqlite3.Connection, submission_id: int, student_id: int | None) -> None:
    """Link a submission to a student; a student belongs to at most one submission per assignment."""
    if student_id is not None:
        conn.execute(
            """UPDATE submissions SET student_id = NULL
               WHERE student_id = ? AND batch_id IN (
                   SELECT id FROM batches WHERE assignment_id = (
                       SELECT b.assignment_id FROM submissions s JOIN batches b ON b.id = s.batch_id
                       WHERE s.id = ?))""",
            (student_id, submission_id),
        )
    conn.execute("UPDATE submissions SET student_id = ? WHERE id = ?", (student_id, submission_id))


# ---------------------------------------------------------------- scoring


def problems(conn: sqlite3.Connection, assignment_id: int) -> list[dict]:
    """Every problem of an assignment, page by page and in the order they sit on their page.

    `page` is the page a problem starts on, which is what orders it; `pages` is every page it is
    printed on, that one first and then the later pages it runs onto.
    """
    rows = conn.execute(
        """SELECT id, page, label, max_points, position, key_page, more_pages FROM problems
           WHERE assignment_id = ? ORDER BY page, position, id""",
        (assignment_id,),
    )
    result = []
    for r in rows:
        d = dict(r)
        d["pages"] = [d["page"], *json.loads(d.pop("more_pages"))]
        result.append(d)
    return result


def problem_score(max_points: float, deductions: list[float]) -> float:
    """A negative deduction is a bonus, so a score can pass max_points. It never goes below 0."""
    return round(max(0.0, max_points - sum(deductions)), 6)


def score_table(conn: sqlite3.Connection, assignment_id: int) -> dict[tuple[int, int], float]:
    """Score for every (submission_id, problem_id) of an assignment.

    Each placement of a comment deducts, so a comment placed three times deducts three times.
    """
    applied: dict[tuple[int, int], list[float]] = {}
    rows = conn.execute(
        """SELECT a.submission_id, c.problem_id, c.deduction
           FROM annotations a
           JOIN comments c ON c.id = a.comment_id
           JOIN problems p ON p.id = c.problem_id
           WHERE p.assignment_id = ?""",
        (assignment_id,),
    )
    for r in rows:
        applied.setdefault((r["submission_id"], r["problem_id"]), []).append(r["deduction"])
    probs = problems(conn, assignment_id)
    return {
        (s["id"], p["id"]): problem_score(p["max_points"], applied.get((s["id"], p["id"]), []))
        for s in submissions(conn, assignment_id)
        for p in probs
    }


def graded_pairs(conn: sqlite3.Connection, assignment_id: int) -> set[tuple[int, int]]:
    rows = conn.execute(
        """SELECT g.submission_id, g.problem_id FROM graded g
           JOIN problems p ON p.id = g.problem_id WHERE p.assignment_id = ?""",
        (assignment_id,),
    )
    return {(r[0], r[1]) for r in rows}


def progress(conn: sqlite3.Connection, assignment_id: int) -> dict:
    (course_id,) = conn.execute("SELECT course_id FROM assignments WHERE id = ?", (assignment_id,)).fetchone()
    subs = submissions(conn, assignment_id)
    n_problems = len(problems(conn, assignment_id))
    return {
        "submissions": len(subs),
        "matched": sum(1 for s in subs if s["student_id"] is not None),
        "students": conn.execute("SELECT COUNT(*) FROM students WHERE course_id = ?", (course_id,)).fetchone()[0],
        "graded": len(graded_pairs(conn, assignment_id)),
        "gradable": len(subs) * n_problems,
    }
