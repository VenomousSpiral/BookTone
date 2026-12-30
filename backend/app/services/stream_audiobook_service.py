"""
Stream Audiobook Service
Manages audiobook profiles and generation using the stream cache.
Each profile = {ebook_path}:{model}:{voice} combo with independent progress tracking.

Uses extracted GenerationQueue and ProfileManager for separation of concerns.
"""
import asyncio
import logging
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Optional, Tuple

from app.services.ebook_parser import EbookParser
from app.services.stream_service import StreamService
from app.services.generation_queue import GenerationQueue
from app.services.profile_manager import ProfileManager
from app.core.config import settings

logger = logging.getLogger(__name__)


class StreamAudiobookService:
    """Manages audiobook profiles and orchestrates generation using stream cache."""

    def __init__(self):
        self.stream_service = StreamService()
        self.ebook_parser = EbookParser()
        self.queue = GenerationQueue()
        self.profile_manager = ProfileManager()
        # Thread pool for blocking I/O (file reads/writes, HTTP calls) during generation
        # This prevents concurrent book generation from blocking the event loop entirely.
        self._io_executor = ThreadPoolExecutor(max_workers=4)

    def close(self) -> None:
        """Release worker threads when the application shuts down."""
        self._io_executor.shutdown(wait=False, cancel_futures=True)

    def create_profile(self, ebook_path: str, model: str, voice: str) -> dict:
        """Create a new profile for an ebook/model/voice combo."""
        total_chunks = 0
        chapters = []
        try:
            ebook_data = self.stream_service.parse_ebook_for_streaming(ebook_path)
            total_chunks = len(ebook_data["chunks"])
            chapters = ebook_data.get("chapters", [])
        except Exception:
            pass

        return self.profile_manager.create_profile(
            ebook_path, model, voice,
            total_chunks=total_chunks, chapters=chapters,
        )

    def pause_generation(self, ebook_path: str, model: str, voice: str) -> dict:
        """Pause current generation - cancels the running task."""
        key = f"{ebook_path}:{model}:{voice}"
        self.queue.set_item_paused(key, True)

        current = self.queue.get_current_tuple()
        if (
            current
            and current[0] == ebook_path
            and current[1] == model
            and current[2] == voice
        ):
            task = current[3]
            if task and not task.done():
                logger.info(
                    "[QUEUE] Cancelling task for %s/%s/%s",
                    ebook_path, model, voice,
                )
                task.cancel()
            self.queue.clear_current()

        self.profile_manager.update_profile_status(
            ebook_path, model, voice, "paused"
        )
        profile = self.profile_manager.get_profile(ebook_path, model, voice)
        if profile:
            return dict(profile)
        return {
            "ebook_path": ebook_path,
            "model": model,
            "voice": voice,
            "status": "paused",
        }

    async def resume_generation(
        self, ebook_path: str, model: str, voice: str, background_tasks
    ) -> dict:
        """Resume current generation or start next in queue."""
        key = f"{ebook_path}:{model}:{voice}"
        self.queue.set_item_paused(key, False)

        if not self.profile_manager.get_profile(ebook_path, model, voice):
            self.create_profile(ebook_path, model, voice)

        self.profile_manager.update_profile_status(
            ebook_path, model, voice, "in_progress"
        )
        self.queue.enqueue(ebook_path, model, voice)
        await self._start_next_in_queue(background_tasks)

        profile = self.profile_manager.get_profile(ebook_path, model, voice)
        return dict(profile) if profile else {}

    # ------------------------------------------------------------------ #
    #  Cache info (reads disk, not profiles)                              #
    # ------------------------------------------------------------------ #

    def get_ebook_cache_info(self, ebook_path: str) -> Optional[dict]:
        """
        Scan the actual disk cache for an ebook and return detailed cache info.
        The disk IS the source of truth (cache-first approach).
        """
        try:
            # Use the canonical resolver so legacy same-stem cache dirs are
            # found here too (previously this only checked the exact hash name,
            # which could report "no cache" while downloads still used one).
            base_cache_dir = self.stream_service.cache_service.get_base_cache_dir(
                ebook_path
            )

            if not base_cache_dir.exists():
                return None

            try:
                ebook_data = self.stream_service.parse_ebook_for_streaming(
                    ebook_path
                )
                total_chunks = len(ebook_data["chunks"])
                chapters = ebook_data.get("chapters", [])
            except Exception as e:
                logger.error("[CACHE] Failed to parse ebook: %s", e)
                total_chunks = 0
                chapters = []

            title = Path(ebook_path).stem
            model_voice_caches = []

            for model_dir in sorted(base_cache_dir.iterdir()):
                if not model_dir.is_dir():
                    continue
                for voice_dir in model_dir.iterdir():
                    if not voice_dir.is_dir():
                        continue

                    model_name = model_dir.name
                    voice_name = voice_dir.name

                    combined_file = voice_dir / f"combined.{settings.AUDIO_FORMAT}"
                    has_combined = combined_file.exists()

                    # Step 1: Read ALL audio files from disk in ONE syscall.
                    audio_files_list = list(
                        voice_dir.glob(f"*.{settings.AUDIO_FORMAT}")
                    )

                    # Step 2: Build set of CAS hashes found on disk (includes stale/orphaned).
                    disk_cas_hashes: set[str] = set()
                    for af in audio_files_list:
                        stem = Path(af).stem
                        if len(stem) == 16 and all(c in '0123456789abcdef' for c in stem):
                            disk_cas_hashes.add(stem)

                    # Step 3: Count how many individual chunks have their audio cached.
                    # We check each chunk individually (not via set intersection) because
                    # duplicate content hashes mean multiple chunks share one .opus file,
                    # and using a set would undercount completed work.
                    completed = sum(
                        1 for i in range(total_chunks)
                        if ebook_data["chunks"][i].get("_content_hash") in disk_cas_hashes
                    )

                    is_complete = (
                        completed == total_chunks and total_chunks > 0
                    )

                    # Step 5: Missing chunks — indices whose hash is NOT in disk_cas_hashes.
                    missing_chunks: list[int] = []
                    if total_chunks > 0:
                        for i in range(total_chunks):
                            content_hash = ebook_data["chunks"][i].get("_content_hash")
                            if not content_hash or content_hash not in disk_cas_hashes:
                                missing_chunks.append(i)

                    size_bytes = sum(
                        f.stat().st_size for f in voice_dir.iterdir() if f.is_file()
                    )

                    mv_key = f"{ebook_path}:{model_name}:{voice_name}"
                    is_queue_paused = self.queue.get_item_paused(mv_key)
                    current = self.queue.get_current_tuple()
                    is_queue_current = (
                        current
                        and current[0] == ebook_path
                        and current[1] == model_name
                        and current[2] == voice_name
                    )

                    if is_complete:
                        status = "completed"
                    elif is_queue_paused and (completed > 0 or is_queue_current):
                        status = "paused"
                    elif is_queue_current:
                        status = "in_progress"
                    elif completed > 0:
                        status = "paused"
                    else:
                        status = "not_started"

                    # Get error message from profile if available
                    profile = self.profile_manager.get_profile(ebook_path, model_name, voice_name)
                    cache_error = None
                    if profile and profile.get("status") in ("failed", "not_started"):
                        cache_error = profile.get("error")

                    model_voice_caches.append({
                        "model": model_name,
                        "voice": voice_name,
                        "status": status,
                        "completed_chunks": completed,
                        "total_chunks": total_chunks,
                        "progress": (
                            round(completed / total_chunks * 100, 1)
                            if total_chunks > 0
                            else 0
                        ),
                        "is_complete": is_complete,
                        "has_combined": has_combined,
                        "missing_chunks": missing_chunks,
                        "missing_count": len(missing_chunks),
                        "size_bytes": size_bytes,
                        "size_mb": round(size_bytes / (1024 * 1024), 2),
                        "cache_dir": str(voice_dir),
                        "error": cache_error,
                    })

            return {
                "ebook_path": ebook_path,
                "title": title,
                "total_chunks": total_chunks,
                "has_cache": len(model_voice_caches) > 0,
                "cache_size_mb": round(
                    sum(c["size_bytes"] for c in model_voice_caches)
                    / (1024 * 1024),
                    2,
                ),
                "chapters": chapters,
                "caches": model_voice_caches,
            }

        except FileNotFoundError:
            return None
        except Exception as e:
            logger.error("[CACHE] Failed to get cache info: %s", e)
            return None

    # ------------------------------------------------------------------ #
    #  Generation orchestration                                          #
    # ------------------------------------------------------------------ #

    async def start_generation_for_cache(
        self,
        ebook_path: str,
        model: str,
        voice: str,
        background_tasks,
        resume_from: int = 0,
    ) -> dict:
        """Start (or resume) generation for a specific cache entry."""
        key = f"{ebook_path}:{model}:{voice}"

        profile = self.profile_manager.get_profile(ebook_path, model, voice)
        if profile and profile.get("status") == "completed":
            return dict(profile)

        if self.queue.is_in_queue_or_current(ebook_path, model, voice):
            profile = self.profile_manager.get_profile(ebook_path, model, voice)
            if profile:
                return dict(profile)
            # Never return {}: the UI reads data.model/data.voice and
            # would show "undefined/undefined" even though generation
            # is already running.
            return {
                "ebook_path": ebook_path,
                "model": model,
                "voice": voice,
                "status": "in_progress",
            }

        try:
            # Parse ebook in thread pool to avoid blocking event loop during file I/O
            ebook_data = await asyncio.get_event_loop().run_in_executor(
                self._io_executor,
                lambda: self.stream_service.parse_ebook_for_streaming(ebook_path)
            )
            total_chunks = len(ebook_data["chunks"])
            chapters = ebook_data.get("chapters", [])

            # update_profile_chapters/status are no-ops when no profile
            # exists, and start_generation_for_cache never created one
            # (unlike resume_generation) — so a fresh Generate returned
            # {} and the UI showed "undefined/undefined". Create it.
            if not self.profile_manager.get_profile(ebook_path, model, voice):
                self.profile_manager.create_profile(
                    ebook_path, model, voice,
                    total_chunks=total_chunks, chapters=chapters,
                )
            else:
                self.profile_manager.update_profile_chapters(
                    ebook_path, model, voice, chapters, total_chunks
                )
            self.profile_manager.update_profile_status(
                ebook_path, model, voice, "in_progress"
            )
            self.queue.enqueue(ebook_path, model, voice)

            if self.queue.get_queue_length() == 1 and not self.queue.get_current_tuple():
                await self._start_next_in_queue(background_tasks)

            profile = self.profile_manager.get_profile(ebook_path, model, voice)
            if profile:
                return dict(profile)
            return {
                "ebook_path": ebook_path,
                "model": model,
                "voice": voice,
                "status": "in_progress",
                "total_chunks": total_chunks,
            }

        except Exception as e:
            logger.error("[GENERATION] Failed to start: %s", e)
            self.profile_manager.update_profile_status(
                ebook_path, model, voice, "failed", error=str(e)
            )
            raise

    async def _start_next_in_queue(
        self, background_tasks, item: Optional[Tuple[str, str, str]] = None
    ):
        """Start a generation item. If item is None, dequeue the next one."""
        if item is None:
            item = self.queue.dequeue()
        if not item:
            return

        ebook_path, model, voice = item
        key = f"{ebook_path}:{model}:{voice}"
        logger.info(
            "[QUEUE] Starting generation: %s/%s/%s",
            ebook_path, model, voice,
        )

        async def _generation_task():
            try:
                # Parse ebook in thread pool to avoid blocking event loop during file I/O
                ebook_data = await asyncio.get_event_loop().run_in_executor(
                    self._io_executor,
                    lambda: self.stream_service.parse_ebook_for_streaming(ebook_path)
                )
                total_chunks = len(ebook_data["chunks"])
                chapters = ebook_data.get("chapters", [])

                self.profile_manager.update_profile_chapters(
                    ebook_path, model, voice, chapters, total_chunks
                )
                self.profile_manager.update_profile_status(
                    ebook_path, model, voice, "in_progress"
                )

                # Get cache dir and create in thread pool to avoid blocking
                def _create_cache_dir():
                    d = self.stream_service.get_cache_dir(ebook_path, model, voice)
                    d.mkdir(parents=True, exist_ok=True)
                    return d
                
                cache_dir = await asyncio.get_event_loop().run_in_executor(
                    self._io_executor, _create_cache_dir)

                # CAS: build set of content hashes already cached on disk (file I/O)
                def _scan_existing_hashes():
                    hashed = set()
                    if cache_dir.exists():
                        import os
                        for fname in os.listdir(str(cache_dir)):
                            full_path = cache_dir / fname
                            try:
                                stem = Path(fname).stem
                                # Valid MD5-prefix filename is 16 hex chars (no directory separators)
                                if len(stem) == 16 and all(c in '0123456789abcdef' for c in stem):
                                    hashed.add(stem)
                            except Exception:
                                pass
                    return hashed
                
                existing_hashed = await asyncio.get_event_loop().run_in_executor(
                    self._io_executor, _scan_existing_hashes)

                completed = 0
                for i in range(total_chunks):
                    if self.queue.get_item_paused(key):
                        logger.info(
                            "[QUEUE] Paused at chunk %d/%d", i, total_chunks
                        )
                        self.profile_manager.update_profile_status(
                            ebook_path, model, voice,
                            "paused", completed_chunks=completed,
                        )
                        self.queue.clear_current()
                        return

                    chunk = ebook_data["chunks"][i]
                    start_char = chunk["start_idx"]
                    end_char = chunk["end_idx"]

                    # CAS: use content hash as stable identifier across ebook versions
                    content_hash = chunk.get("_content_hash")
                    if content_hash and content_hash in existing_hashed:
                        completed += 1
                        continue

                    text = chunk.get("text", chunk.get("display_text", ""))
                    if not text or not text.strip():
                        continue

                    try:
                        # Audiobook generation always saves to disk regardless of streaming setting
                        # Run blocking HTTP call in thread pool so concurrent books don't block each other
                        def _generate_audio():
                            return self.stream_service.generate_audio_for_text(
                                text, model, voice,
                                ebook_path=ebook_path,
                                start_char=start_char,
                                end_char=end_char,
                                save_to_disk=True,
                            )
                        
                        audio_data = await asyncio.get_event_loop().run_in_executor(
                            self._io_executor, _generate_audio)
                        
                        # Write file in thread pool to avoid blocking event loop
                        def _write_audio():
                            audio_file_path = (
                                cache_dir / f"{content_hash}.{settings.AUDIO_FORMAT}"
                            ) if content_hash else (
                                cache_dir / f"audio_{start_char}_{end_char}.{settings.AUDIO_FORMAT}"
                            )
                            with open(audio_file_path, "wb") as f:
                                f.write(audio_data)
                        
                        await asyncio.get_event_loop().run_in_executor(
                            self._io_executor, _write_audio)

                        completed += 1
                        self.profile_manager.update_profile_status(
                            ebook_path, model, voice,
                            "in_progress",
                            completed_chunks=completed,
                        )
                        await asyncio.sleep(0.5)

                    except Exception as chunk_err:
                        logger.error(
                            "[GENERATION] Chunk %d failed: %s", i, chunk_err
                        )
                        self.profile_manager.update_profile_status(
                            ebook_path, model, voice,
                            "failed",
                            completed_chunks=completed,
                            error=str(chunk_err),
                        )
                        self.queue.clear_current()
                        return

                self.profile_manager.update_profile_status(
                    ebook_path, model, voice,
                    "completed", completed_chunks=completed,
                )
                logger.info(
                    "[QUEUE] Completed: %s/%s/%s - %d/%d chunks",
                    ebook_path, model, voice, completed, total_chunks,
                )

            except asyncio.CancelledError:
                logger.info(
                    "[QUEUE] Task cancelled for %s/%s/%s",
                    ebook_path, model, voice,
                )
                self.profile_manager.update_profile_status(
                    ebook_path, model, voice, "paused"
                )
            except Exception as e:
                logger.error("[GENERATION] Task failed: %s", e)
                self.profile_manager.update_profile_status(
                    ebook_path, model, voice, "failed", error=str(e)
                )
            finally:
                self.queue.clear_current()
                if not self.queue.get_paused() and self.queue.get_queue_length() > 0:
                    # Schedule next item as a background task (can't await here)
                    asyncio.create_task(self._start_next_in_queue(background_tasks))

        # Use asyncio.create_task() instead of get_event_loop().create_task()
        # This is more reliable in FastAPI's async context and handles recursive
        # calls (like from finally block) correctly.
        task = asyncio.create_task(_generation_task())
        self.queue.set_current((ebook_path, model, voice, task))
        logger.info(
            "[QUEUE] Task created and stored: %s/%s/%s",
            ebook_path, model, voice,
        )

    # ------------------------------------------------------------------ #
    #  Cache deletion                                                    #
    # ------------------------------------------------------------------ #

    def delete_cache(self, ebook_path: str, model: str, voice: str) -> dict:
        """Delete cache files AND profile for a specific model/voice."""
        cache_result = self.stream_service.clear_stream_cache(
            ebook_path, model, voice
        )
        self.profile_manager.delete_profile(ebook_path, model, voice)
        self.queue.remove_from_queue(ebook_path, model, voice)

        return {
            "message": "Cache and profile deleted",
            "deleted_files": cache_result.get("deleted_files", 0),
            "deleted_size_mb": cache_result.get("deleted_size_mb", 0),
        }

    def get_cache_info_for_ebook(self, ebook_path: str) -> Optional[dict]:
        """Alias for get_ebook_cache_info (backward compat)."""
        return self.get_ebook_cache_info(ebook_path)

    # ------------------------------------------------------------------ #
    #  Queue management                                                  #
    # ------------------------------------------------------------------ #

    def get_queue_status(self) -> dict:
        return self.queue.get_queue_status()

    def clear_queue(self):
        self.queue.clear()
        self.queue.set_paused(False)
        self.queue.clear_current()
        return {"message": "Queue cleared"}


# Global instance
stream_audiobook_service = StreamAudiobookService()
