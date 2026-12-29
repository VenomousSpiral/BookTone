"""Regression guards for performance-sensitive behaviour.

These tests protect things that are easy to undo by accident:

1. Request handlers must not run blocking work on the event loop. An ``async def``
   handler with no ``await`` executes its whole body inside the loop, so one slow TTS
   call stalls every other request (playback progress polls, cache-status polling,
   concurrent chunk prefetch). Sync ``def`` handlers are dispatched to FastAPI's
   threadpool instead.

2. The audio endpoint must serve several chunks concurrently and keep answering
   unrelated requests while a chunk is being synthesized.

3. Expensive work stays memoized/deduplicated: TTS clients (keep-alive), models.json,
   ebook file hashes, parsed-book memory cache size, ffprobe calls per unique file.
"""
import ast
import inspect
import os
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import pytest
from fastapi.testclient import TestClient

ROUTES_DIR = os.path.join(os.path.dirname(__file__), "..", "app", "api", "routes")


def _async_handlers_without_await():
    """Return (file, handler) pairs that are async but never await."""
    offenders = []
    for name in sorted(os.listdir(ROUTES_DIR)):
        if not name.endswith(".py"):
            continue
        path = os.path.join(ROUTES_DIR, name)
        with open(path, "r", encoding="utf-8") as fh:
            tree = ast.parse(fh.read(), filename=path)
        for node in ast.walk(tree):
            if isinstance(node, ast.AsyncFunctionDef):
                if not any(isinstance(child, ast.Await) for child in ast.walk(node)):
                    offenders.append((name, node.name))
    return offenders


class TestEventLoopIsNotBlockedByHandlers:
    def test_no_async_handler_without_await(self):
        offenders = _async_handlers_without_await()
        assert not offenders, (
            "These handlers are 'async def' but never await, so their blocking work "
            f"(disk I/O, TTS HTTP calls) runs on the event loop: {offenders}. Declare them "
            "as plain 'def' so FastAPI dispatches them to its threadpool."
        )

    def test_audio_handler_is_synchronous(self):
        from app.api.routes import audio_routes

        assert not inspect.iscoroutinefunction(audio_routes.generate_audio), (
            "generate_audio must stay a sync function to keep TTS off the event loop"
        )


class TestConcurrentAudioRequests:
    """Several chunk requests must overlap instead of serialising."""

    SLOW_SECONDS = 0.4
    REQUESTS = 3

    def test_parallel_generation_and_responsive_server(self, monkeypatch, tmp_path):
        from app.main import app
        from app.services import stream_service as service

        client = TestClient(app)
        ebook = tmp_path / "book.epub"
        ebook.write_bytes(b"\x00" * 512)

        # Bypass parsing and settings storage: only concurrency behaviour is under test.
        monkeypatch.setattr(service, "get_text_segment", lambda *a, **k: "hello world")
        monkeypatch.setattr(service, "load_settings", lambda: {})

        in_flight = 0
        peak_in_flight = 0
        lock = threading.Lock()

        def fake_generate(*args, **kwargs):
            nonlocal in_flight, peak_in_flight
            with lock:
                in_flight += 1
                peak_in_flight = max(peak_in_flight, in_flight)
            try:
                time.sleep(self.SLOW_SECONDS)  # stand-in for a TTS server round-trip
                return b"\x00" * 64
            finally:
                with lock:
                    in_flight -= 1

        monkeypatch.setattr(service, "generate_audio_for_text", fake_generate)

        payload = {
            "ebook_path": str(ebook),
            "start_char": 0,
            "end_char": 11,
            "model": "test-model",
            "voice": "test-voice",
            # Skip the disk cache so every request reaches generation.
            "use_cached_audio": False,
        }

        results = {}

        def fire(i):
            resp = client.post("/api/stream/audio", json=payload)
            results[i] = (resp.status_code, time.time())

        threads = [threading.Thread(target=fire, args=(i,)) for i in range(self.REQUESTS)]
        started = time.time()
        for thread in threads:
            thread.start()

        # While generation is running the server must still answer other requests.
        health_latency = None
        while not results and time.time() < started + self.SLOW_SECONDS / 2:
            t0 = time.perf_counter()
            assert client.get("/health").status_code == 200
            health_latency = time.perf_counter() - t0

        for thread in threads:
            thread.join(timeout=30)

        elapsed = time.time() - started
        serialized_floor = self.SLOW_SECONDS * self.REQUESTS

        assert all(status == 200 for status, _ in results.values()), (
            f"Expected every audio request to succeed, got {results}"
        )
        # Serialized execution would need >= REQUESTS * SLOW_SECONDS; overlapping work
        # finishes in roughly one round-trip. Loose bound keeps this non-flaky on CI.
        assert elapsed < serialized_floor - self.SLOW_SECONDS / 2, (
            f"{self.REQUESTS} concurrent audio requests took {elapsed:.2f}s — they were "
            f"serialised (~{serialized_floor:.1f}s expected when blocking the loop)"
        )
        assert peak_in_flight > 1, (
            f"Requests never overlapped (peak in flight = {peak_in_flight})"
        )
        assert health_latency is not None and health_latency < self.SLOW_SECONDS / 4, (
            f"/health took {health_latency:.3f}s during generation — event loop blocked"
        )


