"""Scratch paper: scrap work scanned behind a student's test. On the organize screen the test is
pulled down over it, every test after it moves along, and grading shows it on a tab of its own."""

import pymupdf

from app import db
from conftest import add_comment, place, upload


def setup(client, fixtures, scan="scratch") -> tuple[int, dict]:
    """The fixture roster and an assignment with the blank test and one scan, nothing matched."""
    cid = client.post("/api/courses", json={"name": "C"}).json()["id"]
    client.put(f"/api/courses/{cid}/roster", json={"text": fixtures["roster"].read_text()})
    aid = client.post(f"/api/courses/{cid}/assignments", json={"name": "Quiz"}).json()["id"]
    upload(client, f"/api/assignments/{aid}/blank", fixtures["blank"])
    return aid, upload(client, f"/api/assignments/{aid}/batches", fixtures[scan])["batches"][0]


def state(client, batch_id: int) -> dict:
    return client.get(f"/api/batches/{batch_id}/pages").json()


def layout(client, batch_id: int) -> tuple[list[list[int]], list[int]]:
    """The scan pages of every test, then the spare ones."""
    s = state(client, batch_id)
    return [[p["scan_page"] for p in t["pages"]] for t in s["tests"]], [p["scan_page"] for p in s["spare"]]


def pull(client, batch_id: int, sizes: list[int]):
    """Give the tests these lengths, keeping the pages where they are."""
    s = state(client, batch_id)
    pages = [p for t in s["tests"] for p in t["pages"]] + s["spare"]
    return client.put(f"/api/batches/{batch_id}/pages", json={"pages": pages, "sizes": sizes})


def span(first: int, last: int) -> list[int]:
    return list(range(first, last + 1))


def test_pulling_a_test_down_takes_its_scratch_paper(client, fixtures):
    aid, batch = setup(client, fixtures)
    # 5 + 1 + 5 + 5 + 2 pages cut every 5: Alice's scratch page starts Bob's test.
    assert layout(client, batch["id"]) == ([span(0, 4), span(5, 9), span(10, 14)], [15, 16, 17])
    assert (batch["leftover"], batch["scratch"]) == (3, 0)

    assert pull(client, batch["id"], [6, 5, 5]).status_code == 200
    assert layout(client, batch["id"]) == ([span(0, 5), span(6, 10), span(11, 15)], [16, 17])
    pull(client, batch["id"], [6, 5, 7])
    assert layout(client, batch["id"]) == ([span(0, 5), span(6, 10), span(11, 17)], [])

    b = client.get(f"/api/assignments/{aid}").json()["batches"][0]
    assert (b["tests"], b["leftover"], b["scratch"]) == (3, 0, 2)
    subs = client.get(f"/api/assignments/{aid}/grading").json()["submissions"]
    assert [(s["first_page"], s["page_count"], s["pages_per_test"]) for s in subs] == [(0, 6, 5), (6, 5, 5), (11, 7, 5)]


def test_moving_pages_keeps_every_test_its_length(client, fixtures):
    _, batch = setup(client, fixtures)
    pull(client, batch["id"], [6, 5, 5])
    s = state(client, batch["id"])
    pages = [p for t in s["tests"] for p in t["pages"]] + s["spare"]
    pages.insert(0, pages.pop(5))  # the scratch page went through the feeder first
    client.put(f"/api/batches/{batch['id']}/pages", json={"pages": pages})
    assert layout(client, batch["id"]) == ([[5, *span(0, 4)], span(6, 10), span(11, 15)], [16, 17])


def test_a_test_pushed_off_the_end_goes_and_comes_back_as_a_new_one(client, fixtures):
    aid, batch = setup(client, fixtures, scan="scans")  # 15 pages: 3 tests and nothing spare
    subs = client.get(f"/api/assignments/{aid}/submissions").json()
    last = subs["submissions"][2]
    client.put(f"/api/submissions/{last['id']}/student", json={"student_id": subs["students"][2]["id"]})
    client.patch(f"/api/batches/{batch['id']}", json={"checked": True})

    pull(client, batch["id"], [6, 5, 5])
    assert layout(client, batch["id"]) == ([span(0, 5), span(6, 10)], [11, 12, 13, 14])
    detail = client.get(f"/api/assignments/{aid}").json()
    assert (detail["batches"][0]["tests"], detail["progress"]["matched"]) == (2, 0)
    assert detail["batches"][0]["checked"] is True, "losing a test leaves the others as they were checked"

    # Given back, the pages left over make a whole test once more: a new one, to be matched again.
    pull(client, batch["id"], [5, 5])
    assert layout(client, batch["id"]) == ([span(0, 4), span(5, 9), span(10, 14)], [])
    detail = client.get(f"/api/assignments/{aid}").json()
    assert detail["batches"][0]["checked"] is False, "the new test has not been looked at"
    new = client.get(f"/api/assignments/{aid}/submissions").json()["submissions"][2]
    assert new["id"] != last["id"] and new["student_id"] is None


