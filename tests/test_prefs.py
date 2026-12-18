"""Screen layout preferences (column widths), kept in the database rather than the browser."""


def test_prefs_start_empty(client):
    assert client.get("/api/prefs").json() == {}


def test_a_pref_is_stored_replaced_and_removed(client):
    assert client.put("/api/prefs/width.grade.side", json={"value": 280}).status_code == 200
    client.put("/api/prefs/width.grade.key", json={"value": 0})  # a shut column is a width of 0
    assert client.get("/api/prefs").json() == {"width.grade.side": 280, "width.grade.key": 0}

    client.put("/api/prefs/width.grade.side", json={"value": 400})
    assert client.get("/api/prefs").json()["width.grade.side"] == 400

    client.put("/api/prefs/width.grade.side", json={"value": None})  # a double-click reset
    assert client.get("/api/prefs").json() == {"width.grade.key": 0}