class TestTTSClientReuse:
    def test_clients_are_reused_per_endpoint(self):
        from app.services import stream_service as service

        cfg_a = {"base_url": "http://reuse.test/v1", "api_key": "k"}
        cfg_b = {"base_url": "http://other.test/v1", "api_key": "j"}

        first = service._get_openai_client(cfg_a)
        second = service._get_openai_client(cfg_a)
        other = service._get_openai_client(cfg_b)

        assert first is second, "TTS clients should be pooled per endpoint (keep-alive)"
        assert other is not first, "Different endpoints must get separate pools"


class TestModelConfigMemo:
    def test_parsed_models_reused_until_file_changes(self):
        import json

        from app.core.config import settings
        from app.services import stream_service as service

        config_path = Path(settings.MODELS_CONFIG_FILE)
        original = config_path.read_text() if config_path.exists() else "{}"
        try:
            first, second = service._load_models(), service._load_models()
            assert (first is None) == (second is None)
            if first is not None:
                assert first is second, "models.json should be re-read only when it changes"

            config_path.parent.mkdir(parents=True, exist_ok=True)
            config_path.write_text(
                json.dumps({"memo-probe": {"base_url": "http://probe.test/v1"}})
            )
            data = service._load_models()
            assert data is not None and data.get("memo-probe"), (
                "Editing models.json must invalidate the memo"
            )
        finally:
            config_path.write_text(original)


class TestParseCacheIsBounded:
    def test_memory_cache_respects_cap(self):
        from app.services.ebook_parser import EbookParser

        parser = EbookParser()
        for i in range(EbookParser._PARSE_CACHE_MAX_ENTRIES + 5):
            parser._remember_parse(f"key{i}", {"mtime": float(i), "data": {}})
        assert len(parser._parse_cache) <= EbookParser._PARSE_CACHE_MAX_ENTRIES

    def test_file_hash_is_memoized_and_invalidated(self, tmp_path):
        from app.services.ebook_parser import EbookParser

        parser = EbookParser()
        book = tmp_path / "demo.epub"
        book.write_bytes(b"x" * 4096)

        first = parser._compute_file_hash(book)
        assert first == parser._compute_file_hash(book), "hash should be memoized per revision"

        time.sleep(0.01)
        book.write_bytes(b"x" * 4096 + b"more")
        assert parser._compute_file_hash(book) != first, (
            "changed content must not return a stale hash"
        )


