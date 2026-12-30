// FolderFrame
// Features: directory-backed albums, HEIC/HEIF handling, shuffle slideshow,
// auto-rescan, TV/photo-frame mode, local preferences, and recursive folder browsing.

const settingsApi = window.FolderFrameSettings;
const resilience = window.FolderFrameResilience;
let scanSession = null, gridSession = null, viewerSession = null;
let failedNavigation = null;
let warningReturnFolder = null;
let missingFolderRecovery = null;
let emptyFolderNotice = false;
const DIRECTORY_TIMEOUT = 15000, MEDIA_TIMEOUT = 30000;
const GRID_BATCH_SIZE = 100, GRID_WINDOW_SIZE = 300;
const SCAN_SIBLING_CONCURRENCY = 5; // Bounds simultaneous directory-listing requests during recursive "All Pics" scans.
const IGNORE_SENTINELS = new Set(['folderframe.ignore', '.frameignore']);
const IGNORED_DIRECTORY_NAMES = new Set([
    '@eadir', '#recycle', '@recycle', '$recycle.bin', '.trash', '.trashes',
    '.appledouble', '__macosx', '.spotlight-v100', '.fseventsd', '.snapshot',
    '.snapshots', 'system volume information', 'lost+found'
]);
function isIgnoredDirectoryName(name) {
    const normalized = String(name || '').toLowerCase();
    return IGNORED_DIRECTORY_NAMES.has(normalized) || normalized.startsWith('.trash-');
}
function isIgnoredFileName(name) {
    const normalized = String(name || '').toLowerCase();
    return normalized.startsWith('.') || normalized.startsWith('~$') ||
        ['.tmp', '.part', '.partial', '.crdownload', '.download', '.bak', '.old']
            .some(suffix => normalized.endsWith(suffix));
}
const NATIVE_VIEWER_IMAGE_CONCURRENCY = 2;
const NATIVE_THUMBNAIL_IMAGE_CONCURRENCY = 12;
const NATIVE_IMAGE_PRIORITY = Object.freeze({ grid: 0, album: 5, viewer: 10 });
const nativeViewerImageQueue = resilience.createTaskQueue({ concurrency: NATIVE_VIEWER_IMAGE_CONCURRENCY });
const nativeThumbnailImageQueue = resilience.createTaskQueue({ concurrency: NATIVE_THUMBNAIL_IMAGE_CONCURRENCY });
const videoThumbnailQueue = resilience.createTaskQueue({ concurrency: 2 });
const VIDEO_THUMBNAIL_TIMEOUT = 8000;
let gridVirtualizer = null;
function clearMediaSource(element) {
    if (element.removeAttribute) element.removeAttribute('src');
    else element.src = '';
    element.load?.();
}

function stopViewerSession() {
    if (!viewerSession) return;
    clearMediaBackdrop();
    rememberViewerVideoMute();
    viewerSession.controller.abort();
    clearTimeout(viewerSession.timer);
    viewerSession = null;
    // Cancel the browser request too, including a streamed server transcode.
    video.pause();
    video.onended = video.onerror = video.onpause = video.onloadedmetadata = null;
    clearMediaSource(video);
    video.muted = !controlsEnabled || userVideoMuted;
    btnCompatiblePlayback.hidden = true;
}

function rememberViewerVideoMute() {
    if (!controlsEnabled || !viewerSession) return;
    // The browser also fires volumechange for the app's temporary mute.
    const expected = userVideoMuted || viewerSession.autoplayMuted;
    if (video.muted !== expected) {
        userVideoMuted = video.muted;
        viewerSession.autoplayMuted = false;
    }
}
function stopGridSession() {
    stopAlbumPreviews();
    if (!gridSession) return;
    gridSession.controller.abort();
    gridSession.observer?.disconnect();
    gridSession.cleanups.forEach(cleanup => cleanup());
    gridSession = null;
    gridVirtualizer = null;
}
function startGridSession() {
    stopGridSession();
    gridSession = { controller: new AbortController(), cleanups: new Set(), observer: null,
        folder: currentFolder, mode: galleryViewMode, appendTiles: null };
    return gridSession;
}

let galleryConfig;
let activeSource;
let preferenceKey;
let rememberPreferences = true;
let controlsEnabled = true;
let showDownloadButton = true;
let showCopyButton = true;
let showExifPanel = true;
let showGps = true;
let videoTranscodeFallback = 'auto';
let videoCapabilitiesPromise = null;
const WORKER_STATUS_POLL_MS = 15000;
const WORKER_STATUS_MAX_BACKOFF_MS = 120000;
const WORKER_STATUS_STALE_MS = 10 * 60 * 1000;
let workerStatusController = null;
let workerStatusTimer = null;
let workerStatusGeneration = 0;
let workerStatusRequestActive = false;
let workerStatusFailures = 0;
let workerStatusBaselineEstablished = false;
let workerStatusLastCompletionTime = null;
let workerStatusAcknowledgedCompletion = null;
let workerStatusPendingCompletion = null;
let workerStatusLastPayload = null;
let workerStatusLastAnnouncement = '';
let manualRefreshRequest = null;
let manualRefreshApplying = false;

function videoCapabilities() {
    if (!videoCapabilitiesPromise) videoCapabilitiesPromise = resilience.request(
        new URL('/folderframe-api/capabilities', location.href).href,
        { timeout: 3000, body: 'json' }
    ).then(value => value?.videoTranscode === true ? value : null).catch(() => null);
    return videoCapabilitiesPromise;
}

async function compatibleVideoSource(filepath, signal) {
    if (videoTranscodeFallback === 'off') return null;
    const source = new URL(filepath, location.href);
    if (source.origin !== new URL(location.href).origin || source.search || source.hash) return null;
    const capability = await videoCapabilities();
    if (signal.aborted || !capability || capability.mediaPath !== '/photos/' ||
        !source.pathname.startsWith(capability.mediaPath)) return null;
    return source;
}

async function videoFallbackUrl(filepath, signal, checkOriginal) {
    const source = await compatibleVideoSource(filepath, signal);
    if (!source || signal.aborted) return null;
    // Error 4 can also mean a 403/404 or an unreachable source. Confirm HTTP
    // availability before asking the optional server to spend CPU on decoding.
    if (await checkOriginal() !== 'available' || signal.aborted) return null;
    const url = new URL('/folderframe-api/transcode', location.href);
    url.searchParams.set('path', decodeURIComponent(source.pathname.slice('/photos/'.length)));
    return url.href;
}
let swipeStart = null;
let gridReturn = null;
let albumPreviewSession = null;

function stopAlbumPreviews() {
    if (!albumPreviewSession) return;
    albumPreviewSession.controller.abort();
    albumPreviewSession.items?.forEach((controller, item) => { controller.abort(); item.coverImage && (item.coverImage.src = ''); });
    albumPreviewSession.observer?.disconnect();
    albumPreviewSession.queue.length = 0;
    albumPreviewSession = null;
}

function startAlbumPreviews() {
    stopAlbumPreviews();
    const session = { controller: new AbortController(), observer: null, queue: [], active: 0, items: new Map(), listingCache: new Map() };
    albumPreviewSession = session;
    const pump = () => {
        if (session.controller.signal.aborted) return;
        while (session.active < 3 && session.queue.length) {
            const { item, folder, controller } = session.queue.shift();
            if (controller.signal.aborted) continue;
            session.active++;
            loadAlbumPreview(item, folder, controller.signal)
                .finally(() => { session.active--; pump(); });
        }
    };
    const enqueue = item => {
        if (session.items.has(item)) return;
        const controller = new AbortController();
        session.items.set(item, controller);
        session.queue.push({ item, folder: item.dataset.albumFolder, controller }); pump();
    };
    if ('IntersectionObserver' in window) {
        session.observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                if (entry.isIntersecting) enqueue(entry.target);
                else {
                    session.items.get(entry.target)?.abort(); session.items.delete(entry.target);
                    if (entry.target.coverImage) entry.target.coverImage.src = '';
                    entry.target.classList.remove('has-album-cover');
                }
            }
        }, { root: gridViewContainer, rootMargin: '300px' });
    }
    return item => session.observer ? session.observer.observe(item) : enqueue(item);
}

function queueNativeImageSource(element, source, signal, { priority = 0, onStart = null } = {}) {
    const queue = priority === NATIVE_IMAGE_PRIORITY.viewer ? nativeViewerImageQueue : nativeThumbnailImageQueue;
    const operation = queue.schedule(() => new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(resilience.abortError()); return; }
        const token = Symbol('native-image-load');
        const originalLoad = element.onload;
        const originalError = element.onerror;
        let settled = false;
        element.folderFrameDecodeToken = token;
        const restore = () => {
            if (element.folderFrameDecodeToken !== token) return;
            element.folderFrameDecodeToken = null;
            element.onload = originalLoad;
            element.onerror = originalError;
        };
        const finish = (handler, event) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', cancel);
            restore();
            let result;
            try { result = handler?.call(element, event); }
            catch (error) { console.error('FolderFrame: image load callback failed.', error); }
            resolve();
            return result;
        };
        const cancel = () => {
            if (settled) return;
            settled = true;
            restore();
            reject(resilience.abortError());
        };
        element.onload = event => finish(originalLoad, event);
        element.onerror = event => finish(originalError, event);
        signal?.addEventListener('abort', cancel, { once: true });
        try {
            onStart?.();
            // Visibility is already gated by our observer/queue. Browser lazy
            // loading can otherwise occupy every slot without starting a request.
            element.loading = 'eager';
            element.src = source;
        } catch (error) {
            signal?.removeEventListener('abort', cancel);
            restore();
            reject(error);
        }
    }), { signal, priority });
    // Most DOM callers are event-driven rather than awaiting this operation.
    // Attach a handler here so cancellation never becomes an unhandled rejection.
    operation.catch(error => {
        if (error?.name !== 'AbortError') console.warn('FolderFrame: native image load queue failed.', source, error);
    });
    return operation;
}

const ALBUM_COVER_MAX_DEPTH = 4;
function queueVideoThumbnail(element, source, signal) {
    const operation = videoThumbnailQueue.schedule(() => new Promise((resolve, reject) => {
        if (signal.aborted) { reject(resilience.abortError()); return; }
        const loaded = element.onloadeddata, failed = element.onerror;
        let settled = false, timer;
        const finish = (error = false, aborted = false) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', cancel);
            element.onloadeddata = loaded;
            element.onerror = failed;
            if (error || aborted) clearMediaSource(element);
            if (aborted) reject(resilience.abortError());
            else {
                element.preload = 'metadata';
                try { (error ? failed : loaded)?.call(element); }
                finally { resolve(); }
            }
        };
        const cancel = () => finish(false, true);
        element.onloadeddata = () => finish();
        element.onerror = () => finish(true);
        signal.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(() => finish(true), VIDEO_THUMBNAIL_TIMEOUT);
        // Metadata alone need not produce a visible frame. Limit frame requests
        // separately from images, and abort them when the tile leaves the margin.
        element.preload = 'auto';
        element.src = source;
    }), { signal });
    operation.catch(error => {
        if (error.name !== 'AbortError') console.warn('FolderFrame: video preview failed.', error);
    });
    return operation;
}

const ALBUM_COVER_MAX_LISTINGS = 12;
const ALBUM_COVER_MAX_CANDIDATES = 8;
async function findAlbumCover(folder, signal, { excluded = new Set(), listingCache = albumPreviewSession?.listingCache } = {}) {
    const queue = [{ folder, depth: 0 }];
    const visited = new Set();
    let listingsChecked = 0, sawMedia = false, searchIncomplete = false;
    // Captured once, from the album's own top-level listing (depth 0), which the
    // cover search already fetches as its very first candidate. This reuses that
    // existing request instead of issuing a new one just to count items.
    let directCount = null;
    while (queue.length && listingsChecked < ALBUM_COVER_MAX_LISTINGS) {
        if (signal.aborted) throw resilience.abortError();
        const candidate = queue.shift();
        if (visited.has(candidate.folder)) continue;
        visited.add(candidate.folder); listingsChecked++;
        let listing = listingCache?.get(candidate.folder);
        if (!listing) {
            listing = await scanDirectory(candidate.folder, { signal,
                listingCache: { directories: galleryDirectories, reuse: galleryDirectories } });
            if (signal.aborted) throw resilience.abortError();
            listingCache?.set(candidate.folder, listing);
        }
        // A sentinel on the album itself hides that album. A sentinel found
        // deeper during cover discovery excludes only that descendant; keep
        // searching sibling folders for a usable cover.
        if (listing.ignored) {
            if (candidate.depth === 0) return { file: null, confirmedEmpty: true, directCount, ignored: true };
            continue;
        }
        if (candidate.depth === 0 && directCount === null) {
            directCount = {
                files: listing.filePaths.length,
                folders: listing.folderNames.length,
                hasVideo: listing.filePaths.some(isVideoFile)
            };
        }
        // A configured thumbnail root is only a naming convention. Videos need
        // a validated, explicit manifest entry before an album may request it.
        const file = listing.filePaths.find(file => !excluded.has(file) &&
            (isImageFile(file) || (isVideoFile(file) && persistentThumbnailUrls.has(file))));
        if (file) return { file, confirmedEmpty: false, directCount };
        if (listing.filters || listing.filePaths.some(isMediaFile)) sawMedia = true;
        if (candidate.depth < ALBUM_COVER_MAX_DEPTH) {
            listing.folderNames.forEach(name => queue.push({
                folder: candidate.folder ? `${candidate.folder}/${name}` : name,
                depth: candidate.depth + 1
            }));
        } else if (listing.folderNames.length) searchIncomplete = true;
    }
    if (queue.length) searchIncomplete = true;
    return { file: null, confirmedEmpty: !sawMedia && !searchIncomplete, directCount };
}

function albumSubtitleText(counts) {
    if (!counts) return 'Open album';
    if (counts.files > 0) {
        const noun = counts.hasVideo ? 'item' : 'photo';
        return `${counts.files} ${noun}${counts.files === 1 ? '' : 's'}`;
    }
    if (counts.folders > 0) return `${counts.folders} album${counts.folders === 1 ? '' : 's'}`;
    return 'Open album';
}

async function loadAlbumPreview(item, folder, signal) {
    item.albumPreviewController?.abort();
    const controller = new AbortController();
    item.albumPreviewController = controller;
    let timeout, previewLoadController;
    const cancel = () => { clearTimeout(timeout); controller.abort(); };
    signal.addEventListener('abort', cancel, { once: true });
    controller.signal.addEventListener('abort', () => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
    }, { once: true });
    let preview;
    let advancing = false;
    const excluded = new Set();
    const listingCache = albumPreviewSession?.listingCache || new Map();
    const active = () => !signal.aborted && !controller.signal.aborted && item.albumPreviewController === controller;
    const finish = () => { clearTimeout(timeout); signal.removeEventListener('abort', cancel); };
    const fallback = () => {
        if (!active()) return;
        if (preview) preview.hidden = true;
        item.classList.remove('has-album-cover');
    };
    const nextCover = async () => {
        if (!active()) return;
        fallback();
        if (excluded.size >= ALBUM_COVER_MAX_CANDIDATES) { finish(); return; }
        const result = await findAlbumCover(folder, controller.signal, { excluded, listingCache });
        if (!active()) return;
        if (!result.file && result.confirmedEmpty) {
            item.hidden = true;
            item.dataset.emptyAlbum = 'true';
            if (result.ignored) item.dataset.ignoredAlbum = 'true';
            if (item.parentElement === thumbnailGrid || item.parentElement?.parentElement === thumbnailGrid) {
                if (updateFolderSortVisibility()) {
                    updateGalleryHeaderLayout();
                    sizeOptionsMenu(gridOptionsMenu);
                }
                if (isGridViewActive && !isScanning && !mediaFiles.length && !manifestFailureNotice &&
                    $('scan-failures').hidden && !thumbnailGrid.querySelector('.album-card:not([hidden])')) {
                    updateEmptyGalleryWarning({ hasAlbumCards: false });
                }
            }
            finish();
            return;
        }
        if (result.directCount && !signal.aborted) {
            item.dataset.directFiles = String(result.directCount.files);
            item.dataset.directFolders = String(result.directCount.folders);
            const subtitleEl = item.querySelector('.album-subtitle');
            if (subtitleEl) subtitleEl.textContent = albumSubtitleText(result.directCount);
        }
        const file = result.file;
        if (!file) { finish(); return; }
        excluded.add(file);
        const generatedUrl = isVideoFile(file) ? persistentThumbnailUrls.get(file) : persistentThumbnailUrl(file);
        if ((isHeicFile(file) || isVideoFile(file)) && !generatedUrl) {
            await nextCover();
            return;
        }
        preview = item.coverImage || document.createElement('img');
        item.coverImage = preview;
        preview.className = 'album-cover';
        preview.alt = '';
        preview.draggable = false;
        preview.hidden = true;
        preview.decoding = 'async';
        let originalTried = false;
        const loadPreview = source => {
            previewLoadController?.abort();
            const owner = new AbortController();
            previewLoadController = owner;
            const cancelLoad = () => owner.abort();
            controller.signal.addEventListener('abort', cancelLoad, { once: true });
            const operation = queueNativeImageSource(preview, source, owner.signal, {
                priority: NATIVE_IMAGE_PRIORITY.album,
                onStart: () => {
                    clearTimeout(timeout);
                    timeout = setTimeout(() => {
                        if (!active() || previewLoadController !== owner) return;
                        clearMediaSource(preview);
                        preview.onerror?.();
                        owner.abort();
                    }, MEDIA_TIMEOUT);
                }
            });
            operation.then(
                () => controller.signal.removeEventListener('abort', cancelLoad),
                () => controller.signal.removeEventListener('abort', cancelLoad)
            );
            return operation;
        };
        preview.onload = () => {
            if (!active()) return;
            finish();
            preview.hidden = false;
            item.classList.add('has-album-cover');
        };
        preview.onerror = () => {
            if (!active() || advancing) return;
            clearTimeout(timeout);
            if (generatedUrl && !isHeicFile(file) && !isVideoFile(file) && !originalTried) {
                originalTried = true;
                loadPreview(file);
                return;
            }
            fallback();
            advancing = true;
            void nextCover().catch(() => { fallback(); finish(); })
                .finally(() => { advancing = false; });
        };
        if (!preview.parentNode) item.appendChild(preview);
        loadPreview(generatedUrl || file);
    };
    try {
        if (signal.aborted) { cancel(); finish(); return; }
        await nextCover();
    } catch (error) {
        // An unavailable preview never prevents opening the album.
        fallback();
        finish();
    }
}
let refreshInterval = 60; // Seconds; resolved per index/embed profile.

let mediaFiles = [];
let subfolders = [];
let galleryFolderDates = null;
// Progressive previews can replace mediaFiles before a scan finishes.
let loadedGallery = null;
let galleryFilterFolders = new Map();
let currentFolder = '';
let currentIndex = 0;
let zoom = 1.0, panX = 0, panY = 0, imageRotation = 0;
let isDragging = false, startX = 0, startY = 0, startPanX = 0, startPanY = 0;
let isPinching = false, initialDist = 0, initialZoom = 1.0, initialMidX = 0, initialMidY = 0, initialPanX = 0, initialPanY = 0;
let slideshowPlaying = false, slideshowTimer = null, slideshowInterval = 5, slideProgress = 0;
let slideshowPauseVersion = 0;
let userVideoMuted = false;
let slideshowAnimationFrame = null, slideshowStartedAt = 0;
let uiVisible = true, idleTimer = null, imageMode = 'fit', isGridViewActive = true;
let blurredBackground = 'off';
let shuffleEnabled = false, autoRefreshEnabled = true, tvModeEnabled = false;
const SHUFFLE_HISTORY_LIMIT = 100;
let shuffleHistory = [];
let shuffleHistoryIndex = -1;
let shuffleRound = null;
let galleryViewMode = 'folders'; // 'folders' or 'all'
let sortMode = 'filename';
let folderSortMode = 'filename';
let pendingGallerySorts = {};
let fileDateMissingCount = null;
let sortDateSource = 'mtime';
const SORT_LABELS = {
    filename: '#–Z', 'filename-desc': 'Z–#', oldest: 'Date ↑', newest: 'Date ↓'
};
const GRID_DENSITY_PX = { compact: 130, comfortable: 180, spacious: 240 };
let gridDensity = 'comfortable';
let gridTileMinPx = GRID_DENSITY_PX.comfortable;
function applyGridDensity(density) {
    gridDensity = GRID_DENSITY_PX[density] ? density : 'comfortable';
    gridTileMinPx = GRID_DENSITY_PX[gridDensity];
    document.documentElement?.style.setProperty('--grid-tile-min', gridTileMinPx + 'px');
}
const modifiedDateCache = new Map();
const DATE_CACHE_TTL = 24 * 60 * 60 * 1000;
const DATE_CACHE_LIMIT = 2000;
let dateCacheKey = null;
let scanManifest = null, scanManifestKey = null;
const SCAN_MANIFEST_VERSION = 3; // Previous directory lists excluded the newly recognized videos.
const SCAN_MANIFEST_DIRECTORY_LIMIT = 5000;
const PERSISTENT_MANIFEST_VERSION = 1;
let persistentManifestState = null;
const persistentThumbnailUrls = new Map();
const persistentExifUrls = new Map();
const persistentVideoDurations = new Map();
// Keep confirmations for the page session, independently of cached listings.
const confirmedDeletions = new WeakMap();
const restoredMediaQueue = resilience.createTaskQueue({ concurrency: 4 });

function isGoneStatus(status) { return status === 404 || status === 410; }

async function originalAvailability(file, signal) {
    try {
        await resilience.request(file, { method: 'HEAD', cache: 'no-store', body: null, timeout: 8000, signal });
        return 'available';
    } catch (error) {
        return error.name === 'HTTPError' && isGoneStatus(error.status) ? 'gone' : 'unknown';
    }
}

function excludeConfirmedDeletions(files) {
    const deleted = confirmedDeletions.get(activeSource);
    return deleted?.size ? files.filter(file => !deleted.has(file)) : files;
}

async function recheckListedDeletions(files, source, signal) {
    const deleted = confirmedDeletions.get(source);
    if (!deleted?.size) return;
    await Promise.all(files.filter(file => deleted.has(file)).map(file => restoredMediaQueue.schedule(async () => {
        if (await originalAvailability(file, signal) === 'available' && !signal.aborted && activeSource === source) {
            deleted.delete(file);
        }
    }, { signal })));
}
let manifestFailureNotice = false;
let runtimeDiscoveryMode = 'directory';

function isManifestOnlySource() {
    return activeSource?.discoveryMode === 'manifest';
}

function usesPublishedManifest() {
    return activeSource?.discoveryMode !== 'directory' && Boolean(activeSource?.manifestUrl);
}

function isPublishedManifestActive() {
    return isManifestOnlySource() || (usesPublishedManifest() && runtimeDiscoveryMode !== 'directory');
}

function persistentManifestError(message, cause = null) {
    const error = new Error(message);
    error.name = 'PersistentManifestError';
    error.code = 'PERSISTENT_MANIFEST_INVALID';
    if (cause) error.cause = cause;
    return error;
}

function isPersistentManifestError(error) {
    return error?.name === 'PersistentManifestError' || error?.code === 'PERSISTENT_MANIFEST_INVALID';
}

function cacheBustedManifestUrl(url, token) {
    if (!token) return url;
    const requestUrl = new URL(url);
    requestUrl.searchParams.set('ff_refresh', token);
    return requestUrl.href;
}

function resetPersistentManifest({ cacheBust = false } = {}) {
    clearExifSummaryCache();
    closePhotoInfo({ resume: false });
    persistentManifestState = usesPublishedManifest()
        ? { key: activeSource.manifestUrl, promise: null, index: null, unavailable: false, error: null,
            cacheBustToken: cacheBust ? `${Date.now()}-${Math.random().toString(36).slice(2)}` : null, chunks: new Map() }
        : null;
    persistentThumbnailUrls.clear();
    persistentExifUrls.clear();
    persistentVideoDurations.clear();
    updatePhotoInfoAvailability();
}

// Unicode mode matches lone surrogates without rejecting valid pairs such as emoji.
const invalidManifestCharacter = /[\\\x00-\x1f\ud800-\udfff]/u;

function safeManifestPath(value, { allowEmpty = false } = {}) {
    if (typeof value !== 'string' || invalidManifestCharacter.test(value)) return null;
    const parts = value.split('/').filter(Boolean);
    if ((!allowEmpty && !parts.length) || parts.some(part => part === '.' || part === '..')) return null;
    return parts.join('/');
}

function manifestAssetUrl(relative) {
    if (!activeSource.thumbnailUrl) return null;
    const path = safeManifestPath(relative);
    if (!path) return null;
    try {
        return new URL(path.split('/').map(encodeURIComponent).join('/'), activeSource.thumbnailUrl).href;
    } catch { return null; }
}

function manifestSidecarUrl(relative) {
    if (!activeSource.manifestUrl) return null;
    const path = safeManifestPath(relative);
    if (!path) return null;
    try {
        const base = new URL('./', activeSource.manifestUrl);
        const url = new URL(path.split('/').map(encodeURIComponent).join('/'), base);
        return url.origin === base.origin && url.pathname.startsWith(base.pathname) ? url.href : null;
    } catch { return null; }
}

function persistentThumbnailUrl(file) {
    return persistentThumbnailUrls.get(file) || settingsApi.thumbnailUrl(activeSource, file);
}

function validateManifestRecord(record, expectedPath) {
    if (!record || typeof record !== 'object' || record.path !== expectedPath ||
        !Array.isArray(record.files) || !Array.isArray(record.folders)) return null;
    const folders = [];
    for (const name of record.folders) {
        if (typeof name !== 'string' || !name || name.includes('/') ||
            invalidManifestCharacter.test(name) || ['.', '..'].includes(name)) return null;
        if (isIgnoredDirectoryName(name)) continue;
        folders.push(name);
    }
    const files = [];
    for (const entry of record.files) {
        const path = safeManifestPath(entry?.path);
        if (!path || parentFolder(path) !== expectedPath || !isMediaFile(path)) return null;
        if (isIgnoredFileName(path.split('/').pop()) || path.split('/').some(isIgnoredDirectoryName)) continue;
        files.push({ ...entry, path });
    }
    return { files, folders };
}

function applyManifestAssets(file, { thumbnail, exif, duration }) {
    if (thumbnail) persistentThumbnailUrls.set(file, thumbnail);
    else persistentThumbnailUrls.delete(file);
    if (exif) persistentExifUrls.set(file, exif);
    else persistentExifUrls.delete(file);
    if (duration) persistentVideoDurations.set(file, duration);
    else persistentVideoDurations.delete(file);
}

function manifestMediaUrl(path) { return mediaUrlFor(path.split('/').pop(), parentFolder(path)); }

function isDurationFilteredVideo(metadata) {
    const duration = metadata?.duration;
    return Number.isFinite(duration) && duration > 0 &&
        ((activeSource.minVideoDurationSeconds > 0 && duration < activeSource.minVideoDurationSeconds) ||
         (activeSource.maxVideoDurationSeconds > 0 && duration > activeSource.maxVideoDurationSeconds));
}

function listingFromManifest(record, expectedPath, manifestMetadata, valid = validateManifestRecord(record, expectedPath)) {
    if (!valid) return null;
    const deleted = confirmedDeletions.get(activeSource);
    const filePaths = [], durationFilteredVideos = [];
    for (const entry of valid.files) {
        const file = manifestMediaUrl(entry.path);
        if (deleted?.has(file)) continue;
        const metadata = {
            date: Number.isFinite(entry.mtime) ? entry.mtime : null,
            captureDate: Number.isFinite(entry.captureDate) ? entry.captureDate : null,
            size: Number.isFinite(entry.size) ? entry.size : null,
            thumbnail: entry.thumbnailPath ? manifestAssetUrl(entry.thumbnailPath) : null,
            exif: entry.exifPath ? manifestSidecarUrl(entry.exifPath) : null,
            duration: isVideoFile(file) && Number.isFinite(entry.duration) && entry.duration > 0 ? entry.duration : null
        };
        manifestMetadata?.set(file, metadata);
        applyManifestAssets(file, metadata);
        if (isDurationFilteredVideo(metadata)) durationFilteredVideos.push(file);
        else filePaths.push(file);
    }
    const listing = filterFolderListing(filePaths, [...valid.folders], { folder: expectedPath, durationFilteredVideos, manifestMetadata });
    const listedFiles = new Set(listing.filePaths);
    for (const file of persistentVideoDurations.keys()) {
        const relative = settingsApi.relativeMediaPath(activeSource, file);
        if (parentFolder(relative) === expectedPath && !listedFiles.has(file)) {
            persistentVideoDurations.delete(file);
        }
    }
    return listing;
}

function manifestRoot(index) {
    if (index?.version !== PERSISTENT_MANIFEST_VERSION || !index.chunks ||
        typeof index.chunks !== 'object' || Array.isArray(index.chunks)) return null;
    return validateManifestRecord(index.root, '');
}