def test_the_last_test_takes_what_is_left(client, fixtures):
    _, batch = setup(client, fixtures)
    pull(client, batch["id"], [5, 5, 8])
    assert layout(client, batch["id"]) == ([span(0, 4), span(5, 9), span(10, 17)], [])
    # Pulling the first one down leaves the last fewer pages, but still a whole test's worth.
    pull(client, batch["id"], [7, 5, 8])
    assert layout(client, batch["id"]) == ([span(0, 6), span(7, 11), span(12, 17)], [])


def test_giving_scratch_paper_back_takes_its_comments_with_it(client, fixtures):
    aid, batch = setup(client, fixtures)
    pull(client, batch["id"], [6, 5, 5])
    grading = client.get(f"/api/assignments/{aid}/grading").json()
    first = grading["submissions"][0]["id"]
    c = add_comment(client, grading["problems"][0]["id"], "See your scratch paper", 1)
    place(client, first, c, page=1)
    place(client, first, c, page=5)
    r = client.post(f"/api/submissions/{first}/annotations", json={"comment_id": c, "page": 6, "x": 0, "y": 0})
    assert r.status_code == 400
    assert state(client, batch["id"])["tests"][0]["marks"] == [1, 5]

    pull(client, batch["id"], [5, 5, 5])
    annotations = client.get(f"/api/assignments/{aid}/grading").json()["annotations"]
    assert [(a["submission_id"], a["page"]) for a in annotations] == [(first, 1)]


def test_lengths_are_checked(client, fixtures):
    _, batch = setup(client, fixtures)
    assert pull(client, batch["id"], [6, 5]).status_code == 400
    assert pull(client, batch["id"], [4, 5, 5]).status_code == 400
    assert layout(client, batch["id"]) == ([span(0, 4), span(5, 9), span(10, 14)], [15, 16, 17])


def test_the_next_pdf_carries_on_after_the_scratch_paper(client, fixtures):
    aid, batch = setup(client, fixtures)
    pull(client, batch["id"], [6, 5, 5])
    upload(client, f"/api/assignments/{aid}/batches", fixtures["scans"])  # 18 + 15 pages
    tests, spare = layout(client, batch["id"])
    assert tests[:3] == [span(0, 5), span(6, 10), span(11, 15)], "the tests already there keep their pages"
    assert tests[3:] == [span(16, 20), span(21, 25), span(26, 30)]
    assert spare == [31, 32]
    subs = client.get(f"/api/assignments/{aid}/submissions").json()["submissions"]
    assert [s["first_page"] for s in subs] == [0, 6, 11, 16, 21, 26]


def test_scratch_paper_is_exported_with_its_test(client, fixtures):
    aid, batch = setup(client, fixtures)
    pull(client, batch["id"], [6, 5, 7])
    subs = client.get(f"/api/assignments/{aid}/submissions").json()
    for sub, student in zip(subs["submissions"], subs["students"]):
        client.put(f"/api/submissions/{sub['id']}/student", json={"student_id": student["id"]})
    carol = subs["submissions"][2]["id"]
    problems = client.get(f"/api/assignments/{aid}").json()["problems"]
    place(client, carol, add_comment(client, problems[0]["id"], "Wrong on the scratch paper", 2), page=6)

    rows = client.get(f"/api/assignments/{aid}/results").json()["rows"]
    assert [r["total"] for r in rows] == [40, 40, 38], "a comment on scratch paper counts like any other"

    client.post(f"/api/assignments/{aid}/export")
    with pymupdf.open(db.data_dir() / "exports" / "Quiz" / "Testcase_Carol.pdf") as doc:
        assert doc.page_count == 7
        # Every scanned page is one image; the comment's label is one more, on the page it was put on.
        assert [len(page.get_images()) for page in doc][5:] == [1, 2]
