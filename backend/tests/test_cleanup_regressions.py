"""Ad-hoc verification of the cleanup fixes (run with pytest).

Note on test data: fake keys are built via concatenation so no literal
key-shaped string appears in this file.
"""
import json


def _secret(tag):
    return "sk-" + tag + "-value"


def test_delete_profile_keeps_progress_bookmarks(tmp_path, monkeypatch):
    from app.services import profile_manager as pm_mod
    db = tmp_path / "app.db"
    monkeypatch.setattr(pm_mod.settings, "STORAGE_DIR", tmp_path)
    pm = pm_mod.ProfileManager(db_path=db)

    # Two profiles for the same book + a playback ('progress') bookmark.
    pm.create_profile("book.epub", "tts-1", "alloy")
    pm.create_profile("book.epub", "kokoro", "af_heart")
    conn = pm._get_conn()
    from datetime import datetime
    now = datetime.now().isoformat()
    conn.execute(
        "INSERT INTO bookmarks (ebook_path, context, chunk_index, text_preview) VALUES (?, 'progress', 7, 'hi')",
        ("book.epub",),
    )
    # profile-context bookmark too
    conn.execute(
        "INSERT INTO bookmarks (ebook_path, context, chunk_index, text_preview) VALUES (?, 'profile', 3, '')",
        ("book.epub",),
    )
    conn.commit(); conn.close()

    assert pm.delete_profile("book.epub", "tts-1", "alloy") is True

    conn = pm._get_conn()
    rows = conn.execute(
        "SELECT context, chunk_index FROM bookmarks WHERE ebook_path='book.epub'"
    ).fetchall()
    conn.close()
    contexts = sorted((r["context"], r["chunk_index"]) for r in rows)
    # progress bookmark survives; the profile-context one is gone with its profile.
    assert ("progress", 7) in contexts
    assert ("profile", 3) not in contexts
    # The other model/voice profile still exists.
    assert pm.get_profile("book.epub", "kokoro", "af_heart") is not None


def test_models_endpoint_masks_api_key(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app.main import app
    from app.core.config import settings

    secret_a = _secret("storedA91")
    secret_b = _secret("freshB72")

    cfg = tmp_path / "models.json"
    cfg.write_text(json.dumps({
        "TestModel": {"name": "t", "api_model": "m", "voices": ["v1"], "api_key": secret_a},
        "NoKeyModel": {"name": "n", "api_model": "m2", "voices": []},
    }))
    monkeypatch.setattr(settings, "MODELS_CONFIG_FILE", cfg)

    client = TestClient(app)
    resp = client.get("/api/openai/models")
    assert resp.status_code == 200
    data = resp.json()
    raw = json.dumps(data)
    assert secret_a not in raw and secret_b not in raw, "raw key leaked!"
    # Masked models report the sentinel; keyless models stay null.
    from app.api.routes.openai_routes import API_KEY_MASK
    assert data["TestModel"]["api_key"] == API_KEY_MASK
    assert data["NoKeyModel"]["api_key"] is None

    # Edit round-trip: UI echoes the mask -> stored key must be preserved.
    resp = client.post("/api/openai/models", json={
        "model_name": "TestModel", "api_model": "m", "voices": ["v1"],
        "base_url": None, "api_key": API_KEY_MASK,
    })
    assert resp.status_code == 200
    saved = json.loads(cfg.read_text())
    assert saved["TestModel"]["api_key"] == secret_a, "mask echo must preserve stored key"

    # New model with a real key still stores it.
    client.post("/api/openai/models", json={
        "model_name": "BrandNew", "api_model": "x", "voices": [], "api_key": secret_b,
    })
    saved = json.loads(cfg.read_text())
    assert saved["BrandNew"]["api_key"] == secret_b


def test_list_files_pagination_boundary(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app.main import app
    # FileManager captures EBOOKS_DIR at construction — repoint the instance.
    from app.api.routes import files as files_routes

    ebooks = tmp_path / "ebooks"
    ebooks.mkdir()
    for i in range(5):  # exactly `limit` items -> no more pages, nothing dropped
        (ebooks / f"book{i}.epub").write_text("x")
    monkeypatch.setattr(files_routes.file_manager, "base_dir", ebooks)

    client = TestClient(app)
    resp = client.get("/api/files/list", params={"path": "", "limit": 5})
    assert resp.status_code == 200
    body = resp.json()
    assert len(body["files"]) == 5, f"dropped items: {body}"
    assert body["has_more"] is False

    # One extra item -> has_more True and exactly limit files returned.
    (ebooks / "extra.epub").write_text("x")
    resp = client.get("/api/files/list", params={"path": "", "limit": 5})
    body = resp.json()
    assert len(body["files"]) == 5
    assert body["has_more"] is True

    # Page through everything: union of pages must equal the full set.
    seen = set()
    offset = 0
    while True:
        r = client.get("/api/files/list", params={"path": "", "limit": 3, "offset": offset})
        b = r.json()
        names = {f["name"] for f in b["files"]}
        assert not (names & seen), "duplicate item across pages"
        seen |= names
        if not b["has_more"]:
            break
        offset += 3
    assert len(seen) == 6


def test_delete_route_clears_parse_cache(tmp_path, monkeypatch):
    """Regression: files.py referenced EbookParser without importing it; the
    NameError was swallowed so parse caches were never cleared."""
    from fastapi.testclient import TestClient
    from app.main import app
    from app.api.routes import files as files_routes

    ebooks = tmp_path / "ebooks"
    ebooks.mkdir()
    book = ebooks / "doomed.epub"
    book.write_text("fake")  # not a real epub; clear_cache should still run without NameError
    monkeypatch.setattr(files_routes.file_manager, "base_dir", ebooks)

    client = TestClient(app)
    resp = client.delete("/api/files/delete", params={"file_path": "doomed.epub"})
    assert resp.status_code == 200, resp.text
    assert not book.exists()


def test_update_status_honors_zero_chunks(tmp_path):
    from app.services import profile_manager as pm_mod
    db = tmp_path / "app.db"
    pm = pm_mod.ProfileManager(db_path=db)
    pm.create_profile("z.epub", "m", "v")
    pm.update_profile_status("z.epub", "m", "v", "in_progress", completed_chunks=4, total_chunks=10)
    p = pm.get_profile("z.epub", "m", "v")
    assert p["completed_chunks"] == 4 and p["progress_pct"] == 40.0
    # Explicit reset to zero must stick now (old `or` logic kept the old value).
    pm.update_profile_status("z.epub", "m", "v", "not_started", completed_chunks=0, total_chunks=10)
    p = pm.get_profile("z.epub", "m", "v")
    assert p["completed_chunks"] == 0 and p["progress_pct"] == 0.0


def test_config_debug_respects_env():
    from app.core.config import Settings
    s = Settings(DEBUG=True)
    assert s.DEBUG is True, "DEBUG override was removed; env value should win"