// Validate the resolved destination, including for absolute and root-relative
// references. Keep the original URL encoding for the actual request.
function resolveManifestChunk(descriptor, manifestUrl) {
    const file = descriptor?.file;
    if (typeof file !== 'string' || !file || file !== file.trim() || invalidManifestCharacter.test(file) ||
        /[?#]|%2f/i.test(file)) return null;
    try {
        const index = new URL(manifestUrl);
        const chunk = new URL(file, index);
        if (chunk.origin !== index.origin || chunk.username || chunk.password) return null;
        const directory = index.pathname.slice(0, index.pathname.lastIndexOf('/') + 1);
        if (!chunk.pathname.startsWith(directory)) return null;
        const path = decodeURIComponent(chunk.pathname).replace(/\/+/g, '/');
        if (invalidManifestCharacter.test(path) || !path.slice(path.lastIndexOf('/') + 1).trim() ||
            path === decodeURIComponent(index.pathname).replace(/\/+/g, '/')) return null;
        return chunk;
    } catch { return null; }
}

// Require complete references when switching to Manifest only. During ordinary
// scans, let each subtree fall back or recover independently if a chunk fails.
function validManifestForOptions(index, manifestUrl) {
    const root = manifestRoot(index);
    return Boolean(root && root.folders.every(name => resolveManifestChunk(index.chunks[name], manifestUrl)));
}

async function ensurePersistentManifest(signal) {
    if (!usesPublishedManifest()) return null;
    if (!persistentManifestState || persistentManifestState.key !== activeSource.manifestUrl) resetPersistentManifest();
    const state = persistentManifestState;
    if (state.unavailable) {
        if (isManifestOnlySource()) throw state.error || persistentManifestError('The published media index is unavailable.');
        return null;
    }
    if (state.index) return state.index;
    if (!state.promise) {
        const requestUrl = cacheBustedManifestUrl(activeSource.manifestUrl, state.cacheBustToken);
        state.promise = resilience.request(requestUrl, {
            signal, timeout: DIRECTORY_TIMEOUT, cache: 'no-store', body: 'json'
        }).then(index => {
            if (!manifestRoot(index)) {
                throw persistentManifestError('The published media index has an unsupported or invalid root record.');
            }
            state.index = index;
            console.info(`FolderFrame: loaded persistent media index${index.generatedAt ? ` from ${index.generatedAt}` : ''}.`);
            if (Array.isArray(index.errors) && index.errors.length) {
                console.warn(`FolderFrame: persistent media index reports ${index.errors.length} unreadable paths.`);
            }
            return index;
        }).catch(error => {
            state.promise = null;
            if (signal?.aborted || error?.name === 'AbortError') throw error;
            const failure = isPersistentManifestError(error)
                ? error
                : persistentManifestError('The published media index could not be loaded.', error);
            // Remember the failure for this gallery scan so a missing index is
            // not requested again for every descendant directory.
            state.unavailable = true;
            state.error = failure;
            if (isManifestOnlySource()) {
                console.warn('FolderFrame: required published media index unavailable.', error);
                throw failure;
            }
            console.warn('FolderFrame: persistent media index unavailable; scanning directory listings directly.', error);
            return null;
        });
    }
    return state.promise;
}

async function loadPersistentChunk(topFolder, signal) {
    const index = await ensurePersistentManifest(signal);
    if (!index) return null;
    const descriptor = index.chunks[topFolder];
    if (!descriptor || typeof descriptor.file !== 'string') {
        if (isManifestOnlySource()) throw persistentManifestError(`The published media index has no chunk for “${topFolder}”.`);
        return null;
    }
    const state = persistentManifestState;
    if (state.chunks.has(topFolder)) return state.chunks.get(topFolder);
    const promise = (async () => {
        try {
            const chunkUrl = resolveManifestChunk(descriptor, activeSource.manifestUrl);
            if (!chunkUrl) throw new Error('Invalid persistent manifest chunk path');
            // Chunk ownership follows the active gallery scan, not an individual
            // album-cover observer that may scroll offscreen during the request.
            const ownerSignal = scanSession?.signal || signal;
            const requestUrl = cacheBustedManifestUrl(chunkUrl.href, state.cacheBustToken);
            const chunk = await resilience.request(requestUrl, {
                signal: ownerSignal, timeout: DIRECTORY_TIMEOUT, cache: 'no-store', body: 'json'
            });
            if (!chunk || chunk.version !== PERSISTENT_MANIFEST_VERSION || chunk.root !== topFolder ||
                !chunk.directories || typeof chunk.directories !== 'object' || Array.isArray(chunk.directories)) {
                throw new Error('Invalid persistent manifest chunk');
            }
            return chunk;
        } catch (error) {
            if (scanSession?.signal?.aborted || (!scanSession && signal?.aborted) || error?.name === 'AbortError') {
                state.chunks.delete(topFolder);
                throw error;
            }
            if (isManifestOnlySource()) {
                state.chunks.delete(topFolder);
                throw (isPersistentManifestError(error)
                    ? error
                    : persistentManifestError(`The published media index chunk for “${topFolder}” is unavailable or invalid.`, error));
            }
            // Keep the resolved null in the chunk cache for this scan so each
            // descendant falls back directly without redownloading a bad chunk.
            console.warn(`FolderFrame: media index chunk for “${topFolder}” is unavailable; scanning that subtree directly.`, error);
            return null;
        }
    })();
    state.chunks.set(topFolder, promise);
    return promise;
}

async function persistentDirectoryListing(folder, { signal, includeFolderDates, manifestMetadata, recheckDeleted }) {
    const normalized = safeManifestPath(folder, { allowEmpty: true });
    if (normalized === null) return null;
    const source = activeSource;
    const readRecord = async record => {
        const valid = validateManifestRecord(record, normalized);
        if (valid && recheckDeleted && confirmedDeletions.get(source)?.size) {
            await recheckListedDeletions(valid.files.map(entry => manifestMediaUrl(entry.path)), source, signal);
        }
        if (signal?.aborted || activeSource !== source) throw resilience.abortError();
        return listingFromManifest(record, normalized, manifestMetadata, valid);
    };
    const index = await ensurePersistentManifest(signal);
    if (!index) return null;
    if (!normalized) {
        const listing = await readRecord(index.root);
        if (!listing && isManifestOnlySource()) {
            throw persistentManifestError('The published media index root record is invalid.');
        }
        if (!listing) console.warn('FolderFrame: persistent media index root is invalid; scanning the source directly.');
        if (listing && includeFolderDates) {
            listing.folderDates = new Map(listing.folderNames.map(name => [name, index.chunks[name]?.mtimeNs]));
        }
        return listing;
    }
    const topFolder = normalized.split('/')[0];
    const chunk = await loadPersistentChunk(topFolder, signal);
    if (!chunk) return null;
    const listing = await readRecord(chunk.directories[normalized]);
    if (!listing && isManifestOnlySource()) {
        throw persistentManifestError(`The published media index has no valid record for “${normalized}”.`);
    }
    if (!listing) console.warn(`FolderFrame: persistent media index has no valid record for “${normalized}”; scanning that directory directly.`);
    if (listing && includeFolderDates) {
        listing.folderDates = new Map(listing.folderNames.map(name => [name, chunk.directories[`${normalized}/${name}`]?.mtimeNs]));
    }
    return listing;
}

function getScanManifest() {
    const key = `folderframe.scan-manifest:v${SCAN_MANIFEST_VERSION}:${galleryConfig.baseUrl}:${activeSource.id}:${activeSource.url}`;
    if (scanManifestKey === key && scanManifest) return scanManifest;
    scanManifestKey = key;
    scanManifest = { version: SCAN_MANIFEST_VERSION, directories: {} };
    try {
        const stored = JSON.parse(localStorage.getItem(key) || 'null');
        if (stored?.version === SCAN_MANIFEST_VERSION && stored.directories && typeof stored.directories === 'object') {
            scanManifest = stored;
        }
    } catch (error) {
        // Invalid or unavailable browser storage falls back to normal full scans.
    }
    return scanManifest;
}

function saveScanManifest() {
    if (!activeSource.scanCache || !scanManifestKey || !scanManifest) return;
    try {
        const entries = Object.entries(scanManifest.directories)
            .sort((a, b) => (b[1].checked || 0) - (a[1].checked || 0))
            .slice(0, SCAN_MANIFEST_DIRECTORY_LIMIT);
        scanManifest.directories = Object.fromEntries(entries);
        localStorage.setItem(scanManifestKey, JSON.stringify(scanManifest));
    } catch (error) {
        // Storage quotas are optional optimization failures, never gallery failures.
    }
}

async function directoryModifiedTime(url, signal) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(), DIRECTORY_TIMEOUT);
    try {
        const response = await fetch(url, { method: 'HEAD', cache: 'no-store', signal: controller.signal });
        if (!response.ok) return null;
        const value = response.headers?.get('Last-Modified');
        const parsed = value ? Date.parse(value) : NaN;
        return Number.isFinite(parsed) ? parsed : null;
    } catch (error) {
        if (signal?.aborted) throw resilience.abortError();
        return null;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
    }
}

function trimDateCache(now = Date.now()) {
    for (const [file, entry] of modifiedDateCache) {
        if (!entry || !Number.isFinite(entry.checked) || entry.checked > now ||
            now - entry.checked >= DATE_CACHE_TTL ||
            (entry.date !== null && !Number.isFinite(entry.date)) ||
            (entry.captureDate !== null && entry.captureDate !== undefined &&
                !Number.isFinite(entry.captureDate))) modifiedDateCache.delete(file);
    }
    const oldest = [...modifiedDateCache].sort((a, b) => a[1].checked - b[1].checked);
    for (const [file] of oldest.slice(0, Math.max(0, oldest.length - DATE_CACHE_LIMIT))) modifiedDateCache.delete(file);
}

function loadDateCache() {
    const key = `folderframe.date-cache:v1:${galleryConfig.baseUrl}:${activeSource.id}:${activeSource.url}`;
    if (dateCacheKey === key) return;
    modifiedDateCache.clear();
    dateCacheKey = key;
    try {
        const entries = JSON.parse(localStorage.getItem(key) || '[]');
        if (!Array.isArray(entries)) return;
        const manifestSource = usesPublishedManifest();
        for (const entry of entries) {
            if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') continue;
            const [file, value] = entry;
            // Cached metadata must never introduce URLs outside the selected source.
            if (!file.startsWith(activeSource.url) || !value || typeof value !== 'object') continue;
            // Older manifest sources could store indexed dates alongside HTTP lookups.
            if (value.fromManifest === true || (manifestSource && value.fromManifest !== false)) continue;
            modifiedDateCache.set(file, {
                date: value.date,
                captureDate: Number.isFinite(value.captureDate) ? value.captureDate : null,
                size: value.size ?? null,
                checked: value.checked,
                fromManifest: value.fromManifest
            });
        }
        trimDateCache();
    } catch (error) {
        // Private browsing, corrupt JSON, and denied storage must not stop sorting.
        modifiedDateCache.clear();
    }
}

function saveDateCache() {
    trimDateCache();
    try {
        localStorage.setItem(dateCacheKey, JSON.stringify([...modifiedDateCache]
            .filter(([file]) => file.startsWith(activeSource.url))));
    } catch (error) {
        // Keep the bounded in-memory cache if storage is full or unavailable.
    }
}
let autoRefreshTimer = null;
let autoRefreshGeneration = 0;
let isScanning = false;
let scannedFolders = 0, scannedFiles = 0;
let mediaLoadId = 0;
let mediaFailed = false;
let imageReady = false;
let reclassifiedVideoActive = false;
const EXIF_REQUEST_TIMEOUT = 8000;
const EXIF_CACHE_LIMIT = 40;
const exifSummaryCache = new Map();
let exifRequest = null;
let exifPanelFile = null;

// Cache only object URLs we create ourselves. Normal HTTP URLs are never revoked.
let specialImagePool = null;

const $ = (id) => document.getElementById(id);
const viewport = $('media-viewport');
const backdropCanvas = $('media-backdrop');
const container = $('media-container');
const img = $('gallery-image');
const video = $('gallery-video');
const mediaTitle = $('media-title');
const mediaIndex = $('media-index');
const btnRotate = $('btn-rotate');
const btnResetZoom = $('btn-reset-zoom');
const btnImageMode = $('btn-image-mode');
const btnDownload = $('btn-download');
const btnCopyLink = $('btn-copy-link');
const btnCopyFilename = $('btn-copy-filename');
const btnViewerOptions = $('btn-viewer-options');
const viewerOptionsMenu = $('viewer-options-menu');
const btnCompatiblePlayback = $('btn-compatible-playback');
const btnPhotoInfo = $('btn-photo-info');
const photoInfoDesktopSlot = $('photo-info-desktop-slot');
const photoInfoMenuSlot = $('photo-info-menu-slot');
const photoInfoPanel = $('photo-info-panel');
const photoInfoContent = $('photo-info-content');
const btnClosePhotoInfo = $('btn-close-photo-info');
const imageModeText = $('image-mode-text');
const btnPlayPause = $('btn-play-pause');
const playIcon = btnPlayPause.querySelector('.play-icon');
const pauseIcon = btnPlayPause.querySelector('.pause-icon');
const slideshowText = $('slideshow-text');
const selectInterval = $('select-interval');
const progressBar = $('progress-bar');
const progressContainer = $('progress-container');
const btnFullscreen = $('btn-fullscreen');
const navLeft = $('nav-left');
const navRight = $('nav-right');
const helpHint = $('help-hint');
const warningOverlay = $('warning-overlay');
const btnRetryWarning = $('btn-retry-warning');
const wrapper = $('gallery-wrapper');
const gridViewContainer = $('grid-view-container');
const thumbnailGrid = $('thumbnail-grid');
const btnRefreshGrid = $('btn-refresh-grid');
const btnShowGrid = $('btn-show-grid');
const gridCount = $('grid-count');
const gridPath = $('grid-path');
const breadcrumb = $('breadcrumb');
const btnShuffle = $('btn-shuffle');
const btnAutoRefresh = $('btn-auto-refresh');
const btnGridOptions = $('btn-grid-options');
const gridOptionsMenu = $('grid-options-menu');
const gridHeader = $('grid-header');
const gridHeaderMain = gridHeader?.querySelector('.grid-header-main');
const gridActions = gridHeader?.querySelector('.grid-actions');
const gridDensitySlot = $('grid-density-slot');
const gridDensityMenuSlot = $('grid-density-menu-slot');
const gridViewModeSlot = $('grid-view-mode-slot');
const gridViewModeMenuSlot = $('grid-view-mode-menu-slot');
const gridFolderSortSlot = $('grid-folder-sort-slot');
const gridFolderSortMenuSlot = $('grid-folder-sort-menu-slot');
const gridSortSlot = $('grid-sort-slot');
const gridSortMenuSlot = $('grid-sort-menu-slot');
const gridRefreshSlot = $('grid-refresh-slot');
const gridRefreshMenuSlot = $('grid-refresh-menu-slot');
const btnViewMode = $('btn-view-mode');
const btnFolderSort = $('btn-folder-sort');
const btnFileSort = $('btn-sort');
const btnTvMode = $('btn-tv-mode');
const scanStatus = $('scan-status');
const workerStatusButton = $('worker-status-button');
const workerStatusDetails = $('worker-status-details');
const workerStatusReload = $('worker-status-reload');
const videoErrorOverlay = $('video-error-overlay');
const videoErrorText = $('video-error-text');
const videoErrorFfmpeg = $('video-error-ffmpeg');
const btnCloseVideoError = $('btn-close-video-error');

window.addEventListener('DOMContentLoaded', async () => {
    await loadConfiguration();
    rebuildHiddenUrls();
    setupEventListeners();
    updateControlStates();
    updateFullscreenButton();
    const loaded = await loadGallery({ preserveView: false, refreshHidden: true });
    // Keep the landing URL intact. An inherited album must not become an
    // explicit URL override the next time this page reloads.
    if (loaded !== false) updateFolderHistory(currentFolder, 'replace', { keepUrl: true });
    updateGalleryHeaderLayout();
    startAutoRefreshTimer();
    startWorkerStatusPolling({ reset: true });

    if (slideshowPlaying && mediaFiles.length > 0 && isGridViewActive) {
        enterFullScreenViewer(currentIndex, { automaticPlayback: true });
    } else if (!mediaFiles.length) {
        stopSlideshow();
    }
});

window.addEventListener('popstate', async event => {
    const folder = event?.state?.folderFrameAlbum ?? new URL(location.href).searchParams.get('album') ?? '';
    if (folder !== currentFolder) await navigateToFolder(folder, { historyMode: 'none' });
});

window.addEventListener('beforeunload', () => {
    scanSession?.abort(); stopWorkerStatusPolling(); stopViewerSession(); stopGridSession(); clearImageBlobCache();
});

function isHeicFile(path) { return /\.(heic|heif)$/i.test(path); }
function isImageFile(path) { return /\.(jpe?g|png|webp|gif|avif|bmp|heic|heif)$/i.test(path); }
function isVideoFile(path) { return /\.(mp4|mov|webm|m4v|avi|wmv|asf|mpg|mpeg|mkv|3gp|3g2)$/i.test(path); }
function isMediaFile(path) { return isImageFile(path) || isVideoFile(path); }

function filterLivePhotoCompanions(filePaths, source, companions) {
    if (!source.hideLivePhotoCompanions) return filePaths;
    const stem = file => decodeURIComponent(file.slice(file.lastIndexOf('/') + 1, file.lastIndexOf('.'))).toLowerCase();
    const stillStems = new Set();
    for (const file of filePaths) if (isHeicFile(file)) stillStems.add(stem(file));
    if (!stillStems.size) return filePaths;
    return filePaths.filter(file => {
        if (!/\.mov$/i.test(file) || !stillStems.has(stem(file))) return true;
        companions?.push(file);
        return false;
    });
}

function filterFolderListing(filePaths, folderNames, { folder = '', ignored, durationFilteredVideos = [], manifestMetadata } = {}) {
    const companions = [];
    // Determine companions from the original listing before manual hiding.
    const available = filterLivePhotoCompanions(filePaths, activeSource, companions);
    const manuallyHidden = [];
    const visible = activeHiddenUrls.size || activeHiddenFolders.size ? available.filter(file => {
        if (!isManuallyHidden(file)) return true;
        manuallyHidden.push(file);
        return false;
    }) : available;
    const manuallyHiddenFolders = [];
    const visibleFolders = activeHiddenFolders.size ? folderNames.filter(name => {
        const path = folder ? folder + '/' + name : name;
        if (!underHiddenFolder(currentDirectoryUrl(path))) return true;
        manuallyHiddenFolders.push(path);
        return false;
    }) : folderNames;
    const listing = { filePaths: visible, folderNames: visibleFolders };
    if (ignored !== undefined) listing.ignored = ignored;
    // Keep only the evidence needed to revisit a pair or explain an empty view.
    if (durationFilteredVideos.length || companions.length || manuallyHidden.length || manuallyHiddenFolders.length) {
        listing.filters = {
            durationFilteredVideos, manuallyHidden, manuallyHiddenFolders,
            companionCandidates: companions.length ? [...filePaths.filter(isHeicFile), ...companions] : [],
            companionMetadata: manifestMetadata && companions.length
                ? new Map(companions.map(file => [file, manifestMetadata.get(file)])) : null
        };
    }
    return listing;
}

function currentDirectoryUrl(folder = currentFolder) {
    return settingsApi.directoryUrl(activeSource, folder);
}

function mediaUrlFor(filename, folder = currentFolder) {
    return settingsApi.mediaUrl(activeSource, folder, filename);
}

function hasNavigationAlbum() {
    const state = window.history?.state;
    if (!state?.folderFrameNavigation) return false;
    // Older history entries used the displayed folder for both values.
    return (state.folderFrameUrlAlbum ?? state.folderFrameAlbum) ===
        (new URL(location.href).searchParams.get('album') ?? '');
}

function updateFolderHistory(folder, mode = 'push', { keepUrl = false } = {}) {
    if (!window.history?.pushState) return;
    const url = new URL(location.href);
    if (!keepUrl) {
        if (folder) url.searchParams.set('album', folder);
        else url.searchParams.delete('album');
    }
    // A session-only change moves the viewer while keeping the original URL.
    // Back/Forward needs the displayed folder, while Options needs the URL we generated.
    const state = { ...window.history.state, folderFrameAlbum: folder,
        folderFrameNavigation: !keepUrl || hasNavigationAlbum(),
        folderFrameUrlAlbum: url.searchParams.get('album') ?? '' };
    window.history[mode === 'replace' ? 'replaceState' : 'pushState'](state, '', url);
}

function clearNavigationAlbum() {
    if (!hasNavigationAlbum()) return;
    const url = new URL(location.href);
    url.searchParams.delete('album');
    window.history.replaceState({ ...window.history.state, folderFrameNavigation: false }, '', url);
}

function optionsSearch() {
    const params = new URLSearchParams(location.search);
    if (hasNavigationAlbum()) params.delete('album');
    return params;
}

// Scans and URL overrides must never turn inherited defaults into local choices.
let browserPreferences = {};
let sessionOnly = false;
let galleryProfile;
let galleryDirectories = new Map();
const emptyHiddenPaths = new Set();
const browserHiddenRecords = new Map();
let sharedHiddenPaths = new Map();
let activeHiddenItems = emptyHiddenPaths;
let activeHiddenUrls = emptyHiddenPaths;
let activeHiddenFolders = emptyHiddenPaths;
let hiddenReadGeneration = 0;
let initialSharedHidden;
let sharedHiddenReady = false;
let sharedHiddenDocumentSeen = false;
let hiddenOptions;
let hiddenUndoTimer;

function hiddenStorage(source, refresh = false) {
    const params = new URLSearchParams(location.search);
    params.set('source', source.id);
    const { settings } = settingsApi.resolveSettings(galleryConfig, params);
    const key = 'folderframe.hidden:' + JSON.stringify([galleryConfig.baseUrl, source.id, source.url]);
    const sessionKey = settings.rememberPreferences ? key : 'session:' + key;
    let entry = browserHiddenRecords.get(sessionKey);
    if (entry && !refresh) return entry;
    if (!entry) {
        entry = { key, paths: emptyHiddenPaths, savedPaths: emptyHiddenPaths,
            sessionOnly: !settings.rememberPreferences, raw: undefined, warning: '' };
        browserHiddenRecords.set(sessionKey, entry);
    }
    if (!settings.rememberPreferences) return entry;
    try {
        const raw = localStorage.getItem(key);
        if (entry.raw === raw && !entry.warning) return entry;
        let savedPaths = emptyHiddenPaths;
        if (raw !== null) {
            if (raw.length > settingsApi.HIDDEN_BYTE_LIMIT) throw new Error('Hidden files record is too large.');
            const record = JSON.parse(raw);
            if (record?.version !== 1) throw new Error('Unsupported hidden files record.');
            savedPaths = settingsApi.hiddenItems({ files: record.files, folders: record.folders });
        }
        if (entry.sessionOnly) {
            const { add, remove } = settingsApi.hiddenEdits(entry.savedPaths, entry.paths);
            entry.paths = new Set(savedPaths);
            for (const path of remove) entry.paths.delete(path);
            for (const path of add) entry.paths.add(path);
        } else entry.paths = savedPaths;
        entry.savedPaths = savedPaths;
        entry.raw = raw;
        entry.warning = '';
    } catch {
        entry.warning = 'The saved hidden list could not be read. Changes apply only until reload.';
    }
    return entry;
}

function refreshBrowserHidden(source) {
    const entry = hiddenStorage(source);
    const { paths, warning } = entry;
    hiddenStorage(source, true);
    const changed = paths !== entry.paths || warning !== entry.warning;
    if (changed) hiddenOptions?.browserHiddenChanged(source.id);
    return changed;
}

function canEditHiddenItems(source) {
    return Boolean(source?.allowHide && controlsEnabled && !tvModeEnabled);
}

function hiddenLibrary(source) {
    const entry = hiddenStorage(source);
    return { browser: entry.paths, shared: sharedHiddenPaths.get(source.id) || emptyHiddenPaths,
        canEdit: canEditHiddenItems(source),
        sessionOnly: entry.sessionOnly || Boolean(entry.warning) || (source.id === activeSource.id && sessionOnly),
        warning: entry.warning };
}

function rebuildHiddenUrls() {
    const { browser, shared } = hiddenLibrary(activeSource);
    const items = new Set(browser);
    for (const path of shared) items.add(path);
    if (items.size === activeHiddenItems.size && [...items].every(path => activeHiddenItems.has(path))) return false;
    const files = new Set(), folders = new Set();
    for (const path of items) {
        const url = settingsApi.hiddenFileUrl(activeSource, path);
        (path.endsWith('/') ? folders : files).add(url);
    }
    activeHiddenItems = items;
    activeHiddenUrls = files;
    activeHiddenFolders = folders;
    return true;
}

function underHiddenFolder(url) {
    if (!activeHiddenFolders.size) return false;
    for (let slash = url.lastIndexOf('/'); slash >= activeSource.url.length; slash = url.lastIndexOf('/', slash - 1)) {
        if (activeHiddenFolders.has(url.slice(0, slash + 1))) return true;
    }
    return false;
}

function isManuallyHidden(file) {
    return Boolean(file && (activeHiddenUrls.has(file) || underHiddenFolder(file)));
}

function hiddenFeedback(message, undo) {
    const box = $('hidden-feedback');
    const button = $('btn-hidden-undo');
    clearTimeout(hiddenUndoTimer);
    $('hidden-feedback-text').textContent = message;
    button.hidden = !undo;
    button.onclick = undo ? async () => {
        button.disabled = true;
        try { await undo(); hiddenFeedback('Hidden item restored.'); }
        catch (error) { hiddenFeedback(error.message); }
        finally { button.disabled = false; }
    } : null;
    box.hidden = !message;
    if (message) hiddenUndoTimer = setTimeout(() => {
        if (document.activeElement === button) (isGridViewActive ? btnGridOptions : btnViewerOptions).focus?.();
        box.hidden = true;
        button.onclick = null;
    }, undo ? 12000 : 8000);
}

async function loadSharedHidden(signal) {
    const generation = ++hiddenReadGeneration;
    let loaded;
    let hasDocument = false;
    try {
        const raw = await resilience.request('./folderframe.hidden.json', {
            body: 'text', timeout: 5000, cache: 'no-store', signal
        });
        // Static hosts can send the app shell for a missing optional file.
        if (!sharedHiddenDocumentSeen && /^\s*(?:<!doctype\s+html\b|<html[\s>])/i.test(raw)) loaded = new Map();
        else {
            loaded = settingsApi.hiddenDocument(JSON.parse(raw));
            hasDocument = true;
        }
    } catch (error) {
        if (signal?.aborted || generation !== hiddenReadGeneration) return false;
        if (error.status === 404) loaded = new Map();
        else {
            hiddenFeedback('Shared hidden files could not be read. The last available list is still applied.');
            return false;
        }
    }
    if (signal?.aborted || generation !== hiddenReadGeneration) return false;
    sharedHiddenDocumentSeen ||= hasDocument;
    sharedHiddenPaths = loaded;
    return rebuildHiddenUrls();
}

async function hiddenEditorRequest(payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const response = await fetch('./folderframe-api/hidden-files', {
            cache: 'no-store', signal: controller.signal,
            ...(payload && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
        });
        const data = await response.json();
        if (!response.ok) {
            const error = new Error(typeof data?.error === 'string' ? data.error : 'Could not save shared hidden files.');
            error.status = response.status;
            throw error;
        }
        if (typeof data?.revision !== 'string') throw new Error('Shared hidden files editing is unavailable.');
        return { revision: data.revision, lists: settingsApi.hiddenDocument(data), added: data.added };
    } finally { clearTimeout(timer); }
}

function applyHiddenVisibility() {
    const viewed = mediaFiles[currentIndex];
    const next = mediaFiles.filter(file => !isManuallyHidden(file));
    const nextFolders = activeHiddenFolders.size ? subfolders.filter(name =>
        !underHiddenFolder(currentDirectoryUrl(currentFolder ? currentFolder + '/' + name : name))) : subfolders;
    const foldersChanged = nextFolders.length !== subfolders.length;
    subfolders = nextFolders;
    if (next.length === mediaFiles.length) {
        if (foldersChanged && isGridViewActive) renderGridView();
        return;
    }
    const hiddenViewed = isManuallyHidden(viewed);
    const advanceShuffle = !isGridViewActive && hiddenViewed && shuffleEnabled;
    const target = hiddenViewed && !advanceShuffle
        ? mediaFiles.slice(currentIndex + 1).find(file => !isManuallyHidden(file)) ?? next[0] : viewed;
    replaceMediaFiles(next, target, { advanceShuffle });
    if (!isGridViewActive && next.length) {
        if (hiddenViewed) showMedia(currentIndex, { automaticPlayback: slideshowPlaying });
        else mediaIndex.textContent = (currentIndex + 1) + ' / ' + next.length;
    } else {
        if (!next.length) stopSlideshow();
        renderGridView();
    }
}

async function refreshHiddenGallery() {
    if (!rebuildHiddenUrls()) return;
    applyHiddenVisibility();
    await loadGallery({ optionsChanged: true, reuseListings: true });
}

