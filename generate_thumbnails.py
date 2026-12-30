#!/usr/bin/env python3
"""Generate optional FolderFrame WebP thumbnails and a persistent media manifest."""

import argparse
import errno
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

IMAGE_TYPES = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".bmp", ".heic", ".heif"}
MEDIA_TYPES = IMAGE_TYPES | {
    ".mp4", ".mov", ".webm", ".m4v", ".avi", ".wmv", ".asf",
    ".mpg", ".mpeg", ".mkv", ".3gp", ".3g2",
}
MANIFEST_VERSION = 1
MEDIA_DISCOVERY_REVISION = 1
FAILURE_CACHE_VERSION = 1
THUMBNAIL_CACHE_VERSION = 1
METADATA_CACHE_VERSION = 1
METADATA_EXTRACTION_REVISION = 1
VIDEO_DURATION_TIMEOUT = 15
VIDEO_POSTER_TIMEOUT = 30
# Frame selection only applies when a poster already needs generating.
VIDEO_POSTER_REVISION = 1
VIDEO_POSTER_INITIAL_FRACTION = 0.25
VIDEO_POSTER_INITIAL_LIMIT = 10.0
VIDEO_POSTER_UNKNOWN_INITIAL = 1.0
VIDEO_POSTER_RETRY_DELAY = 10.0
VIDEO_POSTER_RETRY_FRACTION = 0.75
VIDEO_POSTER_UNKNOWN_RETRY = 10.0
VIDEO_POSTER_SEEK_PRECISION = 6
VIDEO_POSTER_SAMPLE_SIZE = (32, 32)
VIDEO_POSTER_DARK_PIXEL = 16
VIDEO_POSTER_DARK_FRACTION = 0.97
VIDEO_POSTER_DARK_MEAN = 18


