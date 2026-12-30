"""Fixture-only video poster cache/publication regressions."""
from contextlib import nullcontext
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import shutil
import tempfile
import unittest
from unittest import mock
from PIL import Image

SPEC = importlib.util.spec_from_file_location("posters_generator", Path(__file__).resolve().parents[1] / "generate_thumbnails.py")
G = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(G)


class PosterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.media = self.root / "media"
        self.media.mkdir()
        self.thumbs = self.root / "thumbs"
        self.manifest = self.root / "data" / "library.json"
        (self.media / "nested").mkdir()
        for name in ("root.MP4", "nested/clip.mov"):
            (self.media / name).write_bytes(b"synthetic-video")
        self.calls = []
        self.tools = mock.patch.object(G.shutil, "which", side_effect=lambda name: name)
        self.tools.start()
        self.addCleanup(self.tools.stop)
        self.probe = mock.patch.object(G, "probe_video_duration", return_value=0.1)
        self.probe.start()
        self.addCleanup(self.probe.stop)

    def poster(self, source, target, tool, size, quality, duration, *, ffprobe_path=None):
        self.calls.append((source, size, quality, duration))
        target.parent.mkdir(parents=True, exist_ok=True)
        Image.new("RGB", (32, 48), "blue").save(target, "WEBP")

    def scan(self, **kwargs):
        result = G.generate(self.media, self.thumbs, kwargs.pop("size", 480), 80,
            manifest_path=self.manifest, **kwargs)
        G.write_manifest(self.media, self.thumbs, self.manifest,
            result["changedDirectories"], result["metadataRecords"])
        return result

    def records(self):
        index = G.read_json(self.manifest)
        records = index["root"]["files"][:]
        for chunk in index["chunks"].values():
            for directory in G.read_json(self.manifest.parent / chunk["file"])["directories"].values():
                records.extend(directory["files"])
        return {entry["path"]: entry for entry in records}

    def test_backfill_reuse_source_settings_missing_and_removed_poster(self):
        G.write_manifest(self.media, self.thumbs, self.manifest)
        mtimes = [path.stat().st_mtime_ns for path in (self.media, self.media / "nested")]
        with mock.patch.object(G, "generate_video_poster", side_effect=self.poster):
            first = self.scan()
            self.assertEqual(first["created"], 2)
            for name, record in self.records().items():
                self.assertEqual(record["thumbnailPath"], name + ".webp")
            second = self.scan()
            self.assertEqual(second["current"], 2)
            self.assertEqual(len(self.calls), 2)
            self.assertEqual(second["changedDirectories"], set())
            (self.thumbs / "root.MP4.webp").unlink()
            self.scan()
            self.assertEqual(len(self.calls), 3)
            self.scan(size=240)
            self.assertEqual(len(self.calls), 5)
            (self.media / "root.MP4").write_bytes(b"different-source")
            self.scan(size=240)
            self.assertEqual(len(self.calls), 6)
        self.assertEqual(mtimes, [path.stat().st_mtime_ns for path in (self.media, self.media / "nested")])
        with mock.patch.object(G, "generate_video_poster", side_effect=ValueError("corrupt")):
            (self.media / "root.MP4").write_bytes(b"broken-source")
            result = self.scan(size=240)
        self.assertEqual(result["failed"], 1)
        self.assertIsNone(self.records()["root.MP4"]["thumbnailPath"])

    def test_pre_upgrade_cache_reuses_posters_and_reextracts_only_changed_or_missing(self):
        self.thumbs.mkdir()
        entries = {}
        originals = {}
        for name in ("root.MP4", "nested/clip.mov"):
            source = self.media / name
            target = self.thumbs / (name + ".webp")
            target.parent.mkdir(parents=True, exist_ok=True)
            # Revision 1 posters could legitimately contain a black intro.
            Image.new("RGB", (32, 48), "black").save(target, "WEBP")
            stat = source.stat()
            entries[name] = G.thumbnail_cache_record(name, {"size": stat.st_size, "mtimeNs": stat.st_mtime_ns}, target)
            entries[name]["posterSettings"] = {"revision": 1, "size": 480, "quality": 80}
            originals[name] = (target.read_bytes(), target.stat().st_mtime_ns)
        cache = self.thumbs / ".thumbnail-cache.json"
        G.write_thumbnail_cache(cache, entries)
        original_cache = cache.read_bytes()

        with mock.patch.object(G, "probe_video_duration", return_value=20.0), \
                mock.patch.object(G.subprocess, "run") as ffmpeg:
            unchanged = self.scan()
        ffmpeg.assert_not_called()
        self.assertEqual(unchanged["current"], 2)
        self.assertEqual(unchanged["created"], 0)
        self.assertEqual(cache.read_bytes(), original_cache)
        for name, original in originals.items():
            target = self.thumbs / (name + ".webp")
            self.assertEqual((target.read_bytes(), target.stat().st_mtime_ns), original)
            self.assertEqual(self.records()[name]["thumbnailPath"], name + ".webp")

        (self.thumbs / "root.MP4.webp").unlink()
        (self.media / "nested/clip.mov").write_bytes(b"changed-video")

        def extract(command, **options):
            Image.new("RGB", (32, 48), "red").save(command[-1], "WEBP")
            return mock.Mock(returncode=0)

        with mock.patch.object(G, "probe_video_duration", return_value=20.0), \
                mock.patch.object(G.subprocess, "run", side_effect=extract) as ffmpeg:
            # A missing poster still has its cached duration from the prior scan.
            changed = self.scan()
        self.assertEqual(changed["created"], 2)
        attempts = {}
        for call in ffmpeg.call_args_list:
            command = call.args[0]
            attempts[Path(command[command.index("-i") + 1]).name] = command[command.index("-ss") + 1]
        self.assertEqual(ffmpeg.call_count, 2)
        self.assertEqual(attempts, {"root.MP4": "5", "clip.mov": "5"})

    def test_pre_upgrade_failure_cache_remains_current(self):
        failures = {}
        for name in ("root.MP4", "nested/clip.mov"):
            stat = (self.media / name).stat()
            failures[name] = {"signature": {"size": stat.st_size, "mtimeNs": stat.st_mtime_ns},
                "posterSettings": {"revision": 1, "size": 480, "quality": 80}}
        cache = self.thumbs / ".thumbnail-failures.json"
        G.write_failure_cache(cache, failures)
        original = cache.read_bytes()
        with mock.patch.object(G.subprocess, "run") as ffmpeg:
            disabled = self.scan(video_thumbnails=False)
            enabled = self.scan()
        ffmpeg.assert_not_called()
        self.assertEqual(disabled["skippedFailures"], 0)
        self.assertEqual(enabled["skippedFailures"], 2)
        self.assertEqual(enabled["failed"], 0)
        self.assertEqual(cache.read_bytes(), original)

    def test_failure_cached_and_settings_retry_without_repeated_warning(self):
        with mock.patch.object(G, "generate_video_poster", side_effect=subprocess.TimeoutExpired("ffmpeg", 15)) as run:
            first = self.scan()
            second = self.scan()
            self.assertEqual(run.call_count, 2)
            self.assertEqual(first["failed"], 2)
            self.assertEqual(second["failed"], 0)
            self.assertEqual(second["skippedFailures"], 2)
            self.assertEqual(G.classify_scan_outcome([], second), "complete")
            self.scan(size=240)
            self.assertEqual(run.call_count, 4)

    def test_thumbnail_only_probes_new_missing_and_changed_posters(self):
        def scan(**options):
            return G.generate(self.media, self.thumbs, 480, 80, **options)

        def extract(command, **options):
            self.assertEqual(command[command.index("-ss") + 1], "5")
            Image.new("RGB", (32, 32), "red").save(command[-1], "WEBP")
            return mock.Mock(returncode=0)

        with mock.patch.object(G, "probe_video_duration", return_value=20.0) as probe, \
                mock.patch.object(G.subprocess, "run", side_effect=extract) as render:
            self.assertEqual(scan()["created"], 2)
            self.assertCountEqual([call.args[0] for call in probe.call_args_list],
                [self.media / "root.MP4", self.media / "nested/clip.mov"])
            self.assertEqual(render.call_count, 2)
            probe.reset_mock()
            render.reset_mock()

            self.assertEqual(scan()["current"], 2)
            (self.thumbs / "root.MP4.webp").unlink()
            self.assertEqual(scan(video_thumbnails=False)["current"], 1)
            with mock.patch.object(G.shutil, "which", side_effect=lambda name: name if name == "ffprobe" else None):
                self.assertEqual(scan()["current"], 1)
            probe.assert_not_called()
            render.assert_not_called()

            self.assertEqual(scan()["created"], 1)
            probe.assert_called_once_with(self.media / "root.MP4", "ffprobe")
            render.assert_called_once()
            probe.reset_mock()
            render.reset_mock()

            (self.media / "nested/clip.mov").write_bytes(b"changed-video")
            self.assertEqual(scan()["created"], 1)
            probe.assert_called_once_with(self.media / "nested/clip.mov", "ffprobe")
            render.assert_called_once()

    def test_thumbnail_only_without_ffprobe_and_with_cached_failures(self):
        with mock.patch.object(G, "probe_video_duration") as probe, \
                mock.patch.object(G, "generate_video_poster", side_effect=ValueError("corrupt")) as render:
            with mock.patch.object(G.shutil, "which", side_effect=lambda name: name if name == "ffmpeg" else None):
                self.assertEqual(G.generate(self.media, self.thumbs, 480, 80)["failed"], 2)
            self.assertEqual([call.kwargs["ffprobe_path"] for call in render.call_args_list], [None, None])
            render.reset_mock()

            # FFprobe is now available, but the sources and failure cache are unchanged.
            self.assertEqual(G.generate(self.media, self.thumbs, 480, 80)["skippedFailures"], 2)
            probe.assert_not_called()
            render.assert_not_called()

    def test_missing_tool_recovers_without_failure_entries(self):
        with mock.patch.object(G.shutil, "which", return_value=None), mock.patch.object(G, "generate_video_poster") as run:
            result = self.scan()
            self.assertEqual(result["failed"], 0)
            run.assert_not_called()
        with mock.patch.object(G, "generate_video_poster", side_effect=self.poster):
            self.assertEqual(self.scan()["created"], 2)

    def test_disable_retains_unchanged_posters_and_images_continue(self):
        with mock.patch.object(G, "generate_video_poster", side_effect=self.poster):
            self.scan()
        Image.new("RGB", (4, 4)).save(self.media / "photo.jpg")
        with mock.patch.object(G, "generate_video_poster") as run:
            result = self.scan(video_thumbnails=False)
            run.assert_not_called()
        self.assertEqual(result["created"], 1)
        self.assertEqual(result["current"], 2)
        self.assertTrue(self.records()["root.MP4"]["thumbnailPath"])
        (self.thumbs / "root.MP4.webp").unlink()
        self.scan(video_thumbnails=False)
        self.assertIsNone(self.records()["root.MP4"]["thumbnailPath"])
        with mock.patch.object(G, "generate_video_poster") as run:
            self.scan(thumbnails=False)
            run.assert_not_called()

    def test_posters_participate_in_safe_orphan_pruning(self):
        with mock.patch.object(G, "generate_video_poster", side_effect=self.poster):
            self.scan()
        (self.media / "root.MP4").unlink()
        with mock.patch.object(G, "generate_video_poster", side_effect=self.poster):
            result = self.scan()
        self.assertEqual(result["thumbnailsPruned"], 1)
        self.assertTrue((self.thumbs / "nested/clip.mov.webp").is_file())

    def test_disabled_or_missing_tool_does_not_clear_completed_failure(self):
        with mock.patch.object(G, "generate_video_poster", side_effect=ValueError("corrupt")) as run:
            self.scan()
            self.scan(video_thumbnails=False)
            with mock.patch.object(G.shutil, "which", return_value=None):
                self.scan()
            result = self.scan()
        self.assertEqual(run.call_count, 2)
        self.assertEqual(result["skippedFailures"], 2)
        self.assertEqual(result["failed"], 0)

    def render_candidates(self, duration, frames, *, ticks=None, ffprobe_path=None):
        target = self.thumbs / "poster.webp"
        target.parent.mkdir(exist_ok=True)
        target.write_bytes(b"previous poster")
        attempts = []
        candidates = iter(frames)

        def run(command, **options):
            attempts.append((command[command.index("-ss") + 1], options["timeout"]))
            self.assertEqual(target.read_bytes(), b"previous poster", "publication waits for selection")
            candidate = next(candidates)
            if isinstance(candidate, Exception):
                raise candidate
            if candidate is None:
                return mock.Mock(returncode=1)
            if isinstance(candidate, bytes):
                Path(command[-1]).write_bytes(candidate)
            else:
                candidate.save(command[-1], "WEBP", lossless=True)
            return mock.Mock(returncode=0)

        clock = nullcontext() if ticks is None else mock.patch.object(G.time, "monotonic", side_effect=ticks)
        with mock.patch.object(G.subprocess, "run", side_effect=run), clock:
            G.generate_video_poster(self.media / "root.MP4", target, "ffmpeg", 480, 80, duration,
                ffprobe_path=ffprobe_path)
        self.assertEqual(list(self.thumbs.glob(".poster-*")), [])
        with Image.open(target) as image:
            self.assertEqual(image.format, "WEBP")
            return attempts, image.convert("RGB").copy()

    def test_seek_positions_and_black_intro_selection(self):
        black = Image.new("RGB", (32, 32), "black")
        visible = Image.new("RGB", (32, 32), "red")
        for duration, positions in ((0.1, ["0.025", "0.075"]), (8, ["2", "6"]),
                (20, ["5", "15"]), (60, ["10", "20"]), (None, ["1", "10"]),
                (0, ["1", "10"]), (-4, ["1", "10"]), (float("nan"), ["1", "10"]),
                (float("inf"), ["1", "10"]), (True, ["1", "10"]), ("8", ["1", "10"])):
            with self.subTest(duration=duration):
                attempts, image = self.render_candidates(duration, [black, visible])
                self.assertEqual([position for position, _ in attempts], positions)
                self.assertEqual(image.tobytes(), visible.tobytes())

    def test_extremely_short_clips_skip_redundant_or_out_of_bounds_retry(self):
        black = Image.new("RGB", (32, 32), "black")
        for duration in (1e-9, 0.0000009):
            with self.subTest(duration=duration):
                attempts, image = self.render_candidates(duration, [black])
                self.assertEqual([position for position, _ in attempts], ["0"])
                self.assertEqual(image.tobytes(), black.tobytes())
        target = self.thumbs / "poster.webp"
        before = target.read_bytes()
        with mock.patch.object(G.subprocess, "run", return_value=mock.Mock(returncode=1)) as ffmpeg:
            with self.assertRaises(ValueError):
                G.generate_video_poster(self.media / "root.MP4", target, "ffmpeg", 480, 80, 1e-9)
        ffmpeg.assert_called_once()
        self.assertEqual(target.read_bytes(), before)
        self.assertEqual(list(self.thumbs.glob(".poster-*")), [])

    def test_normal_dark_and_letterboxed_scenes_use_one_capture(self):
        normal = Image.new("RGB", (64, 64), "red")
        dark = Image.new("RGB", (64, 64), (20, 20, 20))
        night = Image.new("RGB", (64, 64), (4, 4, 4))
        night.paste((100, 100, 100), (0, 0, 16, 12))
        letterboxed = Image.new("RGB", (64, 64), "black")
        letterboxed.paste((24, 24, 24), (0, 24, 64, 40))
        for name, frame in (("normal", normal), ("dark", dark), ("night", night), ("letterboxed", letterboxed)):
            with self.subTest(scene=name):
                attempts, image = self.render_candidates(60, [frame])
                self.assertEqual([position for position, _ in attempts], ["10"])
                self.assertEqual(image.tobytes(), frame.tobytes())

    def test_two_black_frames_keep_the_better_frame_and_keep_the_first_on_a_tie(self):
        black = Image.new("RGB", (32, 32), "black")
        slightly_brighter = Image.new("RGB", (32, 32), (12, 12, 12))
        left, right = black.copy(), black.copy()
        left.paste((12, 12, 12), (0, 0, 16, 32))
        right.paste((12, 12, 12), (16, 0, 32, 32))
        for first, second, expected in ((left, right, left),
                (slightly_brighter, black, slightly_brighter), (black, slightly_brighter, slightly_brighter)):
            attempts, image = self.render_candidates(20, [first, second])
            self.assertEqual([position for position, _ in attempts], ["5", "15"])
            self.assertEqual(image.tobytes(), expected.tobytes())

    def test_failed_or_timed_out_retry_preserves_first_valid_poster(self):
        black = Image.new("RGB", (32, 32), "black")
        for failed in (None, b"not a WebP", Image.new("RGB", (481, 32)),
                OSError("failed to launch"), subprocess.TimeoutExpired("ffmpeg", 15)):
            with self.subTest(failed=failed):
                attempts, image = self.render_candidates(20, [black, failed])
                self.assertEqual([position for position, _ in attempts], ["5", "15"])
                self.assertEqual(image.tobytes(), black.tobytes())

    def test_second_capture_respects_remaining_budget(self):
        black = Image.new("RGB", (32, 32), "black")
        red = Image.new("RGB", (32, 32), "red")
        attempts, _ = self.render_candidates(20, [black, red], ticks=[0, 0, 24])
        self.assertEqual(attempts, [("5", 15), ("15", 6)])
        attempts, image = self.render_candidates(20, [black], ticks=[0, 0, 30])
        self.assertEqual(attempts, [("5", 15)])
        self.assertEqual(image.tobytes(), black.tobytes())
        attempts, image = self.render_candidates(20, [subprocess.TimeoutExpired("ffmpeg", 15), red],
            ticks=[0, 0, 15])
        self.assertEqual(attempts, [("5", 15), ("0", 15)])
        self.assertEqual(image.tobytes(), red.tobytes())

    def test_thumbnail_only_duration_probe_shares_the_poster_budget(self):
        black = Image.new("RGB", (32, 32), "black")
        red = Image.new("RGB", (32, 32), "red")
        clock = mock.Mock(side_effect=[0, 13, 27])

        def timed_out_probe(source, tool):
            self.assertEqual(clock.call_count, 1, "the deadline starts before the duration probe")
            return None

        with mock.patch.object(G, "probe_video_duration", side_effect=timed_out_probe) as probe:
            attempts, image = self.render_candidates(None, [black, red], ticks=clock, ffprobe_path="ffprobe")
        probe.assert_called_once_with(self.media / "root.MP4", "ffprobe")
        self.assertEqual(attempts, [("1", 15), ("10", 3)])
        self.assertEqual(image.tobytes(), red.tobytes())

        with mock.patch.object(G, "probe_video_duration") as probe:
            attempts, _ = self.render_candidates(20, [red], ffprobe_path="ffprobe")
        probe.assert_not_called()
        self.assertEqual([position for position, _ in attempts], ["5"])

    def test_failed_replacement_leaves_the_existing_poster_and_cleans_up(self):
        target = self.thumbs / "poster.webp"
        self.thumbs.mkdir()
        target.write_bytes(b"previous poster")

        def run(command, **options):
            Image.new("RGB", (32, 32), "red").save(command[-1], "WEBP")
            return mock.Mock(returncode=0)

        with mock.patch.object(G.subprocess, "run", side_effect=run), \
                mock.patch.object(G.os, "replace", side_effect=OSError("publication failed")):
            with self.assertRaises(OSError):
                G.generate_video_poster(self.media / "root.MP4", target, "ffmpeg", 480, 80, 20)
        self.assertEqual(target.read_bytes(), b"previous poster")
        self.assertEqual(list(self.thumbs.glob(".poster-*")), [])

    def test_atomic_frame_fallback_validation_and_arguments(self):
        target = self.thumbs / "poster.webp"
        attempts = []
        def run(command, **options):
            attempts.append(command)
            self.assertFalse(target.exists())
            self.assertNotIn("shell", options)
            self.assertLessEqual(options["timeout"], G.VIDEO_POSTER_TIMEOUT)
            if len(attempts) > 1:
                Image.new("RGB", (32, 48)).save(command[-1], "WEBP")
            return mock.Mock(returncode=0)
        with mock.patch.object(G.subprocess, "run", side_effect=run):
            G.generate_video_poster(self.media / "root.MP4", target, "ffmpeg", 480, 80, 0.1)
        self.assertEqual(attempts[0][attempts[0].index("-ss") + 1], "0.025")
        self.assertEqual(attempts[1][attempts[1].index("-ss") + 1], "0")
        self.assertIn("-an", attempts[0])
        with Image.open(target) as image:
            self.assertEqual(image.size, (32, 48))
        self.assertEqual(list(self.thumbs.glob(".poster-*")), [])
        before = target.read_bytes()
        with mock.patch.object(G.subprocess, "run", side_effect=subprocess.TimeoutExpired("ffmpeg", 15)):
            with self.assertRaises(subprocess.TimeoutExpired):
                G.generate_video_poster(self.media / "root.MP4", target, "ffmpeg", 480, 80)
        self.assertEqual(target.read_bytes(), before)
        self.assertEqual(list(self.thumbs.glob(".poster-*")), [])


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "real FFmpeg/ffprobe required")
class RealPosterTests(unittest.TestCase):
    def test_real_thumbnail_only_black_intros_use_duration_and_reuse_posters(self):
        for duration, intro, expected_seeks in ((4, 2, ["1", "3"]), (20, 3, ["5"]), (60, 12, ["10", "20"])):
            with self.subTest(duration=duration), tempfile.TemporaryDirectory() as directory:
                media, thumbs = Path(directory) / "media", Path(directory) / "thumbs"
                media.mkdir()
                source = media / "intro.mp4"
                subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error",
                    "-f", "lavfi", "-i", f"color=c=black:s=160x96:r=4:d={intro}",
                    "-f", "lavfi", "-i", f"color=c=red:s=160x96:r=4:d={duration - intro}",
                    "-filter_complex_threads", "1", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0",
                    "-c:v", "libx264", "-threads", "1", str(source)],
                    check=True, timeout=30, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                original = source.read_bytes()
                with mock.patch.object(G.subprocess, "run", wraps=subprocess.run) as run:
                    self.assertEqual(G.generate(media, thumbs, 480, 80)["created"], 1)
                with Image.open(thumbs / "intro.mp4.webp") as image:
                    red, green, blue = image.convert("RGB").getpixel((80, 48))
                    self.assertGreater(red, 200)
                    self.assertLess(max(green, blue), 30)
                commands = [call.args[0] for call in run.call_args_list]
                self.assertEqual(sum("-show_entries" in command for command in commands), 1)
                self.assertEqual([command[command.index("-ss") + 1] for command in commands if "-ss" in command],
                    expected_seeks)
                with mock.patch.object(G.subprocess, "run") as run:
                    self.assertEqual(G.generate(media, thumbs, 480, 80)["current"], 1)
                run.assert_not_called()
                self.assertEqual(source.read_bytes(), original)
                self.assertEqual(list(thumbs.glob(".poster-*")), [])

    def test_real_corrupt_video_failure_is_cached_and_does_not_hide_record(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            media = root / "media"
            media.mkdir()
            (media / "broken.mp4").write_bytes(b"not a video")
            manifest = root / "data/library.json"
            first = G.generate(media, root / "thumbs", 480, 80, manifest_path=manifest)
            self.assertEqual(first["failed"], 1)
            G.write_manifest(media, root / "thumbs", manifest, first["changedDirectories"], first["metadataRecords"])
            self.assertEqual(G.read_json(manifest)["root"]["files"][0]["path"], "broken.mp4")
            self.assertIsNone(G.read_json(manifest)["root"]["files"][0]["thumbnailPath"])
            with mock.patch.object(G, "generate_video_poster") as poster:
                again = G.generate(media, root / "thumbs", 480, 80, manifest_path=manifest)
            poster.assert_not_called()
            self.assertEqual(again["skippedFailures"], 1)
            self.assertEqual(again["failed"], 0)

    def test_real_formats_short_video_rotation_reuse_and_readonly_originals(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            media = root / "media"
            media.mkdir()
            def ffmpeg(*arguments):
                subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *arguments],
                    check=True, timeout=30, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            for suffix in ("MP4", "mov", "webm", "m4v"):
                ffmpeg("-f", "lavfi", "-i", "testsrc2=size=160x96:rate=24", "-frames:v", "1",
                    "-c:v", "libvpx-vp9" if suffix == "webm" else "libx264", "-threads", "1",
                    str(media / ("short." + suffix)))
            ffmpeg("-display_rotation", "90", "-i", str(media / "short.mov"), "-c", "copy",
                str(media / "portrait.mov"))
            originals = {path.name: path.read_bytes() for path in media.iterdir()}
            manifest = root / "data/library.json"
            thumbs = root / "thumbs"
            result = G.generate(media, thumbs, 480, 80, manifest_path=manifest)
            self.assertEqual(result["failed"], 0)
            self.assertEqual(result["created"], 5)
            G.write_manifest(media, thumbs, manifest, result["changedDirectories"], result["metadataRecords"])
            for record in G.read_json(manifest)["root"]["files"]:
                self.assertEqual(record["thumbnailPath"], record["path"] + ".webp")
                with Image.open(thumbs / record["thumbnailPath"]) as image:
                    image.load()
                    expected = (96, 160) if record["path"] == "portrait.mov" else (160, 96)
                    self.assertEqual(image.size, expected)
            with mock.patch.object(G, "generate_video_poster", wraps=G.generate_video_poster) as poster:
                again = G.generate(media, thumbs, 480, 80, manifest_path=manifest)
                poster.assert_not_called()
                self.assertEqual(again["current"], 5)
            for path in media.iterdir():
                self.assertEqual(path.read_bytes(), originals[path.name])
            self.assertFalse(list(thumbs.glob(".poster-*")))


if __name__ == "__main__":
    unittest.main()