async function saveBrowserHidden(source, edits, sessionOnly = false, undoOf = null) {
    if (!canEditHiddenItems(source)) throw new Error('Hidden items are read-only here.');
    const record = hiddenStorage(source);
    const persistent = !record.sessionOnly && !record.warning && !sessionOnly;
    const undoConflict = 'Browser hidden items changed. This Hide cannot be undone.';
    if (undoOf && (undoOf.paths !== record.paths || undoOf.persistent !== persistent)) {
        throw new Error(undoConflict);
    }
    const next = new Set(record.paths);
    for (const path of edits.remove) next.delete(settingsApi.hiddenItemPath(path));
    for (const path of edits.add) next.add(settingsApi.hiddenItemPath(path));
    const savedList = { version: 1, ...settingsApi.hiddenItemLists(next) };
    if (persistent) {
        // Unhiding and rehiding an item must produce a different saved snapshot.
        savedList.revision = globalThis.crypto?.getRandomValues?.(new Uint32Array(4)).join('-') ||
            `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
    const content = JSON.stringify(savedList);
    if (next.size > 100000 || new TextEncoder().encode(content).length > settingsApi.HIDDEN_BYTE_LIMIT) {
        throw new Error('The hidden file list is too large.');
    }
    if (persistent) {
        let actual;
        try { actual = localStorage.getItem(record.key); }
        catch { throw Object.assign(new Error('Browser storage is unavailable. Apply for this session to continue.'), { sessionAvailable: true }); }
        if (actual !== record.raw) {
            throw new Error(undoOf ? undoConflict : 'Hidden files changed in another tab. Reload before saving.');
        }
        try { localStorage.setItem(record.key, content); }
        catch { throw Object.assign(new Error('Could not save hidden items. Apply for this session to continue.'), { sessionAvailable: true }); }
        record.raw = content;
        record.savedPaths = next;
    } else {
        record.sessionOnly = true;
    }
    record.paths = next;
    if (source.id === activeSource.id) await refreshHiddenGallery();
    return { paths: next, persistent };
}

async function saveSharedHidden(revision, changes) {
    if (Object.keys(changes).some(id => !canEditHiddenItems(galleryConfig.sources.find(source => source.id === id)))) {
        throw new Error('Hidden items are read-only here.');
    }
    let saved;
    try { saved = await hiddenEditorRequest({ revision, changes }); }
    catch (error) {
        // A timeout or connection loss can follow a successfully committed write.
        if (!error.status && await loadSharedHidden()) {
            applyHiddenVisibility();
            await loadGallery({ optionsChanged: true, reuseListings: true });
        }
        throw error;
    }
    hiddenReadGeneration++;
    sharedHiddenDocumentSeen = true;
    sharedHiddenPaths = saved.lists;
    await refreshHiddenGallery();
    return saved;
}

async function knownHiddenPaths(source) {
    const known = new Set([...hiddenLibrary(source).browser, ...hiddenLibrary(source).shared]);
    if (source.id !== activeSource.id) return known;
    const addRecord = record => {
        if (!Array.isArray(record?.files)) return;
        for (const entry of record.files) {
            try { if (isMediaFile(entry?.path || '')) known.add(settingsApi.hiddenPath(entry.path)); }
            catch { /* An invalid manifest entry is not a candidate. */ }
        }
    };
    for (const { filePaths } of galleryDirectories.values()) {
        for (const file of filePaths) known.add(settingsApi.relativeMediaPath(source, file));
    }
    const state = persistentManifestState;
    addRecord(state?.index?.root);
    if (state?.chunks.size) {
        for (const chunk of await Promise.allSettled(state.chunks.values())) {
            if (chunk.status === 'fulfilled' && chunk.value) {
                for (const record of Object.values(chunk.value.directories)) addRecord(record);
            }
        }
    }
    return known;
}


let configurationWarnings = [];
let durationPreferenceWarning = '';
// Keep the last observed saved duration overrides separate from session edits.
let storedDurationPreferences = {};
let pendingDurationCleanup = null;

function renderConfigurationNotice() {
    const warnings = [...configurationWarnings, durationPreferenceWarning].filter(Boolean);
    const notice = $('config-notice');
    notice.textContent = warnings.join(' ');
    notice.hidden = !warnings.length;
}

function showDurationPreferenceWarning(message) {
    durationPreferenceWarning = message ? message + ' ' + settingsApi.DURATION_RANGE_ERROR : '';
    if (durationPreferenceWarning) console.warn('FolderFrame settings:', durationPreferenceWarning);
    renderConfigurationNotice();
}

function retryDurationPreferenceCleanup() {
    if (!rememberPreferences || !pendingDurationCleanup || pendingDurationCleanup.key !== preferenceKey) return false;
    try {
        // Re-read the saved record and remove only the original values.
        // Session edits and changes from other tabs belong to their owners.
        const { key, entries } = pendingDurationCleanup;
        const stored = JSON.parse(localStorage.getItem(key) || '{}');
        let changed = false;
        for (const [name, value] of entries) {
            if (stored?.[name] !== value) continue;
            delete stored[name];
            changed = true;
        }
        if (changed) localStorage.setItem(key, JSON.stringify(stored));
        pendingDurationCleanup = null;
        showDurationPreferenceWarning(changed ? 'Cleared incompatible duration preferences from this browser.' : '');
    } catch (error) {
        sessionOnly = true;
        showDurationPreferenceWarning('Could not clear incompatible duration preferences from browser storage. ' +
            'They were cleared for this session but may return after reload until storage is available.');
        console.warn('Could not clear FolderFrame duration preferences:', error);
    }
    return true;
}

function reconcileDurationPreferences(resolved) {
    if (resolved.storedDurationPreferences !== null) {
        storedDurationPreferences = resolved.storedDurationPreferences;
    }
    const library = galleryConfig.sources.find(source => source.id === resolved.source.id);
    // A failed storage probe can make the resolver use the session even
    // though these original saved overrides still exist on disk.
    if (rememberPreferences && !settingsApi.validDurationRange({ ...library, ...storedDurationPreferences })) {
        pendingDurationCleanup = { key: resolved.preferenceKey, entries: Object.entries(storedDurationPreferences) };
        storedDurationPreferences = {};
    }
    if (retryDurationPreferenceCleanup() && durationPreferenceWarning) return;
    showDurationPreferenceWarning(resolved.discardedDurationPreferences.length
        ? 'Cleared incompatible duration preferences for this session.' : '');
}

function savePreferences(changes) {
    Object.assign(browserPreferences, changes);
    if (!rememberPreferences || !preferenceKey) return;
    retryDurationPreferenceCleanup();
    if (sessionOnly) return;
    try {
        localStorage.setItem(preferenceKey, JSON.stringify(browserPreferences));
        storedDurationPreferences = settingsApi.durationPreferences(browserPreferences);
    } catch (error) {
        sessionOnly = true;
        console.warn('Could not save FolderFrame preferences:', error);
    }
}

function browserContext() {
    const source = galleryConfig.sources.find(item => item.id === activeSource.id);
    const params = new URLSearchParams({ profile: galleryProfile, source: source.id });
    const defaults = settingsApi.resolveSettings(galleryConfig, params).settings;
    const { overrides } = settingsApi.resolveSettings(galleryConfig, optionsSearch());
    if (rememberPreferences && !sessionOnly) {
        try {
            const key = preferenceKey + ':probe';
            localStorage.setItem(key, '1');
            localStorage.removeItem(key);
        } catch { sessionOnly = true; }
    }
    return { source, profile: galleryProfile, defaults, overrides, preferences: { ...browserPreferences },
        sessionOnly: !rememberPreferences || sessionOnly, discovery: runtimeDiscoveryMode };
}

function applyBrowserPreferences(preferences, persistent) {
    const params = optionsSearch();
    params.set('source', activeSource.id);
    const defaults = galleryConfig.sources.find(source => source.id === activeSource.id);
    if (!settingsApi.validDurationRange({ ...defaults, ...preferences })) {
        throw new Error(settingsApi.DURATION_RANGE_ERROR);
    }
    const previous = settingsApi.resolveSettings(galleryConfig, params, undefined, browserPreferences);
    const next = settingsApi.resolveSettings(galleryConfig, params, undefined, preferences);
    if (persistent && (!rememberPreferences || sessionOnly)) {
        retryDurationPreferenceCleanup();
        return false;
    }
    if (persistent) {
        try {
            // An empty object also suppresses pre-config legacy migration after Restore.
            localStorage.setItem(preferenceKey, JSON.stringify(next.preferences));
            storedDurationPreferences = settingsApi.durationPreferences(next.preferences);
        } catch {
            sessionOnly = true;
            return false;
        }
    }
    const albumChanged = next.preferences.album !== browserPreferences.album;
    if (persistent && albumChanged) clearNavigationAlbum();
    browserPreferences = next.preferences;
    reconcileDurationPreferences(next);
    const sessionAlbum = !persistent && albumChanged ? next.settings.album : undefined;
    applyGalleryOptions(next, sessionAlbum, previous);
    return true;
}

function applyDeploymentDefaults(runtime) {
    const config = settingsApi.normalizeConfig(runtime, location.href);
    const source = config.sources.find(item => item.id === activeSource.id);
    if (!source || source.url !== activeSource.url) return;
    const params = optionsSearch();
    params.set('source', activeSource.id);
    const previous = settingsApi.resolveSettings(galleryConfig, params, undefined, browserPreferences);
    const startupAlbum = cfg => settingsApi.resolveSettings(cfg, params).settings.album;
    const newStartingAlbum = hasNavigationAlbum() && startupAlbum(galleryConfig) !== startupAlbum(config);
    galleryConfig = config;
    const keepSession = sessionOnly || (!rememberPreferences &&
        !settingsApi.resolveSettings(config, params).settings.rememberPreferences);
    const next = settingsApi.resolveSettings(config, params, key => localStorage.getItem(key),
        keepSession ? browserPreferences : null);
    rememberPreferences = next.settings.rememberPreferences;
    browserPreferences = next.preferences;
    configurationWarnings = next.warnings;
    reconcileDurationPreferences(next);
    if (newStartingAlbum) {
        // Navigation also remembers the last folder. Retire only that choice,
        // leaving an independent browser override and all other settings intact.
        if (browserPreferences.album === window.history.state.folderFrameAlbum) {
            delete browserPreferences.album;
            savePreferences({});
        }
        clearNavigationAlbum();
    }
    for (const option of $('select-source').options) {
        const item = config.sources.find(candidate => candidate.id === option.value);
        if (item) option.textContent = item.label;
    }
    applyGalleryOptions(next, undefined, previous);
}

function applyGalleryOptions({ settings, source }, sessionAlbum, previous) {
    blurredBackground = settings.blurredBackground;
    // A display-only preference must not reapply startup choices to a live viewer
    // (for example, Shuffle may currently be on because of the TV button).
    if (sessionAlbum === undefined && previous &&
        Object.keys(settings).every(key => key === 'blurredBackground' || settings[key] === previous.settings[key]) &&
        Object.keys(source).every(key => source[key] === previous.source[key])) {
        updateMediaBackdrop();
        return;
    }
    const sizingChanged = imageMode !== settings.imageMode;
    const discoveryChanged = activeSource.discoveryMode !== source.discoveryMode;
    const filtersChanged = settingsApi.FILTER_KEYS.some(key => activeSource[key] !== source[key]);
    const rebuild = discoveryChanged || filtersChanged || galleryViewMode !== settings.view ||
        sortMode !== settings.sort || folderSortMode !== settings.folderSort || sortDateSource !== settings.sortDateSource;
    // Identity keys confirmed deletions and the current shuffle round.
    Object.assign(activeSource, source);
    if (discoveryChanged) resetPersistentManifest();
    galleryViewMode = settings.view;
    sortMode = settings.sort;
    folderSortMode = settings.folderSort;
    sortDateSource = settings.sortDateSource;
    slideshowInterval = settings.interval;
    imageMode = settings.imageMode;
    setShuffleEnabled(settings.shuffle);
    autoRefreshEnabled = settings.autoRefresh;
    refreshInterval = settings.refreshInterval;
    applyGridDensity(settings.gridDensity);
    applyDisplaySettings(settings);
    if (!isGridViewActive && sizingChanged) applyViewerImageSizing();
    else updateMediaBackdrop();
    clearAutoRefreshTimer();
    startAutoRefreshTimer();
    updateControlStates();
    renderBreadcrumb();
    const hiddenChanged = rebuildHiddenUrls();
    if (hiddenChanged) applyHiddenVisibility();
    if (sessionAlbum !== undefined && sessionAlbum !== currentFolder) {
        // Apply all changes in one scan. Keep the landing URL for the next reload.
        void navigateToFolder(sessionAlbum, { keepUrl: true });
    } else if (rebuild || hiddenChanged) {
        pendingGallerySorts = {};
        if (discoveryChanged) loadedGallery = null;
        void loadGallery({ optionsChanged: true, reuseListings: !discoveryChanged && !isScanning });
    } else if (isGridViewActive && !isScanning) renderGridView();
}

function applyDisplaySettings(startupSettings) {
    showDownloadButton = startupSettings.showDownloadButton;
    showCopyButton = startupSettings.showCopyButton;
    showExifPanel = startupSettings.showExifPanel;
    showGps = startupSettings.showGps;
    videoTranscodeFallback = startupSettings.videoTranscodeFallback;
    btnDownload.hidden = !showDownloadButton;
    btnCopyLink.hidden = !showCopyButton || !imageClipboardAvailable();
    if (btnCopyFilename) btnCopyFilename.hidden = btnCopyLink.hidden;
    document.body.classList.toggle('hide-filenames', !startupSettings.showFilenames);
    document.body.classList.toggle('hide-viewer-button-labels', !startupSettings.showButtonLabels);
}

async function loadConfiguration() {
    const warnings = [];
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
        const response = await fetch('./folderframe.config.json', { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        galleryConfig = settingsApi.normalizeConfig(await response.json(), location.href);
    } catch (error) {
        galleryConfig = settingsApi.normalizeConfig({}, location.href);
        warnings.push(`Could not use folderframe.config.json (${error.message}). Using built-in defaults.`);
    } finally {
        clearTimeout(timeout);
    }
    const resolved = settingsApi.resolveSettings(galleryConfig, location.search, key => localStorage.getItem(key));
    const startupSettings = resolved.settings;
    galleryProfile = resolved.profile;
    browserPreferences = resolved.preferences;
    activeSource = resolved.source;
    runtimeDiscoveryMode = usesPublishedManifest() ? 'pending' : 'directory';
    preferenceKey = resolved.preferenceKey;
    rememberPreferences = startupSettings.rememberPreferences;
    controlsEnabled = startupSettings.controls;
    applyDisplaySettings(startupSettings);
    document.body.classList.toggle('controls-free', !controlsEnabled);
    currentFolder = startupSettings.album;
    galleryViewMode = startupSettings.view;
    sortMode = startupSettings.sort;
    folderSortMode = startupSettings.folderSort;
    sortDateSource = startupSettings.sortDateSource;
    slideshowInterval = startupSettings.interval;
    imageMode = startupSettings.imageMode;
    blurredBackground = startupSettings.blurredBackground;
    shuffleEnabled = startupSettings.shuffle;
    autoRefreshEnabled = startupSettings.autoRefresh;
    refreshInterval = startupSettings.refreshInterval;
    tvModeEnabled = startupSettings.tvMode;
    slideshowPlaying = startupSettings.autoplay;
    applyGridDensity(startupSettings.gridDensity);

    const selector = $('select-source');
    selector.replaceChildren();
    galleryConfig.sources.forEach(source => {
        const option = document.createElement('option');
        option.value = source.id;
        option.textContent = source.label;
        selector.appendChild(option);
    });
    selector.value = activeSource.id;
    $('source-control').hidden = galleryConfig.sources.length < 2;
    document.querySelectorAll('.configured-source-path').forEach(element => { element.textContent = activeSource.path; });
    configurationWarnings = [...warnings, ...resolved.warnings];
    if (configurationWarnings.length) console.warn('FolderFrame settings:', configurationWarnings);
    reconcileDurationPreferences(resolved);
}

function updateSortButton(button, labelId, scope, mode, dateSource, missingCount = null) {
    $(labelId).textContent = SORT_LABELS[mode];
    const order = isDateSort(mode) ? `${mode} first by ${dateSource}`
        : mode === 'filename' ? 'name ascending' : 'name descending';
    const missing = missingCount === null || !isDateSort(mode) ? '' : missingCount === 1
        ? ' 1 file without a usable date sorts last.' : ` ${missingCount} files without usable dates sort last.`;
    button.title = `${scope} sort: ${order}.${missing} Activate to change order.`;
    button.setAttribute('aria-label', button.title);
}

function fileSortDateSource() {
    return sortDateSource === 'capture'
        ? 'image capture date with file modification date fallback' : 'file modification date';
}

function updateFileSortButton() {
    updateSortButton(btnFileSort, 'sort-label', 'File', sortMode, fileSortDateSource(), fileDateMissingCount);
}

function updateGallerySortButtons() {
    updateFileSortButton();
    updateSortButton(btnFolderSort, 'folder-sort-label', 'Folder', folderSortMode, 'folder modified date');
}

function updateFolderSortVisibility() {
    const hidden = galleryViewMode === 'all' || !thumbnailGrid.querySelector('.album-card:not([hidden])');
    if (btnFolderSort.hidden === hidden) return false;
    const focused = document.activeElement === btnFolderSort;
    btnFolderSort.hidden = gridFolderSortSlot.hidden = hidden;
    if (hidden && focused) btnGridOptions.focus({ preventScroll: true });
    return true;
}

function updateControlStates() {
    updateGallerySortButtons();
    updateFolderSortVisibility();
    const densityLabels = { compact: 'Compact', comfortable: 'Comfortable', spacious: 'Spacious' };
    const densityButton = $('btn-grid-density');
    if (densityButton) {
        $('grid-density-label').textContent = densityLabels[gridDensity];
        densityButton.title = `Thumbnail size: ${densityLabels[gridDensity]}. Click to cycle Compact, Comfortable, Spacious.`;
        densityButton.setAttribute('aria-label', `Thumbnail size: ${densityLabels[gridDensity]}. Change thumbnail size`);
    }
    selectInterval.value = String(slideshowInterval);
    imageModeText.textContent = imageMode === 'fit' ? 'Fit' : 'Original';
    btnImageMode.querySelector('.fit-mode-icon').hidden = imageMode !== 'fit';
    btnImageMode.querySelector('.original-mode-icon').hidden = imageMode === 'fit';
    btnImageMode.setAttribute('aria-pressed', String(imageMode === 'original'));
    btnImageMode.setAttribute('aria-label', `Image sizing: ${imageMode === 'fit' ? 'Fit' : 'Original'}`);
    btnImageMode.title = imageMode === 'fit' ? 'Fit image to screen. Click for original size.' : 'Show image at original size. Click to fit screen.';
    btnShuffle.classList.remove('is-active');
    btnShuffle.setAttribute('aria-pressed', String(shuffleEnabled));
    btnShuffle.querySelector('.shuffle-on-icon').hidden = !shuffleEnabled;
    btnShuffle.querySelector('.shuffle-off-icon').hidden = shuffleEnabled;
    btnShuffle.querySelector('.button-label').textContent = shuffleEnabled ? 'Shuffle' : 'Shuffle Off';
    btnAutoRefresh.title = `Automatically rescan every ${refreshInterval} seconds`;
    btnAutoRefresh.hidden = isPublishedManifestActive();
    btnAutoRefresh.classList.remove('is-active');
    btnAutoRefresh.setAttribute('aria-pressed', String(autoRefreshEnabled));
    btnAutoRefresh.querySelector('.button-label').textContent = autoRefreshEnabled ? 'Auto Refresh On' : 'Auto Refresh Off';
    const manualRefreshBusy = Boolean(manualRefreshRequest && !manualRefreshRequest.completed && !manualRefreshRequest.retryable);
    $('refresh-grid-label').textContent = manualRefreshBusy ? 'Refreshing…' : 'Refresh';
    btnRefreshGrid.title = activeSource?.refreshUrl && isPublishedManifestActive()
        ? 'Scan for media changes and load the updated library'
        : isPublishedManifestActive()
            ? 'Refresh the published media index. New files appear after it is regenerated.'
            : 'Refresh the current library';
    btnRefreshGrid.setAttribute('aria-label', manualRefreshBusy ? 'Refreshing library' : 'Refresh');
    btnRefreshGrid.disabled = isScanning || manualRefreshApplying || manualRefreshBusy;
    btnViewMode.classList.remove('is-active');
    btnViewMode.setAttribute('aria-pressed', String(galleryViewMode === 'all'));
    if (btnCopyFilename) btnCopyFilename.disabled = !mediaFiles.length || isGridViewActive;
    // Like the other toggle buttons, the label describes the CURRENT state.
    btnViewMode.querySelector('.button-label').textContent = galleryViewMode === 'all' ? 'All Pics' : 'By Folder';
    btnViewMode.title = galleryViewMode === 'all'
        ? 'Currently showing all media recursively — click to browse by folder'
        : 'Currently browsing by folder — click to show all media recursively';
    btnTvMode.classList.remove('is-active');
    btnTvMode.setAttribute('aria-pressed', String(tvModeEnabled));
    btnTvMode.querySelector('.button-label').textContent = tvModeEnabled ? 'TV Mode On' : 'TV Mode';
    updatePhotoInfoAvailability();
    syncPlayButton();
}

function imageClipboardAvailable() {
    return Boolean(window.isSecureContext && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined');
}

function updateMediaActions(filepath, filename, forceVideo = false) {
    btnDownload.href = filepath;
    btnDownload.download = filename;
    btnDownload.setAttribute('aria-label', `Download ${filename}`);
    const copyable = isImageFile(filepath) && !forceVideo;
    btnRotate.disabled = true;
    btnCopyLink.disabled = true;
    if (btnCopyFilename) btnCopyFilename.disabled = true;
    const clipboardAvailable = imageClipboardAvailable();
    btnCopyLink.hidden = !showCopyButton || !clipboardAvailable;
    if (btnCopyFilename) btnCopyFilename.hidden = btnCopyLink.hidden;
    btnCopyLink.setAttribute('aria-label', copyable ? `Copy image ${filename}` : 'Copy Image is unavailable for video');
    btnCopyLink.title = !copyable ? 'Copy Image is unavailable for video'
        : !clipboardAvailable ? 'Copy Image requires HTTPS or a trusted local context'
        : 'Copy displayed image after it loads';
    updatePhotoInfoAvailability(forceVideo);
}

function updateGalleryHeaderLayout() {
    if (!gridHeader || !gridHeaderMain || !gridActions) return;
    updateFolderSortVisibility();
    const available = gridHeader.clientWidth;
    if (!available) return; // The viewer hides the gallery, so there is nothing to measure yet.
    // Refresh stays in the options menu with a text label.
    const controls = [
        { button: btnFolderSort, home: gridFolderSortSlot, menu: gridFolderSortMenuSlot },
        { button: $('btn-grid-density'), home: gridDensitySlot, menu: gridDensityMenuSlot },
        { button: btnFileSort, home: gridSortSlot, menu: gridSortMenuSlot },
        { button: $('btn-view-mode'), home: gridViewModeSlot, menu: gridViewModeMenuSlot }
    ].filter(control => control.button && control.home && control.menu);

    // Start with the full desktop toolbar. If the navigation and actions cannot
    // share one line, move controls into Options one at a time, least essential first.
    const focused = document.activeElement;
    controls.forEach(({ button, home }) => {
        if (button.parentElement !== home) home.appendChild(button);
        button.setAttribute('role', 'button');
    });
    const doesNotFit = () => (gridHeaderMain.scrollWidth || 0) + (gridActions.scrollWidth || 0) + 18 > available;
    controls.forEach(({ button, menu }) => {
        if (button.hidden || !doesNotFit()) return;
        menu.appendChild(button);
        button.setAttribute('role', 'menuitem');
    });
    gridHeader.classList.toggle('actions-collapsed', controls.some(({ button, menu }) => button.parentElement === menu));
    const moved = controls.find(({ button }) => button === focused && !button.hidden);
    if (moved && document.activeElement !== focused) {
        const target = gridOptionsMenu.hidden && focused.parentElement === moved.menu ? btnGridOptions : focused;
        target.focus({ preventScroll: true });
    }
}

function sizeOptionsMenu(menu) {
    if (menu.hidden) return;
    const top = menu.getBoundingClientRect?.().top;
    if (Number.isFinite(top)) {
        menu.style.setProperty('--options-menu-top', `${Math.ceil(top)}px`);
    }
}

function setViewerOptionsOpen(open) {
    const expanded = Boolean(open);
    const wasOpen = !viewerOptionsMenu.hidden;
    viewerOptionsMenu.hidden = !expanded;
    btnViewerOptions.setAttribute('aria-expanded', String(expanded));
    if (expanded) {
        $('btn-hide-media').hidden = !activeSource?.allowHide || !controlsEnabled || tvModeEnabled || !mediaFiles[currentIndex];
        sizeOptionsMenu(viewerOptionsMenu);
        void viewerSession?.offerCompatiblePlayback?.();
    }
    if (expanded !== wasOpen) resetIdleTimer();
}

function mobileViewerControls() {
    return window.matchMedia?.('(max-width: 900px)').matches ?? (window.innerWidth || 1024) <= 900;
}

function positionPhotoInfoPanel() {
    if (!photoInfoPanel || photoInfoPanel.hidden) return;
    const header = $('overlay-header');
    const bottom = header?.getBoundingClientRect?.().bottom;
    if (Number.isFinite(bottom)) {
        const top = Math.max(8, Math.ceil(bottom + 7));
        photoInfoPanel.style.top = `${top}px`;
        photoInfoPanel.style.maxHeight = `calc(100dvh - ${top + 12}px - env(safe-area-inset-bottom))`;
    }
}

function updatePhotoInfoPlacement() {
    if (!btnPhotoInfo || !photoInfoDesktopSlot || !photoInfoMenuSlot) return;
    const mobile = mobileViewerControls();
    const slot = mobile ? photoInfoMenuSlot : photoInfoDesktopSlot;
    if (btnPhotoInfo.parentElement !== slot) slot.appendChild(btnPhotoInfo);
    if (mobile) btnPhotoInfo.setAttribute('role', 'menuitem');
    else btnPhotoInfo.removeAttribute('role');
    positionPhotoInfoPanel();
}

function currentExifSidecar() {
    const file = mediaFiles[currentIndex];
    return file ? persistentExifUrls.get(file) || null : null;
}

function photoInfoEligible(forceVideo = reclassifiedVideoActive) {
    const file = mediaFiles[currentIndex];
    return Boolean(showExifPanel && controlsEnabled && !tvModeEnabled && !isGridViewActive && file &&
        isImageFile(file) && !forceVideo && currentExifSidecar());
}

function updatePhotoInfoAvailability(forceVideo = reclassifiedVideoActive) {
    if (!btnPhotoInfo) return;
    updatePhotoInfoPlacement();
    const eligible = photoInfoEligible(forceVideo);
    btnPhotoInfo.hidden = !eligible;
    if (!eligible && !photoInfoPanel.hidden) closePhotoInfo({ resume: false });
}

function clearExifSummaryCache() {
    exifRequest?.controller.abort();
    exifRequest = null;
    exifSummaryCache.clear();
}

function cacheExifSummary(url, summary) {
    exifSummaryCache.delete(url);
    exifSummaryCache.set(url, summary);
    while (exifSummaryCache.size > EXIF_CACHE_LIMIT) exifSummaryCache.delete(exifSummaryCache.keys().next().value);
}

function exifString(value, limit = 200) {
    if (typeof value !== 'string') return null;
    const cleaned = value.replace(/\0/g, '').trim();
    return cleaned ? cleaned.slice(0, limit) : null;
}

function exifNumber(value, min, max, { integer = false, includeMin = false } = {}) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value > max || (includeMin ? value < min : value <= min)) return null;
    if (integer && !Number.isInteger(value)) return null;
    return value;
}

function tidyNumber(value, digits = 2) {
    return Number(value.toFixed(digits)).toString();
}

function formatExposure(value) {
    const seconds = exifNumber(value, 0, 86400);
    if (seconds === null) return null;
    if (seconds < 1) {
        const reciprocal = 1 / seconds;
        if (reciprocal >= 2) {
            const rounded = reciprocal >= 10 ? Math.round(reciprocal) : Math.round(reciprocal * 10) / 10;
            if (Math.abs(rounded - reciprocal) / reciprocal <= .025) return `1/${tidyNumber(rounded, 1)} s`;
        }
    }
    return `${tidyNumber(seconds, seconds < .01 ? 4 : seconds < 1 ? 3 : 2)} s`;
}

function validOffset(value) {
    const offset = exifString(value, 6);
    const match = offset?.match(/^([+-])(\d{2}):(\d{2})$/);
    if (!match || Number(match[2]) > 23 || Number(match[3]) > 59) return null;
    return offset;
}

function recordedCaptureTime(summary) {
    const details = summary.captureDateDetails && typeof summary.captureDateDetails === 'object' && !Array.isArray(summary.captureDateDetails)
        ? summary.captureDateDetails : {};
    const raw = exifString(details.raw, 64);
    const match = raw?.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
    let value = null;
    if (match) {
        const numbers = match.slice(1).map(Number);
        const probe = new Date(Date.UTC(numbers[0], numbers[1] - 1, numbers[2], numbers[3], numbers[4], numbers[5]));
        const valid = probe.getUTCFullYear() === numbers[0] && probe.getUTCMonth() === numbers[1] - 1 &&
            probe.getUTCDate() === numbers[2] && probe.getUTCHours() === numbers[3] &&
            probe.getUTCMinutes() === numbers[4] && probe.getUTCSeconds() === numbers[5];
        if (valid) value = `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}:${match[6]}`;
    }
    const subsecond = exifString(details.subsecond, 12);
    if (value && subsecond && /^\d+$/.test(subsecond)) value += `.${subsecond}`;
    const offset = validOffset(details.timezoneOffset) || validOffset(details.timezoneOffsetRaw);
    if (value) {
        if (details.utcAssumed === true) return { value, secondary: 'Timezone unknown' };
        return { value: offset ? `${value} ${offset}` : value };
    }
    const captureDate = exifNumber(summary.captureDate, -8640000000000000, 8640000000000000, { includeMin: true });
    if (captureDate === null) return null;
    const date = new Date(captureDate);
    if (!Number.isFinite(date.getTime())) return null;
    return { value: date.toISOString().replace('T', ' ').replace(/\.000Z$/, ' UTC'), secondary: 'Recorded timezone unavailable' };
}

function normalizeExifSummary(payload, includeGps = showGps) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid photo information');
    const rows = [];
    const add = (label, value, secondary = null) => { if (value) rows.push({ label, value, secondary }); };
    const captured = recordedCaptureTime(payload);
    if (captured) add('Captured', captured.value, captured.secondary);
    const make = exifString(payload.cameraMake);
    const model = exifString(payload.cameraModel);
    let camera = model || make;
    if (make && model && !model.toLocaleLowerCase().startsWith(make.toLocaleLowerCase())) camera = `${make} ${model}`;
    add('Camera', camera);
    add('Lens', exifString(payload.lensModel));
    add('Exposure', formatExposure(payload.exposureTime));
    const aperture = exifNumber(payload.fNumber, 0, 128);
    add('Aperture', aperture === null ? null : `ƒ/${tidyNumber(aperture, 2)}`);
    const iso = exifNumber(payload.iso, 0, 10000000, { integer: true });
    add('ISO', iso === null ? null : String(iso));
    const focal = exifNumber(payload.focalLength, 0, 100000);
    add('Focal length', focal === null ? null : `${tidyNumber(focal, 2)} mm`);
    const width = exifNumber(payload.imageWidth, 0, 1000000, { integer: true });
    const height = exifNumber(payload.imageHeight, 0, 1000000, { integer: true });
    add('Dimensions', width !== null && height !== null ? `${width} × ${height}` : null);
    const orientations = { 2:'Mirrored horizontally', 3:'Rotated 180°', 4:'Mirrored vertically',
        5:'Mirrored horizontally and rotated 270°', 6:'Rotated 90°',
        7:'Mirrored horizontally and rotated 90°', 8:'Rotated 270°' };
    const orientation = exifNumber(payload.orientation, 1, 8, { integer: true, includeMin: true });
    add('Orientation', orientation === null || orientation === 1 ? null : orientations[orientation]);
    if (includeGps && payload.gps && typeof payload.gps === 'object' && !Array.isArray(payload.gps)) {
        const latitude = exifNumber(payload.gps.latitude, -90, 90, { includeMin: true });
        const longitude = exifNumber(payload.gps.longitude, -180, 180, { includeMin: true });
        if (latitude !== null && longitude !== null) {
            const coordinate = (value, positive, negative) => `${Math.abs(value).toFixed(6)}° ${value < 0 ? negative : positive}`;
            const params = new URLSearchParams({ api: '1', query: `${latitude},${longitude}` });
            rows.push({
                label: 'Location',
                value: `${coordinate(latitude, 'N', 'S')}, ${coordinate(longitude, 'E', 'W')}`,
                href: `https://www.google.com/maps/search/?${params.toString()}`
            });
        }
    }
    return rows;
}

function renderPhotoInfoRows(rows) {
    photoInfoContent.replaceChildren();
    if (!rows.length) {
        const empty = document.createElement('p');
        empty.className = 'photo-info-state';
        empty.textContent = 'No photo information available';
        photoInfoContent.appendChild(empty);
        return;
    }
    const list = document.createElement('dl');
    list.className = 'photo-info-list';
    rows.forEach(row => {
        const term = document.createElement('dt'); term.textContent = row.label;
        const value = document.createElement('dd');
        if (row.href) {
            const link = document.createElement('a');
            link.className = 'photo-info-link';
            link.href = row.href;
            link.textContent = row.value;
            link.setAttribute('title', 'Open location on Google Maps');
            link.setAttribute('aria-label', 'Open location on Google Maps');
            link.setAttribute('target', '_blank');
            link.setAttribute('rel', 'noopener noreferrer');
            link.addEventListener('click', event => event.stopPropagation());
            value.appendChild(link);
        } else value.textContent = row.value;
        if (row.secondary) {
            const detail = document.createElement('span'); detail.className = 'photo-info-secondary';
            detail.textContent = row.secondary; value.appendChild(detail);
        }
        list.appendChild(term); list.appendChild(value);
    });
    photoInfoContent.appendChild(list);
}

function renderPhotoInfoState(message, retry = false) {
    photoInfoContent.replaceChildren();
    const status = document.createElement('p'); status.className = 'photo-info-state'; status.textContent = message;
    photoInfoContent.appendChild(status);
    if (retry) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'btn btn-secondary photo-info-retry'; button.textContent = 'Retry';
        button.addEventListener('click', () => loadPhotoInfo(true));
        photoInfoContent.appendChild(button);
    }
}

async function loadPhotoInfo(force = false) {
    const file = mediaFiles[currentIndex];
    const url = currentExifSidecar();
    if (!file || !url || photoInfoPanel.hidden || exifPanelFile !== file) return;
    if (!force && exifSummaryCache.has(url)) {
        const cached = exifSummaryCache.get(url);
        cacheExifSummary(url, cached);
        renderPhotoInfoRows(normalizeExifSummary(cached));
        return;
    }
    exifRequest?.controller.abort();
    const controller = new AbortController();
    const request = { controller, file, url, loadId: mediaLoadId };
    exifRequest = request;
    renderPhotoInfoState('Loading photo information…');
    try {
        const payload = await resilience.request(url, { signal: controller.signal, timeout: EXIF_REQUEST_TIMEOUT, body: 'json' });
        if (exifRequest !== request || controller.signal.aborted || photoInfoPanel.hidden ||
            exifPanelFile !== file || mediaFiles[currentIndex] !== file || mediaLoadId !== request.loadId) return;
        const rows = normalizeExifSummary(payload);
        cacheExifSummary(url, payload);
        renderPhotoInfoRows(rows);
    } catch (error) {
        if (controller.signal.aborted || exifRequest !== request) return;
        renderPhotoInfoState('Could not load photo information', true);
    } finally {
        if (exifRequest === request) exifRequest = null;
    }
}

function openPhotoInfo() {
    if (!photoInfoEligible()) return;
    setViewerOptionsOpen(false);
    exifPanelFile = mediaFiles[currentIndex];
    cancelSlideshowTimer();
    photoInfoPanel.hidden = false;
    btnPhotoInfo.setAttribute('aria-expanded', 'true');
    showUI();
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    positionPhotoInfoPanel();
    loadPhotoInfo();
}

function closePhotoInfo({ restoreFocus = false, resume = true } = {}) {
    if (!photoInfoPanel || photoInfoPanel.hidden) return;
    exifRequest?.controller.abort();
    exifRequest = null;
    photoInfoPanel.hidden = true;
    btnPhotoInfo.setAttribute('aria-expanded', 'false');
    exifPanelFile = null;
    if (resume && slideshowPlaying &&
        !isGridViewActive && isPhotoActive() && imageReady) startSlideshowTimer();
    if (restoreFocus) (mobileViewerControls() ? btnViewerOptions : btnPhotoInfo).focus?.();
    if (!isGridViewActive) resetIdleTimer();
}

function setGridOptionsOpen(open) {
    const expanded = Boolean(open);
    gridOptionsMenu.hidden = !expanded;
    btnGridOptions.setAttribute('aria-expanded', String(expanded));
    if (expanded) sizeOptionsMenu(gridOptionsMenu);
}

