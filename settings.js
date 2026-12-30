// Configuration and URL handling, shared by the browser and Node tests.
(function (root) {
    'use strict';
    const DEFAULTS = Object.freeze({
        album: '', view: 'folders', sort: 'filename', folderSort: 'filename', sortDateSource: 'mtime', interval: 5, imageMode: 'fit',
        blurredBackground: 'off', shuffle: false, autoRefresh: true, refreshInterval: 120, tvMode: false,
        autoplay: false, rememberPreferences: true, controls: true, showFilenames: true,
        showDownloadButton: true, showCopyButton: true, showButtonLabels: false,
        showExifPanel: true, showGps: true,
        gridDensity: 'comfortable', videoTranscodeFallback: 'auto'
    });
    const GRID_DENSITIES = ['compact', 'comfortable', 'spacious'];
    const SORT_MODES = Object.freeze(['filename', 'filename-desc', 'oldest', 'newest']);
    const BOOLEAN_KEYS = ['shuffle', 'autoRefresh', 'tvMode', 'autoplay', 'rememberPreferences', 'controls', 'showFilenames',
        'showDownloadButton', 'showCopyButton', 'showButtonLabels', 'showExifPanel', 'showGps'];
    const SAVED_KEYS = ['album', 'view', 'sort', 'folderSort', 'interval', 'imageMode', 'blurredBackground', 'shuffle',
        'autoRefresh', 'gridDensity',
        'refreshInterval', 'showFilenames', 'showButtonLabels', 'showDownloadButton', 'showCopyButton',
        'showExifPanel', 'showGps', 'videoTranscodeFallback'];
    const DURATION_KEYS = ['minVideoDurationSeconds', 'maxVideoDurationSeconds'];
    const FILTER_KEYS = ['hideLivePhotoCompanions', ...DURATION_KEYS];
    const DURATION_RANGE_ERROR = 'Minimum video length must not exceed maximum video length when both are enabled.';
    const INTERVALS = [3, 5, 10, 15, 30, 60, 300, 900, 3600];

    function object(value) {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function normalizeAlbum(value) {
        if (typeof value !== 'string' || /[\\\x00-\x1f]/.test(value)) throw new Error('Invalid album path');
        const parts = value.split('/').filter(Boolean);
        if (parts.some(part => part === '.' || part === '..')) throw new Error('Album must stay within its source');
        return parts.join('/');
    }

    function validateSettings(value, sources) {
        if (!object(value)) throw new Error('Settings must be a JSON object');
        const result = {};
        for (const [key, item] of Object.entries(value)) {
            if (BOOLEAN_KEYS.includes(key)) {
                if (typeof item !== 'boolean') throw new Error(`${key} must be true or false`);
            } else if (key === 'source') {
                if (!sources.some(source => source.id === item)) throw new Error(`Unknown source: ${item}`);
            } else if (key === 'album') {
                result.album = normalizeAlbum(item);
                continue;
            } else if (key === 'view') {
                if (!['all', 'folders'].includes(item)) throw new Error('view must be all or folders');
            } else if (key === 'sort' || key === 'folderSort') {
                if (!SORT_MODES.includes(item)) throw new Error(`${key} must be filename, filename-desc, oldest, or newest`);
            } else if (key === 'sortDateSource') {
                if (!['mtime', 'capture'].includes(item)) throw new Error('sortDateSource must be mtime or capture');
            } else if (key === 'imageMode') {
                if (!['fit', 'original'].includes(item)) throw new Error('imageMode must be fit or original');
            } else if (key === 'blurredBackground') {
                if (!['off', 'photos', 'all'].includes(item)) throw new Error('blurredBackground must be off, photos, or all');
            } else if (key === 'videoTranscodeFallback') {
                if (!['auto', 'off'].includes(item)) throw new Error('videoTranscodeFallback must be auto or off');
            } else if (key === 'gridDensity') {
                if (!GRID_DENSITIES.includes(item)) throw new Error('gridDensity must be compact, comfortable, or spacious');
            } else if (key === 'refreshInterval') {
                if (!Number.isInteger(item) || item < 1 || item > 86400) throw new Error('refreshInterval must be an integer from 1 to 86400 seconds');
            } else if (key === 'interval') {
                if (!INTERVALS.includes(item)) throw new Error('interval must be 3, 5, 10, 15, 30, 60, 300, 900, or 3600');
            } else {
                throw new Error(`Unknown setting: ${key}`);
            }
            result[key] = item;
        }
        return result;
    }

    function durationPreferences(preferences) {
        return Object.fromEntries(DURATION_KEYS.filter(key => Object.hasOwn(preferences, key))
            .map(key => [key, preferences[key]]));
    }

    function validDurationRange({ minVideoDurationSeconds = 0, maxVideoDurationSeconds = 0 }) {
        return !minVideoDurationSeconds || !maxVideoDurationSeconds ||
            minVideoDurationSeconds <= maxVideoDurationSeconds;
    }

    function normalizeConfig(raw, pageUrl) {
        if (!object(raw)) throw new Error('Configuration must be a JSON object');
        for (const key of Object.keys(raw)) {
            if (!['sources', 'defaults', 'index', 'embed'].includes(key)) throw new Error(`Unknown configuration section: ${key}`);
        }
        const baseUrl = new URL('./', pageUrl).href;
        const entries = raw.sources === undefined ? [{ id: 'photos', label: 'Photos', path: 'photos/' }] : raw.sources;
        if (!Array.isArray(entries) || !entries.length) throw new Error('sources must be a nonempty array');
        const ids = new Set();
        const sources = entries.map(entry => {
            if (!object(entry) || typeof entry.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(entry.id) || ids.has(entry.id)) {
                throw new Error('Each source needs a unique id using letters, numbers, hyphens, or underscores');
            }
            if (typeof entry.label !== 'string' || !entry.label.trim()) throw new Error('Each source needs a label');
            if (typeof entry.path !== 'string' || !entry.path.trim() || /[\\\x00-\x1f]/.test(entry.path)) throw new Error('Each source needs a web directory path');
            const url = new URL(entry.path, baseUrl);
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
                throw new Error('Source paths must be HTTP(S) directories without credentials, query strings, or fragments');
            }
            if (!url.pathname.endsWith('/')) url.pathname += '/';
            let thumbnailUrl = null;
            if (entry.thumbnailPath !== undefined) {
                if (typeof entry.thumbnailPath !== 'string' || !entry.thumbnailPath.trim() || /[\\\x00-\x1f]/.test(entry.thumbnailPath)) {
                    throw new Error('thumbnailPath must be a web directory path');
                }
                thumbnailUrl = new URL(entry.thumbnailPath, baseUrl);
                if (!['http:', 'https:'].includes(thumbnailUrl.protocol) || thumbnailUrl.username || thumbnailUrl.password ||
                    thumbnailUrl.search || thumbnailUrl.hash) {
                    throw new Error('thumbnailPath must be an HTTP(S) directory without credentials, query strings, or fragments');
                }
                if (!thumbnailUrl.pathname.endsWith('/')) thumbnailUrl.pathname += '/';
            }
            let manifestUrl = null;
            if (entry.manifestPath !== undefined) {
                if (typeof entry.manifestPath !== 'string' || !entry.manifestPath.trim() || /[\\\x00-\x1f]/.test(entry.manifestPath)) {
                    throw new Error('manifestPath must be a web JSON file path');
                }
                manifestUrl = new URL(entry.manifestPath, baseUrl);
                if (!['http:', 'https:'].includes(manifestUrl.protocol) || manifestUrl.username || manifestUrl.password ||
                    manifestUrl.search || manifestUrl.hash || !manifestUrl.pathname.toLowerCase().endsWith('.json')) {
                    throw new Error('manifestPath must be an HTTP(S) JSON file without credentials, query strings, or fragments');
                }
            }
            let workerStatusUrl = null;
            if (entry.workerStatusPath !== undefined) {
                if (typeof entry.workerStatusPath !== 'string' || !entry.workerStatusPath.trim() || /[\\\x00-\x1f]/.test(entry.workerStatusPath)) {
                    throw new Error('workerStatusPath must be a web JSON file path');
                }
                workerStatusUrl = new URL(entry.workerStatusPath, baseUrl);
                if (!['http:', 'https:'].includes(workerStatusUrl.protocol) || workerStatusUrl.username || workerStatusUrl.password ||
                    workerStatusUrl.search || workerStatusUrl.hash || !workerStatusUrl.pathname.toLowerCase().endsWith('.json')) {
                    throw new Error('workerStatusPath must be an HTTP(S) JSON file without credentials, query strings, or fragments');
                }
            }
            let refreshUrl = null;
            if (entry.refreshPath !== undefined) {
                if (typeof entry.refreshPath !== 'string' || !entry.refreshPath.trim() || /[\\\x00-\x1f]/.test(entry.refreshPath)) throw new Error('refreshPath must be a web endpoint path');
                refreshUrl = new URL(entry.refreshPath, baseUrl);
                if (!['http:', 'https:'].includes(refreshUrl.protocol) || refreshUrl.username || refreshUrl.password || refreshUrl.search || refreshUrl.hash || refreshUrl.origin !== new URL(baseUrl).origin) {
                    throw new Error('refreshPath must be a same-origin HTTP(S) endpoint without credentials, query strings, or fragments');
                }
            }
            if (entry.allowHide !== undefined && typeof entry.allowHide !== 'boolean') {
                throw new Error('allowHide must be true or false');
            }
            if (entry.scanCache !== undefined && typeof entry.scanCache !== 'boolean') {
                throw new Error('scanCache must be true or false');
            }
            if (entry.hideLivePhotoCompanions !== undefined && typeof entry.hideLivePhotoCompanions !== 'boolean') {
                throw new Error('hideLivePhotoCompanions must be true or false');
            }
            const durations = {};
            for (const key of DURATION_KEYS) {
                const value = entry[key] === undefined ? 0 : entry[key];
                if (!Number.isFinite(value) || value < 0) {
                    throw new Error(`${key} must be a finite, nonnegative number`);
                }
                durations[key] = value;
            }
            if (!validDurationRange(durations)) throw new Error(DURATION_RANGE_ERROR);
            const discoveryMode = entry.discoveryMode === undefined ? 'auto' : entry.discoveryMode;
            if (!['auto', 'directory', 'manifest'].includes(discoveryMode)) {
                throw new Error('discoveryMode must be auto, directory, or manifest');
            }
            if (discoveryMode === 'manifest' && !manifestUrl) {
                throw new Error('discoveryMode manifest requires manifestPath');
            }
            ids.add(entry.id);
            return { id: entry.id, label: entry.label.trim(), path: entry.path, url: url.href,
                thumbnailPath: entry.thumbnailPath || null, thumbnailUrl: thumbnailUrl?.href || null,
                manifestPath: entry.manifestPath || null, manifestUrl: manifestUrl?.href || null,
                workerStatusPath: entry.workerStatusPath || null, workerStatusUrl: workerStatusUrl?.href || null,
                refreshPath: entry.refreshPath || null, refreshUrl: refreshUrl?.href || null,
                scanCache: entry.scanCache === true, discoveryMode, allowHide: entry.allowHide === true,
                hideLivePhotoCompanions: entry.hideLivePhotoCompanions === true, ...durations };
        });
        return {
            baseUrl, sources,
            defaults: validateSettings(raw.defaults === undefined ? {} : raw.defaults, sources),
            index: validateSettings(raw.index === undefined ? {} : raw.index, sources),
            embed: validateSettings(raw.embed === undefined ? {} : raw.embed, sources)
        };
    }

    function applyLayer(settings, layer) {
        // TV mode is a preset; explicit fields in the same layer take priority.
        const preset = layer.tvMode === true
            ? { imageMode: 'fit', shuffle: true, autoRefresh: true, autoplay: true } : {};
        return { ...settings, ...preset, ...layer };
    }

    function urlSettings(params, sources, warnings) {
        const aliases = { source: 'source', album: 'album', view: 'view', sort: 'sort', folderSort: 'folderSort', sortDate: 'sortDateSource', interval: 'interval',
            imageMode: 'imageMode', blurredBackground: 'blurredBackground', shuffle: 'shuffle', autorefresh: 'autoRefresh',
            tv: 'tvMode', autoplay: 'autoplay', remember: 'rememberPreferences', controls: 'controls', showFilenames: 'showFilenames',
            download: 'showDownloadButton', copy: 'showCopyButton', buttonLabels: 'showButtonLabels',
            exif: 'showExifPanel', gps: 'showGps', density: 'gridDensity',
            videoTranscodeFallback: 'videoTranscodeFallback' };
        const layer = {};
        for (const [param, key] of Object.entries(aliases)) {
            if (!params.has(param)) continue;
            let value = params.get(param);
            try {
                if (BOOLEAN_KEYS.includes(key)) {
                    if (value !== '0' && value !== '1') throw new Error(`${param} must be 0 or 1`);
                    value = value === '1';
                }
                if (key === 'interval') value = Number(value);
                Object.assign(layer, validateSettings({ [key]: value }, sources));
            } catch (error) { warnings.push(`Ignored URL option: ${error.message}`); }
        }
        return layer;
    }

    function validatePreferences(saved, sources) {
        if (!object(saved)) throw new Error('Saved settings must be an object');
        const selected = Object.fromEntries(SAVED_KEYS.filter(key => key in saved).map(key => [key, saved[key]]));
        const result = validateSettings(selected, sources);
        if ('hideLivePhotoCompanions' in saved) {
            if (typeof saved.hideLivePhotoCompanions !== 'boolean') throw new Error('Invalid companion preference');
            result.hideLivePhotoCompanions = saved.hideLivePhotoCompanions;
        }
        for (const key of DURATION_KEYS) {
            if (!(key in saved)) continue;
            const duration = saved[key];
            if (!Number.isFinite(duration) || duration < 0) throw new Error('Invalid duration preference');
            result[key] = duration;
        }
        return result;
    }

    function resolveSettings(config, search, readStored = () => null, session = null) {
        const warnings = [];
        const params = new URLSearchParams(search);
        const profile = params.get('profile') === 'embed' ? 'embed' : 'index';
        if (params.has('profile') && !['index', 'embed'].includes(params.get('profile'))) warnings.push('Unknown profile; using index');
        let settings = { ...DEFAULTS, source: config.sources[0].id, refreshInterval: profile === 'embed' ? 300 : 120, rememberPreferences: profile === 'index' };
        settings = applyLayer(settings, config.defaults);
        settings = applyLayer(settings, config[profile]);
        const overrides = urlSettings(params, config.sources, warnings);
        const source = { ...config.sources.find(item => item.id === (overrides.source || settings.source)) };
        settings.source = source.id;
        const configuredAutoRefresh = [config.defaults, config[profile]].some(layer =>
            Object.prototype.hasOwnProperty.call(layer, 'autoRefresh') || layer.tvMode === true);
        // A published manifest cannot discover changes by rescanning the static
        // host, so periodic refresh is opt-in there. Saved/URL choices below
        // still override this source-aware default.
        const usesManifest = source.discoveryMode !== 'directory' && Boolean(source.manifestUrl);
        if (usesManifest && !configuredAutoRefresh) settings.autoRefresh = false;
        const remember = overrides.rememberPreferences ?? settings.rememberPreferences;
        const preferenceKey = `folderframe.preferences:${config.baseUrl}:${profile}:${source.id}:${source.url}`;
        let preferences = {};
        let storedDurationPreferences = null;
        if (session) {
            preferences = validatePreferences(session, config.sources);
        } else if (remember) {
            try {
                let raw = readStored(preferenceKey);
                // Preserve pre-config preferences only for the original Photos source in index.
                if (!raw && profile === 'index' && source.id === 'photos' && source.url === new URL('photos/', config.baseUrl).href) {
                    const legacy = readStored('gallery.preferences');
                    if (legacy) {
                        const old = JSON.parse(legacy);
                        raw = JSON.stringify({ album: old.folder, view: old.galleryViewMode,
                            interval: old.interval, imageMode: old.imageMode, shuffle: old.shuffle,
                            autoRefresh: old.autoRefresh, tvMode: old.tvMode });
                    }
                }
                if (raw) preferences = validatePreferences(JSON.parse(raw), config.sources);
                // Record the saved values before range validation removes any.
                storedDurationPreferences = durationPreferences(preferences);
            } catch (error) { warnings.push(`Could not load saved preferences: ${error.message}`); }
        }
        // Deployment defaults may have changed since these overrides were saved.
        // Fall back to the valid library range while retaining unrelated preferences.
        const discardedDurationPreferences = [];
        if (!validDurationRange({ ...source, ...preferences })) {
            for (const key of DURATION_KEYS) {
                if (!Object.hasOwn(preferences, key)) continue;
                discardedDurationPreferences.push([key, preferences[key]]);
                delete preferences[key];
            }
        }
        for (const [key, value] of Object.entries(preferences)) {
            if (FILTER_KEYS.includes(key)) source[key] = value;
            else settings[key] = value;
        }
        settings = applyLayer(settings, overrides);
        return { settings, profile, source, preferenceKey, preferences, overrides, warnings,
            discardedDurationPreferences, storedDurationPreferences };
    }

    function directoryUrl(source, folder = '') {
        const album = normalizeAlbum(folder);
        const suffix = album ? album.split('/').map(encodeURIComponent).join('/') + '/' : '';
        return new URL(suffix, source.url).href;
    }

    function mediaUrl(source, folder, filename) {
        if (!filename || /[\/\\]/.test(filename) || ['.', '..'].includes(filename)) throw new Error('Invalid media filename');
        return new URL(encodeURIComponent(filename), directoryUrl(source, folder)).href;
    }

    function relativeMediaPath(source, file) {
        const url = new URL(file);
        const base = new URL(source.url);
        return decodeURIComponent(url.origin === base.origin && url.pathname.startsWith(base.pathname)
            ? url.pathname.slice(base.pathname.length) : url.pathname.split('/').pop());
    }

    function listingEntry(href, requestedUrl) {
        // Only direct children of the requested directory; never follow parents,
        // foreign origins, query/sort links, or absolute links outside the source.
        if (!href || href.startsWith('?') || href.startsWith('#')) return null;
        try {
            const base = new URL(requestedUrl);
            const target = new URL(href, base);
            if (target.origin !== base.origin || target.search || target.hash || !target.pathname.startsWith(base.pathname)) return null;
            const directory = target.pathname.endsWith('/');
            const child = target.pathname.slice(base.pathname.length).replace(/\/$/, '');
            if (!child || child.includes('/')) return null;
            const name = decodeURIComponent(child);
            if (!name || /[\/\\\x00-\x1f]/.test(name) || ['.', '..'].includes(name)) return null;
            return { name, directory };
        } catch { return null; }
    }

    function thumbnailUrl(source, file) {
        if (!source?.thumbnailUrl) return null;
        const relative = relativeMediaPath(source, file);
        if (!relative || relative.startsWith('../')) return null;
        return new URL(relative.split('/').map(encodeURIComponent).join('/') + '.webp', source.thumbnailUrl).href;
    }

    const HIDDEN_PATH_LIMIT = 100000;
    const HIDDEN_BYTE_LIMIT = 8 * 1024 * 1024;

    function hiddenPath(value) {
        if (typeof value !== 'string' || value.length > 4096 || /[\\\x00-\x1f\x7f\ud800-\udfff]/u.test(value) ||
            /^[A-Za-z]:\//.test(value) || value.split('/').some(part => !part || part === '.' || part === '..') ||
            (value.length > 1024 && new TextEncoder().encode(value).length > 4096)) throw new Error('Expected a valid library-relative path.');
        return value;
    }

    function hiddenPathSet(paths) {
        if (!Array.isArray(paths) || paths.length > HIDDEN_PATH_LIMIT) throw new Error('Invalid hidden path list.');
        return new Set(paths.map(hiddenPath));
    }

    function hiddenItemPath(value) {
        const folder = typeof value === 'string' && value.endsWith('/');
        const path = hiddenPath(folder ? value.slice(0, -1) : value);
        return folder ? path + '/' : path;
    }

    function hiddenItems(record) {
        if (!object(record) || Object.keys(record).length !== 2 || !Array.isArray(record.files) || !Array.isArray(record.folders)) {
            throw new Error('Expected separate hidden file and folder arrays.');
        }
        const items = hiddenPathSet(record.files);
        for (const folder of hiddenPathSet(record.folders)) items.add(folder + '/');
        if (items.size > HIDDEN_PATH_LIMIT) throw new Error('The hidden item list is too large.');
        return items;
    }

    function hiddenItemLists(items) {
        const lists = { files: [], folders: [] };
        for (const path of items) {
            if (path.endsWith('/')) lists.folders.push(path.slice(0, -1));
            else lists.files.push(path);
        }
        return lists;
    }

    function hiddenDocument(raw) {
        if (!object(raw) || raw.version !== 1 || !object(raw.sources)) {
            throw new Error('Unsupported or invalid folderframe.hidden.json.');
        }
        const sources = new Map();
        let count = 0;
        for (const [id, paths] of Object.entries(raw.sources)) {
            if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid hidden file library ID.');
            const entries = hiddenItems(paths);
            count += entries.size;
            if (count > HIDDEN_PATH_LIMIT) throw new Error('The hidden file list is too large.');
            sources.set(id, entries);
        }
        return sources;
    }

    function hiddenFileUrl(source, path) {
        return source.url + path.split('/').map(encodeURIComponent).join('/');
    }

    function reviewHiddenPaste(text, knownPaths) {
        if (text.length > HIDDEN_BYTE_LIMIT) throw new Error('The pasted list is too large.');
        const paths = new Set(), names = new Set(), invalid = [], ambiguous = [], unresolved = [];
        for (const line of new Set(text.split(/\r\n|\n|\r/))) {
            if (!line.trim()) continue;
            try {
                const path = hiddenItemPath(line.replace(/\\/g, '/'));
                (path.includes('/') ? paths : names).add(path);
            } catch { invalid.push(line); }
        }
        const matches = new Map();
        if (names.size) {
            for (const path of knownPaths) {
                const name = path.slice(path.lastIndexOf('/') + 1);
                if (!names.has(name)) continue;
                if (!matches.has(name)) matches.set(name, []);
                matches.get(name).push(path);
            }
        }
        for (const name of names) {
            const choices = matches.get(name);
            if (!choices?.length) unresolved.push(name);
            else if (choices.length === 1) paths.add(choices[0]);
            else ambiguous.push({ name, paths: choices });
        }
        return { paths, invalid, ambiguous, unresolved };
    }

    function hiddenEdits(base, draft) {
        return { add: [...draft].filter(path => !base.has(path)), remove: [...base].filter(path => !draft.has(path)) };
    }

    const api = { normalizeConfig, resolveSettings, validateSettings, validatePreferences, directoryUrl, mediaUrl,
        hiddenPath, hiddenItemPath, hiddenItems, hiddenItemLists, hiddenDocument, hiddenFileUrl,
        reviewHiddenPaste, hiddenEdits, HIDDEN_BYTE_LIMIT,
        relativeMediaPath, listingEntry, thumbnailUrl, SORT_MODES, INTERVALS, SAVED_KEYS, FILTER_KEYS, DURATION_KEYS, durationPreferences, validDurationRange, DURATION_RANGE_ERROR };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.FolderFrameSettings = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