def generate_video_poster(source, target, ffmpeg_path, size, quality, duration=None, *, ffprobe_path=None):
    """Decode at most two candidates; atomically publish the better valid frame."""
    from PIL import Image

    deadline = time.monotonic() + VIDEO_POSTER_TIMEOUT
    if isinstance(duration, (int, float)) and not isinstance(duration, bool):
        duration = finite_number(duration)
    else:
        duration = None
    if ffprobe_path is not None and (duration is None or duration <= 0):
        duration = probe_video_duration(source, ffprobe_path)
    if duration is not None and duration > 0:
        initial_seek = min(VIDEO_POSTER_INITIAL_LIMIT, duration * VIDEO_POSTER_INITIAL_FRACTION)
        retry_seek = min(initial_seek + VIDEO_POSTER_RETRY_DELAY, duration * VIDEO_POSTER_RETRY_FRACTION)
    else:
        duration = None
        initial_seek = VIDEO_POSTER_UNKNOWN_INITIAL
        retry_seek = VIDEO_POSTER_UNKNOWN_RETRY
    # FFmpeg seeks at microsecond precision. Very short clips may round to zero.
    initial_seek = round(initial_seek, VIDEO_POSTER_SEEK_PRECISION)
    retry_seek = round(retry_seek, VIDEO_POSTER_SEEK_PRECISION)
    target.parent.mkdir(parents=True, exist_ok=True)

    def capture(position, output):
        timeout = min(VIDEO_POSTER_TIMEOUT / 2, deadline - time.monotonic())
        if timeout <= 0:
            return None
        seconds = f"{position:.{VIDEO_POSTER_SEEK_PRECISION}f}".rstrip("0").rstrip(".")
        result = subprocess.run([
            ffmpeg_path, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
            "-threads", "1", "-ss", seconds, "-i", str(source),
            "-map", "0:v:0", "-frames:v", "1", "-an", "-sn", "-dn",
            "-vf", f"scale=w='min({size},iw)':h='min({size},ih)':force_original_aspect_ratio=decrease",
            "-filter_threads", "1", "-c:v", "libwebp", "-threads", "1",
            "-quality", str(quality), str(output),
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout, check=False)
        if result.returncode != 0:
            return None
        try:
            with Image.open(output) as image:
                if image.format != "WEBP" or min(image.size) <= 0 or max(image.size) > size:
                    return None
                histogram = image.resize(VIDEO_POSTER_SAMPLE_SIZE, Image.Resampling.BOX).convert("L").histogram()
        except (OSError, ValueError):
            return None
        pixels = sum(histogram)
        average = sum(level * count for level, count in enumerate(histogram)) / pixels
        dark_fraction = sum(histogram[:VIDEO_POSTER_DARK_PIXEL + 1]) / pixels
        # Require both a very low average and near-black across almost the whole
        # frame, so ordinary letterboxing or a few night-scene highlights pass.
        nearly_black = dark_fraction >= VIDEO_POSTER_DARK_FRACTION and average <= VIDEO_POSTER_DARK_MEAN
        return (not nearly_black, average, -dark_fraction)

    with tempfile.TemporaryDirectory(prefix=".poster-", dir=target.parent) as directory:
        selected = Path(directory) / "initial.webp"
        alternate = Path(directory) / "alternate.webp"
        try:
            score = capture(initial_seek, selected)
        except subprocess.TimeoutExpired:
            if initial_seek == 0:
                raise
            score = None
        if score is None:
            if initial_seek == 0 or capture(0, alternate) is None:
                raise ValueError("FFmpeg could not extract a usable video frame")
            selected = alternate
        elif not score[0] and retry_seek > initial_seek and (duration is None or retry_seek < duration):
            try:
                later_score = capture(retry_seek, alternate)
            except (OSError, subprocess.SubprocessError):
                later_score = None
            if later_score is not None and later_score > score:
                selected = alternate
        os.replace(selected, target)


EXIF_IFD = 34665
GPS_IFD = 34853
EXIF_TAGS = {
    "cameraMake": 271,
    "cameraModel": 272,
    "orientation": 274,
    "dateTime": 306,
    "exposureTime": 33434,
    "fNumber": 33437,
    "iso": 34855,
    "dateTimeOriginal": 36867,
    "dateTimeDigitized": 36868,
    "focalLength": 37386,
    "lensModel": 42036,
}
OFFSET_TAGS = {"DateTimeOriginal": 36881, "DateTimeDigitized": 36882, "DateTime": 36880}
SUBSECOND_TAGS = {"DateTimeOriginal": 37521, "DateTimeDigitized": 37522, "DateTime": 37520}
IGNORE_SENTINELS = {"folderframe.ignore", ".frameignore"}
IGNORED_DIRECTORY_NAMES = {
    "@eadir", "#recycle", "@recycle", "$recycle.bin", ".trash", ".trashes",
    ".appledouble", "__macosx", ".spotlight-v100", ".fseventsd", ".snapshot",
    ".snapshots", "system volume information", "lost+found",
}
IGNORED_FILE_SUFFIXES = (".tmp", ".part", ".partial", ".crdownload", ".download", ".bak", ".old")


def ignored_directory_name(name: str) -> bool:
    normalized = name.casefold()
    return normalized in IGNORED_DIRECTORY_NAMES or normalized.startswith(".trash-")


def ignored_file_name(name: str) -> bool:
    normalized = name.casefold()
    return normalized.startswith(".") or normalized.startswith("~$") or normalized.endswith(IGNORED_FILE_SUFFIXES)


def has_ignore_sentinel(directory: Path) -> bool:
    return any((directory / name).is_file() for name in IGNORE_SENTINELS)


def ignored_child_directory(directory: Path, name: str) -> bool:
    return ignored_directory_name(name) or has_ignore_sentinel(directory / name)


def natural_key(value: str):
    return [int(part) if part.isdigit() else part.casefold() for part in re.split(r"(\d+)", value)]


def atomic_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w", encoding="utf-8", newline="\n") as handle:
        json.dump(payload, handle, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        handle.write("\n")
    os.replace(temporary, path)


def write_json_if_changed(path: Path, payload: dict, previous=None, *, timestamps=()) -> bool:
    """Compare already-loaded content, never serialized copies; status writes stay unconditional."""
    if isinstance(previous, dict) and path.is_file():
        keys = payload.keys() - set(timestamps)
        if keys == previous.keys() - set(timestamps) and all(payload[key] == previous[key] for key in keys):
            return False
    atomic_json(path, payload)
    return True


_UNREAD = object()


def read_json(path: Path):
    try:
        with path.open("r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError, TypeError):
        return None


def clean_exif_string(value):
    if isinstance(value, bytes):
        value = value.decode("utf-8", errors="replace")
    if not isinstance(value, str):
        return None
    cleaned = value.strip().rstrip("\x00").strip()
    return cleaned or None


def finite_number(value):
    try:
        number = float(value)
    except (TypeError, ValueError, ZeroDivisionError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def probe_video_duration(source: Path, ffprobe_path: str, timeout: int = VIDEO_DURATION_TIMEOUT):
    """Return a positive duration in seconds, or None when optional probing fails."""
    try:
        result = subprocess.run([
            ffprobe_path, "-v", "error", "-show_entries", "format=duration",
            "-of", "json", str(source),
        ], capture_output=True, text=True, timeout=timeout, check=False)
        if result.returncode != 0:
            return None
        payload = json.loads(result.stdout)
        format_details = payload.get("format") if isinstance(payload, dict) else None
        raw_duration = format_details.get("duration") if isinstance(format_details, dict) else None
        duration = None if isinstance(raw_duration, bool) else finite_number(raw_duration)
        return duration if duration is not None and duration > 0 else None
    except (OSError, subprocess.SubprocessError, ValueError, TypeError):
        return None


def exif_value(exif, sub_ifd, tag):
    try:
        value = sub_ifd.get(tag)
    except Exception:
        value = None
    if value is None:
        try:
            value = exif.get(tag)
        except Exception:
            value = None
    return value


def parse_capture_date(exif, sub_ifd):
    candidates = (
        ("DateTimeOriginal", EXIF_TAGS["dateTimeOriginal"]),
        ("DateTimeDigitized", EXIF_TAGS["dateTimeDigitized"]),
        ("DateTime", EXIF_TAGS["dateTime"]),
    )
    for source, tag in candidates:
        raw = clean_exif_string(exif_value(exif, sub_ifd, tag))
        if not raw:
            continue
        try:
            wall_time = datetime.strptime(raw, "%Y:%m:%d %H:%M:%S")
        except (TypeError, ValueError, OverflowError):
            continue
        offset_raw = clean_exif_string(exif_value(exif, sub_ifd, OFFSET_TAGS[source]))
        offset = None
        if offset_raw and re.fullmatch(r"[+-]\d{2}:\d{2}", offset_raw):
            hours, minutes = int(offset_raw[1:3]), int(offset_raw[4:6])
            if hours < 24 and minutes < 60:
                delta = timedelta(hours=hours, minutes=minutes)
                offset = timezone(-delta if offset_raw[0] == "-" else delta)
        subsecond_raw = clean_exif_string(exif_value(exif, sub_ifd, SUBSECOND_TAGS[source]))
        microseconds = 0
        if subsecond_raw and re.fullmatch(r"\d+", subsecond_raw):
            microseconds = int((subsecond_raw + "000000")[:6])
        aware = wall_time.replace(microsecond=microseconds, tzinfo=offset or timezone.utc)
        details = {
            "source": source,
            "raw": raw,
            "utcAssumed": offset is None,
        }
        if offset_raw:
            details["timezoneOffsetRaw"] = offset_raw
        if offset is not None:
            details["timezoneOffset"] = offset_raw
        if subsecond_raw:
            details["subsecond"] = subsecond_raw
        return int(aware.timestamp() * 1000), details
    return None, None


def gps_coordinate(values, reference, latitude):
    if not isinstance(values, (tuple, list)) or len(values) < 3:
        return None
    degrees, minutes, seconds = (finite_number(value) for value in values[:3])
    if degrees is None or minutes is None or seconds is None:
        return None
    ref = clean_exif_string(reference)
    if ref not in (("N", "S") if latitude else ("E", "W")):
        return None
    coordinate = degrees + minutes / 60 + seconds / 3600
    if ref in ("S", "W"):
        coordinate *= -1
    limit = 90 if latitude else 180
    return coordinate if -limit <= coordinate <= limit else None


def extract_metadata(image, include_gps=True):
    """Return an allowlisted JSON-safe EXIF summary without mutating the image."""
    try:
        original_width, original_height = image.size
        exif = image.getexif()
        if not exif:
            return {}
        try:
            sub_ifd = exif.get_ifd(EXIF_IFD) or {}
        except Exception:
            sub_ifd = {}
        summary = {}
        for key in ("cameraMake", "cameraModel", "lensModel"):
            value = clean_exif_string(exif_value(exif, sub_ifd, EXIF_TAGS[key]))
            if value:
                summary[key] = value
        for key in ("exposureTime", "fNumber", "focalLength"):
            value = finite_number(exif_value(exif, sub_ifd, EXIF_TAGS[key]))
            if value is not None:
                summary[key] = value
        iso = finite_number(exif_value(exif, sub_ifd, EXIF_TAGS["iso"]))
        if iso is not None:
            summary["iso"] = int(iso) if iso.is_integer() else iso
        orientation = finite_number(exif_value(exif, sub_ifd, EXIF_TAGS["orientation"]))
        if orientation is not None:
            summary["orientation"] = int(orientation) if orientation.is_integer() else orientation
        capture_date, capture_details = parse_capture_date(exif, sub_ifd)
        if capture_date is not None:
            summary["captureDate"] = capture_date
            summary["captureDateDetails"] = capture_details
        if include_gps:
            try:
                gps_ifd = exif.get_ifd(GPS_IFD) or {}
            except Exception:
                gps_ifd = {}
            latitude = gps_coordinate(gps_ifd.get(2), gps_ifd.get(1), True)
            longitude = gps_coordinate(gps_ifd.get(4), gps_ifd.get(3), False)
            if latitude is not None and longitude is not None:
                summary["gps"] = {"latitude": latitude, "longitude": longitude}
        # Dimensions alone never qualify a sidecar.
        if summary:
            summary["imageWidth"] = int(original_width)
            summary["imageHeight"] = int(original_height)
        return summary
    except Exception as error:
        print(f"EXIF metadata unavailable: {error}")
        return {}


def read_failure_cache(path: Optional[Path], *, payload=_UNREAD) -> dict:
    if payload is _UNREAD:
        payload = read_json(path) if path else None
    if not isinstance(payload, dict) or payload.get("version") != FAILURE_CACHE_VERSION:
        return {}
    failures = payload.get("failures")
    return failures if isinstance(failures, dict) else {}


def write_failure_cache(path: Optional[Path], failures: dict, previous=None) -> None:
    if path is None:
        return
    try:
        write_json_if_changed(path, {
            "version": FAILURE_CACHE_VERSION,
            "updatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "failures": failures,
        }, previous, timestamps=("updatedAt",))
    except OSError as error:
        print(f"Could not update thumbnail failure cache {path}: {error}")


def path_is_within(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
    except (OSError, ValueError):
        return False
    return True


def thumbnail_target_is_safe(target: Path, thumb_root: Path) -> bool:
    try:
        return not target.is_symlink() and path_is_within(target, thumb_root)
    except OSError:
        return False


def thumbnail_cache_record(relative: str, signature: dict, target: Path) -> Optional[dict]:
    try:
        thumbnail_mtime_ns = target.stat().st_mtime_ns
    except OSError:
        return None
    return {
        "path": relative,
        "signature": signature,
        "thumbnailMtimeNs": thumbnail_mtime_ns,
        "success": True,
    }


def thumbnail_cache_entry_is_current(entry, relative: str, signature: dict, target: Path) -> bool:
    if not isinstance(entry, dict) or entry.get("path") != relative or entry.get("signature") != signature or \
            entry.get("success") is not True:
        return False
    try:
        return entry.get("thumbnailMtimeNs") == target.stat().st_mtime_ns
    except OSError:
        return False


def read_thumbnail_cache(path: Optional[Path], *, payload=_UNREAD) -> dict:
    if payload is _UNREAD:
        payload = read_json(path) if path else None
    if not isinstance(payload, dict) or payload.get("version") != THUMBNAIL_CACHE_VERSION:
        return {}
    entries = payload.get("entries")
    return entries if isinstance(entries, dict) else {}


def write_thumbnail_cache(path: Optional[Path], entries: dict, previous=None) -> None:
    if path is None:
        return
    try:
        write_json_if_changed(path, {
            "version": THUMBNAIL_CACHE_VERSION,
            "updatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "entries": entries,
        }, previous, timestamps=("updatedAt",))
    except OSError as error:
        print(f"Could not update thumbnail success cache {path}: {error}")


def remove_stale_thumbnail(target: Path, thumb_root: Path, relative: str) -> bool:
    if not target.exists() and not target.is_symlink():
        return True
    if not thumbnail_target_is_safe(target, thumb_root):
        print(f"Could not remove unsafe stale thumbnail {relative}.")
        return False
    try:
        target.unlink()
        return True
    except OSError as error:
        print(f"Could not remove stale thumbnail {relative}: {error}")
        return False


def prune_orphan_thumbnails(thumb_root: Path, expected: set[str]) -> tuple[int, int]:
    if thumb_root.is_symlink():
        print(f"Could not prune thumbnails because root is a symlink: {thumb_root}")
        return 0, 1
    try:
        root = thumb_root.resolve()
    except OSError as error:
        print(f"Could not prepare thumbnail pruning: {error}")
        return 0, 1
    if not root.exists():
        return 0, 0
    if not root.is_dir():
        print(f"Could not prune thumbnails because root is unsafe: {root}")
        return 0, 1

    pruned = warnings = 0

    def walk_error(error):
        nonlocal warnings
        warnings += 1
        print(f"Could not enumerate thumbnails for pruning: {error}")

    for walk_root, _directories, filenames in os.walk(root, topdown=False, followlinks=False, onerror=walk_error):
        directory = Path(walk_root)
        if not path_is_within(directory, root) or directory.is_symlink():
            warnings += 1
            print(f"Could not prune unsafe thumbnail directory {directory}.")
            continue
        for filename in filenames:
            candidate = directory / filename
            if candidate.suffix.lower() != ".webp":
                continue
            try:
                relative = candidate.relative_to(root).as_posix()
            except ValueError:
                warnings += 1
                continue
            if relative in expected:
                continue
            if not thumbnail_target_is_safe(candidate, root):
                warnings += 1
                print(f"Could not prune unsafe thumbnail {relative}.")
                continue
            try:
                candidate.unlink()
                pruned += 1
            except OSError as error:
                warnings += 1
                print(f"Could not prune orphaned thumbnail {relative}: {error}")
        if directory == root:
            continue
        try:
            directory.rmdir()
        except OSError as error:
            if error.errno not in (errno.ENOTEMPTY, errno.EEXIST):
                warnings += 1
                print(f"Could not remove empty thumbnail directory {directory}: {error}")
    return pruned, warnings
def read_metadata_cache(path: Optional[Path], include_gps: bool, *, payload=_UNREAD) -> dict:
    if payload is _UNREAD:
        payload = read_json(path) if path else None
    if not isinstance(payload, dict) or payload.get("version") != METADATA_CACHE_VERSION or \
            payload.get("extractionRevision") != METADATA_EXTRACTION_REVISION or \
            payload.get("includeGps") is not include_gps:
        return {}
    entries = payload.get("entries")
    return entries if isinstance(entries, dict) else {}


def write_metadata_cache(path: Optional[Path], include_gps: bool, entries: dict, previous=None) -> bool:
    if path is None:
        return False
    try:
        write_json_if_changed(path, {
            "version": METADATA_CACHE_VERSION,
            "extractionRevision": METADATA_EXTRACTION_REVISION,
            "includeGps": include_gps,
            "updatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "entries": entries,
        }, previous, timestamps=("updatedAt",))
        return True
    except (OSError, ValueError) as error:
        print(f"Could not update EXIF metadata cache {path}: {error}")
        return False


def metadata_manifest_fields(summary: dict, sidecar_relative: Optional[str], duration=None) -> dict:
    fields = {}
    capture_date = summary.get("captureDate")
    if isinstance(capture_date, int):
        fields["captureDate"] = capture_date
    if sidecar_relative:
        fields["exifPath"] = sidecar_relative
    if isinstance(duration, (int, float)) and not isinstance(duration, bool) and \
            math.isfinite(duration) and duration > 0:
        fields["duration"] = duration
    return fields


def generate(media_root: Path, thumb_root: Optional[Path], size: int, quality: int,
        failure_cache_path: Optional[Path] = None, manifest_path: Optional[Path] = None,
        include_gps: bool = True, thumbnails: bool = True,
        thumbnail_cache_path: Optional[Path] = None, video_thumbnails: bool = True) -> dict:
    Image = ImageOps = None
    try:
        from PIL import Image, ImageOps
    except ImportError as error:
        if thumbnails:
            raise SystemExit("Pillow is required. Install it with: python -m pip install Pillow") from error
        print("EXIF extraction unavailable because Pillow is not installed; image records will use file metadata only.")
    try:
        import pillow_heif
        pillow_heif.register_heif_opener()
    except ImportError:
        pass

    created = current = failed = skipped_failures = 0
    thumbnails_pruned = thumbnail_prune_warnings = 0
    metadata_extracted = metadata_reused = metadata_warnings = 0
    changed_directories = set()
    if thumbnails and thumb_root is not None:
        failure_cache_path = failure_cache_path or thumb_root / ".thumbnail-failures.json"
        thumbnail_cache_path = thumbnail_cache_path or thumb_root / ".thumbnail-cache.json"
    previous_failures = read_json(failure_cache_path) if failure_cache_path else None
    cached_failures = read_failure_cache(failure_cache_path, payload=previous_failures)
    retained_failures = {}
    previous_thumbnails = read_json(thumbnail_cache_path) if thumbnail_cache_path else None
    cached_thumbnails = read_thumbnail_cache(thumbnail_cache_path, payload=previous_thumbnails)
    retained_thumbnails = {}
    invalidated_thumbnail_entries = set()
    expected_thumbnails = set()
    metadata_enabled = manifest_path is not None
    exif_root = manifest_path.parent / "exif.d" if metadata_enabled else None
    metadata_cache_path = exif_root / ".metadata-cache.json" if exif_root else None
    previous_metadata = read_json(metadata_cache_path) if metadata_cache_path else None
    cached_metadata = read_metadata_cache(metadata_cache_path, include_gps, payload=previous_metadata)
    retained_metadata = {}
    metadata_records = {}
    expected_sidecars = set()
    discovery_errors = []
    metadata_enumeration_errors = []
    ffmpeg_path = shutil.which("ffmpeg") if thumbnails and video_thumbnails else None
    ffprobe_path = shutil.which("ffprobe") if metadata_enabled or ffmpeg_path else None
    poster_settings = {"revision": VIDEO_POSTER_REVISION, "size": size, "quality": quality}
    if thumbnails and video_thumbnails and not ffmpeg_path:
        print("Video posters unavailable: FFmpeg is not installed; browser video previews remain available. Install FFmpeg and scan again to backfill posters.")

    def walk_error(error):
        discovery_errors.append(str(error))
        if metadata_enabled:
            metadata_enumeration_errors.append(str(error))
        print(f"Source enumeration warning: {error}")

    for root, directories, filenames in os.walk(media_root, onerror=walk_error):
        directory = Path(root)
        if has_ignore_sentinel(directory):
            directories[:] = []
            continue
        directories[:] = [name for name in directories if not ignored_child_directory(directory, name)]
        for filename in filenames:
            source = directory / filename
            if ignored_file_name(filename) or source.suffix.lower() not in MEDIA_TYPES:
                continue
            is_image = source.suffix.lower() in IMAGE_TYPES
            is_video = not is_image
            relative = source.relative_to(media_root).as_posix()
            thumbnail_relative = relative + ".webp"
            if thumbnails and thumb_root is not None:
                expected_thumbnails.add(thumbnail_relative)
            try:
                source_stat = source.stat()
            except OSError as error:
                discovery_errors.append(relative)
                if thumbnails and is_image:
                    failed += 1
                    print(f"Preview failed for {relative}: {error}")
                if metadata_enabled and is_image and Image is not None:
                    metadata_enumeration_errors.append(relative)
                    print(f"EXIF metadata unavailable for {relative}: {error}")
                continue
            signature = {"size": source_stat.st_size, "mtimeNs": source_stat.st_mtime_ns}
            directory_relative = source.parent.relative_to(media_root).as_posix() if source.parent != media_root else ""
            cached_entry = cached_metadata.get(relative) if metadata_enabled else None
            # A previous incomplete scan may have rebuilt a directory manifest
            # without visiting this source. Re-publish cached metadata once the
            # source is visible again, even if its signature and directory mtime
            # are unchanged. The reconstructed cache entry clears this marker.
            if isinstance(cached_entry, dict) and cached_entry.get("manifestNeedsReconciliation") is True:
                changed_directories.add(directory_relative)

            if is_video:
                signature_matches = isinstance(cached_entry, dict) and cached_entry.get("signature") == signature
                duration_checked = signature_matches and cached_entry.get("durationChecked") is True
                prior_probe_available = cached_entry.get("durationProbeAvailable") is True if signature_matches else False
                duration_is_current = duration_checked and (prior_probe_available or ffprobe_path is None)
                duration = cached_entry.get("duration") if duration_is_current else None
                if metadata_enabled and not duration_is_current:
                    duration = probe_video_duration(source, ffprobe_path) if ffprobe_path else None
                    changed_directories.add(directory_relative)
                    if ffprobe_path and duration is None:
                        print(f"Video duration unavailable for {relative}; it will be retried after the source changes or metadata cache is cleared.")
                elif metadata_enabled:
                    metadata_reused += 1
                video_metadata = {
                    "signature": signature,
                    "metadata": {},
                    "sidecarReady": False,
                    "duration": duration,
                    "durationChecked": True,
                    "durationProbeAvailable": prior_probe_available or ffprobe_path is not None,
                }
                if metadata_enabled:
                    metadata_records[relative] = metadata_manifest_fields({}, None, duration)
                if thumbnails and thumb_root is not None:
                    target = thumb_root / thumbnail_relative
                    entry = cached_thumbnails.get(relative)
                    failure_key = {"signature": signature, "posterSettings": poster_settings}
                    # Disabling posters or temporarily losing FFmpeg must not
                    # erase a completed failed attempt's retry identity.
                    if cached_failures.get(relative) == failure_key:
                        retained_failures[relative] = failure_key
                    safe = thumbnail_target_is_safe(target, thumb_root)
                    usable = safe and thumbnail_cache_entry_is_current(entry, relative, signature, target)
                    settings_current = isinstance(entry, dict) and entry.get("posterSettings") == poster_settings
                    if usable and (settings_current or not video_thumbnails):
                        current += 1
                        retained_thumbnails[relative] = entry
                    elif video_thumbnails and ffmpeg_path and safe:
                        if cached_failures.get(relative) == failure_key:
                            skipped_failures += 1
                            retained_failures[relative] = failure_key
                        else:
                            try:
                                generate_video_poster(source, target, ffmpeg_path, size, quality, duration,
                                    ffprobe_path=None if metadata_enabled else ffprobe_path)
                                entry = thumbnail_cache_record(relative, signature, target)
                                if entry is None:
                                    raise OSError("could not validate generated poster")
                                entry["posterSettings"] = poster_settings
                                retained_thumbnails[relative] = entry
                                created += 1
                                usable = True
                                changed_directories.add(directory_relative)
                            except (OSError, ValueError, subprocess.SubprocessError):
                                failed += 1
                                retained_failures[relative] = failure_key
                                if failed <= 10:
                                    print(f"Preview failed for {relative}: video frame extraction failed or timed out.")
                                usable = False
                        if relative not in retained_thumbnails:
                            usable = False
                    elif usable:
                        # Missing tooling retains an already confirmed poster.
                        retained_thumbnails[relative] = entry
                        current += 1
                    if not usable:
                        invalidated_thumbnail_entries.add(relative)
                        if safe and not remove_stale_thumbnail(target, thumb_root, relative):
                            thumbnail_prune_warnings += 1
                    poster_path = thumbnail_relative if usable else None
                    previous_poster = cached_entry.get("posterPath") if isinstance(cached_entry, dict) else None
                    if not isinstance(cached_entry, dict) or "posterPath" not in cached_entry or previous_poster != poster_path:
                        changed_directories.add(directory_relative)
                    video_metadata["posterPath"] = poster_path
                    if metadata_enabled:
                        metadata_records[relative]["thumbnailPath"] = poster_path
                if metadata_enabled:
                    retained_metadata[relative] = cached_entry if cached_entry == video_metadata else video_metadata
                continue

            metadata_is_current = isinstance(cached_entry, dict) and cached_entry.get("signature") == signature and \
                isinstance(cached_entry.get("metadata"), dict) and \
                cached_entry.get("exifExtractionAvailable") is not False
            summary = cached_entry["metadata"] if metadata_is_current else None
            needs_metadata = metadata_enabled and Image is not None and not metadata_is_current

            target = thumb_root / thumbnail_relative if thumbnails and thumb_root is not None else None
            target_is_current = target_check_failed = thumbnail_failure_is_current = False
            target_is_usable = False
            if thumbnails and is_image:
                if target is None or not thumbnail_target_is_safe(target, thumb_root):
                    failed += 1
                    invalidated_thumbnail_entries.add(relative)
                    retained_failures[relative] = signature
                    changed_directories.add(directory_relative)
                    print(f"Preview failed for {relative}: unsafe thumbnail target")
                    target_check_failed = True
                else:
                    try:
                        target_is_usable = target.is_file()
                        if target_is_usable:
                            cache_entry = cached_thumbnails.get(relative)
                            target_is_current = thumbnail_cache_entry_is_current(
                                cache_entry, relative, signature, target
                            )
                            if not target_is_current and metadata_is_current and \
                                    target.stat().st_mtime_ns >= source_stat.st_mtime_ns:
                                seeded_entry = thumbnail_cache_record(relative, signature, target)
                                if seeded_entry is not None:
                                    retained_thumbnails[relative] = seeded_entry
                                    target_is_current = True
                    except OSError as error:
                        failed += 1
                        invalidated_thumbnail_entries.add(relative)
                        retained_failures[relative] = signature
                        changed_directories.add(directory_relative)
                        print(f"Preview failed for {relative}: {error}")
                        target_check_failed = True
                if target_is_current:
                    current += 1
                    if relative not in retained_thumbnails:
                        retained_thumbnails[relative] = cached_thumbnails[relative]
                elif cached_failures.get(relative) == signature:
                    skipped_failures += 1
                    retained_failures[relative] = signature
                    invalidated_thumbnail_entries.add(relative)
                    thumbnail_failure_is_current = True
                    if target_is_usable and not remove_stale_thumbnail(target, thumb_root, relative):
                        thumbnail_prune_warnings += 1

            needs_thumbnail = thumbnails and is_image and not target_is_current and not target_check_failed and not thumbnail_failure_is_current

            def record_thumbnail_failure(error):
                nonlocal failed, thumbnail_prune_warnings
                failed += 1
                invalidated_thumbnail_entries.add(relative)
                retained_failures[relative] = signature
                changed_directories.add(directory_relative)
                print(f"Preview failed for {relative}: {error}")
                if target is not None and thumbnail_target_is_safe(target, thumb_root) and \
                        not remove_stale_thumbnail(target, thumb_root, relative):
                    thumbnail_prune_warnings += 1

            if needs_metadata or needs_thumbnail:
                try:
                    with Image.open(source) as image:
                        if needs_metadata:
                            try:
                                summary = extract_metadata(image, include_gps)
                            except Exception as error:
                                summary = {}
                                metadata_warnings += 1
                                print(f"EXIF metadata unavailable for {relative}: {error}")
                            metadata_extracted += 1
                            changed_directories.add(directory_relative)
                        if needs_thumbnail:
                            try:
                                target.parent.mkdir(parents=True, exist_ok=True)
                                image.seek(0)
                                image.draft("RGB", (size, size))
                                thumbnail_image = ImageOps.exif_transpose(image)
                                if thumbnail_image.mode not in ("RGB", "RGBA"):
                                    thumbnail_image = thumbnail_image.convert(
                                        "RGBA" if "transparency" in thumbnail_image.info else "RGB")
                                thumbnail_image.thumbnail((size, size), Image.Resampling.LANCZOS)
                                thumbnail_image.save(target, "WEBP", quality=quality, method=6)
                                cache_entry = thumbnail_cache_record(relative, signature, target)
                                if cache_entry is None:
                                    raise OSError("could not validate generated thumbnail")
                                retained_thumbnails[relative] = cache_entry
                                created += 1
                                changed_directories.add(directory_relative)
                            except Exception as error:
                                record_thumbnail_failure(error)
                except Exception as error:
                    if needs_metadata:
                        summary = {}
                        metadata_extracted += 1
                        metadata_warnings += 1
                        changed_directories.add(directory_relative)
                        print(f"EXIF metadata unavailable for {relative}: {error}")
                    if needs_thumbnail:
                        record_thumbnail_failure(error)
            elif metadata_is_current:
                metadata_reused += 1

            if metadata_enabled:
                summary = summary if isinstance(summary, dict) else {}
                sidecar_relative = f"exif.d/{relative}.json"
                sidecar_path = manifest_path.parent / sidecar_relative
                sidecar_ready = False
                previous_sidecar_ready = cached_entry.get("sidecarReady") if isinstance(cached_entry, dict) and \
                    isinstance(cached_entry.get("sidecarReady"), bool) else None
                if summary:
                    expected_sidecars.add(sidecar_path.resolve())
                    if metadata_is_current and sidecar_path.is_file():
                        sidecar_ready = True
                    else:
                        try:
                            atomic_json(sidecar_path, summary)
                            sidecar_ready = True
                        except (OSError, ValueError) as error:
                            metadata_warnings += 1
                            print(f"Could not write EXIF sidecar {sidecar_path}: {error}")
                            try:
                                sidecar_path.unlink(missing_ok=True)
                            except OSError as cleanup_error:
                                print(f"Could not remove stale EXIF sidecar {sidecar_path}: {cleanup_error}")
                if previous_sidecar_ready is None or previous_sidecar_ready != sidecar_ready:
                    changed_directories.add(directory_relative)
                image_metadata = {
                    "signature": signature, "metadata": summary, "sidecarReady": sidecar_ready,
                    "exifExtractionAvailable": metadata_is_current or Image is not None,
                }
                retained_metadata[relative] = cached_entry if cached_entry == image_metadata else image_metadata
                metadata_records[relative] = metadata_manifest_fields(
                    summary, sidecar_relative if sidecar_ready else None
                )

    if thumbnails:
        if discovery_errors:
            # Unvisited sources are uncertain, not deleted. Share their existing records.
            for relative, entry in cached_failures.items():
                if relative not in retained_thumbnails:
                    retained_failures.setdefault(relative, entry)
            for relative, entry in cached_thumbnails.items():
                retained_thumbnails.setdefault(relative, entry)
        write_failure_cache(failure_cache_path, retained_failures, previous_failures)
        cache_to_write = retained_thumbnails
        for relative in invalidated_thumbnail_entries:
            cache_to_write.pop(relative, None)
        write_thumbnail_cache(thumbnail_cache_path, cache_to_write, previous_thumbnails)
        if discovery_errors:
            print("Thumbnail pruning skipped because source discovery was incomplete.")
        elif thumb_root is not None:
            pruned, prune_warnings = prune_orphan_thumbnails(thumb_root, expected_thumbnails)
            thumbnails_pruned += pruned
            thumbnail_prune_warnings += prune_warnings
    if metadata_enabled:
        if discovery_errors:
            for relative, entry in cached_metadata.items():
                if relative not in retained_metadata:
                    # Retain extraction results, but do not treat their manifest
                    # publication as complete: write_manifest may see a directory
                    # that this walk could not enumerate and publish fewer fields.
                    retained_metadata[relative] = (
                        {**entry, "manifestNeedsReconciliation": True}
                        if isinstance(entry, dict) and entry.get("manifestNeedsReconciliation") is not True
                        else entry
                    )
        if not write_metadata_cache(metadata_cache_path, include_gps, retained_metadata, previous_metadata):
            metadata_warnings += 1
        if not discovery_errors and exif_root.exists():
            for sidecar in exif_root.rglob("*.json"):
                if sidecar == metadata_cache_path or sidecar.resolve() in expected_sidecars:
                    continue
                try:
                    sidecar.unlink()
                except OSError as error:
                    metadata_warnings += 1
                    print(f"Could not remove stale EXIF sidecar {sidecar}: {error}")
    return {
        "created": created,
        "current": current,
        "failed": failed,
        "skippedFailures": skipped_failures,
        "thumbnailsPruned": thumbnails_pruned,
        "thumbnailPruneWarnings": thumbnail_prune_warnings,
        "changedDirectories": changed_directories,
        "metadataRecords": metadata_records,
        "metadataExtracted": metadata_extracted,
        "metadataReused": metadata_reused,
        "metadataWarnings": metadata_warnings + len(metadata_enumeration_errors),
    }
def directory_record(media_root: Path, relative: str, old_record, thumb_root: Optional[Path], counters: dict,
        metadata_records=None, force: bool = False):
    directory = media_root / relative if relative else media_root
    stat = directory.stat()
    mtime_ns = stat.st_mtime_ns
    if has_ignore_sentinel(directory):
        counters["listed"] += 1
        return {"path": relative, "mtimeNs": mtime_ns, "files": [], "folders": [], "ignored": True}
    if not force and isinstance(old_record, dict) and old_record.get("mtimeNs") == mtime_ns and \
            isinstance(old_record.get("files"), list) and isinstance(old_record.get("folders"), list):
        reusable_folders = [name for name in old_record["folders"]
            if not ignored_child_directory(directory, name)]
        reusable_files = [entry for entry in old_record["files"]
            if isinstance(entry, dict) and not ignored_file_name(Path(entry.get("path", "")).name)]
        if len(reusable_folders) == len(old_record["folders"]) and len(reusable_files) == len(old_record["files"]):
            counters["reused"] += 1
            counters["files"] += len(reusable_files)
            return old_record

    files, folders = [], []
    with os.scandir(directory) as entries:
        for entry in entries:
            entry_path = f"{relative}/{entry.name}" if relative else entry.name
            try:
                if entry.is_dir(follow_symlinks=False):
                    if not ignored_child_directory(directory, entry.name):
                        folders.append(entry.name)
                elif entry.is_file(follow_symlinks=False) and not ignored_file_name(entry.name) and Path(entry.name).suffix.lower() in MEDIA_TYPES:
                    file_stat = entry.stat(follow_symlinks=False)
                    thumbnail = None
                    if thumb_root is not None:
                        candidate = thumb_root / (entry_path + ".webp")
                        if candidate.is_file():
                            thumbnail = entry_path + ".webp"
                    file_record = {
                        "path": entry_path,
                        "mtime": int(file_stat.st_mtime * 1000),
                        "size": file_stat.st_size,
                        "thumbnailPath": thumbnail,
                    }
                    if metadata_records:
                        file_record.update(metadata_records.get(entry_path, {}))
                    files.append(file_record)
            except OSError as error:
                counters["errors"].append(entry_path)
                print(f"Manifest skipped {entry.path}: {error}")
    files.sort(key=lambda item: natural_key(item["path"]))
    folders.sort(key=natural_key)
    counters["listed"] += 1
    counters["files"] += len(files)
    return {"path": relative, "mtimeNs": mtime_ns, "files": files, "folders": folders}


def safe_old_chunk(manifest_path: Path, old_index, top_folder: str, *, full_payload=False):
    descriptor = old_index.get("chunks", {}).get(top_folder) if isinstance(old_index, dict) else None
    if not isinstance(descriptor, dict) or not isinstance(descriptor.get("file"), str):
        return {}
    try:
        base = manifest_path.parent.resolve()
        candidate = (base / descriptor["file"]).resolve()
        candidate.relative_to(base)
        payload = read_json(candidate)
        if payload and payload.get("version") == MANIFEST_VERSION and isinstance(payload.get("directories"), dict):
            return payload if full_payload else payload["directories"]
    except (OSError, ValueError):
        pass
    return {}


def write_manifest(media_root: Path, thumb_root: Optional[Path], manifest_path: Path,
        changed_thumbnail_dirs=None, metadata_records=None) -> dict:
    old_index = read_json(manifest_path)
    if not old_index or old_index.get("version") != MANIFEST_VERSION:
        old_index = {}
        print("Persistent manifest missing or invalid; rebuilding the full index.")
    else:
        print("Loaded persistent manifest; checking directory mtimes for changes.")

    # Previously excluded extensions can become visible without a directory mtime change.
    discovery_changed = old_index.get("mediaDiscoveryRevision") != MEDIA_DISCOVERY_REVISION
    counters = {"listed": 0, "reused": 0, "files": 0, "errors": []}
    old_root = old_index.get("root") if isinstance(old_index, dict) else None
    changed_thumbnail_dirs = changed_thumbnail_dirs or set()
    root_record = directory_record(media_root, "", old_root, thumb_root, counters, metadata_records,
        force=discovery_changed or "" in changed_thumbnail_dirs)
    chunk_directory = manifest_path.with_name(manifest_path.stem + ".d")
    chunk_directory.mkdir(parents=True, exist_ok=True)
    chunks, live_chunk_files = {}, set()

    for top_folder in root_record["folders"]:
        old_chunk = safe_old_chunk(manifest_path, old_index, top_folder, full_payload=True)
        old_directories = old_chunk.get("directories", {})
        directories, stack = {}, [top_folder]
        while stack:
            relative = stack.pop()
            try:
                record = directory_record(media_root, relative, old_directories.get(relative), thumb_root, counters,
                    metadata_records,
                    force=discovery_changed or relative in changed_thumbnail_dirs)
            except OSError as error:
                counters["errors"].append(relative)
                print(f"Manifest could not read {relative}: {error}")
                continue
            directories[relative] = record
            children = [f"{relative}/{name}" for name in record["folders"]]
            stack.extend(reversed(children))

        digest = hashlib.sha256(top_folder.encode("utf-8")).hexdigest()[:16]
        chunk_name = f"{digest}.json"
        chunk_path = chunk_directory / chunk_name
        write_json_if_changed(chunk_path, {
            "version": MANIFEST_VERSION,
            "root": top_folder,
            "directories": directories,
        }, old_chunk)
        relative_chunk = f"{chunk_directory.name}/{chunk_name}"
        live_chunk_files.add(chunk_path.resolve())
        chunks[top_folder] = {"file": relative_chunk, "directories": len(directories)}
        if top_folder in directories:
            chunks[top_folder]["mtimeNs"] = directories[top_folder]["mtimeNs"]

    for old_chunk in chunk_directory.glob("*.json"):
        if old_chunk.resolve() not in live_chunk_files:
            try:
                old_chunk.unlink()
            except OSError as error:
                print(f"Could not remove stale manifest chunk {old_chunk}: {error}")

    payload = {
        "version": MANIFEST_VERSION,
        "mediaDiscoveryRevision": MEDIA_DISCOVERY_REVISION,
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "root": root_record,
        "chunks": chunks,
        "errors": counters["errors"],
    }
    write_json_if_changed(manifest_path, payload, old_index, timestamps=("generatedAt",))
    return counters


def classify_scan_outcome(manifest_errors, thumbnail_result):
    if manifest_errors:
        return "failed"
    if (thumbnail_result.get("failed", 0) or
            thumbnail_result.get("thumbnailPruneWarnings", 0) or
            thumbnail_result.get("metadataWarnings", 0)):
        return "complete_with_warnings"
    return "complete"


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate FolderFrame grid thumbnails and an optional persistent manifest.")
    parser.add_argument("media", type=Path, help="Local media directory (for example photos)")
    parser.add_argument("output", type=Path, nargs="?", help="Thumbnail output directory")
    parser.add_argument("--size", type=int, default=480, help="Maximum width/height (default: 480)")
    parser.add_argument("--quality", type=int, default=80, help="WebP quality 1-100 (default: 80)")
    parser.add_argument("--manifest", type=Path, help="Write a persistent manifest index to this JSON file")
    parser.add_argument("--manifest-only", action="store_true", help="Skip thumbnail generation and update only the manifest")
    parser.add_argument("--no-video-thumbnails", action="store_true",
        help="Stop generating video posters; retain confirmed cached posters for unchanged videos")
    parser.add_argument("--failure-cache", type=Path,
        help="Cache unchanged thumbnail failures in this JSON file")
    parser.add_argument("--thumbnail-cache", type=Path,
        help="Cache successful thumbnail source signatures in this JSON file")
    parser.add_argument("--status-file", type=Path,
        help="Write structured scan results to this JSON file")
    gps = parser.add_mutually_exclusive_group()
    gps.add_argument("--include-gps", dest="include_gps", action="store_true",
        help="Include GPS coordinates in generated EXIF sidecars (default)")
    gps.add_argument("--exclude-gps", dest="include_gps", action="store_false",
        help="Exclude GPS coordinates and remove previously generated GPS metadata")
    parser.set_defaults(include_gps=True)
    args = parser.parse_args()
    if not args.media.is_dir():
        parser.error("media must be an existing directory")
    if not args.manifest_only and args.output is None:
        parser.error("output is required unless --manifest-only is used")
    if args.manifest_only and args.manifest is None:
        parser.error("--manifest is required with --manifest-only")
    if args.size < 64 or args.size > 4096 or args.quality < 1 or args.quality > 100:
        parser.error("size must be 64-4096 and quality must be 1-100")

    media_root = args.media.resolve()
    thumb_root = args.output.resolve() if args.output else None
    thumbnail_result = {
        "created": 0,
        "current": 0,
        "failed": 0,
        "skippedFailures": 0,
        "thumbnailsPruned": 0,
        "thumbnailPruneWarnings": 0,
        "changedDirectories": set(),
        "metadataRecords": {},
        "metadataExtracted": 0,
        "metadataReused": 0,
        "metadataWarnings": 0,
    }
    changed_thumbnail_dirs = set()
    if not args.manifest_only:
        failure_cache_path = args.failure_cache.resolve() if args.failure_cache else None
        thumbnail_cache_path = args.thumbnail_cache.resolve() if args.thumbnail_cache else (
            thumb_root / ".thumbnail-cache.json"
        )
        thumbnail_result = generate(
            media_root, thumb_root, args.size, args.quality, failure_cache_path,
            args.manifest.resolve() if args.manifest else None, args.include_gps, True,
            thumbnail_cache_path, video_thumbnails=not args.no_video_thumbnails,
        )
        changed_thumbnail_dirs = thumbnail_result["changedDirectories"]
        print(
            f"Thumbnails generated {thumbnail_result['created']}; "
            f"already current {thumbnail_result['current']}; "
            f"preview failures {thumbnail_result['failed']}; "
            f"unchanged failures skipped {thumbnail_result['skippedFailures']}; "
            f"pruned {thumbnail_result.get('thumbnailsPruned', 0)}; "
            f"pruning warnings {thumbnail_result.get('thumbnailPruneWarnings', 0)}"
        )
    elif args.manifest:
        thumbnail_result = generate(
            media_root, None, args.size, args.quality, None,
            args.manifest.resolve(), args.include_gps, False,
        )
        changed_thumbnail_dirs = thumbnail_result["changedDirectories"]
    if args.manifest:
        print(
            f"EXIF metadata extracted {thumbnail_result.get('metadataExtracted', 0)}; "
            f"reused {thumbnail_result.get('metadataReused', 0)}; "
            f"warnings {thumbnail_result.get('metadataWarnings', 0)}"
        )
    manifest_result = {"listed": 0, "reused": 0, "files": 0, "errors": []}
    if args.manifest:
        manifest_result = write_manifest(
            media_root, thumb_root, args.manifest.resolve(), changed_thumbnail_dirs,
            thumbnail_result.get("metadataRecords", {})
        )
        print(
            f"Manifest updated; media files {manifest_result['files']}; "
            f"listed {manifest_result['listed']} changed directories; "
            f"reused {manifest_result['reused']}; errors {len(manifest_result['errors'])}"
        )

    outcome = classify_scan_outcome(manifest_result["errors"], thumbnail_result)
    status = {
        "version": 1,
        "completedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "outcome": outcome,
        "mediaFiles": manifest_result["files"] if args.manifest else None,
        "thumbnailsGenerated": thumbnail_result["created"],
        "thumbnailsCurrent": thumbnail_result["current"],
        "thumbnailsPruned": thumbnail_result.get("thumbnailsPruned", 0),
        "thumbnailPruneWarnings": thumbnail_result.get("thumbnailPruneWarnings", 0),
        "previewFailures": thumbnail_result["failed"],
        "unchangedFailuresSkipped": thumbnail_result["skippedFailures"],
        "manifestDirectoriesListed": manifest_result["listed"],
        "manifestDirectoriesReused": manifest_result["reused"],
        "manifestErrors": len(manifest_result["errors"]),
        "metadataExtracted": thumbnail_result.get("metadataExtracted", 0),
        "metadataReused": thumbnail_result.get("metadataReused", 0),
        "metadataWarnings": thumbnail_result.get("metadataWarnings", 0),
    }
    if args.status_file:
        try:
            atomic_json(args.status_file.resolve(), status)
        except OSError as error:
            print(f"Could not update scan status {args.status_file}: {error}")
    summary_prefix = "Scan failed" if outcome == "failed" else "Scan complete"
    print(
        f"{summary_prefix} — {status['mediaFiles'] if status['mediaFiles'] is not None else 'manifest disabled'} media files"
        f" · {status['thumbnailsGenerated']} thumbnails generated"
        f" · {status['thumbnailsPruned']} thumbnails pruned"
        f" · {status['previewFailures']} preview failures"
        f" · {status['unchangedFailuresSkipped']} previously unavailable previews skipped"
        f" · {status['metadataWarnings']} metadata warnings"
    )
    return 1 if outcome == "failed" else 0
if __name__ == "__main__":
    raise SystemExit(main())