function imageClipboardBlob() {
    return new Promise((resolve, reject) => {
        if (!imageReady || !img.naturalWidth || !img.naturalHeight) return reject(new Error('Image is not ready'));
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
        const context = canvas.getContext?.('2d');
        if (!context) return reject(new Error('Canvas is unavailable'));
        try { context.drawImage(img, 0, 0); }
        catch (error) { return reject(error); }
        canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Could not create clipboard image')), 'image/png');
    });
}


async function copyCurrentFilename() {
    const name = mediaFiles[currentIndex] ? mediaFiles[currentIndex].split('/').pop() : (mediaTitle?.textContent || '').trim();
    if (!name || name === 'Loading…') return;
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(name);
        } else {
            const ta = document.createElement('textarea');
            ta.value = name;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
        }
        if (btnCopyFilename) {
            const label = btnCopyFilename.querySelector('.button-label');
            const prev = label?.textContent;
            if (label) label.textContent = 'Copied';
            setTimeout(() => { if (label && prev) label.textContent = prev; }, 1200);
        }
    } catch (error) {
        console.warn('FolderFrame: could not copy filename.', error);
    }
}

async function copyCurrentImage() {
    if (!isPhotoActive() || btnCopyLink.disabled) return;
    const label = btnCopyLink.querySelector('.button-label');
    try {
        if (!window.isSecureContext || !navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
            throw new Error('Image clipboard requires a secure context');
        }
        // Start the clipboard write during the click's transient user activation.
        // Supplying the PNG as a promise prevents Firefox/Safari from losing that
        // activation while the canvas finishes encoding.
        const png = imageClipboardBlob();
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
        label.textContent = 'Copied';
        btnCopyLink.title = 'Image copied';
    } catch (error) {
        label.textContent = 'Copy Failed';
        btnCopyLink.title = 'Could not copy image; clipboard access may require HTTPS or permission';
    }
    setTimeout(() => { label.textContent = 'Copy Image'; btnCopyLink.title = 'Copy displayed image'; }, 1800);
}

function syncPlayButton() {
    playIcon.style.display = slideshowPlaying ? 'none' : 'inline';
    pauseIcon.style.display = slideshowPlaying ? 'inline' : 'none';
    slideshowText.textContent = slideshowPlaying ? 'Pause' : 'Play';
}

function clearImageBlobCache() { specialImagePool?.invalidate(); }
function removeCacheEntry(filepath) { specialImagePool?.invalidate(filepath); }
function detectContainer(arrayBuffer) {
    const b = new Uint8Array(arrayBuffer);
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'png';
    if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'webp';
    if (b.length >= 6) {
        const gifSignature = ascii(b, 0, 6);
        if (gifSignature === 'GIF87a' || gifSignature === 'GIF89a') return 'gif';
    }

    // ISO Base Media File Format: size(4) + "ftyp" + major brand(4) + compatible brands.
    if (b.length >= 16 && ascii(b, 4, 8) === 'ftyp') {
        const brands = [];
        brands.push(ascii(b, 8, 12));
        for (let offset = 16; offset + 4 <= Math.min(b.length, 64); offset += 4) {
            brands.push(ascii(b, offset, offset + 4));
        }
        const avifBrands = new Set(['avif','avis']);
        if (brands.some(brand => avifBrands.has(brand))) return 'avif';
        const heifBrands = new Set(['heic','heix','hevc','hevx','heim','heis','mif1','msf1','avic']);
        if (brands.some(brand => heifBrands.has(brand))) return 'heic';
        const quickTimeBrands = new Set(['qt  ','isom','iso2','mp41','mp42','m4v ','M4V ','avc1','hvc1','hev1','dash','msdh','M4A ','3gp4','3g2a']);
        if (brands.some(brand => quickTimeBrands.has(brand))) return 'quicktime';
    }
    return 'unknown';
}

function reclassifiedContainerError(container, data) {
    return Object.assign(new Error(`Media container is ${container}, not an image`), {
        name: 'MediaReclassificationError', container, data
    });
}

function isQuickTimeReclassification(error) {
    return error?.name === 'MediaReclassificationError' && error.container === 'quicktime';
}

async function sniffContainer(filepath, signal) {
    try {
        const data = await resilience.request(filepath, {
            signal, timeout: MEDIA_TIMEOUT, body: 'arrayBuffer', cache: 'no-store',
            headers: { Range: 'bytes=0-63' }
        });
        return { container: detectContainer(data), data };
    } catch (error) {
        if (signal?.aborted || error.name === 'AbortError') throw error;
        return { container: 'unknown', data: null, error };
    }
}

function ascii(bytes, start, end) {
    return String.fromCharCode(...bytes.slice(start, end));
}

function mimeForFormat(format) {
    return ({ jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' })[format] || '';
}

async function makeThumbnail(blob) {
    const temporary = URL.createObjectURL(blob);
    try {
        const image = new Image();
        await new Promise((resolve, reject) => {
            image.onload = resolve; image.onerror = () => reject(new Error('Thumbnail decode failed'));
            image.src = temporary;
        });
        const scale = Math.min(1, 480 / Math.max(image.naturalWidth, image.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        return await new Promise((resolve, reject) => canvas.toBlob(
            result => result ? resolve(result) : reject(new Error('Thumbnail resize failed')), 'image/jpeg', 0.8));
    } finally { URL.revokeObjectURL(temporary); }
}
let heicDecoderPromise = null;
function loadHeicDecoder() {
    if (typeof globalThis.HeicTo === 'function') return Promise.resolve(globalThis.HeicTo);
    if (heicDecoderPromise) return heicDecoderPromise;

    heicDecoderPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'vendor/heic-to-1.5.2/heic-to.js';
        script.async = true;
        script.onload = () => typeof globalThis.HeicTo === 'function'
            ? resolve(globalThis.HeicTo)
            : reject(new Error('HEIC decoder library did not initialize'));
        script.onerror = () => reject(new Error('HEIC decoder library did not load'));
        document.head.appendChild(script);
    }).catch(error => {
        // A transient load failure may be retried by the next HEIC request.
        heicDecoderPromise = null;
        throw error;
    });
    return heicDecoderPromise;
}
async function decodeHeic(blob) {
    const decoder = await loadHeicDecoder();
    return decoder({ blob, type: 'image/jpeg', quality: 0.92 });
}
function getImagePool() {
    if (!specialImagePool) specialImagePool = resilience.createImagePool({
        // Permit HTTP-cache reuse of bytes requested by the native image attempt.
        download: (file, signal) => resilience.request(file, { signal, timeout: MEDIA_TIMEOUT, body: 'arrayBuffer' }),
        decode: async data => {
            const format = detectContainer(data);
            if (['jpeg', 'png', 'webp', 'gif', 'avif'].includes(format)) return new Blob([data], { type: mimeForFormat(format) });
            if (format === 'quicktime') throw reclassifiedContainerError('quicktime', data);
            if (format !== 'heic') throw new Error('Unknown or corrupt image format');
            return decodeHeic(new Blob([data], { type: 'image/heic' }));
        },
        thumbnail: makeThumbnail,
        createURL: blob => URL.createObjectURL(blob), revokeURL: url => URL.revokeObjectURL(url)
    });
    return specialImagePool;
}
async function getSpecialImageURL(filepath, signal, kind = 'viewer') {
    const lease = await getImagePool().acquire(filepath, kind, signal);
    if (signal?.aborted) { lease.release(); throw resilience.abortError(); }
    if (signal) signal.addEventListener('abort', lease.release, { once: true });
    else lease.release();
    return lease.url;
}

async function scanDirectory(folder = currentFolder, options = {}) {
    const source = activeSource;
    const url = currentDirectoryUrl(folder);
    const normalized = folder.split('/').filter(Boolean).join('/');
    if (normalized && underHiddenFolder(url)) {
        const listing = filterFolderListing([], []);
        listing.filters = { durationFilteredVideos: [], companionCandidates: [], manuallyHiddenFolders: [normalized] };
        return listing;
    }
    if (usesPublishedManifest()) {
        const indexed = await persistentDirectoryListing(normalized, options);
        if (indexed) {
            options.onDiscovery?.('manifest');
            return indexed;
        }
    }
    if (isManifestOnlySource()) {
        throw persistentManifestError('The published media index does not contain this folder.');
    }
    options.onDiscovery?.('directory');
    const directoryListing = (filePaths, folderNames, ignored) => {
        if (options.signal?.aborted || activeSource !== source) throw resilience.abortError();
        options.listingCache?.directories.set(normalized, { filePaths, folderNames, ignored });
        options.listingCache?.directoryFolders?.add(normalized);
        // Directory listings have no durations, even after a manifest-backed scan.
        if (persistentVideoDurations.size) {
            for (const file of filePaths) persistentVideoDurations.delete(file);
        }
        return filterFolderListing(excludeConfirmedDeletions(filePaths), folderNames, { folder: normalized, ignored });
    };
    const prior = options.listingCache?.reuse?.get(normalized);
    if (prior) return directoryListing(prior.filePaths, prior.folderNames, prior.ignored);
    const manifest = source.scanCache ? getScanManifest() : null;
    // A forced scan fetches the listing again and needs a timestamp to cache it.
    const directoryMtime = manifest ? await directoryModifiedTime(url, options.signal) : null;
    if (manifest && !options.bypassCache) {
        const cached = manifest.directories[normalized];
        if (directoryMtime != null && cached?.mtime === directoryMtime &&
            Array.isArray(cached.files) && Array.isArray(cached.folders)) {
            const filePaths = cached.files.map(file => file?.path);
            const validFiles = filePaths.every(path => {
                if (typeof path !== 'string') return false;
                const entry = settingsApi.listingEntry(path, url);
                // Fresh listings store canonical URLs for direct media children.
                return entry && !entry.directory && isMediaFile(entry.name) && path === url + encodeURIComponent(entry.name);
            });
            if (validFiles) {
                cached.checked = Date.now();
                return directoryListing(filePaths, [...cached.folders], Boolean(cached.ignored));
            }
            delete manifest.directories[normalized];
        }
    }
    const html = await resilience.request(url, { cache: 'no-store', timeout: DIRECTORY_TIMEOUT, ...options });
    if (options.signal?.aborted || source !== activeSource) throw resilience.abortError();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const files = new Set();
    const folders = new Set();
    let ignored = false;

    for (const link of doc.querySelectorAll('a')) {
        const entry = settingsApi.listingEntry(link.getAttribute('href'), url);
        if (!entry) continue;
        if (entry.directory) {
            if (!isIgnoredDirectoryName(entry.name)) folders.add(entry.name);
        } else if (IGNORE_SENTINELS.has(entry.name.toLowerCase())) {
            ignored = true;
        } else if (!isIgnoredFileName(entry.name) && isMediaFile(entry.name)) {
            files.add(entry.name);
        }
    }

    if (ignored) { files.clear(); folders.clear(); }

    const filePaths = Array.from(files)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
        .map(filename => mediaUrlFor(filename, folder));
    const folderNames = Array.from(folders)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

    if (manifest) {
        manifest.directories[normalized] = {
            path: normalized, mtime: directoryMtime, checked: Date.now(),
            files: filePaths.map(path => {
                const metadata = modifiedDateCache.get(path);
                return { path, mtime: metadata?.date ?? null, size: metadata?.size ?? null,
                    captureDate: metadata?.captureDate ?? null,
                    thumbnailPath: persistentThumbnailUrl(path) };
            }),
            folders: folderNames, ignored
        };
        saveScanManifest();
    }

    if (options.recheckDeleted) await recheckListedDeletions(filePaths, source, options.signal);
    return directoryListing(filePaths, folderNames, ignored);
}

async function scanDirectoryRecursive(folder = currentFolder, visited = new Set(), listing = null, signal, onBatch = null, options = {}) {
    // Bounded breadth-first worker pool over a shared frontier list. A worker
    // handles exactly one directory's listing, pushes any discovered
    // subfolders back onto the shared frontier, then returns and frees its
    // slot — it never blocks waiting on its own children. That matters:
    // recursively scheduling a task that itself awaits Promise.all(children)
    // onto the same bounded queue can deadlock — once SCAN_SIBLING_CONCURRENCY
    // parent tasks all occupy a slot while waiting on children, no child can
    // ever be dequeued to unblock them. This flat design has no such wait
    // chain, so it can't deadlock regardless of tree width or depth.
    const files = [];
    const failedFolders = [];
    const frontier = [];
    const pendingByTop = new Map();
    let inFlight = 0, settled = false;
    let resolveDone, rejectDone;
    const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });

    const push = (path, depth, top) => {
        frontier.push({ path, depth, top });
        if (top != null) pendingByTop.set(top, (pendingByTop.get(top) || 0) + 1);
    };
    // A top-level (depth-1) subtree's onTopComplete fires once every item
    // pushed under it — itself plus every descendant — has finished, whether
    // that item succeeded, failed, or was skipped as already-visited.
    const settleTop = top => {
        if (top == null) return;
        const remaining = (pendingByTop.get(top) || 1) - 1;
        if (remaining <= 0) {
            pendingByTop.delete(top);
            try { options.onTopComplete?.(top); }
            catch (error) { fail(error); }
        }
        else pendingByTop.set(top, remaining);
    };
    const fail = error => { if (!settled) { settled = true; rejectDone(error); } };
    const finish = () => { if (!settled && !frontier.length && !inFlight) { settled = true; resolveDone(); } };

    frontier.push({ path: folder.split('/').filter(Boolean).join('/'), depth: 0, top: null, listing });

    async function run(item) {
        inFlight++;
        try {
            const normalized = item.path;
            if (signal?.aborted) throw resilience.abortError();
            if (visited.has(normalized)) return;
            visited.add(normalized);
            let dir;
            try {
                dir = item.listing || await scanDirectory(normalized, {
                    signal, bypassCache: options.bypassCache, onDiscovery: options.onDiscovery, listingCache: options.listingCache,
                    manifestMetadata: options.manifestMetadata, recheckDeleted: options.recheckDeleted
                });
            } catch (error) {
                if (signal?.aborted || error?.name === 'AbortError') throw error;
                failedFolders.push(normalized);
                return;
            }
            // Another worker may have failed while this request was settling.
            // Do not publish late results after the overall scan has rejected.
            if (settled) return;
            const { filePaths, folderNames } = dir;
            if (dir.ignored) return;
            if (dir.filters) options.filterFolders?.set(normalized, dir.filters);
            files.push(...filePaths);
            scannedFolders++; scannedFiles += filePaths.length;
            setScanProgress(`Scanning… ${scannedFolders} folders checked · ${scannedFiles} files found`);
            // onBatch can fire concurrently across workers (previously always
            // serial). Safe only because publishDiscovered (loadGallery) does
            // no `await` inside its own body — adding one there later would
            // introduce a race condition on the discovered/unpublished state.
            if (onBatch && filePaths.length) await onBatch(filePaths, normalized);
            for (const child of folderNames) {
                const childPath = normalized ? normalized + '/' + child : child;
                push(childPath, item.depth + 1, item.depth === 0 ? childPath : item.top);
            }
        } catch (error) {
            fail(error);
        } finally {
            settleTop(item.top);
            inFlight--;
            pump();
        }
    }

    function pump() {
        if (settled) return;
        while (inFlight < SCAN_SIBLING_CONCURRENCY && frontier.length) run(frontier.shift());
        finish();
    }

    pump();
    await done;
    return { files, failedFolders };
}

const naturalFilenameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function compareFilenames(a, b) {
    const name = url => decodeURIComponent(url.split('/').pop());
    return naturalFilenameCollator.compare(name(a), name(b)) || a.localeCompare(b);
}

function compareFolderNames(a, b) {
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }) || a.localeCompare(b);
}

function isDateSort(mode) {
    return mode === 'oldest' || mode === 'newest';
}

function nameSortComparator(mode, compare) {
    const direction = mode === 'filename-desc' ? -1 : 1;
    return (a, b) => direction * compare(a, b);
}

function firstFilesByName(files, mode) {
    const compare = nameSortComparator(mode, compareFilenames);
    const descending = mode === 'filename-desc';
    const batch = descending ? files.slice(-GRID_BATCH_SIZE) : files.slice(0, GRID_BATCH_SIZE);
    if (batch.length === files.length) return batch.sort(compare);

    // Keep only the best batch in a heap, with the worst candidate at the root.
    const siftDown = start => {
        const candidate = batch[start];
        let parent = start;
        while (parent * 2 + 1 < batch.length) {
            let child = parent * 2 + 1;
            if (child + 1 < batch.length && compare(batch[child], batch[child + 1]) < 0) child++;
            if (compare(candidate, batch[child]) >= 0) break;
            batch[parent] = batch[child];
            parent = child;
        }
        batch[parent] = candidate;
    };
    for (let i = Math.floor(batch.length / 2) - 1; i >= 0; i--) siftDown(i);
    for (let i = batch.length; i < files.length; i++) {
        const file = files[descending ? files.length - 1 - i : i];
        if (compare(file, batch[0]) >= 0) continue;
        batch[0] = file;
        siftDown(0);
    }
    return batch.sort(compare);
}

function compareSortDates(left, right, mode) {
    if (!Number.isFinite(left)) return Number.isFinite(right) ? 1 : 0;
    if (!Number.isFinite(right)) return -1;
    return mode === 'newest' ? right - left : left - right;
}

async function readFolderDates(folder, names, signal) {
    if (signal.aborted) throw resilience.abortError();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, 8000);
    const dates = new Map();
    let cursor = 0;
    const worker = async () => {
        while (cursor < names.length && !controller.signal.aborted) {
            const name = names[cursor++];
            const path = folder ? `${folder}/${name}` : name;
            try {
                dates.set(name, await directoryModifiedTime(currentDirectoryUrl(path), controller.signal));
            } catch (error) {
                if (!controller.signal.aborted) throw error;
            }
        }
    };
    try {
        await Promise.all(Array.from({ length: Math.min(4, names.length) }, worker));
    } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
    }
    if (signal.aborted) throw resilience.abortError();
    return dates;
}

async function sortFolderNames(listing, folder, mode, signal) {
    const names = listing.folderNames;
    if (!isDateSort(mode) || names.length < 2) return [...names].sort(nameSortComparator(mode, compareFolderNames));
    const dates = listing.folderDates ?? await readFolderDates(folder, names, signal);
    return [...names].sort((a, b) => compareSortDates(dates.get(a), dates.get(b), mode) || compareFolderNames(a, b));
}

function effectiveMediaDate(file, metadata) {
    return sortDateSource === 'capture' && !isVideoFile(file) && Number.isFinite(metadata?.captureDate)
        ? metadata.captureDate : metadata?.date;
}

function countMissingMediaDates(files, dates) {
    return files.reduce((count, file) => count + Number(!Number.isFinite(dates.get(file))), 0);
}

function mediaDateComparator(mode, dates) {
    return (a, b) => compareSortDates(dates.get(a), dates.get(b), mode) || compareFilenames(a, b);
}

function insertRevealedMedia(files, additions, mode, dates, manifestMetadata, previousDates) {
    // A progressive date-sort preview has no established date order yet.
    if (isDateSort(mode) && !dates) return [...files, ...additions];
    const compare = dates ? mediaDateComparator(mode, dates) : nameSortComparator(mode, compareFilenames);
    const ordered = [...files];
    for (const file of additions) {
        if (dates) {
            const knownDate = effectiveMediaDate(file, manifestMetadata?.get(file)) ?? previousDates?.get(file) ??
                effectiveMediaDate(file, modifiedDateCache.get(file));
            dates.set(file, knownDate ?? null);
        }
        let start = 0, end = ordered.length;
        while (start < end) {
            const middle = Math.floor((start + end) / 2);
            if (compare(file, ordered[middle]) < 0) end = middle;
            else start = middle + 1;
        }
        ordered.splice(start, 0, file);
    }
    return ordered;
}

async function sortMediaFiles(files, mode, refreshDates = false, signal, manifestMetadata = loadedGallery?.metadata) {
    if (signal?.aborted) throw resilience.abortError();
    if (!isDateSort(mode)) return { files: [...files].sort(nameSortComparator(mode, compareFilenames)), missingCount: null };
    loadDateCache();
    trimDateCache();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    // Bound the entire metadata pass, rather than waiting per file indefinitely.
    const timeout = setTimeout(() => controller.abort(), 8000);
    let cursor = 0;
    const now = Date.now();
    const dates = new Map();
    try {
        const worker = async () => {
            while (cursor < files.length) {
                const file = files[cursor++];
                if (confirmedDeletions.get(activeSource)?.has(file)) continue;
                const indexed = manifestMetadata?.get(file);
                const indexedDate = effectiveMediaDate(file, indexed);
                if (Number.isFinite(indexedDate)) {
                    dates.set(file, indexedDate);
                    continue;
                }
                const cached = modifiedDateCache.get(file);
                if (!refreshDates && cached && now - cached.checked < DATE_CACHE_TTL) {
                    dates.set(file, indexed ? cached.date : effectiveMediaDate(file, cached));
                    continue;
                }
                if (controller.signal.aborted) { dates.set(file, null); continue; }
                let date = null;
                try {
                    const response = await fetch(file, { method: 'HEAD', cache: 'no-store', signal: controller.signal });
                    const header = response.ok ? response.headers?.get('Last-Modified') : null;
                    const parsed = header ? Date.parse(header) : NaN;
                    if (Number.isFinite(parsed)) date = parsed;
                } catch (error) {
                    // No metadata (including unsupported HEAD/CORS): keep the file, sorted last.
                }
                const metadata = indexed ?? cached;
                const updated = {
                    date,
                    captureDate: Number.isFinite(metadata?.captureDate) ? metadata.captureDate : null,
                    size: metadata?.size ?? null,
                    checked: now,
                    fromManifest: false
                };
                dates.set(file, effectiveMediaDate(file, updated));
                if (!controller.signal.aborted && !confirmedDeletions.get(activeSource)?.has(file)) modifiedDateCache.set(file, updated);
            }
        };
        await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker));
    } finally { clearTimeout(timeout); signal?.removeEventListener('abort', cancel); saveDateCache(); }
    if (signal?.aborted) throw resilience.abortError();
    return { files: [...files].sort(mediaDateComparator(mode, dates)), missingCount: countMissingMediaDates(files, dates), dates };
}

async function cycleSort(button) {
    const session = scanSession;
    const current = () => scanSession === session && !session.signal.aborted;
    if (!session || !current() || isScanning || button.disabled) return;
    const folders = button === btnFolderSort;
    const modes = settingsApi.SORT_MODES;
    const selected = folders ? folderSortMode : sortMode;
    const next = modes[(modes.indexOf(selected) + 1) % modes.length];
    const items = folders ? subfolders : mediaFiles;
    const focused = document.activeElement === button;
    const selections = pendingGallerySorts;
    const selection = folders ? 'folders' : 'files';
    selections[selection] = next;
    button.disabled = true;
    try {
        const sorted = folders
            ? await sortFolderNames({ folderNames: items, folderDates: galleryFolderDates }, currentFolder, next, session.signal)
            : await sortMediaFiles(items, next, false, session.signal);
        if (!current() || items !== (folders ? subfolders : mediaFiles)) return;
        if (folders) {
            folderSortMode = next;
            subfolders = sorted;
            gridSession?.reorderAlbums?.();
        } else {
            sortMode = next;
            fileDateMissingCount = sorted.missingCount;
            replaceMediaFiles(sorted.files);
            if (loadedGallery) {
                loadedGallery.files = mediaFiles;
                loadedGallery.dates = activeSource.hideLivePhotoCompanions ? sorted.dates : null;
            }
            if (isGridViewActive) gridSession?.reorderMedia?.();
            else mediaIndex.textContent = `${currentIndex + 1} / ${mediaFiles.length}`;
        }
        updateControlStates();
        updateGalleryHeaderLayout();
        sizeOptionsMenu(gridOptionsMenu);
        savePreferences(folders ? { folderSort: next } : { sort: next });
    } catch (error) {
        if (current() && error.name !== 'AbortError') console.warn('FolderFrame: sort failed.', error);
    } finally {
        delete selections[selection];
        // A newer scan owns the controls once it has replaced this session.
        if (current()) {
            button.disabled = false;
            if (focused && !button.hidden && isGridViewActive && document.activeElement === document.body) {
                const menuSlot = folders ? gridFolderSortMenuSlot : gridSortMenuSlot;
                const target = gridOptionsMenu.hidden && button.parentElement === menuSlot ? btnGridOptions : button;
                target.focus({ preventScroll: true });
            }
        }
    }
}

function cycleGridDensity() {
    // Purely a display re-layout of already-loaded mediaFiles/subfolders — no
    // rescan, no new network requests, safe to call directly on click.
    const order = ['compact', 'comfortable', 'spacious'];
    applyGridDensity(order[(order.indexOf(gridDensity) + 1) % order.length]);
    updateControlStates();
    savePreferences({ gridDensity });
    if (isGridViewActive) renderGridView();
}

function showScanFailures(folders) {
    const notice = $('scan-failures');
    notice.hidden = !folders.length;
    $('scan-failure-text').textContent = folders.length
        ? 'Scan incomplete. Could not read: ' + folders.join(', ') + '. Previously loaded files from these folders were retained.'
        : '';
}

function parentFolder(folder) {
    const parts = folder.split('/').filter(Boolean);
    parts.pop();
    return parts.join('/');
}

function isMissingFolderError(error) {
    return error?.name === 'HTTPError' && isGoneStatus(error.status);
}

function replaceMediaFiles(files, viewed = mediaFiles[currentIndex], { advanceShuffle = false } = {}) {
    const retainedIndex = files.indexOf(viewed);
    const replaceShuffled = advanceShuffle && viewed && retainedIndex < 0 && files.length > 0;
    if (replaceShuffled) ensureShuffleHistory();
    mediaFiles = files;
    if (replaceShuffled) {
        reconcileShuffleHistory({ keepHistoryPosition: true });
        currentIndex = shuffleRound.indices.get(advanceShuffleHistory(viewed));
    } else {
        currentIndex = retainedIndex >= 0 ? retainedIndex : Math.min(currentIndex, Math.max(0, files.length - 1));
        reconcileShuffleHistory();
    }
    return retainedIndex >= 0;
}

function revealFilteredCompanions(files, filterFolders, manifestMetadata) {
    const deleted = confirmedDeletions.get(activeSource);
    if (!deleted?.size || !filterFolders.size) return files;
    const affected = new Set();
    for (const file of deleted) {
        if (isHeicFile(file)) affected.add(parentFolder(settingsApi.relativeMediaPath(activeSource, file)));
    }
    let included;
    const additions = [];
    for (const folder of affected) {
        const filters = filterFolders.get(folder);
        if (!filters?.companionCandidates.length) continue;
        const candidates = excludeConfirmedDeletions(filters.companionCandidates);
        for (const file of filterLivePhotoCompanions(candidates, activeSource)) {
            if (!isVideoFile(file) || isManuallyHidden(file)) continue;
            included ??= new Set(files);
            if (included.has(file)) continue;
            included.add(file);
            additions.push(file);
            const metadata = filters.companionMetadata?.get(file);
            if (metadata) {
                manifestMetadata?.set(file, metadata);
                applyManifestAssets(file, metadata);
            }
        }
    }
    return additions.length ? [...files, ...additions] : files;
}

function hasFilteredMedia() {
    const deleted = confirmedDeletions.get(activeSource);
    for (const { durationFilteredVideos, companionCandidates } of galleryFilterFolders.values()) {
        if (durationFilteredVideos.some(file => !deleted?.has(file))) return true;
        const candidates = excludeConfirmedDeletions(companionCandidates);
        if (filterLivePhotoCompanions(candidates, activeSource).length < candidates.length) return true;
    }
    return false;
}

function updateEmptyGalleryWarning({ failedFolders = loadedGallery?.failedFolders ?? [],
    hasAlbumCards = controlsEnabled && galleryViewMode === 'folders' && subfolders.length > 0 } = {}) {
    const empty = !failedFolders.length && !mediaFiles.length && !hasAlbumCards;
    const filteredEmpty = empty && hasFilteredMedia();
    const hiddenEmpty = empty && [...galleryFilterFolders.values()].some(({ manuallyHidden, manuallyHiddenFolders }) =>
        manuallyHiddenFolders?.length || manuallyHidden?.some(file =>
            isManuallyHidden(file) && !confirmedDeletions.get(activeSource)?.has(file)));
    emptyFolderNotice = Boolean(empty && currentFolder);
    $('warning-title').textContent = emptyFolderNotice ? 'Album Is Empty' : 'No Media Detected';
    const message = $('warning-message');
    if (hiddenEmpty && currentFolder && underHiddenFolder(currentDirectoryUrl())) {
        $('warning-title').textContent = 'Folder Is Hidden';
        message.textContent = 'This folder is hidden. Open its parent or manage Hidden Items.';
    } else if (hiddenEmpty) message.textContent = filteredEmpty ? 'No media remains after hiding and automatic filtering.' :
        'All media in this folder is hidden.';
    else if (filteredEmpty) message.textContent = 'No media matches this source’s filters.';
    else if (emptyFolderNotice) message.textContent = 'No supported photos or videos remain in this album.';
    else if (empty && isManifestOnlySource()) {
        message.textContent = 'The published media index contains no supported media. Regenerate and redeploy the index after adding files.';
    } else message.textContent = 'No supported media found in the selected folder/view.';
    showWarning(empty, { filteredEmpty: filteredEmpty || hiddenEmpty, hiddenEmpty });
}

function removeConfirmedMedia(file, { advance = false } = {}) {
    const index = mediaFiles.indexOf(file);
    if (index < 0) return;
    let deleted = confirmedDeletions.get(activeSource);
    if (!deleted) confirmedDeletions.set(activeSource, deleted = new Set());
    deleted.add(file);

    const currentGallery = loadedGallery?.filterFolders === galleryFilterFolders ? loadedGallery : null;
    const dates = currentGallery?.dates;
    const surviving = excludeConfirmedDeletions(mediaFiles);
    let remaining = revealFilteredCompanions(surviving, galleryFilterFolders, currentGallery?.metadata);
    const advanceShuffle = advance && shuffleEnabled;
    let viewed = advance && !advanceShuffle && surviving.length
        ? mediaFiles[(index + 1) % mediaFiles.length] : mediaFiles[currentIndex];
    if (remaining !== surviving) {
        const ordered = insertRevealedMedia(mediaFiles, remaining.slice(surviving.length), sortMode, dates, currentGallery?.metadata);
        const removed = ordered.indexOf(file);
        if (advance && !advanceShuffle) viewed = ordered[(removed + 1) % ordered.length];
        remaining = excludeConfirmedDeletions(ordered);
        if (dates) fileDateMissingCount = countMissingMediaDates(remaining, dates);
        updateFileSortButton();
    } else if (fileDateMissingCount && index >= mediaFiles.length - fileDateMissingCount) {
        fileDateMissingCount--;
        updateFileSortButton();
    }
    exifSummaryCache.delete(persistentExifUrls.get(file));
    applyManifestAssets(file, {});
    modifiedDateCache.delete(file);
    dates?.delete(file);
    removeCacheEntry(file);
    loadedGallery?.metadata?.delete(file);
    if (loadedGallery) {
        loadedGallery.files = currentGallery ? remaining : excludeConfirmedDeletions(loadedGallery.files);
    }
    replaceMediaFiles(remaining, viewed, { advanceShuffle });
    setScanStatus(`Removed unavailable file: ${decodeURIComponent(file.split('/').pop())}`, true);

    if (advance && remaining.length) {
        showMedia(currentIndex, { automaticPlayback: true });
    } else {
        if (!remaining.length) stopSlideshow();
        if (!isScanning) updateEmptyGalleryWarning();
        renderGridView();
    }
}