class TestChunkDurationProbing:
    """ffprobe work must be deduplicated per physical file."""

    @staticmethod
    def _fake_run_factory():
        calls = []

        class Result:
            returncode = 0
            stdout = "5.0\n"

        def fake_run(cmd):
            calls.append(str(cmd[-1]))
            return Result()

        return calls, fake_run

    def test_unique_files_probed_once(self, monkeypatch):
        from app.services import download_service as ds

        calls, fake_run = self._fake_run_factory()
        monkeypatch.setattr(ds, "run", fake_run)

        files = [f"/tmp/cache/{i:016x}.opus" for i in range(20)]
        # 4 distinct content hashes repeated across 20 chunks.
        chunks = [{"index": i, "_content_hash": f"h{i % 4}"} for i in range(20)]

        durations = ds.build_chunk_durations(files, chunks)

        assert len(durations) == len(chunks)
        unique_probed = set(calls)
        # Only referenced physical files are probed, and each exactly once.
        assert 0 < len(unique_probed) <= 4, f"expected dedup to ~4 probes, got {len(unique_probed)}"
        assert len(set(calls)) == len(calls), "a file was probed more than once"

    def test_position_fallback_probes_each_file_once(self, monkeypatch):
        from app.services import download_service as ds

        calls, fake_run = self._fake_run_factory()
        monkeypatch.setattr(ds, "run", fake_run)

        files = [f"/tmp/cache/{i:016x}.opus" for i in range(5)]
        durations = ds.build_chunk_durations(files)

        assert durations == {0: 5.0, 1: 5.0, 2: 5.0, 3: 5.0, 4: 5.0}
        assert len(calls) == 5

    def test_duplicate_chunks_get_zero_duration(self):
        from app.services import download_service as ds

        durations = ds.build_chunk_durations(
            ["/tmp/cache/a.opus", "/tmp/cache/b.opus"],
            [
                {"index": 0, "_content_hash": "x"},
                {"index": 1, "_content_hash": "y"},
                {"index": 2, "_content_hash": "x"},  # duplicate text → no extra time
            ],
        )
        assert durations[2] == 0.0

    def test_parallel_probe_is_faster_than_serial(self):
        from app.services import download_service as ds

        paths = [f"/tmp/cache/{i:016x}.opus" for i in range(12)]
        sleep_calls = []

        class Result:
            returncode = 0
            stdout = "5.0\n"

        def slow_run(cmd):
            time.sleep(0.05)  # simulate ffprobe process startup cost
            sleep_calls.append(str(cmd[-1]))
            return Result()

        original_run = ds.run
        try:
            ds.run = slow_run
            start = time.time()
            result = ds.probe_durations(paths)
            elapsed = time.time() - start
        finally:
            ds.run = original_run

        assert len(result) == 12
        # Serial execution would take >= 0.6s; parallel batching must be well under it.
        assert elapsed < 0.4, f"probe_durations took {elapsed:.2f}s — not running in parallel"


class TestCacheScanCounts:
    """The scandir-based scan must report exactly what glob+stat reported before."""

    def test_counts_and_sizes_match_glob_stat(self, tmp_path):
        from app.core.config import settings
        from app.services.cache_service import CacheService

        ebook = tmp_path / "unit-test.epub"
        ebook.write_bytes(b"book")

        service = CacheService(audio_format="opus", compute_hash_fn=lambda p: "unit-test-hash")
        voice_dir = service.get_cache_dir(str(ebook), "model-a", "voice-b")
        voice_dir.mkdir(parents=True, exist_ok=True)

        for i in range(25):
            (voice_dir / f"{i:016x}.opus").write_bytes(b"z" * (i + 1))
        # Legacy position-named file must still be counted.
        (voice_dir / "audio_0_9.opus").write_bytes(b"y" * 42)

        status = service.get_cache_status(str(ebook), model="model-a", voice="voice-b")

        expected_files = sum(1 for p in voice_dir.glob("*.opus"))
        expected_bytes = sum(p.stat().st_size for p in voice_dir.glob("*.opus"))
        assert status["cached_chunks"] == expected_files
        assert status["total_size_bytes"] == expected_bytes