function handleMissingFolder(folder) {
    const parent = parentFolder(folder);
    scanSession?.abort();
    stopViewerSession(); stopGridSession(); stopSlideshow();
    mediaLoadId++;
    video.pause();
    clearMediaSource(video); clearMediaSource(img);
    mediaFiles = []; subfolders = []; currentIndex = 0;
    galleryFolderDates = null;
    loadedGallery = null;
    galleryFilterFolders = new Map();
    fileDateMissingCount = null;
    updateFileSortButton();
    failedNavigation = null; warningReturnFolder = null;
    currentFolder = parent;
    missingFolderRecovery = { folder, parent };
    isGridViewActive = true;
    viewport.style.display = 'none';
    gridViewContainer.style.display = controlsEnabled ? 'flex' : 'none';
    thumbnailGrid.innerHTML = '';
    showScanFailures([]);
    $('warning-title').textContent = 'Album No Longer Available';
    $('warning-message').textContent = `The album “${folder}” was removed, renamed, or is no longer available.`;
    setScanStatus('Album no longer available', true);
    renderBreadcrumb();
    showWarning(true);
    savePreferences({ album: currentFolder });
}

function recoverFailedSubtrees(previous, result, filterFolders, manifestMetadata) {
    const unavailable = result.failedFolders.map(path => currentDirectoryUrl(path));
    const deleted = confirmedDeletions.get(activeSource);
    const recovered = new Map();
    function retain(file) {
        if (deleted?.has(file) || !unavailable.some(prefix => file.startsWith(prefix))) return;
        const folder = parentFolder(settingsApi.relativeMediaPath(activeSource, file));
        if (!recovered.has(folder)) recovered.set(folder, new Set());
        recovered.get(folder).add(file);
    }

    // The previous visible list and its filter evidence together describe
    // the last known files, including MOVs and clips that can become visible.
    for (const file of previous.files) retain(file);
    for (const { durationFilteredVideos, companionCandidates, manuallyHidden = [] } of previous.filterFolders.values()) {
        for (const file of manuallyHidden) retain(file);
        for (const file of durationFilteredVideos) retain(file);
        for (const file of companionCandidates) retain(file);
    }
    for (const [folder, files] of recovered) {
        const eligible = [], durationFilteredVideos = [];
        for (const file of files) {
            const metadata = previous.metadata?.get(file);
            if (metadata && manifestMetadata) {
                manifestMetadata.set(file, metadata);
                applyManifestAssets(file, metadata);
            }
            if (isDurationFilteredVideo(metadata)) durationFilteredVideos.push(file);
            else eligible.push(file);
        }
        const listing = filterFolderListing(eligible, [], { folder, durationFilteredVideos, manifestMetadata });
        if (listing.filters) filterFolders.set(folder, listing.filters);
        for (const file of listing.filePaths) result.files.push(file);
    }
}

async function loadGallery({ preserveView = true, forceCacheClear = false, silent = false, automatic = false,
    optionsChanged = false, reuseListings = false, refreshHidden = false } = {}) {
    if (isScanning && silent) return;
    // A refresh adopts the in-flight choices. Their previous owners may settle after cancellation.
    const selections = preserveView ? { ...pendingGallerySorts } : {};
    pendingGallerySorts = selections;
    const fileOrder = selections.files ?? sortMode;
    const folderOrder = selections.folders ?? folderSortMode;
    scanSession?.abort();
    const session = new AbortController();
    scanSession = session;
    const folder = currentFolder, mode = galleryViewMode;
    const previous = preserveView && loadedGallery?.source === activeSource &&
        loadedGallery.folder === folder && loadedGallery.mode === mode ? loadedGallery : null;
    const current = () => scanSession === session && !session.signal.aborted;
    const manifestMetadata = usesPublishedManifest() ? new Map() : null;
    const filterFolders = new Map();
    const directories = reuseListings ? new Map(galleryDirectories) : new Map();
    // A pending Automatic scan can already have resolved individual folders.
    session.directoryFolders = manifestMetadata && activeSource.thumbnailUrl ? new Set() : null;
    const listingCache = { directories, reuse: reuseListings ? galleryDirectories : null,
        directoryFolders: session.directoryFolders };
    let usedManifest = false, usedDirectory = false;
    let retainedViewer;
    const noteDiscovery = discovery => {
        if (discovery === 'manifest') usedManifest = true;
        if (discovery === 'directory') usedDirectory = true;
    };
    isScanning = true;
    manifestFailureNotice = false;
    scannedFolders = 0; scannedFiles = 0;
    thumbnailGrid.setAttribute('aria-busy', 'true');
    btnRefreshGrid.disabled = btnFileSort.disabled = btnFolderSort.disabled = true;
    $('scan-loading').hidden = false;
    const retryPublishedManifest = usesPublishedManifest() && (!automatic || runtimeDiscoveryMode !== 'directory');
    setRuntimeDiscoveryMode(retryPublishedManifest ? 'pending' : 'directory');
    if (retryPublishedManifest && !(reuseListings && persistentManifestState?.index)) resetPersistentManifest({ cacheBust: forceCacheClear });
    setScanStatus(retryPublishedManifest ? 'Loading library…' : 'Scanning folders…');
    try {
        const refreshExclusions = refreshHidden || forceCacheClear || automatic;
        if (refreshExclusions) refreshBrowserHidden(activeSource);
        let hiddenChanged = false;
        if (!sharedHiddenReady) {
            // A replacement scan must wait for the same initial exclusions.
            initialSharedHidden ??= loadSharedHidden().finally(() => { sharedHiddenReady = true; });
            hiddenChanged = await initialSharedHidden;
        } else if (refreshExclusions) hiddenChanged = await loadSharedHidden(session.signal);
        if (!current()) return;
        hiddenChanged = rebuildHiddenUrls() || hiddenChanged;
        if (hiddenChanged) applyHiddenVisibility();
        const listing = await scanDirectory(folder, {
            signal: session.signal, bypassCache: forceCacheClear, onDiscovery: noteDiscovery, listingCache,
            includeFolderDates: mode === 'folders', manifestMetadata, recheckDeleted: forceCacheClear
        });
        if (!current()) return;
        if (listing.filters) filterFolders.set(folder, listing.filters);
        // Publish a bounded first batch as soon as the current directory is known.
        // Recursive discovery and final sorting continue below; viewer refreshes stay atomic.
        // A same-gallery refresh keeps the full listing until it can reconcile
        // the round. A partial preview would make already seen URLs look deleted.
        const progressive = !optionsChanged && mode === 'all' && isGridViewActive && !silent && !(previous && shuffleRound?.seen.size);
        if (progressive) {
            fileDateMissingCount = null;
            updateFileSortButton();
        }
        let unpublished = 0, lastPublish = 0;
        const publishDiscovered = async force => {
            // A higher batch threshold plus a minimum time gap between rebuilds
            // still bounds how often a publish fires at all; updateGridView()
            // (below) then decides whether this particular publish can extend
            // the grid in place instead of a full teardown-and-rebuild.
            const now = Date.now();
            if (!progressive || !current() || !isGridViewActive || (!force && (unpublished < 400 || now - lastPublish < 2000))) return;
            lastPublish = now;
            const previousMediaFiles = mediaFiles;
            const preview = revealFilteredCompanions(excludeConfirmedDeletions(Array.from(discovered)), filterFolders, manifestMetadata);
            galleryFilterFolders = filterFolders;
            mediaFiles = isDateSort(fileOrder) ? preview : preview.sort(nameSortComparator(fileOrder, compareFilenames));
            subfolders = listing.folderNames;
            unpublished = 0;
            showWarning(false);
            renderBreadcrumb();
            updateGridView(previousMediaFiles);
        };
        const directFiles = revealFilteredCompanions(excludeConfirmedDeletions(listing.filePaths), filterFolders, manifestMetadata);
        if (progressive && directFiles.length && isGridViewActive) {
            // The virtual grid remains bounded even if the directory itself is enormous.
            mediaFiles = isDateSort(fileOrder) ? directFiles.slice(0, GRID_BATCH_SIZE)
                : firstFilesByName(directFiles, fileOrder);
            galleryFilterFolders = filterFolders;
            subfolders = listing.folderNames;
            showWarning(false);
            renderBreadcrumb();
            renderGridView();
        }
        const discovered = new Set(directFiles);
        // Rough determinate progress: the initial listing already tells us how
        // many top-level sibling folders exist under this album, so completion
        // of each one's subtree (success or handled failure) can drive a real
        // percentage instead of leaving the scan status text-only.
        const totalTopFolders = listing.folderNames.length;
        let completedTopFolders = 0;
        if (mode === 'all' && totalTopFolders) setScanProgressBar(0);
        else setScanProgressBar(null);
        const result = mode === 'all'
            ? await scanDirectoryRecursive(folder, new Set(), listing, session.signal, async files => {
                for (const file of files) if (!discovered.has(file)) { discovered.add(file); unpublished++; }
                await publishDiscovered(false);
            }, {
                bypassCache: forceCacheClear,
                onDiscovery: noteDiscovery, listingCache,
                manifestMetadata, filterFolders, recheckDeleted: forceCacheClear,
                onTopComplete: () => {
                    if (!current() || !totalTopFolders) return;
                    completedTopFolders++;
                    setScanProgressBar(Math.round((completedTopFolders / totalTopFolders) * 100));
                }
            })
            : { files: listing.filePaths, failedFolders: [] };
        if (!current()) return;
        setScanProgressBar(null);
        await publishDiscovered(true);
        // Recover from the last completed listing, since previews contain only newly discovered files.
        if (previous && result.failedFolders.length) {
            recoverFailedSubtrees(previous, result, filterFolders, manifestMetadata);
        }
        const [sorted, sortedFolders] = await Promise.all([
            sortMediaFiles(excludeConfirmedDeletions(result.files), fileOrder, forceCacheClear, session.signal, manifestMetadata),
            mode === 'folders' ? sortFolderNames(listing, folder, folderOrder, session.signal) : listing.folderNames
        ]);
        if (!current()) return;
        // A viewer failure may have confirmed deletion while date lookups ran.
        let sortedFiles = excludeConfirmedDeletions(sorted.files);
        if (activeHiddenUrls.size || activeHiddenFolders.size) sortedFiles = sortedFiles.filter(file => !isManuallyHidden(file));
        const revealed = revealFilteredCompanions(sortedFiles, filterFolders, manifestMetadata);
        if (revealed !== sortedFiles) {
            sortedFiles = insertRevealedMedia(sortedFiles, revealed.slice(sortedFiles.length), fileOrder,
                sorted.dates, manifestMetadata, previous?.dates);
        }
        if (sorted.dates && sortedFiles !== sorted.files) sorted.missingCount = countMissingMediaDates(sortedFiles, sorted.dates);
        for (const file of confirmedDeletions.get(activeSource) || []) {
            manifestMetadata?.delete(file);
            sorted.dates?.delete(file);
        }
        const wasGrid = isGridViewActive;
        const changed = JSON.stringify(sortedFiles) !== JSON.stringify(mediaFiles) ||
            JSON.stringify(sortedFolders) !== JSON.stringify(subfolders);
        // A viewer opened from this scan's preview supersedes its initial grid intent.
        const previewPublished = progressive && (directFiles.length > 0 || lastPublish > 0);
        const keepViewerOpen = !wasGrid && (preserveView || previewPublished);
        const advanceShuffle = keepViewerOpen && shuffleEnabled;
        const retained = replaceMediaFiles(sortedFiles, mediaFiles[currentIndex], { advanceShuffle });
        subfolders = sortedFolders;
        galleryFolderDates = listing.folderDates ?? null;
        galleryDirectories = directories;
        galleryFilterFolders = filterFolders;
        loadedGallery = { source: activeSource, folder, mode, files: mediaFiles, metadata: manifestMetadata,
            dates: activeSource.hideLivePhotoCompanions ? sorted.dates : null, filterFolders, failedFolders: result.failedFolders };
        sortMode = fileOrder;
        folderSortMode = folderOrder;
        fileDateMissingCount = sorted.missingCount;
        pendingGallerySorts = {};
        updateGallerySortButtons();
        if (forceCacheClear) clearImageBlobCache();
        showScanFailures(result.failedFolders);
        failedNavigation = null;
        missingFolderRecovery = null;
        updateEmptyGalleryWarning({ failedFolders: result.failedFolders });
        renderBreadcrumb();
        const durationFallback = usedDirectory && usesPublishedManifest() &&
            settingsApi.DURATION_KEYS.some(key => activeSource[key] > 0);
        setScanStatus(result.failedFolders.length ? 'Scan incomplete — some folders unavailable' :
            durationFallback ? 'Directory fallback · Videos without durations remain visible' :
            (usedManifest ? 'Using published library' :
                `Folders scanned ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`),
            Boolean(result.failedFolders.length));
        if ((!preserveView && !keepViewerOpen) || !mediaFiles.length ||
            (wasGrid && (changed || forceCacheClear || optionsChanged || hiddenChanged))) {
            renderGridView();
        } else if (!wasGrid && !retained) {
            const playback = { automaticPlayback: slideshowPlaying };
            if (advanceShuffle) showMedia(currentIndex, playback);
            else enterFullScreenViewer(currentIndex, playback);
        } else if (!wasGrid) {
            mediaIndex.textContent = `${currentIndex + 1} / ${mediaFiles.length}`;
            retainedViewer = viewerSession;
        }
        updatePhotoInfoAvailability();
        if (selections.files || selections.folders) {
            savePreferences({
                ...(selections.files && { sort: fileOrder }),
                ...(selections.folders && { folderSort: folderOrder })
            });
        }
        return true;
    } catch (error) {
        if (!current() || error.name === 'AbortError') return;
        console.error('Directory scanning error:', error);
        // Recursive descendant failures are absorbed into failedFolders above.
        // Only a confirmed missing top-level/current album reaches this branch.
        if (folder && isMissingFolderError(error)) {
            handleMissingFolder(folder);
            return false;
        }
        if (isManifestOnlySource() && isPersistentManifestError(error)) {
            manifestFailureNotice = true;
            setScanStatus('Published library unavailable', true);
            showScanFailures([]);
            $('warning-title').textContent = 'Published Library Unavailable';
            $('warning-message').textContent = 'The published media index is missing, invalid, or incomplete. Regenerate and redeploy it, then choose Refresh.';
            showWarning(true);
            return false;
        }
        setScanStatus('Scan failed — check connection and retry', true);
        showScanFailures([folder || activeSource.label]);
        emptyFolderNotice = false;
        $('warning-title').textContent = 'Could not scan this folder';
        $('warning-message').textContent = 'Check the connection and directory listing, then choose Scan Again.';
        if (warningOverlay.style.display === 'flex' || (!mediaFiles.length && !subfolders.length)) showWarning(true);
        return false;
    } finally {
        session.directoryFolders?.clear();
        if (scanSession === session) {
            setRuntimeDiscoveryMode(isManifestOnlySource() ? 'manifest'
                : usedDirectory ? 'directory'
                : usedManifest ? 'manifest'
                : usesPublishedManifest() ? 'pending' : 'directory');
            // Resolve the retained video's poster using the finalized discovery mode.
            if (retainedViewer && retainedViewer === viewerSession) updateMediaBackdrop();
            isScanning = false;
            thumbnailGrid.setAttribute('aria-busy', 'false');
            btnRefreshGrid.disabled = btnFileSort.disabled = btnFolderSort.disabled = false;
            $('scan-loading').hidden = true;
            setScanProgressBar(null);
        }
    }
}

function normalizeWorkerStatus(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.version !== 1) return null;
    if (!['running', 'complete', 'complete_with_warnings', 'failed'].includes(payload.outcome)) return null;
    const timestamp = payload.outcome === 'running' ? payload.startedAt : payload.completedAt;
    if (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) return null;
    const normalized = { version: 1, outcome: payload.outcome,
        startedAt: typeof payload.startedAt === 'string' && Number.isFinite(Date.parse(payload.startedAt)) ? payload.startedAt : null,
        completedAt: typeof payload.completedAt === 'string' && Number.isFinite(Date.parse(payload.completedAt)) ? payload.completedAt : null };
    for (const key of ['runId', 'requestId']) {
        if (typeof payload[key] === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(payload[key])) normalized[key] = payload[key];
    }
    for (const key of ['mediaFiles', 'thumbnailsGenerated', 'thumbnailsCurrent', 'thumbnailsPruned',
        'previewFailures', 'unchangedFailuresSkipped', 'manifestDirectoriesListed', 'manifestDirectoriesReused',
        'manifestErrors', 'metadataExtracted', 'metadataReused', 'metadataWarnings', 'thumbnailPruneWarnings']) {
        if (Number.isFinite(payload[key]) && payload[key] >= 0) normalized[key] = Math.floor(payload[key]);
    }
    return normalized;
}

const WORKER_CURRENT_FAILURE_COUNTERS = [
    'previewFailures', 'thumbnailPruneWarnings', 'metadataWarnings', 'manifestErrors'
];

function classifyWorkerStatus(status) {
    const outcome = status?.outcome;
    if (outcome === 'failed' || outcome === 'running') return outcome;
    if (WORKER_CURRENT_FAILURE_COUNTERS.some(key => status?.[key] > 0)) return 'complete_with_warnings';
    const explicitCurrentZeros = WORKER_CURRENT_FAILURE_COUNTERS.every(key =>
        Object.prototype.hasOwnProperty.call(status || {}, key) && status[key] === 0);
    if (outcome === 'complete_with_warnings' && status?.unchangedFailuresSkipped > 0 && explicitCurrentZeros) {
        return 'complete';
    }
    return outcome;
}

function workerCompletionKey(status) {
    return status?.completedAt && ['complete', 'complete_with_warnings'].includes(status.outcome)
        ? status.completedAt : null;
}

function formatWorkerStatusAge(timestamp) {
    const elapsed = Math.max(0, Date.now() - Date.parse(timestamp));
    const minutes = Math.floor(elapsed / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
    const days = Math.floor(hours / 24);
    return `${days} day${days === 1 ? '' : 's'} ago`;
}

function renderWorkerStatus(status, { unavailable = false, newCompletion = false } = {}) {
    const configured = Boolean(activeSource?.workerStatusUrl);
    const visible = configured && controlsEnabled && !tvModeEnabled;
    $('worker-status-separator').hidden = !visible;
    workerStatusButton.hidden = !visible;
    if (!visible) {
        workerStatusDetails.hidden = true;
        workerStatusButton.setAttribute('aria-expanded', 'false');
        return;
    }
    workerStatusButton.classList.remove('is-running', 'is-warning', 'is-error', 'is-complete');
    let label = 'Library status';
    let summary = 'No server update status has been received yet.';
    let stateClass = '';
    let announcement = '';
    let announcementKey = '';
    const effectiveOutcome = classifyWorkerStatus(status);
    if (unavailable) {
        label = 'Status unavailable';
        summary = 'Update status is unavailable. The current library remains usable.';
        stateClass = 'is-warning';
    } else if (effectiveOutcome === 'running') {
        const stale = Date.now() - Date.parse(status.startedAt) > WORKER_STATUS_STALE_MS;
        label = stale ? 'Last reported updating' : 'Updating library';
        summary = stale
            ? `The server last reported an update ${formatWorkerStatusAge(status.startedAt)}. Current activity cannot be confirmed.`
            : 'The server is updating library metadata or previews. Current photos remain available.';
        stateClass = stale ? 'is-warning' : 'is-running';
        announcement = stale ? '' : 'Updating library. Current photos remain available.';
        announcementKey = stale ? '' : `running:${status.startedAt}`;
    } else if (effectiveOutcome === 'failed') {
        label = 'Update failed';
        summary = `The server update failed ${formatWorkerStatusAge(status.completedAt)}. The existing library remains available.`;
        stateClass = 'is-error';
        announcement = 'Library update failed. The existing library remains available.';
        announcementKey = `failed:${status.completedAt}`;
    } else if (effectiveOutcome === 'complete_with_warnings') {
        label = 'Update warnings';
        summary = `The server update completed with warnings ${formatWorkerStatusAge(status.completedAt)}.`;
        stateClass = 'is-warning';
        if (newCompletion) {
            announcement = 'Update completed with warnings. Refresh is available.';
            announcementKey = `complete:${status.completedAt}`;
        }
    } else if (effectiveOutcome === 'complete') {
        label = workerStatusPendingCompletion === workerCompletionKey(status) ? 'Update completed' : 'Library status';
        summary = `The last server update completed ${formatWorkerStatusAge(status.completedAt)}.`;
        stateClass = 'is-complete';
        if (newCompletion) {
            announcement = 'Update completed. Refresh is available.';
            announcementKey = `complete:${status.completedAt}`;
        }
    }
    if (stateClass) workerStatusButton.classList.add(stateClass);
    $('worker-status-label').textContent = label;
    $('worker-status-summary').textContent = summary;
    const plural = (count, singular, multiple = `${singular}s`) => `${count} ${count === 1 ? singular : multiple}`;
    const warningReasons = [];
    if (status?.previewFailures > 0) {
        warningReasons.push(plural(status.previewFailures, 'new preview failure in this scan', 'new preview failures in this scan'));
    }
    if (status?.thumbnailPruneWarnings > 0) {
        warningReasons.push(plural(status.thumbnailPruneWarnings, 'thumbnail cleanup warning'));
    }
    if (status?.metadataWarnings > 0) warningReasons.push(plural(status.metadataWarnings, 'metadata warning'));
    if (effectiveOutcome === 'failed' && status?.manifestErrors > 0) {
        warningReasons.push(plural(status.manifestErrors, 'manifest error'));
    }
    if (effectiveOutcome === 'complete_with_warnings' && !warningReasons.length) {
        warningReasons.push('The server reported warnings without detailed counts. Check the worker logs.');
    }
    $('worker-status-warnings').textContent = warningReasons.join(' · ');

    const counts = [];
    const addRoutineCount = (key, text) => {
        if (status?.[key] > 0 || (key === 'mediaFiles' && status?.[key] === 0)) counts.push(`${status[key]} ${text}`);
    };
    addRoutineCount('mediaFiles', 'media files');
    addRoutineCount('thumbnailsGenerated', 'thumbnails generated');
    addRoutineCount('thumbnailsCurrent', 'thumbnails reused');
    addRoutineCount('thumbnailsPruned', 'thumbnails pruned');
    addRoutineCount('metadataExtracted', 'metadata records extracted');
    addRoutineCount('metadataReused', 'metadata records reused');
    if (status?.unchangedFailuresSkipped > 0) {
        counts.push(`${plural(status.unchangedFailuresSkipped, 'previously unavailable preview skipped',
            'previously unavailable previews skipped')}. These files were not retried because they have not changed since the previous failure.`);
    }
    $('worker-status-counts').textContent = counts.join(' · ');
    const completion = workerCompletionKey(status);
    const reloadAvailable = Boolean(workerStatusPendingCompletion &&
        completion === workerStatusPendingCompletion && completion !== workerStatusAcknowledgedCompletion &&
        isPublishedManifestActive());
    workerStatusReload.hidden = !reloadAvailable;
    workerStatusButton.title = summary;
    workerStatusButton.setAttribute('aria-label', `${label}. ${summary}${warningReasons.length ? ` ${warningReasons.join(' ')}` : ''}`);
    if (announcement && announcementKey !== workerStatusLastAnnouncement) {
        $('worker-status-announcer').textContent = announcement;
        workerStatusLastAnnouncement = announcementKey;
    }
}

function handleWorkerStatus(payload) {
    const status = normalizeWorkerStatus(payload);
    if (!status) throw new Error('Unsupported worker status');
    const completion = workerCompletionKey(status);
    const completionTime = completion ? Date.parse(completion) : null;
    let newCompletion = false;
    if (!workerStatusBaselineEstablished) {
        workerStatusBaselineEstablished = true;
        if (completionTime !== null) workerStatusLastCompletionTime = completionTime;
    } else if (completionTime !== null && workerStatusLastCompletionTime !== null &&
        completionTime < workerStatusLastCompletionTime) {
        return { status: workerStatusLastPayload || status, newCompletion: false, ignored: true };
    } else if (completionTime !== null &&
        (workerStatusLastCompletionTime === null || completionTime > workerStatusLastCompletionTime)) {
        newCompletion = completion !== workerStatusAcknowledgedCompletion;
        workerStatusLastCompletionTime = completionTime;
        if (newCompletion) workerStatusPendingCompletion = completion;
    }
    workerStatusLastPayload = status;
    renderWorkerStatus(status, { newCompletion });
    reconcileManualRefresh(status);
    return { status, newCompletion };
}

async function applyPublishedRefresh(status = workerStatusLastPayload) {
    if (manualRefreshApplying) return false;
    manualRefreshApplying = true;
    updateControlStates();
    try {
        const completion = workerCompletionKey(status);
        const loaded = await loadGallery({ preserveView: true, forceCacheClear: true });
        if (loaded === false) return false;
        if (completion) {
            workerStatusAcknowledgedCompletion = completion;
            if (workerStatusPendingCompletion === completion) workerStatusPendingCompletion = null;
        }
        manualRefreshRequest = null;
        renderWorkerStatus(workerStatusLastPayload);
        return true;
    } finally {
        manualRefreshApplying = false;
        updateControlStates();
    }
}

function reconcileManualRefresh(status) {
    const request = manualRefreshRequest;
    if (!request || status?.requestId !== request.requestId) return;
    if (status.outcome === 'running') { request.started = true; updateControlStates(); return; }
    request.completed = true;
    request.result = status;
    if (status.outcome === 'failed') {
        manualRefreshRequest = null;
        setScanStatus('Refresh failed. The current library remains available; try again.', true);
        updateControlStates();
        return;
    }
    if (isGridViewActive) void applyPublishedRefresh(status);
    else {
        request.ready = true;
        setScanStatus('Refresh complete. The updated library will load when you return to Gallery.');
        updateControlStates();
    }
}

async function pollManualRefreshOutcome(generation = workerStatusGeneration, signal) {
    const request = manualRefreshRequest;
    if (!request || !activeSource?.refreshUrl || generation !== workerStatusGeneration) return false;
    const url = new URL(activeSource.refreshUrl);
    url.searchParams.set('requestId', request.requestId);
    try {
        const result = await resilience.request(url.href, { signal, timeout: 5000, body: 'json', cache: 'no-store' });
        if (generation !== workerStatusGeneration || manualRefreshRequest?.requestId !== request.requestId) return false;
        if (result?.state === 'queued' || result?.state === 'running') {
            request.retryable = false;
            request.started = result.state === 'running';
            setScanStatus('Refreshing…');
            updateControlStates();
            return true;
        }
        if ((result?.state === 'complete' || result?.state === 'failed') && result.requestId === request.requestId) {
            reconcileManualRefresh({ requestId: result.requestId,
                outcome: result.state === 'failed' ? 'failed' : result.outcome,
                completedAt: result.completedAt || new Date().toISOString() });
            return true;
        }
    } catch (error) {
        if (error.name === 'AbortError') return false;
        if (error.status === 404 && manualRefreshRequest === request) {
            request.retryable = true;
            request.started = false;
            setScanStatus('Refresh status is not available. Retry will safely reuse the same request.', true);
            updateControlStates();
        }
    }
    return false;
}

async function requestRefresh() {
    if (workerStatusPendingCompletion && isPublishedManifestActive()) { await applyPublishedRefresh(workerStatusLastPayload); return; }
    if (!activeSource?.refreshUrl || !isPublishedManifestActive()) { await loadGallery({ preserveView: true, forceCacheClear: true }); return; }
    if (refreshBrowserHidden(activeSource)) await refreshHiddenGallery();
    if (manualRefreshRequest && !manualRefreshRequest.completed && !manualRefreshRequest.retryable) return;
    const sourceId = activeSource.id;
    const existing = manualRefreshRequest?.retryable && manualRefreshRequest.sourceId === sourceId
        ? manualRefreshRequest : null;
    const clientRequestId = existing?.requestId || globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const request = existing || { requestId: clientRequestId, sourceId, completed: false };
    manualRefreshRequest = request;
    request.retryable = false;
    setScanStatus('Refreshing…');
    updateControlStates();
    try {
        const response = await resilience.request(activeSource.refreshUrl, {
            method: 'POST', timeout: 8000, body: 'json', cache: 'no-store',
            headers: { 'Accept': 'application/json', 'X-FolderFrame-Request-ID': clientRequestId }
        });
        if (activeSource.id !== sourceId || manualRefreshRequest !== request) return;
        if (!response?.accepted || typeof response.requestId !== 'string') throw new Error('Invalid refresh acknowledgement');
        request.requestId = response.requestId;
        scheduleWorkerStatusPoll(workerStatusGeneration, 1000);
        void pollManualRefreshOutcome(workerStatusGeneration);
    } catch (error) {
        if (activeSource.id !== sourceId || manualRefreshRequest !== request) return;
        if (Number.isInteger(error.status)) {
            manualRefreshRequest = null;
            setScanStatus(`Refresh request failed: ${error.message}`, true);
        } else {
            request.retryable = true;
            setScanStatus('Refresh acknowledgement was not received. Retry will safely reuse the same request.', true);
            scheduleWorkerStatusPoll(workerStatusGeneration, 1000);
            void pollManualRefreshOutcome(workerStatusGeneration);
        }
        updateControlStates();
    }
}
function clearWorkerStatusTimer() {
    if (workerStatusTimer) clearTimeout(workerStatusTimer);
    workerStatusTimer = null;
}

function scheduleWorkerStatusPoll(generation, delay) {
    clearWorkerStatusTimer();
    if (generation !== workerStatusGeneration || document.hidden || !activeSource?.workerStatusUrl ||
        !controlsEnabled || tvModeEnabled) return;
    workerStatusTimer = setTimeout(() => pollWorkerStatus(generation), delay);
}

async function pollWorkerStatus(generation = workerStatusGeneration) {
    if (generation !== workerStatusGeneration || workerStatusRequestActive || document.hidden ||
        !activeSource?.workerStatusUrl || !controlsEnabled || tvModeEnabled) return false;
    workerStatusRequestActive = true;
    const controller = new AbortController();
    workerStatusController = controller;
    try {
        const payload = await resilience.request(activeSource.workerStatusUrl, {
            signal: controller.signal, timeout: 5000, body: 'json', cache: 'no-store'
        });
        if (generation !== workerStatusGeneration || controller.signal.aborted) return false;
        handleWorkerStatus(payload);
        await pollManualRefreshOutcome(generation, controller.signal);
        workerStatusFailures = 0;
        scheduleWorkerStatusPoll(generation, manualRefreshRequest ? 2000 : WORKER_STATUS_POLL_MS);
        return true;
    } catch (error) {
        if (generation !== workerStatusGeneration || controller.signal.aborted || error.name === 'AbortError') return false;
        workerStatusFailures = Math.min(workerStatusFailures + 1, 4);
        renderWorkerStatus(workerStatusLastPayload, { unavailable: true });
        await pollManualRefreshOutcome(generation, controller.signal);
        const delay = Math.min(WORKER_STATUS_MAX_BACKOFF_MS,
            WORKER_STATUS_POLL_MS * (2 ** workerStatusFailures));
        scheduleWorkerStatusPoll(generation, delay);
        return false;
    } finally {
        if (workerStatusController === controller) workerStatusController = null;
        workerStatusRequestActive = false;
    }
}

function stopWorkerStatusPolling({ reset = false } = {}) {
    workerStatusGeneration++;
    clearWorkerStatusTimer();
    workerStatusController?.abort();
    workerStatusController = null;
    workerStatusRequestActive = false;
    if (reset) {
        workerStatusFailures = 0;
        workerStatusBaselineEstablished = false;
        workerStatusLastCompletionTime = null;
        workerStatusAcknowledgedCompletion = null;
        workerStatusPendingCompletion = null;
        workerStatusLastPayload = null;
        workerStatusLastAnnouncement = '';
        manualRefreshRequest = null;
        manualRefreshApplying = false;
    }
}

function startWorkerStatusPolling({ reset = false } = {}) {
    stopWorkerStatusPolling({ reset });
    renderWorkerStatus(workerStatusLastPayload);
    if (!activeSource?.workerStatusUrl || !controlsEnabled || tvModeEnabled || document.hidden) return;
    const generation = workerStatusGeneration;
    pollWorkerStatus(generation);
}
function setScanStatus(text, isError = false) {
    if (scanStatus) {
        scanStatus.textContent = text;
        scanStatus.classList.toggle('is-error', isError);
    }
    $('scan-loading-text').textContent = text;
}

function setScanProgress(text) {
    $('scan-loading-text').textContent = text;
}

// Separate from setScanProgress/setScanStatus (which only ever touch text) so
// the folder/file-count text updates emitted from inside scanDirectoryRecursive
// can't accidentally clobber the bar's percentage, or vice versa.
function setScanProgressBar(percent) {
    const track = $('scan-progress-track');
    const fill = $('scan-progress-fill');
    if (!track || !fill) return;
    if (percent == null || Number.isNaN(percent)) {
        track.hidden = true;
        track.removeAttribute?.('aria-valuenow');
        return;
    }
    track.hidden = false;
    const value = Math.max(0, Math.min(100, percent));
    track.setAttribute('aria-valuenow', String(value));
    fill.style.width = value + '%';
}

function setMediaLoading(text = '') {
    $('media-loading').hidden = !text || !controlsEnabled;
    $('media-loading-text').textContent = text;
    container.setAttribute('aria-busy', String(Boolean(text)));
}

function watchThumbnail(element, item, videoThumbnail = false) {
    const session = gridSession;
    let timer;
    item.classList.add('thumb-loading');
    const finish = () => {
        clearTimeout(timer);
        if (session?.controller.signal.aborted || element.resourceActive === false) return;
        element.thumbnailSettled = true;
        item.classList.remove('thumb-loading'); element.classList.add('thumb-loaded');
    };
    element.onload = finish;
    if (videoThumbnail) element.onloadeddata = finish;
    element.onerror = () => {
        if (element.generatedFallback) {
            const generatedFallback = element.generatedFallback;
            element.generatedFallback = null;
            generatedFallback().catch(() => element.onerror?.());
            return;
        }
        if (element.fallbackSrc) {
            const fallbackSrc = element.fallbackSrc;
            element.fallbackSrc = null;
            if (element.queueImageSource) element.queueImageSource(fallbackSrc);
            else { element.startDeadline(); element.src = fallbackSrc; }
            return;
        }
        finish();
        if (session?.controller.signal.aborted || element.resourceActive === false) return;
        item.classList.add('thumb-error');
        if (item.failedPreview) return;
        item.failedPreview = true;
        const fallback = document.createElement('span');
        fallback.className = 'thumbnail-unavailable'; fallback.textContent = 'Preview unavailable';
        item.appendChild(fallback);
    };
    // Native lazy images start their deadline only once in preload range.
    element.startDeadline = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            // Clear the failed request before the error handler starts a fallback.
            clearMediaSource(element);
            element.onerror?.();
        }, MEDIA_TIMEOUT);
    };
    element.cancelDeadline = () => clearTimeout(timer);
    const cleanup = () => {
        clearTimeout(timer);
        element.queueImageSource = null;
        element.thumbnailSettled = false;
        element.onload = element.onerror = element.onloadeddata = element.onloadedmetadata = null;
        element.pause?.(); clearMediaSource(element);
    };
    element.thumbnailCleanup = cleanup;
    session?.cleanups.add(cleanup);
}

function visibleParentFolder(folder) {
    let parent = parentFolder(folder);
    while (parent && underHiddenFolder(currentDirectoryUrl(parent))) parent = parentFolder(parent);
    return parent;
}

function showWarning(show, { filteredEmpty = false, hiddenEmpty = false } = {}) {
    $('btn-warning-hidden').hidden = !show || !hiddenEmpty || !activeSource?.allowHide || !controlsEnabled;
    warningOverlay.style.display = show ? 'flex' : 'none';
    if (!show) return;
    const previous = $('btn-warning-previous');
    const root = $('btn-warning-root');
    const recovery = missingFolderRecovery;
    const manifestState = isManifestOnlySource();
    const hideSetupHelp = Boolean(filteredEmpty || recovery || emptyFolderNotice || manifestFailureNotice || manifestState);
    const insideHiddenFolder = hiddenEmpty && currentFolder && underHiddenFolder(currentDirectoryUrl());
    previous.textContent = insideHiddenFolder ? 'Visible parent folder' : recovery ? 'Parent folder' : 'Previous location';
    previous.hidden = insideHiddenFolder ? !visibleParentFolder(currentFolder)
        : recovery ? !recovery.parent : warningReturnFolder === null || warningReturnFolder === currentFolder;
    root.hidden = recovery ? false : !currentFolder;
    btnRetryWarning.hidden = Boolean(recovery);
    btnRetryWarning.textContent = manifestState ? 'Refresh' : 'Scan Again';
    $('warning-source-summary').hidden = hideSetupHelp;
    $('warning-server-help').hidden = hideSetupHelp;
    $('warning-offline-note').hidden = hideSetupHelp;
    $('warning-open-source').hidden = hideSetupHelp;
    $('warning-open-source').href = activeSource.url;
}
function isPhotoActive() { return mediaFiles[currentIndex] ? isImageFile(mediaFiles[currentIndex]) && !reclassifiedVideoActive : false; }

function renderBreadcrumb() {
    breadcrumb.innerHTML = '';
    $('source-root-label').textContent = activeSource.label;

    const parts = currentFolder.split('/').filter(Boolean);
    $('breadcrumb-root-separator').hidden = parts.length === 0;
    $('gallery-path-bar').hidden = parts.length === 0;
    let running = '';
    const ancestors = parts.slice(0, -1);
    $('current-path-separator').hidden = ancestors.length === 0;
    ancestors.forEach((part, index) => {
        const sep = document.createElement('span');
        const middle = index > 0 && index < ancestors.length - 1;
        sep.className = `crumb-separator${middle ? ' crumb-middle' : ''}`;
        sep.textContent = '›';
        if (index > 0) breadcrumb.appendChild(sep);
        running = running ? `${running}/${part}` : part;
        const target = running;
        const crumb = document.createElement('button');
        crumb.className = `crumb breadcrumb-segment${index === 0 ? ' crumb-first' : middle ? ' crumb-middle' : ' crumb-tail'}`;
        crumb.textContent = part;
        crumb.addEventListener('click', () => navigateToFolder(target));
        breadcrumb.appendChild(crumb);
        if (index === 0 && ancestors.length > 2) {
            const ellipsis = document.createElement('span');
            ellipsis.className = 'crumb-ellipsis';
            ellipsis.textContent = '› …';
            ellipsis.setAttribute('aria-hidden', 'true');
            breadcrumb.appendChild(ellipsis);
        }
    });
    if (galleryViewMode === 'all') {
        gridPath.textContent = currentFolder ? parts[parts.length - 1] : 'All media';
    } else {
        gridPath.textContent = parts[parts.length - 1] || 'Sorted by folder';
    }
    gridPath.title = currentFolder || activeSource.label;
    gridPath.setAttribute('aria-current', currentFolder ? 'location' : 'false');
    updateGalleryHeaderLayout();
}

async function navigateToFolder(folder, { historyMode = 'push', keepUrl = false } = {}) {
    scanSession?.abort();
    stopViewerSession(); stopGridSession();
    missingFolderRecovery = null;
    emptyFolderNotice = false;
    btnRetryWarning.hidden = false;
    const previousFolder = currentFolder;
    warningReturnFolder = previousFolder;
    gridReturn = null;
    currentFolder = folder;
    gridViewContainer.scrollTop = 0;
    currentIndex = 0;
    isGridViewActive = true;
    stopSlideshow();
    const succeeded = await loadGallery({ preserveView: false });
    if (succeeded === false && currentFolder === folder) {
        failedNavigation = folder;
        currentFolder = previousFolder;
        renderBreadcrumb(); renderGridView();
        if (historyMode === 'none') updateFolderHistory(previousFolder, 'replace');
        return false;
    }
    if (succeeded) savePreferences({ album: currentFolder });
    if (succeeded !== false && historyMode !== 'none' && folder !== previousFolder) {
        updateFolderHistory(folder, historyMode, { keepUrl });
    }
    return succeeded !== false;
}

// Called from loadGallery's publishDiscovered instead of renderGridView()
// directly. Progressive discovery only ever adds files — the `discovered`
// Set it publishes from never shrinks — so mediaFiles is always
// previousMediaFiles plus new entries, though sorting can interleave those
// new entries anywhere (filename mode re-sorts the whole preview on every
// publish). Appending the tail without touching existing DOM tiles is only
// correct if every already-rendered index is unchanged between the old and
// new arrays — checked directly here rather than re-deriving it from sort
// rules, so this stays correct regardless of sort mode or future changes to
// how previews are ordered.
function formatVideoDuration(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
    const total = Math.floor(value);
    const seconds = total % 60;
    const minutes = Math.floor(total / 60) % 60;
    const hours = Math.floor(total / 3600);
    return hours
        ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
        : `${Math.floor(total / 60)}:${String(seconds).padStart(2, '0')}`;
}

function describeVideoDuration(value) {
    const total = Math.floor(value);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    const seconds = total % 60;
    const parts = [];
    if (hours) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
    if (minutes) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
    if (seconds || !parts.length) parts.push(`${seconds} second${seconds === 1 ? '' : 's'}`);
    return parts.join(' ');
}

function updateGridView(previousMediaFiles) {
    const session = gridSession;
    if (!session?.appendTiles || session.folder !== currentFolder || session.mode !== galleryViewMode ||
        !isGridViewActive || !gridVirtualizer || mediaFiles.length <= previousMediaFiles.length) {
        renderGridView();
        return;
    }
    const boundary = Math.min(gridVirtualizer.end, previousMediaFiles.length);
    for (let i = 0; i < boundary; i++) {
        if (previousMediaFiles[i] !== mediaFiles[i]) { renderGridView(); return; }
    }
    session.appendTiles(previousMediaFiles.length, mediaFiles.length);
}

function renderGridView() {
    closePhotoInfo({ resume: false });
    setViewerOptionsOpen(false);
    setGridOptionsOpen(false);
    stopViewerSession();
    const session = startGridSession();
    const returnPosition = !isGridViewActive && gridReturn &&
        gridReturn.folder === currentFolder && gridReturn.view === galleryViewMode ? gridReturn : null;
    let returnTile = null;
    setMediaLoading();
    if (!controlsEnabled) {
        gridViewContainer.style.display = 'none';
        if (mediaFiles.length) enterFullScreenViewer(currentIndex, { automaticPlayback: slideshowPlaying });
        else {
            mediaLoadId++;
            stopSlideshow();
            isGridViewActive = true;
            video.pause();
            viewport.style.display = 'none';
        }
        return;
    }
    mediaLoadId++;
    mediaFailed = false;
    videoErrorOverlay.style.display = 'none';
    isGridViewActive = true;
    if (manualRefreshRequest?.ready && !manualRefreshApplying) {
        void applyPublishedRefresh(manualRefreshRequest.result);
    }
    thumbnailGrid.innerHTML = '';
    const total = mediaFiles.length;
    const albums = galleryViewMode === 'folders' ? subfolders.length : 0;
    gridCount.textContent = galleryViewMode === 'all'
        ? `${total} File${total === 1 ? '' : 's'} • All Folders`
        : `${albums ? `${albums} Album${albums === 1 ? '' : 's'} • ` : ''}${total} File${total === 1 ? '' : 's'}`;

    // Album cards first when browsing by folder.
    const albumCards = new Map();
    const observeAlbum = galleryViewMode === 'folders' ? startAlbumPreviews() : null;
    if (galleryViewMode === 'folders') subfolders.forEach(folder => {
        const item = document.createElement('button');
        item.className = 'grid-item album-card';
        item.type = 'button';
        const albumFolder = currentFolder ? `${currentFolder}/${folder}` : folder;
        item.dataset.albumFolder = albumFolder;
        item.setAttribute('aria-label', `Open album ${folder}`);
        item.innerHTML = `
            <div class="album-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="54" height="54"><path fill="currentColor" d="M10 4H2c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h20c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-10l-2-2z"/></svg>
            </div>
            <div class="album-name">${escapeHtml(folder)}</div>
            <div class="album-subtitle">Open album</div>`;
        item.addEventListener('click', () => navigateToFolder(albumFolder));
        if (activeSource.allowHide && !tvModeEnabled) {
            const card = document.createElement('div');
            card.className = 'album-card-actions';
            const menu = document.createElement('details');
            menu.className = 'album-overflow';
            const toggle = document.createElement('summary');
            toggle.className = 'btn btn-secondary ff-btn ff-btn-icon';
            toggle.textContent = '⋮';
            toggle.setAttribute('aria-label', 'Album options for ' + folder);
            const hide = document.createElement('button');
            hide.className = 'btn btn-secondary album-hide';
            hide.type = 'button';
            hide.textContent = 'Hide folder';
            hide.addEventListener('click', () => {
                menu.open = false;
                confirmHideItem(albumFolder + '/', toggle);
            });
            menu.addEventListener('keydown', event => {
                if (event.key !== 'Escape' || !menu.open) return;
                event.preventDefault();
                menu.open = false;
                toggle.focus();
            });
            menu.appendChild(toggle);
            menu.appendChild(hide);
            item.addEventListener('contextmenu', event => {
                event.preventDefault();
                confirmHideItem(albumFolder + '/', item);
            });
            card.appendChild(item);
            card.appendChild(menu);
            albumCards.set(folder, card);
            thumbnailGrid.appendChild(card);
        } else {
            albumCards.set(folder, item);
            thumbnailGrid.appendChild(item);
        }
        observeAlbum(item);
    });

    const observed = new Map();
    const updateThumbnail = (el, visible) => {
        const state = observed.get(el);
        if (!state) return;
        if (!visible) {
            if (!state.heic && (!el.thumbnailSettled || el.tagName === 'VIDEO') && state.controller) {
                el.resourceActive = false;
                el.cancelDeadline();
                state.controller.abort(); state.controller = null;
                clearMediaSource(el);
                el.classList.remove('thumb-loaded');
            }
            if (state.heic) {
                el.resourceActive = false;
                el.cancelDeadline();
                clearMediaSource(el); state.controller?.abort(); state.controller = null;
                el.classList.remove('thumb-loaded');
                state.video?.thumbnailCleanup?.();
                if (state.video) session.cleanups.delete(state.video.thumbnailCleanup);
                state.video?.remove(); state.video = null;
                if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
                state.objectUrl = null; el.style.display = '';
            }
            return;
        }
        if (state.controller) return;
        el.resourceActive = true;
        const owner = new AbortController();
        state.controller = owner;
        el.thumbnailSettled = false;
        if (el.tagName === 'VIDEO') {
            queueVideoThumbnail(el, state.file, owner.signal);
            return;
        }
        el.queueImageSource = source => queueNativeImageSource(el, source, owner.signal, {
            priority: NATIVE_IMAGE_PRIORITY.grid,
            onStart: el.startDeadline
        });
        if (state.heic) {
            const generated = persistentThumbnailUrl(state.file);
            if (generated) el.queueImageSource(generated);
            else el.onerror?.();
        } else {
            const generated = persistentThumbnailUrl(state.file);
            el.fallbackSrc = generated && !isVideoFile(state.file) ? state.file : null;
            el.queueImageSource(generated || state.file);
        }
    };
    // rootMargin used by both the IntersectionObserver below and the manual
    // catch-up check in createRange() — keep these in sync, they must agree.
    const OBSERVER_LOAD_MARGIN = 300;
    const isWithinLoadMargin = el => {
        const container = gridViewContainer.getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        return rect.bottom >= container.top - OBSERVER_LOAD_MARGIN &&
            rect.top <= container.bottom + OBSERVER_LOAD_MARGIN &&
            rect.right >= container.left - OBSERVER_LOAD_MARGIN &&
            rect.left <= container.right + OBSERVER_LOAD_MARGIN;
    };
    if ('IntersectionObserver' in window) session.observer = new IntersectionObserver(entries => {
        if (session.controller.signal.aborted) return;
        entries.forEach(entry => updateThumbnail(entry.target, entry.isIntersecting));
    }, { root: gridViewContainer, rootMargin: `${OBSERVER_LOAD_MARGIN}px` });
    const observeImage = (el, file, heic = false, item = null) => {
        const state = { file, heic, item, controller: null, video: null, objectUrl: null, cleanup: null };
        state.cleanup = () => {
            state.controller?.abort(); state.video?.thumbnailCleanup?.();
            if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
        };
        observed.set(el, state);
        session.cleanups.add(state.cleanup);
        if (session.observer) session.observer.observe(el);
        else updateThumbnail(el, true);
    };

    const createVideoPreview = (item, file) => {
        const vid = document.createElement('video');
        watchThumbnail(vid, item, true);
        vid.preload = 'none';
        vid.disablePictureInPicture = true;
        vid.muted = true;
        vid.playsInline = true;
        item.mediaElement = vid;
        item.appendChild(vid);
        observeImage(vid, file, false, item);
        return vid;
    };
    const createMediaTile = index => {
        const file = mediaFiles[index];
        const filename = decodeURIComponent(file.split('/').pop());
        const item = document.createElement('button');
        item.className = 'grid-item media-tile';
        item.type = 'button';
        item.dataset.mediaIndex = String(index);
        item.setAttribute('aria-label', `Open ${filename}`);
        if (returnPosition?.file === file) returnTile = item;

        if (isVideoFile(file)) {
            const poster = persistentThumbnailUrl(file);
            if (poster) {
                const img = document.createElement('img');
                watchThumbnail(img, item);
                img.alt = filename;
                img.draggable = false;
                img.decoding = 'async';
                img.generatedFallback = async () => {
                    const state = observed.get(img);
                    if (!state || session.controller.signal.aborted || img.resourceActive === false) return;
                    session.observer?.unobserve?.(img);
                    state.cleanup();
                    session.cleanups.delete(state.cleanup);
                    img.thumbnailCleanup();
                    session.cleanups.delete(img.thumbnailCleanup);
                    observed.delete(img);
                    img.resourceActive = false;
                    img.remove();
                    const vid = createVideoPreview(item, file);
                    if (!session.observer || isWithinLoadMargin(item)) updateThumbnail(vid, true);
                };
                item.mediaElement = img;
                item.appendChild(img);
                observeImage(img, file, false, item);
            } else createVideoPreview(item, file);
            const badge = document.createElement('div');
            badge.className = 'video-badge';
            badge.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>';
            item.appendChild(badge);
            const duration = persistentVideoDurations.get(file);
            const durationText = formatVideoDuration(duration);
            if (durationText) {
                const durationBadge = document.createElement('span');
                durationBadge.className = 'video-duration-badge';
                durationBadge.textContent = durationText;
                durationBadge.setAttribute('aria-hidden', 'true');
                item.classList.add('has-video-duration');
                item.setAttribute('aria-label', `Open ${filename}, duration ${describeVideoDuration(duration)}`);
                item.appendChild(durationBadge);
            }
        } else if (isHeicFile(file)) {
            const imgEl = document.createElement('img');
            watchThumbnail(imgEl, item);
            imgEl.alt = filename;
            imgEl.draggable = false;
            imgEl.decoding = 'async';
            imgEl.dataset.heicSrc = file;
            imgEl.className = 'heic-thumb';
            observeImage(imgEl, file, true, item);
            item.mediaElement = imgEl;
            item.appendChild(imgEl);
            const fallback = document.createElement('div');
            fallback.className = 'heic-fallback';
            fallback.textContent = 'HEIC';
            item.appendChild(fallback);
        } else {
            const imgEl = document.createElement('img');
            watchThumbnail(imgEl, item);
            observeImage(imgEl, file, false, item);
            imgEl.alt = filename;
            imgEl.draggable = false;
            imgEl.loading = 'eager';
            imgEl.decoding = 'async';
            item.mediaElement = imgEl;
            item.appendChild(imgEl);
        }

        const caption = document.createElement('div');
        caption.className = 'grid-item-caption';
        if (galleryViewMode === 'all') {
            let relative = settingsApi.relativeMediaPath(activeSource, file);
            if (currentFolder) {
                const prefix = `${currentFolder}/`;
                if (relative.startsWith(prefix)) relative = relative.slice(prefix.length);
            }
            caption.textContent = relative;
        } else {
            caption.textContent = filename;
        }
        item.appendChild(caption);
        let checkingOriginal = false;
        item.addEventListener('click', async () => {
            if (!mediaFiles.includes(file) || checkingOriginal || session.controller.signal.aborted) return;
            // Generated previews can outlive moved/deleted originals. Verify
            // only on activation, never by probing every tile during a scan.
            if (persistentThumbnailUrl(file)) {
                checkingOriginal = true;
                const availability = await originalAvailability(file, session.controller.signal);
                checkingOriginal = false;
                if (session.controller.signal.aborted) return;
                if (availability === 'gone') { removeConfirmedMedia(file); return; }
            }
            const latest = mediaFiles.indexOf(file);
            if (latest >= 0) enterFullScreenViewer(latest);
        });
        return item;
    };

    const virtualized = mediaFiles.length > GRID_BATCH_SIZE;
    const virtualWindow = document.createElement('div');
    virtualWindow.className = 'virtual-window';
    let topSpacer = null, bottomSpacer = null;
    if (virtualized) {
        topSpacer = document.createElement('div');
        topSpacer.className = 'virtual-spacer';
        topSpacer.setAttribute('aria-hidden', 'true');
        bottomSpacer = document.createElement('div');
        bottomSpacer.className = 'virtual-spacer';
        bottomSpacer.setAttribute('aria-hidden', 'true');
        thumbnailGrid.appendChild(topSpacer);
    }
    thumbnailGrid.appendChild(virtualWindow);
    if (virtualized) thumbnailGrid.appendChild(bottomSpacer);
    const renderedTiles = new Map();
    let renderedStart = 0, renderedEnd = 0;
    const runCleanup = cleanup => {
        if (!cleanup) return;
        session.cleanups.delete(cleanup);
        cleanup();
    };
    const releaseTile = (index, item) => {
        const element = item.mediaElement;
        if (element) {
            const state = observed.get(element);
            session.observer?.unobserve?.(element);
            runCleanup(state?.cleanup);
            runCleanup(element.thumbnailCleanup);
            observed.delete(element);
            element.resourceActive = false;
        }
        if (document.activeElement?.closest?.('.media-tile') === item) item.blur?.();
        item.remove();
        renderedTiles.delete(index);
    };
    const createRange = (start, end) => {
        const fragment = document.createDocumentFragment();
        const created = [];
        for (let index = start; index < end; index++) {
            const item = createMediaTile(index);
            renderedTiles.set(index, item);
            fragment.appendChild(item);
            created.push(item);
        }
        // The elements above are still detached (or only in this fragment) at
        // this point, so getBoundingClientRect() on them now would be
        // meaningless — this must wait until after the caller has actually
        // attached the fragment to the live DOM. requestAnimationFrame fires
        // after the current synchronous script (including that attachment)
        // completes, so by the time this runs the geometry is real.
        if (session.observer) requestAnimationFrame(() => {
            if (session.controller.signal.aborted) return;
            for (const item of created) {
                const element = item.mediaElement;
                if (element && observed.has(element) && !element.resourceActive && isWithinLoadMargin(item)) {
                    updateThumbnail(element, true);
                }
            }
        });
        return fragment;
    };
    // These two scale factors (0.778, 0.667) are the single source of truth
    // shared with styles.css's max-width:900px / max-width:560px breakpoints —
    // change one, change the other, or the CSS grid and this virtualizer's
    // spacer/row-height math will silently disagree on column count.
    const gridMetrics = () => {
        const width = thumbnailGrid.clientWidth || gridViewContainer.clientWidth || 1200;
        const scale = width <= 560 ? 0.667 : width <= 900 ? 0.778 : 1;
        // This is the same fractional minimum used by the CSS minmax() rule,
        // keeping virtual spacer rows aligned with the rendered column count.
        const min = gridTileMinPx * scale;
        const gap = width <= 900 ? 12 : 18;
        const columns = Math.max(1, Math.floor((width + gap) / (min + gap)));
        const card = Math.max(min, (width - gap * (columns - 1)) / columns);
        return { columns, rowHeight: card + gap };
    };
    const estimateSpacerHeight = count => {
        if (!count) return 0;
        const { columns, rowHeight } = gridMetrics();
        return Math.ceil(count / columns) * rowHeight;
    };
    const renderMediaWindow = (start, end, { replace = false } = {}) => {
        const preservedScrollTop = gridViewContainer.scrollTop;
        if (virtualized) {
            topSpacer.hidden = !start;
            topSpacer.style.height = start ? estimateSpacerHeight(start) + 'px' : '0px';
            bottomSpacer.hidden = end >= mediaFiles.length;
            bottomSpacer.style.height = end < mediaFiles.length
                ? estimateSpacerHeight(mediaFiles.length - end) + 'px'
                : '0px';
        }
        const overlaps = !replace && renderedTiles.size && start < renderedEnd && end > renderedStart;
        if (!overlaps) {
            for (const [index, item] of [...renderedTiles]) releaseTile(index, item);
            virtualWindow.replaceChildren(createRange(start, end));
        } else {
            for (const [index, item] of [...renderedTiles]) {
                if (index < start || index >= end) releaseTile(index, item);
            }
            if (start < renderedStart) {
                const prependEnd = Math.min(renderedStart, end);
                virtualWindow.insertBefore(createRange(start, prependEnd), virtualWindow.firstChild);
            }
            if (end > renderedEnd) {
                const appendStart = Math.max(renderedEnd, start);
                virtualWindow.appendChild(createRange(appendStart, end));
            }
        }
        gridViewContainer.scrollTop = preservedScrollTop;
        renderedStart = start;
        renderedEnd = end;
        gridVirtualizer.start = start;
        gridVirtualizer.end = end;
    };
    const targetIndex = returnPosition?.file ? mediaFiles.indexOf(returnPosition.file) : -1;
    const initialStart = targetIndex >= 0
        ? Math.max(0, Math.floor(targetIndex / GRID_BATCH_SIZE) * GRID_BATCH_SIZE - GRID_BATCH_SIZE)
        : 0;
    gridVirtualizer = {
        start: initialStart,
        end: Math.min(mediaFiles.length, initialStart +
            (virtualized ? (targetIndex >= 0 ? GRID_WINDOW_SIZE : GRID_BATCH_SIZE) : mediaFiles.length)),
        jumpToStart() {
            document.activeElement?.closest?.('.grid-item')?.blur?.();
            if (virtualized) renderMediaWindow(0, Math.min(mediaFiles.length, GRID_BATCH_SIZE));
            gridViewContainer.scrollTop = 0;
        },
        jumpToEnd() {
            document.activeElement?.closest?.('.grid-item')?.blur?.();
            if (virtualized) {
                const start = Math.max(0, mediaFiles.length - GRID_WINDOW_SIZE);
                renderMediaWindow(start, mediaFiles.length);
            }
            // Read scrollHeight after replacing the window so one keypress lands
            // at the final geometry instead of relying on scroll anchoring.
            gridViewContainer.scrollTop = gridViewContainer.scrollHeight;
        },
        update() {
            if (!virtualized || !isGridViewActive || session.controller.signal.aborted) return;
            const { columns, rowHeight } = gridMetrics();
            const localTop = Math.max(0, gridViewContainer.scrollTop - (thumbnailGrid.offsetTop || 0));
            const firstVisible = Math.min(mediaFiles.length - 1,
                Math.max(0, Math.floor(localTop / rowHeight) * columns));
            const edgeBuffer = Math.floor(GRID_BATCH_SIZE / 2);
            if (firstVisible >= this.start + edgeBuffer && firstVisible < this.end - edgeBuffer) return;
            let start = Math.max(0,
                Math.floor(firstVisible / GRID_BATCH_SIZE) * GRID_BATCH_SIZE - GRID_BATCH_SIZE);
            start = Math.min(start, Math.max(0, mediaFiles.length - GRID_WINDOW_SIZE));
            const end = Math.min(mediaFiles.length, start + GRID_WINDOW_SIZE);
            if (start !== this.start || end !== this.end) renderMediaWindow(start, end);
        }
    };
    renderMediaWindow(gridVirtualizer.start, gridVirtualizer.end);

    session.reorderAlbums = () => {
        const fragment = document.createDocumentFragment();
        for (const folder of subfolders) fragment.appendChild(albumCards.get(folder));
        thumbnailGrid.insertBefore(fragment, topSpacer || virtualWindow);
    };
    session.reorderMedia = () => {
        renderMediaWindow(gridVirtualizer.start, gridVirtualizer.end, { replace: true });
    };

    // Called by updateGridView() — defined outside this closure — when a
    // progressive-scan publish only ever adds files to the tail of
    // mediaFiles (see updateGridView for the correctness check that
    // guarantees this). Grows the DOM/spacer incrementally instead of the
    // full teardown-and-rebuild this function normally does, so
    // already-rendered, already-loaded thumbnails are left completely
    // untouched — this is what fixes the progressive-scan flicker.
    session.appendTiles = (previousLength, newLength) => {
        if (!virtualized && newLength > GRID_BATCH_SIZE) {
            // This session started small enough to skip virtualization but
            // has now grown past the threshold. That transition needs a
            // full rebuild to correctly re-establish windowing; this only
            // happens once, right after the first small progressive batch.
            renderGridView();
            return;
        }
        gridCount.textContent = `${newLength} File${newLength === 1 ? '' : 's'} • All Folders`;
        if (!virtualized) {
            virtualWindow.appendChild(createRange(previousLength, newLength));
            gridVirtualizer.end = newLength;
            return;
        }
        if (gridVirtualizer.end < previousLength) {
            // Newest items land below the current window entirely — nothing
            // rendered needs to change, just grow the spacer to represent them.
            const remaining = newLength - gridVirtualizer.end;
            bottomSpacer.hidden = remaining <= 0;
            bottomSpacer.style.height = remaining > 0 ? estimateSpacerHeight(remaining) + 'px' : '0px';
            return;
        }
        // The window's tail already reaches the old end — newest items are
        // visible or about to scroll into view. Grow in place if there's
        // still room under the GRID_WINDOW_SIZE budget (existing tiles
        // untouched). If the window is already at capacity, slide it
        // forward via renderMediaWindow's existing prepend/release logic —
        // the same path scroll-driven updates already use — which only
        // releases tiles at the *front* of the window, farthest from the
        // tail the user is actively scrolled toward.
        const cappedEnd = Math.min(newLength, gridVirtualizer.start + GRID_WINDOW_SIZE);
        if (cappedEnd > gridVirtualizer.end) {
            virtualWindow.appendChild(createRange(gridVirtualizer.end, cappedEnd));
            gridVirtualizer.end = cappedEnd;
            const remaining = newLength - gridVirtualizer.end;
            bottomSpacer.hidden = remaining <= 0;
            bottomSpacer.style.height = remaining > 0 ? estimateSpacerHeight(remaining) + 'px' : '0px';
        } else {
            renderMediaWindow(Math.max(0, newLength - GRID_WINDOW_SIZE), newLength);
        }
    };

    gridViewContainer.style.display = 'flex';
    updateGalleryHeaderLayout();
    sizeOptionsMenu(gridOptionsMenu);
    if (returnPosition) {
        gridViewContainer.scrollTop = returnPosition.scrollTop;
        if (returnTile) {
            const tileRect = returnTile.getBoundingClientRect?.();
            const gridRect = gridViewContainer.getBoundingClientRect?.();
            if (tileRect && gridRect && (tileRect.top < gridRect.top || tileRect.bottom > gridRect.bottom)) {
                returnTile.scrollIntoView({ block: 'nearest', behavior: 'instant' });
            }
            returnTile.focus?.({ preventScroll: true });
            returnTile.classList.add('returned-tile');
            setTimeout(() => returnTile.classList.remove('returned-tile'), 1800);
        }
        gridReturn = null;
    }
    viewport.style.display = 'none';
    $('overlay-header').style.display = 'none';
    navLeft.style.display = 'none';
    navRight.style.display = 'none';
    progressContainer.style.display = 'none';
    helpHint.style.display = 'none';
    video.pause();
    cancelSlideshowTimer();
}

function enterFullScreenViewer(index, { automaticPlayback = false } = {}) {
    if (!mediaFiles.length) return;
    const openingViewer = isGridViewActive;
    if (openingViewer) stopGridSession();
    if (openingViewer && mediaFiles[index]) gridReturn = {
        folder: currentFolder, view: galleryViewMode,
        file: mediaFiles[index], scrollTop: gridViewContainer.scrollTop || 0
    };
    isGridViewActive = false;
    gridViewContainer.style.display = 'none';
    viewport.style.display = 'flex';
    $('overlay-header').style.display = 'flex';
    navLeft.style.display = 'flex';
    navRight.style.display = 'flex';
    progressContainer.style.display = 'block';
    helpHint.style.display = 'block';
    showMedia(index, { automaticPlayback });
    if (shuffleEnabled) {
        ensureShuffleHistory();
        markShuffleSeen(mediaFiles[currentIndex]);
    }
    if (openingViewer) showUI();
}

function showMedia(index, { preservePhotoInfo = false, automaticPlayback = false } = {}) {
    if (!mediaFiles.length) return;
    const keepPhotoInfoOpen = preservePhotoInfo && !photoInfoPanel.hidden;
    if (keepPhotoInfoOpen) {
        exifRequest?.controller.abort();
        exifRequest = null;
    } else closePhotoInfo({ resume: false });
    stopViewerSession();
    const session = { controller: new AbortController(), timer: null, progress: 0,
        videoMode: 'original', videoFallbackAttempted: false, heicFallbackAttempted: false,
        autoplayMuted: false, autoplayRetried: false };
    viewerSession = session;
    const loadId = session.loadId = ++mediaLoadId;
    const isCurrent = () => loadId === mediaLoadId && !isGridViewActive && !session.controller.signal.aborted;
    // A later Play click cannot reauthorize an autoplay attempt made before Pause.
    const pauseVersion = slideshowPauseVersion;
    const tvModeAtLoad = tvModeEnabled;
    const unattendedPlaybackActive = () => slideshowPlaying && slideshowPauseVersion === pauseVersion && tvModeEnabled === tvModeAtLoad;
    const clearWatchdog = () => { clearTimeout(session.timer); session.timer = null; };
    const watch = () => {
        if (session.timer) return;
        session.timer = setTimeout(() => {
            if (isCurrent() && !mediaFailed) showMediaError('timeout', mediaFiles[currentIndex], resilience.timeoutError('Media loading stalled'));
        }, MEDIA_TIMEOUT);
    };
    mediaFailed = false;
    imageReady = false;
    reclassifiedVideoActive = false;
    cancelSlideshowTimer();
    currentIndex = (index + mediaFiles.length) % mediaFiles.length;
    const filepath = session.file = mediaFiles[currentIndex];
    let originalCheck;
    let handlingFailure = false;
    const checkOriginal = () => originalCheck ??= originalAvailability(filepath, session.controller.signal);
    const failMedia = async (kind, error, { verifyOriginal = true } = {}) => {
        if (!isCurrent() || handlingFailure) return;
        handlingFailure = true;
        clearWatchdog();
        const originalHttpError = error?.name === 'HTTPError' && error.url === filepath;
        const canCheck = verifyOriginal && !['AbortError', 'NotAllowedError', 'TimeoutError'].includes(error?.name);
        const gone = canCheck && (originalHttpError ? isGoneStatus(error.status) : await checkOriginal() === 'gone');
        if (!isCurrent()) return;
        if (gone) {
            removeConfirmedMedia(filepath, { advance: slideshowPlaying });
        } else showMediaError(kind, filepath, error);
    };
    const filename = decodeURIComponent(filepath.split('/').pop());
    const displayName = galleryViewMode === 'all'
        ? settingsApi.relativeMediaPath(activeSource, filepath)
        : filename;

    imageRotation = 0;
    resetZoomAndPan();
    applyImageRotation();
    setMediaLoading(isHeicFile(filepath) ? 'Preparing HEIC image…' : isImageFile(filepath) ? 'Loading image…' : 'Loading video…');
    videoErrorOverlay.style.display = 'none';
    img.onload = null; img.onerror = null; img.style.display = 'none'; img.src = '';
    video.onended = null; video.ontimeupdate = null; video.onerror = null;
    video.onwaiting = null; video.onstalled = null; video.oncanplay = null; video.onplaying = null;
    video.style.display = 'none'; video.pause(); video.src = '';
    mediaTitle.textContent = displayName;
    img.alt = filename;
    mediaIndex.textContent = `${currentIndex + 1} / ${mediaFiles.length}`;
    updateMediaActions(filepath, filename);
    if (keepPhotoInfoOpen && !photoInfoPanel.hidden) {
        exifPanelFile = filepath;
        renderPhotoInfoState('Loading photo information…');
        loadPhotoInfo();
    }

    const playVideoSource = (source, livePhoto = false, objectUrl = null, automatic = automaticPlayback) => {
        if (!isCurrent()) { if (objectUrl) URL.revokeObjectURL(objectUrl); return; }
        clearWatchdog();
        img.onload = null; img.onerror = null; img.src = ''; img.style.display = 'none';
        container.classList.remove('grab-mode');
        reclassifiedVideoActive = livePhoto;
        if (livePhoto) {
            mediaTitle.textContent = `${displayName} (Live Photo motion)`;
            updateMediaActions(filepath, filename, true);
        }
        if (objectUrl) session.controller.signal.addEventListener('abort', () => URL.revokeObjectURL(objectUrl), { once: true });
        session.backdropVideoReady = false;
        updateMediaBackdrop();
        video.onloadedmetadata = () => {
            if (!isCurrent() || mediaFailed) return;
            session.backdropVideoReady = true;
            updateMediaBackdrop();
        };
        watch();
        video.src = source;
        video.style.display = 'block';
        video.controls = controlsEnabled && !tvModeEnabled;
        video.muted = !controlsEnabled || userVideoMuted || session.autoplayMuted;
        video.onwaiting = video.onstalled = () => { if (isCurrent() && !mediaFailed && !video.paused) { setMediaLoading('Buffering video…'); watch(); } };
        video.onpause = clearWatchdog;
        video.oncanplay = video.onplaying = () => { if (isCurrent() && !mediaFailed) { clearWatchdog(); setMediaLoading(); } };
        const tryCompatiblePlayback = async ({ automaticFallback = automatic } = {}) => {
            if (!isCurrent() || handlingFailure || session.videoMode !== 'original' || session.videoFallbackAttempted) return false;
            session.videoFallbackAttempted = true;
            session.videoFallbackPending = true;
            btnCompatiblePlayback.hidden = true;
            clearWatchdog();
            const fallback = await videoFallbackUrl(filepath, session.controller.signal, checkOriginal).catch(() => null);
            session.videoFallbackPending = false;
            if (!isCurrent() || !fallback) return false;
            session.videoMode = 'transcoded';
            setMediaLoading('Preparing compatible video…');
            playVideoSource(fallback, livePhoto, null, automaticFallback);
            return true;
        };
        if (session.videoMode === 'original') {
            session.offerCompatiblePlayback = async () => {
                const eligible = await compatibleVideoSource(filepath, session.controller.signal).catch(() => null);
                if (isCurrent()) btnCompatiblePlayback.hidden = !eligible || session.videoFallbackAttempted;
            };
            session.useCompatiblePlayback = async () => {
                if (btnCompatiblePlayback.hidden || session.videoFallbackAttempted) return;
                setViewerOptionsOpen(false);
                btnViewerOptions.focus();
                if (!await tryCompatiblePlayback({ automaticFallback: false }) && isCurrent()) {
                    await failMedia(livePhoto ? 'live-photo' : 'video');
                }
            };
            if (!viewerOptionsMenu.hidden) void session.offerCompatiblePlayback();
        }
        video.onerror = async () => {
            if (!isCurrent() || session.videoFallbackPending || handlingFailure) return;
            const error = video.error;
            if ([3, 4].includes(error?.code) && await tryCompatiblePlayback()) return;
            await failMedia(livePhoto ? 'live-photo' : 'video', error, {
                verifyOriginal: session.videoMode === 'original' && error?.code !== 1
            });
        };
        const playbackMode = session.videoMode;
        const canHandlePlayResult = () => isCurrent() && session.videoMode === playbackMode &&
            !session.videoFallbackPending && !handlingFailure && !mediaFailed && (!automatic || unattendedPlaybackActive());
        const reportPlayFailure = err => {
            // Format errors are handled by MediaError, never inferred from a
            // rejected play() promise (which can simply be autoplay denial).
            if (canHandlePlayResult() && err.name !== 'AbortError' && err.name !== 'NotSupportedError' &&
                (!session.videoFallbackAttempted || err.name === 'NotAllowedError')) return failMedia(livePhoto ? 'live-photo' : 'video', err, {
                    verifyOriginal: session.videoMode === 'original'
                });
        };
        const startedWithSound = !video.muted;
        video.play().catch(err => {
            if (automatic && err.name === 'NotAllowedError' && startedWithSound && !video.muted &&
                !session.autoplayRetried && canHandlePlayResult()) {
                session.autoplayRetried = true;
                session.autoplayMuted = true;
                video.muted = true;
                return video.play().catch(reportPlayFailure);
            }
            reportPlayFailure(err);
        });
        video.onended = () => { if (isCurrent() && slideshowPlaying && !$('hide-media-dialog')?.open) nextSlideshowMedia(); };
        video.ontimeupdate = () => {
            if (!isCurrent()) return;
            if (video.currentTime !== session.progress) { session.progress = video.currentTime; clearWatchdog(); if (!video.paused) watch(); }
            if (slideshowPlaying && video.duration) progressBar.style.width = `${(video.currentTime / video.duration) * 100}%`;
        };
        cancelSlideshowTimer();
        progressBar.style.width = '0%';
    };

    if (isImageFile(filepath)) {
        img.classList.remove('mode-fit', 'mode-original');
        img.classList.add(imageMode === 'fit' ? 'mode-fit' : 'mode-original');
        container.classList.add('grab-mode');
        img.onload = () => {
            if (!isCurrent() || mediaFailed) return;
            clearWatchdog();
            imageReady = true;
            btnRotate.disabled = false;
            const clipboardAvailable = imageClipboardAvailable();
            btnCopyLink.hidden = !showCopyButton || !clipboardAvailable;
            if (btnCopyFilename) btnCopyFilename.hidden = btnCopyLink.hidden;
            btnCopyLink.disabled = !showCopyButton || !clipboardAvailable;
            if (btnCopyFilename) btnCopyFilename.disabled = !showCopyButton || !clipboardAvailable;
            btnCopyLink.title = clipboardAvailable ? 'Copy displayed image' : 'Copy Image requires HTTPS or a trusted local context';
            setMediaLoading();
            img.style.display = 'block'; mediaTitle.textContent = displayName;
            applyImageRotation();
            if (slideshowPlaying) startSlideshowTimer();
            updateMediaBackdrop(true);
        };
        img.onerror = async () => {
            if (!isCurrent()) return;
            if (isHeicFile(filepath)) {
                if (session.heicFallbackAttempted) return failMedia('heic');
                session.heicFallbackAttempted = true;
                clearWatchdog();
                setMediaLoading('Preparing HEIC image…');
                try {
                    // The pool downloads once, sniffs those same bytes, and
                    // converts only a genuine still. No extra range request.
                    const url = await getSpecialImageURL(filepath, session.controller.signal);
                    if (isCurrent()) queueNativeImageSource(img, url, session.controller.signal, {
                        priority: NATIVE_IMAGE_PRIORITY.viewer, onStart: watch
                    });
                } catch (error) {
                    if (!isCurrent() || error.name === 'AbortError') return;
                    if (isQuickTimeReclassification(error)) {
                        const url = URL.createObjectURL(new Blob([error.data], { type: 'video/quicktime' }));
                        playVideoSource(url, true, url);
                    } else await failMedia('heic', error);
                }
                return;
            }
            const sniffed = await sniffContainer(filepath, session.controller.signal).catch(error => {
                if (error.name !== 'AbortError') console.warn('FolderFrame: media sniff failed.', filepath, error);
                return null;
            });
            if (!isCurrent()) return;
            if (sniffed?.container === 'quicktime') playVideoSource(filepath, true);
            else if (sniffed?.container === 'heic') {
                if (session.heicFallbackAttempted) return failMedia('heic');
                session.heicFallbackAttempted = true;
                clearWatchdog();
                setMediaLoading('Preparing HEIC image…');
                try {
                    const url = await getSpecialImageURL(filepath, session.controller.signal);
                    if (isCurrent()) queueNativeImageSource(img, url, session.controller.signal, {
                        priority: NATIVE_IMAGE_PRIORITY.viewer, onStart: watch
                    });
                } catch (error) {
                    if (!isCurrent() || error.name === 'AbortError') return;
                    if (isQuickTimeReclassification(error)) {
                        const url = URL.createObjectURL(new Blob([error.data], { type: 'video/quicktime' }));
                        playVideoSource(url, true, url);
                    } else await failMedia('heic', error);
                }
            } else await failMedia('image', sniffed?.error);
        };

        // Actual native loading is the capability test, including HEIC/HEIF.
        queueNativeImageSource(img, filepath, session.controller.signal, {
            priority: NATIVE_IMAGE_PRIORITY.viewer, onStart: watch
        });
    } else {
        playVideoSource(filepath);
    }
}

function showMediaError(kind, filepath, error) {
    stopViewerSession();
    img.onload = null; img.onerror = null; img.src = '';
    video.onerror = null; video.onwaiting = null; video.onstalled = null;
    video.pause(); video.src = '';
    setMediaLoading();
    mediaFailed = true;
    cancelSlideshowTimer();
    progressBar.style.width = '0%';
    img.style.display = 'none';
    video.pause();
    video.style.display = 'none';
    let title = 'This image could not be opened';
    let message = 'The file may be unavailable, damaged, or in a format this browser cannot display.';
    let guidance = 'Retry after checking your connection, or open the original file to check it. Exporting a new JPEG or PNG copy may help.';
    if (kind === 'live-photo') {
        title = 'This Apple Live Photo motion clip could not be played';
        message = 'This file is QuickTime / HEVC video even though its filename looks like an image. This browser may not support its HEVC codec.';
        guidance = 'Open the original in an Apple-compatible player, or view the matching still image if it is present. Your original file is unchanged.';
    } else if (kind === 'heic' || (isHeicFile(filepath) && kind !== 'video')) {
        title = 'This HEIC / HEIF image could not be opened';
        message = 'FolderFrame could not prepare this image for your browser. The file may use an unsupported HEIC variant or be damaged.';
        guidance = 'Try opening the original in your photo app and exporting a JPEG or PNG copy. Your original file is unchanged.';
        if (error?.message === 'HEIC decoder library did not load') {
            message = 'The HEIC decoder is unavailable.';
            guidance = 'Reload the page. If this continues, check that vendor/heic-to-1.5.2/heic-to.js is hosted with the app and is not blocked.';
        } else if (/HTTP|fetch|network/i.test(error?.message || '')) {
            message = 'The image could not be downloaded.';
            guidance = 'Check your connection and that the file is still available, then retry.';
        }
    } else if (kind === 'video') {
        title = 'This video could not be played';
        message = 'The video format may be unsupported or the file may be unavailable.';
        guidance = 'Open the original in a video player to check it. For broader browser compatibility, export an MP4 copy using H.264 video and AAC audio.';
        if (error?.name === 'NotAllowedError') {
            title = 'Your browser paused video playback';
            message = 'Automatic playback was blocked. This does not mean the video is broken.';
            guidance = 'Choose Retry to start playback with a click. Embedded pages may also need permission to autoplay.';
        } else if (error?.code === 2) {
            message = 'The video download was interrupted by a network error.';
            guidance = 'Check your connection and that the file is still available, then retry.';
        } else if (error?.code === 1) {
            message = 'Video loading was interrupted.';
            guidance = 'Choose Retry to load the video again.';
        } else if (error?.code === 3) {
            message = 'The browser could not decode the video. Its codec may be unsupported, or the file may be damaged.';
        }
    }
    if (error?.name === 'TimeoutError') {
        title = 'Media took too long to load';
        message = error.message;
        guidance = 'Check your connection and retry. If HEIC processing remains stalled, reload the page. Other supported media can still play.';
    }
    $('media-error-title').textContent = title;
    $('media-error-filename').textContent = decodeURIComponent(filepath.split('/').pop());
    videoErrorText.textContent = message;
    videoErrorFfmpeg.textContent = guidance;
    $('media-error-original').href = filepath;
    $('btn-next-media-error').disabled = mediaFiles.length < 2;
    mediaTitle.textContent = decodeURIComponent(filepath.split('/').pop());
    videoErrorOverlay.style.display = 'flex';
    scheduleErrorAdvance();
    if (!slideshowPlaying) showUI();
}

function scheduleErrorAdvance() {
    if (!photoInfoPanel.hidden || $('hide-media-dialog')?.open) return;
    cancelSlideshowTimer();
    $('media-error-status').textContent = slideshowPlaying
        ? (mediaFiles.length > 1 ? 'Slideshow continues: skipping this file in 3 seconds.' : 'Slideshow continues: retrying this file in 3 seconds.')
        : 'Choose Retry or another file. Press Play to continue the slideshow.';
    if (!slideshowPlaying || !mediaFailed || isGridViewActive) return;
    const loadId = mediaLoadId;
    slideshowTimer = setTimeout(() => {
        slideshowTimer = null;
        if (slideshowPlaying && mediaFailed && !isGridViewActive && loadId === mediaLoadId) nextSlideshowMedia();
    }, 3000);
}

function clearShuffleHistory() {
    shuffleHistory = [];
    shuffleHistoryIndex = -1;
}

function resetShuffleHistory() {
    const current = mediaFiles[currentIndex];
    shuffleHistory = current ? [current] : [];
    shuffleHistoryIndex = current ? 0 : -1;
}

function reconcileShuffleHistory({ keepHistoryPosition = false } = {}) {
    if (!shuffleEnabled || !mediaFiles.length) {
        clearShuffleHistory();
        shuffleRound = null;
        return;
    }
    if (!shuffleRound || shuffleRound.source !== activeSource || shuffleRound.folder !== currentFolder ||
        shuffleRound.view !== galleryViewMode) {
        if (shuffleRound) clearShuffleHistory();
        shuffleRound = { source: activeSource, folder: currentFolder, view: galleryViewMode,
            listing: null, started: false, seen: new Set(), remaining: [], indices: new Map() };
    }
    const round = shuffleRound;
    if (round.listing === mediaFiles) return;
    round.listing = mediaFiles;
    round.indices.clear();
    for (let index = 0; index < mediaFiles.length; index++) round.indices.set(mediaFiles[index], index);
    for (const file of round.seen) if (!round.indices.has(file)) round.seen.delete(file);
    round.remaining = [];
    for (const file of round.indices.keys()) if (!round.seen.has(file)) round.remaining.push(file);

    const current = mediaFiles[currentIndex];
    const previousHistory = shuffleHistory;
    const previousIndex = shuffleHistoryIndex;
    let retainedIndex = -1;
    let predecessorIndex = -1;
    shuffleHistory = [];
    previousHistory.forEach((file, index) => {
        if (!round.indices.has(file)) return;
        if (index < previousIndex) predecessorIndex = shuffleHistory.length;
        if (index === previousIndex) retainedIndex = shuffleHistory.length;
        shuffleHistory.push(file);
    });
    if (retainedIndex >= 0) {
        shuffleHistoryIndex = retainedIndex;
    } else if (keepHistoryPosition) {
        // Next replays the first surviving entry after the removed photo.
        shuffleHistoryIndex = predecessorIndex;
    } else if (current && shuffleHistory.includes(current)) {
        shuffleHistoryIndex = shuffleHistory.lastIndexOf(current);
    } else {
        resetShuffleHistory();
    }
}

function ensureShuffleHistory() {
    reconcileShuffleHistory();
    const current = mediaFiles[currentIndex];
    if (shuffleHistory[shuffleHistoryIndex] !== current) {
        resetShuffleHistory();
        markShuffleSeen(current);
    } else if (shuffleRound && !shuffleRound.started) markShuffleSeen(current);
}

function takeShufflePick(round, index) {
    const file = round.remaining[index];
    round.remaining[index] = round.remaining.at(-1);
    round.remaining.pop();
    round.started = true;
    round.seen.add(file);
    return file;
}

function markShuffleSeen(file) {
    if (!shuffleRound || shuffleRound.seen.has(file)) return;
    const index = shuffleRound.remaining.indexOf(file);
    if (index >= 0) takeShufflePick(shuffleRound, index);
}

function showShuffleHistoryEntry(options) {
    const file = shuffleHistory[shuffleHistoryIndex];
    const index = shuffleRound?.indices.get(file);
    if (index !== undefined) showMedia(index, options);
}

function nextShuffledFile() {
    ensureShuffleHistory();
    return advanceShuffleHistory(mediaFiles[currentIndex]);
}

function advanceShuffleHistory(previousFile) {
    if (shuffleHistoryIndex < shuffleHistory.length - 1) {
        return shuffleHistory[++shuffleHistoryIndex];
    }
    const round = shuffleRound;
    if (!round) return;
    const startingRound = round.remaining.length === 0;
    if (startingRound) {
        round.seen.clear();
        round.remaining = [...round.indices.keys()];
    }
    const lastIndex = round.remaining.length - 1;
    let eligibleCount = round.remaining.length;
    // Put the previous round's final URL last when drawing the first new pick.
    // It stays eligible for every subsequent draw in this round.
    if (startingRound && lastIndex > 0) {
        const previous = round.remaining.indexOf(previousFile);
        if (previous >= 0) {
            round.remaining[previous] = round.remaining[lastIndex];
            round.remaining[lastIndex] = previousFile;
            eligibleCount--;
        }
    }
    const index = Math.floor(Math.random() * eligibleCount);
    const next = takeShufflePick(round, index);
    shuffleHistory.push(next);
    if (shuffleHistory.length > SHUFFLE_HISTORY_LIMIT) shuffleHistory.shift();
    shuffleHistoryIndex = shuffleHistory.length - 1;
    return next;
}

function nextMedia(options) {
    if (!shuffleEnabled || mediaFiles.length <= 1) return showMedia(currentIndex + 1, options);
    if (nextShuffledFile()) showShuffleHistoryEntry(options);
}

function prevMedia({ preservePhotoInfo = false } = {}) {
    if (!shuffleEnabled || mediaFiles.length <= 1) return showMedia(currentIndex - 1, { preservePhotoInfo });
    ensureShuffleHistory();
    if (shuffleHistoryIndex <= 0) return;
    shuffleHistoryIndex--;
    showShuffleHistoryEntry({ preservePhotoInfo });
}

function nextSlideshowMedia() { nextMedia({ automaticPlayback: true }); }

function setShuffleEnabled(enabled) {
    const changed = shuffleEnabled !== enabled;
    shuffleEnabled = enabled;
    if (changed) {
        clearShuffleHistory();
        shuffleRound = null;
        if (enabled && !isGridViewActive) ensureShuffleHistory();
    }
}

function toggleShuffle() {
    setShuffleEnabled(!shuffleEnabled);
    updateControlStates();
    savePreferences({ shuffle: shuffleEnabled });
}

// Bake once per item into a small bitmap. The scaled canvas needs no CSS filter
// during playback and never holds another full-size copy of the foreground.
const BACKDROP_LONG_EDGE = 320;
const BACKDROP_FALLBACK_EDGE = 24;
const BACKDROP_DELAY = 32;
const BACKDROP_POSTER_TIMEOUT = 5000;

function drawMediaBackdrop(image, rotation) {
    const context = backdropCanvas.getContext('2d');
    if (!context || !image.naturalWidth || !image.naturalHeight) return false;
    const rotated = rotation % 180 !== 0;
    const canBlur = 'filter' in context;
    const limit = canBlur ? BACKDROP_LONG_EDGE : BACKDROP_FALLBACK_EDGE;
    const scale = Math.min(1, limit / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    backdropCanvas.width = rotated ? height : width;
    backdropCanvas.height = rotated ? width : height;
    try {
        context.save();
        context.imageSmoothingQuality = 'high';
        context.translate(backdropCanvas.width / 2, backdropCanvas.height / 2);
        context.rotate(rotation * Math.PI / 180);
        const shorterEdge = Math.min(width, height);
        const radius = shorterEdge * 0.04;
        // Extend the image past the filter's edge to keep the viewport corners solid.
        const overscan = canBlur ? 1 + 6 * radius / shorterEdge : 1;
        if (canBlur) context.filter = `blur(${radius}px)`;
        context.drawImage(image, -width * overscan / 2, -height * overscan / 2,
            width * overscan, height * overscan);
        context.restore();
        context.fillStyle = 'rgba(0, 0, 0, .46)';
        context.fillRect(0, 0, backdropCanvas.width, backdropCanvas.height);
        return true;
    } catch {
        backdropCanvas.width = backdropCanvas.height = 1;
        return false;
    }
}

function clearMediaBackdrop() {
    const state = viewerSession?.backdrop;
    if (!state) return;
    clearTimeout(state.timer);
    state.cancelPoster?.();
    viewerSession.backdrop = null;
    backdropCanvas.hidden = true;
    backdropCanvas.width = backdropCanvas.height = 1;
}

function loadBackdropPoster(state, paint) {
    const poster = document.createElement('img');
    poster.fetchPriority = 'low';
    poster.decoding = 'async';
    const timeout = setTimeout(() => finish(false), BACKDROP_POSTER_TIMEOUT);
    const finish = loaded => {
        if (!state.cancelPoster) return;
        state.cancelPoster = null;
        clearTimeout(timeout);
        poster.onload = poster.onerror = null;
        if (loaded) paint(poster);
        poster.removeAttribute('src');
    };
    state.cancelPoster = () => finish(false);
    poster.onload = () => finish(true);
    poster.onerror = () => finish(false);
    poster.src = state.key;
}

function updateMediaBackdrop(resize = false) {
    const session = viewerSession;
    if (!session) return;
    if (resize && session.backdrop) session.backdrop.width = session.backdrop.height = 0;
    const photo = isPhotoActive();
    if (blurredBackground === 'off' || isGridViewActive || mediaFailed ||
        (!photo && blurredBackground !== 'all')) {
        clearMediaBackdrop();
        return;
    }
    if (imageMode !== 'fit' || (photo ? !imageReady : !session.backdropVideoReady)) {
        if (session.backdrop) {
            session.backdrop.needed = false;
            backdropCanvas.hidden = true;
        }
        return;
    }

    let key = imageRotation;
    if (!photo) {
        if (runtimeDiscoveryMode === 'pending') {
            // Keep the current poster through refresh, or use one already discovered for this video.
            key = session.backdrop?.key ?? persistentThumbnailUrls.get(session.file);
            if (!key && scanSession?.directoryFolders?.size && !scanSession.signal.aborted) {
                const relative = settingsApi.relativeMediaPath(activeSource, session.file);
                if (relative && scanSession.directoryFolders.has(parentFolder(relative))) {
                    key = persistentThumbnailUrl(session.file);
                }
            }
        } else {
            // Directory sources can use the same thumbnail convention as the grid.
            key = persistentThumbnailUrls.has(session.file) || runtimeDiscoveryMode === 'directory'
                ? persistentThumbnailUrl(session.file) : null;
        }
        if (!key || key === session.file || isVideoFile(new URL(key).pathname)) {
            clearMediaBackdrop();
            return;
        }
    }
    if (session.backdrop?.key !== key) clearMediaBackdrop();
    const state = session.backdrop ??= { key, timer: null, attempted: false, painted: false };
    if (!state.width || !state.height) {
        state.width = viewport.clientWidth;
        state.height = viewport.clientHeight;
    }
    let width = photo ? img.naturalWidth : video.videoWidth;
    let height = photo ? img.naturalHeight : video.videoHeight;
    if (photo && imageRotation % 180) [width, height] = [height, width];
    const scale = Math.min(state.width / width, state.height / height) * (photo ? zoom : 1);
    const coversViewport = width * scale >= state.width + (photo ? 2 * Math.abs(panX) : 0) - 1 &&
        height * scale >= state.height + (photo ? 2 * Math.abs(panY) : 0) - 1;
    state.needed = Boolean(width && height && state.width && state.height && !coversViewport);
    const hide = !state.needed || !state.painted;
    if (backdropCanvas.hidden !== hide) backdropCanvas.hidden = hide;
    if (!state.needed || state.attempted || state.timer !== null) return;

    const current = () => session === viewerSession && session.loadId === mediaLoadId &&
        session.backdrop === state && !session.controller.signal.aborted;
    // Give the foreground a paint opportunity before doing decorative work.
    state.timer = setTimeout(() => {
        state.timer = null;
        if (!current() || !state.needed) return;
        state.attempted = true;
        const paint = image => {
            if (!current()) return;
            if (!state.needed) { state.attempted = false; return; }
            state.painted = drawMediaBackdrop(image, photo ? key : 0);
            backdropCanvas.hidden = !state.painted;
        };
        if (photo) paint(img);
        else loadBackdropPoster(state, paint);
    }, BACKDROP_DELAY);
}

function applyTransform() {
    container.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
    const changed = zoom !== 1.0 || panX !== 0 || panY !== 0;
    btnResetZoom.disabled = !changed;
    container.classList.toggle('grabbing-mode', changed);
    if (blurredBackground !== 'off') updateMediaBackdrop();
}
function resetZoomAndPan() { cancelTouchGesture(); zoom = 1.0; panX = 0; panY = 0; applyTransform(); }
function applyImageRotation() {
    let fitScale = 1;
    if (imageRotation % 180 && imageMode === 'fit' && img.naturalWidth && img.naturalHeight &&
        viewport.clientWidth && viewport.clientHeight) {
        // img.clientWidth/clientHeight under mode-fit's width:100%/height:100%
        // just report the container box, not the actual letterboxed photo
        // size object-fit:contain renders inside it — using the box size
        // here understates (or overstates) how large the rotated image can
        // actually be shown whenever the photo's aspect ratio doesn't match
        // the viewport's, which is nearly always. Compute the real displayed
        // content size from the image's natural dimensions instead, then
        // scale that (swapped, since a 90°/270° rotation swaps footprint
        // width and height) to fit the viewport.
        const contentWidth = Math.min(viewport.clientWidth, viewport.clientHeight * img.naturalWidth / img.naturalHeight);
        const contentHeight = contentWidth * img.naturalHeight / img.naturalWidth;
        // Do not cap this at 1: rotating a portrait into landscape leaves room
        // to enlarge the content while it still fits entirely in the viewport.
        fitScale = Math.min(viewport.clientWidth / contentHeight, viewport.clientHeight / contentWidth);
    }
    img.style.transform = `rotate(${imageRotation}deg) scale(${fitScale})`;
    img.style.transformOrigin = 'center center';
    btnRotate.setAttribute('aria-label', `Rotate photo clockwise. Current rotation: ${imageRotation} degrees`);
    btnRotate.title = `Rotate photo 90° clockwise (currently ${imageRotation}°)`;
}
function rotateImage() {
    if (!isPhotoActive() || mediaFailed) return;
    imageRotation = (imageRotation + 90) % 360;
    resetZoomAndPan();
    applyImageRotation();
}

function applyViewerImageSizing() {
    if (isPhotoActive()) {
        img.classList.remove('mode-fit', 'mode-original');
        img.classList.add(imageMode === 'fit' ? 'mode-fit' : 'mode-original');
        resetZoomAndPan();
        applyImageRotation();
    } else if (blurredBackground !== 'off') updateMediaBackdrop();
}

function toggleImageMode() {
    imageMode = imageMode === 'fit' ? 'original' : 'fit';
    updateControlStates();
    applyViewerImageSizing();
    savePreferences({ imageMode });
}

function handleWheel(e) {
    if (!controlsEnabled) return;
    if (mediaFailed) return;
    if (!isPhotoActive()) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const rect = container.getBoundingClientRect();
    const mouseX = e.clientX - rect.left - rect.width / 2;
    const mouseY = e.clientY - rect.top - rect.height / 2;
    const prevZoom = zoom;
    const minZoom = imageMode === 'original' ? 0.1 : 1.0;
    zoom = Math.max(minZoom, Math.min(10.0, zoom * factor));
    if (zoom === 1.0 && imageMode !== 'original') { panX = 0; panY = 0; }
    else {
        panX = mouseX - (mouseX - panX) * (zoom / prevZoom);
        panY = mouseY - (mouseY - panY) * (zoom / prevZoom);
    }
    applyTransform();
}


let confirmHideItem;

function bindHideConfirmation() {
    const dialog = $('hide-media-dialog');
    const confirm = $('btn-hide-confirm'), cancel = $('btn-hide-cancel');
    const deviceScope = $('hide-scope-all'), localScope = $('hide-scope-browser');
    let opened, busy = false;
    confirmHideItem = (path, returnFocus) => {
        if (!controlsEnabled || tvModeEnabled || !activeSource.allowHide || opened) return;
        const source = activeSource;
        const folder = path.endsWith('/');
        const bare = folder ? path.slice(0, -1) : path;
        const previous = { file: !isGridViewActive && mediaFiles[currentIndex], videoPlaying: !isGridViewActive && !video.paused };
        const state = { source, path, folder, previous, returnFocus, session: hiddenLibrary(source).sessionOnly };
        opened = state;
        setViewerOptionsOpen(false);
        if (previous.file) {
            cancelSlideshowTimer();
            video.pause();
            showUI();
            if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        }
        $('hide-media-title').textContent = folder ? 'Hide folder from gallery?' : 'Hide from gallery?';
        $('hide-item-name').textContent = bare.slice(bare.lastIndexOf('/') + 1);
        $('hide-item-parent').textContent = parentFolder(bare) || source.label;
        $('hide-item-help').textContent = folder
            ? 'This folder and its contents will stay on disk. Restore visibility under Options → Hidden Items.'
            : 'The original file will stay on disk. Restore visibility under Options → Hidden Items.';
        $('hide-item-status').textContent = state.session ? 'Browser changes apply for this session.' : '';
        $('hide-scope').hidden = true;
        localScope.checked = true;
        deviceScope.checked = false;
        confirm.textContent = state.session ? 'Hide for this session' : 'Hide';
        confirm.disabled = cancel.disabled = false;
        dialog.showModal();
        cancel.focus?.();
        void resilience.request('./folderframe-api/capabilities', { body: 'json', timeout: 3000, cache: 'no-store' })
            .then(capability => {
                if (opened === state && !busy && capability?.hiddenFiles === true) $('hide-scope').hidden = false;
            }).catch(() => {});
    };
    localScope.onchange = deviceScope.onchange = () => {
        const session = opened?.session && localScope.checked;
        confirm.textContent = session ? 'Hide for this session' : 'Hide';
        $('hide-item-status').textContent = session ? 'Browser changes apply for this session.' : '';
    };
    cancel.onclick = () => { if (!busy) dialog.close(); };
    dialog.oncancel = event => { if (busy) event.preventDefault(); };
    dialog.onclose = () => {
        const state = opened;
        opened = null;
        const previous = state?.previous;
        if (previous?.file && !isGridViewActive) {
            if (slideshowPlaying) setSlideshowPlaying(true);
            else if (previous.file === mediaFiles[currentIndex] && previous.videoPlaying && !isPhotoActive()) {
                video.play().catch(() => {});
            }
        }
        if (!isGridViewActive) resetIdleTimer();
        const focus = state?.returnFocus?.isConnected ? state.returnFocus : isGridViewActive
            ? ($('btn-warning-hidden').hidden ? btnGridOptions : $('btn-warning-hidden')) : btnViewerOptions;
        focus.focus?.({ preventScroll: true });
    };
    confirm.onclick = async () => {
        const state = opened;
        if (!state || busy || activeSource !== state.source || !activeSource.allowHide || tvModeEnabled || !controlsEnabled) return;
        busy = true;
        confirm.disabled = cancel.disabled = true;
        const shared = !$('hide-scope').hidden && deviceScope.checked;
        const { path, source } = state;
        try {
            let undo;
            const removal = { add: [], remove: [path] };
            if (shared) {
                const snapshot = await hiddenEditorRequest();
                const saved = await saveSharedHidden(snapshot.revision, { [source.id]: { add: [path], remove: [] } });
                const added = saved.added?.[source.id];
                if (Array.isArray(added) && added.includes(path)) {
                    undo = () => saveSharedHidden(saved.revision, { [source.id]: removal });
                }
            } else {
                refreshBrowserHidden(source);
                if (hiddenStorage(source).paths.has(path)) {
                    await refreshHiddenGallery();
                } else {
                    const saved = await saveBrowserHidden(source, { add: [path], remove: [] }, state.session);
                    undo = () => saveBrowserHidden(source, removal, state.session, saved);
                }
            }
            dialog.close();
            hiddenFeedback(undo ? (state.folder ? 'Folder hidden.' : 'File hidden.') : 'Item is already hidden.', undo);
        } catch (error) {
            $('hide-item-status').textContent = error.message;
            if (!shared && error.sessionAvailable) {
                state.session = true;
                confirm.textContent = 'Hide for this session';
            }
        } finally {
            busy = false;
            confirm.disabled = cancel.disabled = false;
        }
    };
    $('btn-hide-media').addEventListener('click', () => {
        if (isGridViewActive || !mediaFiles[currentIndex]) return;
        confirmHideItem(settingsApi.relativeMediaPath(activeSource, mediaFiles[currentIndex]), btnViewerOptions);
    });
}

function setupEventListeners() {
    bindHideConfirmation();
    video.addEventListener('volumechange', rememberViewerVideoMute);
    video.addEventListener('resize', () => { if (blurredBackground === 'all') updateMediaBackdrop(); });
    let aboutPlayback = null;
    hiddenOptions = window.FolderFrameOptions?.init({
        browserContext, applyBrowserPreferences, applyDeploymentDefaults,
        hiddenLibrary, knownHiddenPaths, saveBrowserHidden, saveSharedHidden, hiddenEditorRequest,
        libraries: () => galleryConfig.sources,
        onOpen: () => setGridOptionsOpen(false),
        validManifest: validManifestForOptions
    });
    window.addEventListener('storage', async event => {
        if (event.storageArea && event.storageArea !== localStorage) return;
        if (event.key !== null && !event.key?.startsWith('folderframe.hidden:')) return;
        let activeChanged = false;
        for (const source of galleryConfig.sources) {
            if ((event.key === null || hiddenStorage(source).key === event.key) &&
                refreshBrowserHidden(source) && source.id === activeSource.id) activeChanged = true;
        }
        if (activeChanged) await refreshHiddenGallery();
    });
    window.FolderFrameAbout?.init({
        onOpen() {
            aboutPlayback = { playing: slideshowPlaying, videoPlaying: !video.paused,
                file: mediaFiles[currentIndex], grid: isGridViewActive };
            setViewerOptionsOpen(false);
            setGridOptionsOpen(false);
            setSlideshowPlaying(false);
            video.pause();
            showUI();
            if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        },
        onClose() {
            const previous = aboutPlayback;
            aboutPlayback = null;
            if (previous && !previous.grid && !isGridViewActive && previous.file === mediaFiles[currentIndex]) {
                setSlideshowPlaying(previous.playing);
                if (previous.videoPlaying && !isPhotoActive()) video.play().catch(() => {});
            }
            if (!isGridViewActive) resetIdleTimer();
        }
    });
    btnFileSort.addEventListener('click', () => cycleSort(btnFileSort));
    btnFolderSort.addEventListener('click', () => cycleSort(btnFolderSort));
    $('btn-grid-density')?.addEventListener('click', cycleGridDensity);
    $('btn-retry-scan').addEventListener('click', () => {
        if (failedNavigation !== null) { const target = failedNavigation; failedNavigation = null; return navigateToFolder(target); }
        return loadGallery({ forceCacheClear: true });
    });
    $('btn-gallery-home').addEventListener('click', async () => {
        galleryViewMode = 'folders';
        updateControlStates();
        await navigateToFolder('');
        savePreferences({ view: galleryViewMode });
    });
    $('select-source').addEventListener('change', event => {
        const url = new URL(location.href);
        url.searchParams.set('source', event.target.value);
        url.searchParams.set('album', '');
        // A new load prevents old scans, media callbacks, and timers leaking
        // into the next source. Other explicit URL options are preserved.
        location.assign(url.href);
    });
    btnShowGrid.addEventListener('click', renderGridView);
    btnRefreshGrid.addEventListener('click', async () => requestRefresh());
    workerStatusButton.addEventListener('click', () => {
        workerStatusDetails.hidden = !workerStatusDetails.hidden;
        workerStatusButton.setAttribute('aria-expanded', String(!workerStatusDetails.hidden));
    });
    workerStatusReload.addEventListener('click', async event => {
        event.stopPropagation?.();
        const completion = workerCompletionKey(workerStatusLastPayload);
        const loaded = await applyPublishedRefresh(workerStatusLastPayload);
        if (loaded !== false && completion) {
            workerStatusAcknowledgedCompletion = completion;
            if (workerStatusPendingCompletion === completion) workerStatusPendingCompletion = null;
            renderWorkerStatus(workerStatusLastPayload);
            workerStatusDetails.hidden = true;
            workerStatusButton.setAttribute('aria-expanded', 'false');
        }
    });
    btnShuffle.addEventListener('click', toggleShuffle);
    btnAutoRefresh.addEventListener('click', () => { autoRefreshEnabled = !autoRefreshEnabled; updateControlStates(); startAutoRefreshTimer(); savePreferences({ autoRefresh: autoRefreshEnabled }); });
    btnViewMode.addEventListener('click', async () => {
        scanSession?.abort();
        galleryViewMode = galleryViewMode === 'all' ? 'folders' : 'all';
        currentIndex = 0;
        stopSlideshow();
        updateControlStates();
        await loadGallery({ preserveView: false });
        savePreferences({ view: galleryViewMode });
    });
    btnTvMode.addEventListener('click', toggleTvMode);
    navLeft.addEventListener('click', () => prevMedia({ preservePhotoInfo: true }));
    navRight.addEventListener('click', () => nextMedia({ preservePhotoInfo: true }));
    btnRotate.addEventListener('click', rotateImage);
    btnResetZoom.addEventListener('click', resetZoomAndPan);
    btnImageMode.addEventListener('click', toggleImageMode);
    btnCopyLink.addEventListener('click', copyCurrentImage);
    btnCopyFilename?.addEventListener('click', copyCurrentFilename);
    btnPhotoInfo.addEventListener('click', () => {
        if (photoInfoPanel.hidden) openPhotoInfo();
        else closePhotoInfo({ restoreFocus: true });
    });
    btnClosePhotoInfo.addEventListener('click', () => closePhotoInfo({ restoreFocus: true }));
    btnViewerOptions.addEventListener('click', () => setViewerOptionsOpen(viewerOptionsMenu.hidden));
    btnCompatiblePlayback.addEventListener('click', () => void viewerSession?.useCompatiblePlayback?.());
    btnGridOptions.addEventListener('click', () => setGridOptionsOpen(gridOptionsMenu.hidden));
    viewport.addEventListener('wheel', handleWheel, { passive: false });
    viewport.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    viewport.addEventListener('touchstart', handleTouchStart, { passive: false });
    viewport.addEventListener('touchmove', handleTouchMove, { passive: false });
    viewport.addEventListener('touchend', handleTouchEnd);
    viewport.addEventListener('touchcancel', cancelTouchGesture);
    $('overlay-header').addEventListener('focusin', showUI);
    $('overlay-header').addEventListener('focusout', resetIdleTimer);
    btnPlayPause.addEventListener('click', toggleSlideshow);
    selectInterval.addEventListener('change', e => {
        slideshowInterval = Number(e.target.value);
        if (slideshowPlaying && isPhotoActive()) startSlideshowTimer();
        savePreferences({ interval: slideshowInterval });
    });
    btnFullscreen.addEventListener('click', toggleFullscreen);
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    btnRetryWarning.addEventListener('click', () => loadGallery({ preserveView: false, forceCacheClear: true }));
    $('btn-warning-previous').addEventListener('click', () => {
        const target = currentFolder && underHiddenFolder(currentDirectoryUrl()) ? visibleParentFolder(currentFolder)
            : missingFolderRecovery ? missingFolderRecovery.parent : warningReturnFolder;
        if (target !== null) return navigateToFolder(target);
    });
    $('btn-warning-root').addEventListener('click', () => navigateToFolder(''));
    btnCloseVideoError.addEventListener('click', renderGridView);
    $('btn-retry-media-error').addEventListener('click', () => {
        removeCacheEntry(mediaFiles[currentIndex]);
        showMedia(currentIndex);
    });
    $('btn-next-media-error').addEventListener('click', nextMedia);

    window.addEventListener('keydown', e => {
        if ($('about-dialog')?.open || $('options-dialog')?.open || $('hide-media-dialog')?.open || !controlsEnabled) return;
        if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
        if (e.key === 'Escape') {
            const [menu, opener, setOpen] = isGridViewActive
                ? [gridOptionsMenu, btnGridOptions, setGridOptionsOpen]
                : [viewerOptionsMenu, btnViewerOptions, setViewerOptionsOpen];
            if (!menu.hidden) {
                e.preventDefault();
                setOpen(false);
                opener.focus?.();
                return;
            }
        }
        if (e.target?.isContentEditable || e.target?.closest?.('a, select, input, textarea, video, [contenteditable]:not([contenteditable="false"])')) return;
        if (isGridViewActive) {
            if (e.key === 'Escape') {
                if (currentFolder) {
                    e.preventDefault();
                    navigateToFolder(parentFolder(currentFolder));
                }
                return;
            }
            const direction = { ArrowUp: -48, ArrowDown: 48, PageUp: -0.85, PageDown: 0.85 };
            if (!['Home', 'End', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(e.key)) return;
            e.preventDefault();
            if (e.key === 'Home') gridVirtualizer?.jumpToStart?.() ?? (gridViewContainer.scrollTop = 0);
            else if (e.key === 'End') gridVirtualizer?.jumpToEnd?.() ?? (gridViewContainer.scrollTop = gridViewContainer.scrollHeight);
            else {
                const value = direction[e.key];
                gridViewContainer.scrollTop = Math.max(0, Math.min(gridViewContainer.scrollHeight,
                    gridViewContainer.scrollTop + (Math.abs(value) < 1 ? value * gridViewContainer.clientHeight : value)));
            }
            $('btn-back-to-top').hidden = gridViewContainer.scrollTop < 320;
            gridVirtualizer?.update();
            return;
        }
        const key = e.key.toLowerCase();
        if (!['arrowleft', 'arrowright', ' ', 'enter', 's', 'f', 't', 'r', 'g', 'escape'].includes(key)) return;
        // Enter and Space activate the focused button through the browser.
        if ((key === ' ' || key === 'enter') && e.target?.closest?.('button')) return;
        e.preventDefault();
        if (e.repeat && key !== 'arrowleft' && key !== 'arrowright') return;
        const browsingWithArrows = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
        if (e.key === 'ArrowLeft') prevMedia({ preservePhotoInfo: true });
        if (e.key === 'ArrowRight') nextMedia({ preservePhotoInfo: true });
        if (e.key === ' ') toggleSlideshow();
        if (e.key === 'Enter') toggleImageMode();
        if (e.key.toLowerCase() === 's') toggleShuffle();
        if (e.key.toLowerCase() === 'f') toggleFullscreen();
        if (e.key.toLowerCase() === 't') toggleTvMode();
        if (e.key.toLowerCase() === 'r') rotateImage();
        if (e.key === 'Escape' && !photoInfoPanel.hidden) {
            closePhotoInfo({ restoreFocus: true });
            return;
        }
        if (e.key.toLowerCase() === 'g' || e.key === 'Escape') renderGridView();
        // Arrow browsing must not keep waking or extending the viewer chrome.
        // Pointer movement remains the normal way to reveal hidden controls.
        if (!browsingWithArrows) resetIdleTimer();
    });

    window.addEventListener('mousemove', () => { if (!isGridViewActive) resetIdleTimer(); });
    let resizeFrame = null;
    window.addEventListener('resize', () => {
        if (resizeFrame) return;
        resizeFrame = requestAnimationFrame(() => {
            resizeFrame = null;
            updateGalleryHeaderLayout();
            updatePhotoInfoPlacement();
            updatePhotoInfoAvailability();
            sizeOptionsMenu(gridOptionsMenu);
            sizeOptionsMenu(viewerOptionsMenu);
            if (!isGridViewActive && isPhotoActive()) applyImageRotation();
            if (blurredBackground !== 'off') updateMediaBackdrop(true);
        });
    });
    window.addEventListener('click', event => {
        if ($('about-dialog')?.open || $('options-dialog')?.open) return;
        if (!event.target?.closest?.('#viewer-options')) setViewerOptionsOpen(false);
        if (!photoInfoPanel.hidden && !event.target?.closest?.('#photo-info-panel, #btn-photo-info, #viewer-options, #nav-left, #nav-right')) {
            closePhotoInfo();
        }
        if (!event.target?.closest?.('#grid-options')) setGridOptionsOpen(false);
        if (!isGridViewActive) resetIdleTimer();
    });
    window.addEventListener('touchstart', () => { if (!isGridViewActive) resetIdleTimer(); });
    gridViewContainer.addEventListener('scroll', () => {
        $('btn-back-to-top').hidden = gridViewContainer.scrollTop < 320;
        gridVirtualizer?.update();
    }, { passive: true });
    $('btn-back-to-top').addEventListener('click', () => {
        if (gridViewContainer.scrollTo) gridViewContainer.scrollTo({ top: 0, behavior: 'smooth' });
        else gridViewContainer.scrollTop = 0;
    });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) stopWorkerStatusPolling();
        else {
            requestAutomaticRefresh();
            startWorkerStatusPolling();
        }
    });
}

function isAutomaticRefreshEffective() {
    return autoRefreshEnabled && !isPublishedManifestActive();
}

function clearAutoRefreshTimer() {
    autoRefreshGeneration++;
    if (autoRefreshTimer) clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
}

function requestAutomaticRefresh(generation = autoRefreshGeneration) {
    if (generation !== autoRefreshGeneration || !isAutomaticRefreshEffective()) return false;
    if (!document.hidden) loadGallery({ preserveView: true, silent: true, automatic: true });
    return true;
}

function reconcileAutoRefreshTimer() {
    if (!isAutomaticRefreshEffective()) {
        if (autoRefreshTimer) clearAutoRefreshTimer();
        return;
    }
    if (autoRefreshTimer) return;
    const generation = ++autoRefreshGeneration;
    autoRefreshTimer = setInterval(() => requestAutomaticRefresh(generation), refreshInterval * 1000);
}

function setRuntimeDiscoveryMode(mode) {
    const changed = runtimeDiscoveryMode !== mode;
    runtimeDiscoveryMode = mode;
    if (changed) updateControlStates();
    renderWorkerStatus(workerStatusLastPayload);
    reconcileAutoRefreshTimer();
}

function startAutoRefreshTimer() {
    reconcileAutoRefreshTimer();
}

async function toggleTvMode() {
    closePhotoInfo({ resume: false });
    tvModeEnabled = !tvModeEnabled;
    video.controls = controlsEnabled && !tvModeEnabled;
    if (tvModeEnabled) {
        stopWorkerStatusPolling();
        renderWorkerStatus(workerStatusLastPayload);
        if (imageMode !== 'fit') {
            imageMode = 'fit';
            if (!isGridViewActive) applyViewerImageSizing();
        }
        setShuffleEnabled(true);
        autoRefreshEnabled = true;
        updateControlStates();
        startAutoRefreshTimer();
        if (mediaFiles.length && isGridViewActive) enterFullScreenViewer(currentIndex);
        if (!slideshowPlaying) setSlideshowPlaying(true);
        try {
            if (!document.fullscreenElement) await wrapper.requestFullscreen();
        } catch (err) {
            console.info('Fullscreen was not allowed by the browser:', err);
        }
    } else {
        // Leaving TV mode should return the browser to a normal windowed,
        // paused viewer state.
        setSlideshowPlaying(false);
        video.pause();
        progressBar.style.width = '0%';

        try {
            if (document.fullscreenElement) await document.exitFullscreen();
        } catch (err) {
            console.info('Could not exit fullscreen:', err);
        }

        updateControlStates();
        showUI();
        startWorkerStatusPolling();
    }
}

function handleMouseDown(e) {
    if (!controlsEnabled) return;
    if (mediaFailed) return;
    if (!isPhotoActive()) return;
    if (e.button !== 0) return;
    if (zoom !== 1.0 || imageMode === 'original' || panX !== 0 || panY !== 0) {
        isDragging = true; startX = e.clientX; startY = e.clientY; startPanX = panX; startPanY = panY;
    }
}
function handleMouseMove(e) { if (isDragging) { panX = startPanX + e.clientX - startX; panY = startPanY + e.clientY - startY; applyTransform(); } }
function handleMouseUp() { isDragging = false; }

function handleTouchStart(e) {
    swipeStart = null;
    if (!controlsEnabled) return;
    if (mediaFailed) return;
    if (!isPhotoActive()) return;
    if (e.target?.closest?.('button, a, select, input, video')) return;
    resetIdleTimer();
    if (e.touches.length === 2) {
        isPinching = true; isDragging = false;
        const [t1, t2] = e.touches;
        initialDist = Math.max(1, Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY));
        const midX = (t1.clientX + t2.clientX) / 2, midY = (t1.clientY + t2.clientY) / 2;
        // Measure in the stationary viewport, never the already-transformed image.
        const rect = viewport.getBoundingClientRect();
        initialMidX = midX - rect.left - rect.width / 2;
        initialMidY = midY - rect.top - rect.height / 2;
        initialZoom = zoom; initialPanX = panX; initialPanY = panY;
    } else if (e.touches.length === 1 && (zoom !== 1.0 || imageMode === 'original' || panX !== 0 || panY !== 0)) {
        isDragging = true; isPinching = false;
        startX = e.touches[0].clientX; startY = e.touches[0].clientY; startPanX = panX; startPanY = panY;
    } else if (e.touches.length === 1 && imageMode === 'fit' && zoom === 1 && !panX && !panY) {
        swipeStart = {
            x: e.touches[0].clientX, y: e.touches[0].clientY,
            id: e.touches[0].identifier, time: performance.now(), axis: null
        };
    }
}

function handleTouchMove(e) {
    if (!controlsEnabled) return;
    if (mediaFailed) return;
    if (!isPhotoActive()) return;
    if (isPinching && e.touches.length === 2) {
        e.preventDefault();
        const [t1, t2] = e.touches;
        const dist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
        const factor = dist / initialDist;
        const minZoom = imageMode === 'original' ? 0.1 : 1.0;
        zoom = Math.max(minZoom, Math.min(10.0, initialZoom * factor));
        if (zoom === 1.0 && imageMode !== 'original') { panX = 0; panY = 0; }
        else {
            panX = initialMidX - (initialMidX - initialPanX) * (zoom / initialZoom);
            panY = initialMidY - (initialMidY - initialPanY) * (zoom / initialZoom);
            const midX = (t1.clientX + t2.clientX) / 2, midY = (t1.clientY + t2.clientY) / 2;
            const rect = viewport.getBoundingClientRect();
            panX += (midX - rect.left - rect.width / 2) - initialMidX;
            panY += (midY - rect.top - rect.height / 2) - initialMidY;
        }
        applyTransform();
    } else if (isDragging && e.touches.length === 1) {
        e.preventDefault();
        panX = startPanX + e.touches[0].clientX - startX;
        panY = startPanY + e.touches[0].clientY - startY;
        applyTransform();
    } else if (swipeStart && e.touches.length === 1) {
        const touch = Array.from(e.touches).find(candidate => candidate.identifier === swipeStart.id);
        if (!touch) return;
        const dx = touch.clientX - swipeStart.x, dy = touch.clientY - swipeStart.y;
        if (!swipeStart.axis && Math.max(Math.abs(dx), Math.abs(dy)) >= 10) {
            if (dy > 0 && Math.abs(dy) > Math.abs(dx) * 1.15) swipeStart.axis = 'vertical';
            else if (Math.abs(dx) > Math.abs(dy) * 1.15) swipeStart.axis = 'horizontal';
            else swipeStart.axis = 'undecided';
        } else if (swipeStart.axis === 'undecided') {
            if (dy > 0 && Math.abs(dy) > Math.abs(dx) * 1.15) swipeStart.axis = 'vertical';
            else if (Math.abs(dx) > Math.abs(dy) * 1.15) swipeStart.axis = 'horizontal';
        }
        if (swipeStart.axis === 'vertical') {
            e.preventDefault();
            const offset = Math.max(0, dy);
            const visualOffset = offset * 0.86;
            container.classList.add('dismiss-drag');
            container.style.transform = `translateY(${visualOffset}px) scale(${1 - Math.min(0.04, offset / 5000)})`;
            container.style.opacity = String(Math.max(0.45, 1 - offset / 500));
        }
    }
}
function clearDismissVisual(snapBack = false) {
    container.classList.remove('dismiss-drag');
    container.classList.toggle('dismiss-snapback', snapBack);
    container.style.opacity = '';
    applyTransform();
    if (snapBack) setTimeout(() => container.classList.remove('dismiss-snapback'), 180);
}
function cancelTouchGesture(snapBack = false) {
    const hadDismissDrag = swipeStart?.axis === 'vertical';
    isDragging = false; isPinching = false; swipeStart = null;
    if (hadDismissDrag) clearDismissVisual(snapBack);
}
function handleTouchEnd(e) {
    if (e.touches.length === 0) {
        const start = swipeStart;
        const end = Array.from(e.changedTouches || []).find(touch => touch.identifier === start?.id);
        const eligible = controlsEnabled && !mediaFailed && !isGridViewActive && isPhotoActive() &&
            imageMode === 'fit' && zoom === 1 && !panX && !panY && !isPinching && !isDragging;
        if (start && end && eligible) {
            const dx = end.clientX - start.x, dy = end.clientY - start.y;
            const elapsed = Math.max(16, performance.now() - start.time);
            const viewportHeight = viewport.clientHeight || 600;
            const dismissDistance = Math.min(180, Math.max(100, viewportHeight * 0.22));
            const quickDismiss = elapsed >= 40 && dy >= 60 && dy / elapsed >= 0.75;
            if (start.axis === 'vertical' && dy > 0 && (dy >= dismissDistance || quickDismiss)) {
                cancelTouchGesture();
                renderGridView();
                return;
            }
            if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
                if (dx < 0) nextMedia(); else prevMedia();
                resetIdleTimer();
            }
        }
        cancelTouchGesture(start?.axis === 'vertical');
        return;
    }
    if (e.touches.length === 1 && isPinching) {
        isPinching = false;
        isDragging = true;
        startX = e.touches[0].clientX; startY = e.touches[0].clientY;
        startPanX = panX; startPanY = panY;
    }
}

function toggleSlideshow() { setSlideshowPlaying(!slideshowPlaying); }
function setSlideshowPlaying(value) {
    const next = Boolean(value);
    slideshowPlaying = next;
    syncPlayButton();
    if (mediaFailed) {
        scheduleErrorAdvance();
        return;
    }
    if (slideshowPlaying) {
        if (!isPhotoActive()) video.play().catch(() => {});
        else startSlideshowTimer();
    } else stopSlideshow(false);
}
function stopSlideshow(updateButton = true) {
    slideshowPlaying = false;
    slideshowPauseVersion++;
    cancelSlideshowTimer();
    if (!isPhotoActive()) {
        video.pause();
        if (viewerSession) {
            clearTimeout(viewerSession.timer);
            viewerSession.timer = null;
        }
    }
    progressBar.style.width = '0%';
    if (updateButton) syncPlayButton();
}

function cancelSlideshowTimer() {
    if (slideshowTimer) {
        clearTimeout(slideshowTimer);
        slideshowTimer = null;
    }
    if (slideshowAnimationFrame) {
        cancelAnimationFrame(slideshowAnimationFrame);
        slideshowAnimationFrame = null;
    }
}

function startSlideshowTimer() {
    if (mediaFailed) { scheduleErrorAdvance(); return; }
    cancelSlideshowTimer();
    if (!imageReady || mediaFailed || isGridViewActive || !photoInfoPanel.hidden || $('hide-media-dialog')?.open) return;
    slideProgress = 0;
    progressBar.style.width = '0%';

    const duration = slideshowInterval * 1000;
    slideshowStartedAt = performance.now();

    const tick = (now) => {
        if (!slideshowPlaying || !isPhotoActive()) {
            slideshowAnimationFrame = null;
            return;
        }

        const elapsed = now - slideshowStartedAt;
        const percent = Math.min(100, (elapsed / duration) * 100);
        slideProgress = percent;
        progressBar.style.width = `${percent}%`;

        if (elapsed >= duration) {
            slideshowAnimationFrame = null;
            nextSlideshowMedia();
        } else {
            slideshowAnimationFrame = requestAnimationFrame(tick);
        }
    };

    slideshowAnimationFrame = requestAnimationFrame(tick);
}

function handleFullscreenChange() {
    updateFullscreenButton();
    if (blurredBackground !== 'off') updateMediaBackdrop(true);
    if (!document.fullscreenElement && tvModeEnabled) {
        tvModeEnabled = false;
        stopSlideshow();
        video.pause();
        video.controls = controlsEnabled;
        updateControlStates();
        showUI();
        startWorkerStatusPolling();
    }
}

function updateFullscreenButton() {
    const label = btnFullscreen.querySelector('.button-label');
    const isFullscreen = Boolean(document.fullscreenElement);
    if (label) label.textContent = isFullscreen ? 'Exit Full' : 'Full';
    btnFullscreen.setAttribute('aria-pressed', String(isFullscreen));
    btnFullscreen.title = isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen';
}

async function toggleFullscreen() {
    try {
        if (!document.fullscreenElement) await wrapper.requestFullscreen();
        else await document.exitFullscreen();
    } catch (err) {
        console.log('Fullscreen blocked:', err);
    }
}

function showUI() {
    if (!controlsEnabled) return;
    if (isGridViewActive) return;
    uiVisible = true;
    $('overlay-header').classList.remove('ui-hidden');
    progressContainer.classList.remove('ui-hidden');
    navLeft.classList.remove('ui-hidden'); navRight.classList.remove('ui-hidden');
    helpHint.classList.remove('ui-hidden');
    document.body.classList.remove('cursor-hidden');
    resetIdleTimer();
}
function hideUI() {
    if ($('about-dialog')?.open || $('options-dialog')?.open) return;
    if (isGridViewActive || isDragging || isPinching || mediaFailed || !photoInfoPanel.hidden || !viewerOptionsMenu.hidden) return;
    if (document.activeElement?.matches?.(':focus-visible') &&
        document.activeElement?.closest?.('#overlay-header, .nav-arrow')) return;
    uiVisible = false;
    $('overlay-header').classList.add('ui-hidden');
    progressContainer.classList.add('ui-hidden');
    navLeft.classList.add('ui-hidden'); navRight.classList.add('ui-hidden');
    helpHint.classList.add('ui-hidden');
    document.body.classList.add('cursor-hidden');
}
function resetIdleTimer() {
    if ($('about-dialog')?.open || $('options-dialog')?.open) return;
    if (!controlsEnabled) return;
    if (idleTimer) clearTimeout(idleTimer);
    if (isGridViewActive) return;
    if (!uiVisible) {
        uiVisible = true;
        $('overlay-header').classList.remove('ui-hidden');
        progressContainer.classList.remove('ui-hidden');
        navLeft.classList.remove('ui-hidden'); navRight.classList.remove('ui-hidden');
        helpHint.classList.remove('ui-hidden');
        document.body.classList.remove('cursor-hidden');
    }
    if (!photoInfoPanel.hidden || !viewerOptionsMenu.hidden) return;
    idleTimer = setTimeout(hideUI, tvModeEnabled ? 1800 : 3000);
}

function escapeHtml(value) {
    return value.replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[char]);
}
