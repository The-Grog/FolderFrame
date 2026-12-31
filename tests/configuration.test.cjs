const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const api = require('../settings.js');
const base = 'https://example.test/frame/index.html';
const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../folderframe.config.json'), 'utf8'));
const normalize = raw => api.normalizeConfig(raw, base);
const normalizeConfigCopy = source => {
    const config = JSON.parse(JSON.stringify(shipped));
    Object.assign(config.sources[0], source);
    return config;
};
function bmff(major, compatible = []) {
    const bytes = Buffer.alloc(16 + compatible.length * 4);
    bytes.writeUInt32BE(bytes.length, 0); bytes.write('ftyp', 4, 'ascii');
    bytes.write(major, 8, 'ascii');
    compatible.forEach((brand, index) => bytes.write(brand, 16 + index * 4, 4, 'ascii'));
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

test('viewer Enter and Space preserve native buttons and still work on the background', async () => {
    const app = await boot();
    vm.runInContext("mediaFiles.push('https://example.test/frame/photos/b.jpg'); enterFullScreenViewer(0)", app.context);
    const button = app.get('btn-viewer-options');
    button.closest = selector => selector === 'button' ? button : null;
    const press = (key, target) => {
        let prevented = false;
        app.windowListeners.keydown({ key, target, preventDefault() { prevented = true; } });
        return prevented;
    };
    const mode = app.state().imageMode;
    assert.equal(press('Enter', button), false);
    assert.equal(press(' ', button), false);
    assert.equal(app.state().imageMode, mode);
    assert.equal(app.state().slideshowPlaying, false);

    assert.equal(press('ArrowRight', button), true);
    assert.equal(vm.runInContext('currentIndex', app.context), 1);
    assert.equal(press('ArrowLeft', button), true);
    assert.equal(vm.runInContext('currentIndex', app.context), 0);

    const background = app.get('media-viewport');
    assert.equal(press('Enter', background), true);
    assert.notEqual(app.state().imageMode, mode);
    assert.equal(press(' ', background), true);
    assert.equal(app.state().slideshowPlaying, true);
});

test('shortcuts preserve native fields and modifiers, and ignore repeated toggles', async () => {
    const app = await boot();
    vm.runInContext('enterFullScreenViewer(0)', app.context);
    let prevented = false;
    const press = extra => app.windowListeners.keydown({ key: ' ', preventDefault() { prevented = true; }, ...extra });
    for (const tag of ['select', 'input', 'textarea', 'video', 'a']) {
        press({ target: { closest: selector => selector.split(',').map(s => s.trim()).includes(tag) ? {} : null } });
    }
    press({ target: { isContentEditable: true } });
    for (const modifier of ['ctrlKey', 'altKey', 'metaKey', 'isComposing', 'defaultPrevented']) press({ [modifier]: true });
    assert.equal(prevented, false);
    assert.equal(app.state().slideshowPlaying, false);
    press({ repeat: true });
    assert.equal(prevented, true);
    assert.equal(app.state().slideshowPlaying, false);
    prevented = false;
    vm.runInContext('renderGridView()', app.context);
    press({});
    assert.equal(prevented, false);
    vm.runInContext('enterFullScreenViewer(0); controlsEnabled = false', app.context);
    press({});
    assert.equal(prevented, false);
});

test('gallery scrolling keys work after a tile control receives focus', async () => {
    const app = await boot();
    const container = app.get('grid-view-container');
    container.clientHeight = 1000;
    container.scrollHeight = 5000;
    container.scrollTop = 0;
    const tileControl = app.get('focused-grid-tile');
    tileControl.closest = selector => selector.split(',').map(part => part.trim()).includes('button') ? tileControl : null;
    const press = key => {
        let prevented = false;
        app.windowListeners.keydown({ key, target: tileControl, preventDefault() { prevented = true; } });
        assert.equal(prevented, true);
    };

    press('PageDown');
    assert.equal(container.scrollTop, 850);
    press('PageUp');
    assert.equal(container.scrollTop, 0);
    press('ArrowDown');
    assert.equal(container.scrollTop, 48);
    press('ArrowUp');
    assert.equal(container.scrollTop, 0);
    press('End');
    assert.equal(container.scrollTop, 5000);
    press('Home');
    assert.equal(container.scrollTop, 0);
});

test('Escape exits the viewer and returns to the gallery', async () => {
    const app = await boot({ search: '?autoplay=1' });
    vm.runInContext('zoom = 2; panX = 40; panY = 20', app.context);
    let prevented = false;
    app.windowListeners.keydown({ key: 'Escape', target: app.get('btn-play-pause'),
        preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(app.state().isGridViewActive, true);
    assert.equal(app.state().slideshowPlaying, true);
    assert.equal(app.get('grid-view-container').style.display, 'flex');
});

test('Escape moves up one gallery folder and does nothing at the source root', async () => {
    const app = await boot();
    vm.runInContext("currentFolder = '2024/Trip'; globalThis.escapeTarget = null; navigateToFolder = folder => { globalThis.escapeTarget = folder; return Promise.resolve(true); }", app.context);
    let prevented = false;
    app.windowListeners.keydown({ key: 'Escape', target: app.get('thumbnail-grid'),
        preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(app.context.escapeTarget, '2024');

    vm.runInContext("currentFolder = ''; globalThis.escapeTarget = null", app.context);
    prevented = false;
    app.windowListeners.keydown({ key: 'Escape', target: app.get('thumbnail-grid'),
        preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(app.context.escapeTarget, null);
});

test('viewer options menu owns secondary controls and closes before Escape exits viewer', async () => {
    const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
    const menu = html.indexOf('id="viewer-options-menu"');
    const headerEnd = html.indexOf('</header>', menu);
    for (const id of ['btn-shuffle', 'btn-reset-zoom', 'btn-fullscreen', 'btn-tv-mode',
        'select-interval', 'btn-download', 'btn-copy-link', 'btn-copy-filename']) {
        const position = html.indexOf(`id="${id}"`);
        assert.ok(position > menu && position < headerEnd);
    }
    const options = html.indexOf('id="btn-viewer-options"');
    for (const id of ['btn-play-pause', 'btn-image-mode', 'btn-rotate']) {
        const position = html.indexOf(`id="${id}"`);
        assert.ok(position > 0 && position < options);
    }

    const app = await boot();
    vm.runInContext('enterFullScreenViewer(0)', app.context);
    const panel = app.get('viewer-options-menu');
    panel.getBoundingClientRect = () => ({ top: 62.5 });
    panel.style.setProperty = (name, value) => { panel.style[name] = value; };
    assert.equal(panel.hidden, true);
    app.get('btn-viewer-options').listeners.click();
    assert.equal(panel.hidden, false);
    assert.equal(panel.style['--options-menu-top'], '63px');
    vm.runInContext('hideUI()', app.context);
    assert.equal(vm.runInContext('uiVisible', app.context), true);
    let prevented = false;
    const interval = app.get('select-interval');
    interval.closest = selector => selector.includes('select') ? interval : null;
    app.windowListeners.keydown({ key: 'Escape', target: interval,
        preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(panel.hidden, true);
    assert.equal(app.state().isGridViewActive, false);
    assert.equal(app.get('btn-viewer-options').focused, true);
    vm.runInContext('hideUI()', app.context);
    assert.equal(vm.runInContext('uiVisible', app.context), false);
    app.windowListeners.keydown({ key: 'Escape', target: app.get('btn-viewer-options'), preventDefault() {} });
    assert.equal(app.state().isGridViewActive, true);
});

test('gallery options remeasure while open on resize and restore focus on Escape', async () => {
    const app = await boot();
    const menu = app.get('grid-options-menu');
    const opener = app.get('btn-grid-options');
    let top = 58.2;
    menu.getBoundingClientRect = () => ({ top });
    menu.style.setProperty = (name, value) => { menu.style[name] = value; };
    opener.listeners.click();
    assert.equal(menu.hidden, false);
    assert.equal(menu.style['--options-menu-top'], '59px');

    let resize;
    app.context.requestAnimationFrame = callback => { resize = callback; return 1; };
    top = 81;
    app.windowListeners.resize();
    resize();
    assert.equal(menu.style['--options-menu-top'], '81px');
    assert.equal(menu.hidden, false);

    app.windowListeners.keydown({ key: 'Escape', target: app.get('btn-about-grid'), preventDefault() {} });
    assert.equal(menu.hidden, true);
    assert.equal(opener.focused, true);
});

test('gallery glow controls keep reload adaptive and the unified path bar owns logo and count', async () => {
    const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
    const menu = html.indexOf('id="grid-options-menu"');
    const headerEnd = html.indexOf('</header>', menu);
    for (const id of ['btn-auto-refresh']) {
        const position = html.indexOf(`id="${id}"`);
        assert.ok(position > menu && position < headerEnd);
    }
    assert.ok(html.indexOf('id="grid-refresh-slot"') < html.indexOf('id="grid-options"'));
    assert.ok(html.indexOf('id="grid-refresh-menu-slot"') > menu && html.indexOf('id="grid-refresh-menu-slot"') < headerEnd);
    assert.ok(html.indexOf('id="grid-density-slot"') < html.indexOf('id="grid-options"'));
    assert.ok(html.indexOf('id="grid-density-menu-slot"') > menu && html.indexOf('id="grid-density-menu-slot"') < headerEnd);
    for (const id of ['grid-view-mode-menu-slot', 'grid-sort-menu-slot']) {
        const position = html.indexOf(`id="${id}"`);
        assert.ok(position > menu && position < headerEnd);
    }
    const pathBar = html.indexOf('class="gallery-path-bar"');
    const sourceControl = html.indexOf('id="source-control"', pathBar);
    for (const id of ['breadcrumb', 'grid-path']) {
        const position = html.indexOf(`id="${id}"`);
        assert.ok(position > pathBar && position < sourceControl);
    }
    assert.ok(html.indexOf('id="btn-gallery-home"') < pathBar);
    const homeStart = html.indexOf('id="btn-gallery-home"');
    const homeEnd = html.indexOf('</button>', homeStart);
    assert.ok(html.indexOf('id="source-root-label"') > homeStart && html.indexOf('id="source-root-label"') < homeEnd);
    const statusStack = html.indexOf('class="grid-status-stack"');
    const headerEndPosition = html.indexOf('</header>');
    assert.ok(statusStack > headerEndPosition);
    assert.ok(html.indexOf('id="grid-count"') > statusStack);
    assert.ok(html.indexOf('id="scan-status"') > html.indexOf('id="grid-count"'));
    const css = fs.readFileSync(path.join(__dirname, '../styles.css'), 'utf8');
    assert.match(css, /#grid-header\s*\{[^}]*position:sticky/s);
    assert.match(css, /#grid-header \.grid-actions\s*\{[^}]*justify-content:flex-end/s);
    assert.match(css, /#grid-header \.grid-actions\s*\{[^}]*flex-wrap:nowrap/s);
    assert.match(css, /#grid-header\s*\{[^}]*flex-wrap:nowrap/s);
    assert.match(css, /\.grid-options\s*\{[^}]*margin-left:0/s);
    assert.match(css, /--ff-glow:/);
    assert.match(css, /--ff-pill-bg:/);
    assert.match(css, /@media \(prefers-reduced-motion:reduce\)/);
    const viewerHome = html.slice(html.indexOf('id="btn-show-grid"'), html.indexOf('</button>', html.indexOf('id="btn-show-grid"')));
    assert.match(viewerHome, /ff-btn-home/);
    assert.match(viewerHome, /docs\/images\/folderframe-logo-back\.png/);
    assert.match(html, /id="overlay-header" class="overlay ff-header"/);
    assert.match(html, /class="header-left ff-header-left ff-pill"/);
    assert.match(html, /class="header-right ff-header-right ff-pill"/);
    assert.match(html, /id="grid-header" class="overlay ff-header header-nav-container"/);
    assert.match(html, /class="grid-header-main header-nav ff-header-left ff-pill"/);
    assert.match(html, /class="header-right grid-actions ff-header-right ff-pill"/);

    const app = await boot();
    assert.equal(app.get('grid-options-menu').hidden, true);
    app.get('btn-grid-options').listeners.click();
    assert.equal(app.get('grid-options-menu').hidden, false);
    let prevented = false;
    app.windowListeners.keydown({ key: 'Escape', target: app.get('btn-grid-options'),
        preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(app.get('grid-options-menu').hidden, true);
});

test('scan errors remain distinguishable from routine mobile timestamps', async () => {
    const app = await boot();
    const classes = new Set();
    app.get('scan-status').classList.toggle = (name, enabled) => enabled ? classes.add(name) : classes.delete(name);
    app.context.fetch = async () => { throw new Error('Network unavailable'); };
    await vm.runInContext('loadGallery()', app.context);
    assert.equal(classes.has('is-error'), true);
    assert.match(app.get('scan-status').textContent, /Scan failed/);
    vm.runInContext("setScanStatus('Updated 6:00 PM')", app.context);
    assert.equal(classes.has('is-error'), false);
    vm.runInContext("setScanProgress('Scanning… 2711 folders checked · 13371 files found')", app.context);
    assert.equal(app.get('scan-status').textContent, 'Updated 6:00 PM');
    assert.match(app.get('scan-loading-text').textContent, /2711 folders checked/);
});

test('empty-folder warning offers previous location, gallery root, and source escape', async () => {
    const app = await boot();
    app.context.scanDirectory = async folder => folder === 'Empty'
        ? { filePaths: [], folderNames: [] }
        : { filePaths: ['https://example.test/frame/photos/photo.jpg'], folderNames: ['Empty'] };
    await vm.runInContext("navigateToFolder('Empty')", app.context);
    assert.equal(app.get('warning-overlay').style.display, 'flex');
    assert.equal(app.get('warning-title').textContent, 'Album Is Empty');
    assert.match(app.get('warning-message').textContent, /remain in this album/);
    assert.equal(app.get('btn-warning-previous').hidden, false);
    assert.equal(app.get('btn-warning-root').hidden, false);
    assert.equal(app.get('btn-retry-warning').hidden, false);
    assert.equal(app.get('warning-server-help').hidden, true);
    assert.equal(app.get('warning-open-source').hidden, true);
    assert.equal(app.get('warning-open-source').href, 'https://example.test/frame/photos/');
    await app.get('btn-warning-previous').listeners.click();
    assert.equal(app.state().currentFolder, '');
    assert.equal(app.get('warning-overlay').style.display, 'none');

    await vm.runInContext("navigateToFolder('Empty')", app.context);
    await app.get('btn-warning-root').listeners.click();
    await Promise.resolve(); await Promise.resolve();
    assert.equal(app.state().currentFolder, '');
});

test('empty source root hides navigation actions that cannot leave the warning', async () => {
    const app = await boot({ empty: true });
    assert.equal(app.get('warning-overlay').style.display, 'flex');
    assert.equal(app.get('btn-warning-previous').hidden, true);
    assert.equal(app.get('btn-warning-root').hidden, true);
    assert.equal(app.get('warning-open-source').href, 'https://example.test/frame/photos/');
});

test('breadcrumb links only ancestors and shows the current folder once as text', async () => {
    const app = await boot({ search: '?album=Family/2026' });
    const labels = app.get('breadcrumb').children.map(child => child.textContent);
    assert.deepEqual(labels, ['Family']);
    assert.equal(app.get('source-root-label').textContent, 'Photos');
    assert.equal(app.get('breadcrumb-root-separator').hidden, false);
    assert.equal(app.get('current-path-separator').hidden, false);
    assert.equal(app.get('grid-path').textContent, '2026');
    assert.equal(app.get('grid-path').title, 'Family/2026');
    assert.equal(app.get('grid-count').textContent, '1 File');
});

test('album navigation uses browser history for mouse back and forward buttons', async () => {
    const app = await boot();
    assert.equal(app.historyCalls.replace.at(-1), 'https://example.test/frame/index.html');
    await vm.runInContext("navigateToFolder('Family')", app.context);
    assert.equal(app.historyCalls.push.at(-1), 'https://example.test/frame/index.html?album=Family');
    app.context.location.href = 'https://example.test/frame/';
    app.context.location.search = '';
    await app.windowListeners.popstate();
    assert.equal(app.state().currentFolder, '');
    assert.equal(app.historyCalls.push.length, 1);
});

test('silent refresh preserves viewer state when files are added or reordered', async () => {
    const app = await boot({ search: '?autoplay=1' });
    vm.runInContext("zoom = 2; panX = 31; panY = 12; uiVisible = false; imageReady = true", app.context);
    const loadId = vm.runInContext('mediaLoadId', app.context);
    const controller = vm.runInContext('viewerSession.controller', app.context);
    app.context.scanDirectory = async () => ({ filePaths: [
        'https://example.test/frame/photos/aaa.jpg', 'https://example.test/frame/photos/photo.jpg'
    ], folderNames: [] });
    await vm.runInContext('loadGallery({silent:true})', app.context);
    assert.equal(vm.runInContext('mediaLoadId', app.context), loadId);
    assert.equal(vm.runInContext('viewerSession.controller', app.context), controller);
    assert.equal(vm.runInContext('zoom', app.context), 2);
    assert.equal(vm.runInContext('panX', app.context), 31);
    assert.equal(vm.runInContext('uiVisible', app.context), false);
    assert.equal(app.state().currentFolder, '');
    assert.equal(vm.runInContext('currentIndex', app.context), 1);
    assert.equal(app.state().slideshowPlaying, true);
});

test('refresh uses current identity at completion and replaces only confirmed missing media', async () => {
    const app = await boot({ search: '?autoplay=1' });
    vm.runInContext("mediaFiles.push('https://example.test/frame/photos/b.jpg')", app.context);
    let done;
    app.context.scanDirectory = () => new Promise(resolve => { done = resolve; });
    const scan = vm.runInContext('loadGallery({silent:true})', app.context);
    vm.runInContext('showMedia(1)', app.context);
    const id = vm.runInContext('mediaLoadId', app.context);
    done({ filePaths: ['https://example.test/frame/photos/b.jpg'], folderNames: [] });
    await scan;
    assert.equal(vm.runInContext('mediaLoadId', app.context), id);
    app.context.scanDirectory = async () => ({ filePaths: ['https://example.test/frame/photos/c.jpg'], folderNames: [] });
    await vm.runInContext('loadGallery({silent:true})', app.context);
    assert.ok(vm.runInContext('mediaLoadId', app.context) > id);
    assert.match(app.get('gallery-image').src, /c.jpg$/);
});

test('partial recursive scan keeps successful media and previous files below failed folders', async () => {
    const app = await boot({ search: '?autoplay=1&view=all' });
    app.context.scanDirectory = async folder => folder === '' ? { filePaths: [], folderNames: ['Bad'] }
        : { filePaths: ['https://example.test/frame/photos/Bad/old.jpg'], folderNames: [] };
    await vm.runInContext('loadGallery({ silent: true })', app.context);
    const id = vm.runInContext('mediaLoadId', app.context);
    app.context.scanDirectory = async folder => {
        if (folder === 'Bad') throw Object.assign(new Error('HTTP 404'), { name: 'HTTPError', status: 404 });
        return folder === '' ? { filePaths: [], folderNames: ['Bad', 'Good'] }
            : { filePaths: ['https://example.test/frame/photos/Good/new.jpg'], folderNames: [] };
    };
    await vm.runInContext('loadGallery({silent:true})', app.context);
    assert.equal(app.state().mediaFiles.length, 2);
    assert.equal(vm.runInContext('mediaLoadId', app.context), id);
    assert.equal(app.get('scan-failures').hidden, false);
    assert.match(app.get('scan-failure-text').textContent, /Bad/);
    assert.equal(app.get('warning-overlay').style.display, 'none');
});

test('missing current album stops playback, clears stale media, and repairs the saved album', async () => {
    const app = await boot({ search: '?album=Family/2026&autoplay=1' });
    app.context.scanDirectory = async () => {
        throw Object.assign(new Error('HTTP 404'), { name: 'HTTPError', status: 404 });
    };
    await vm.runInContext('loadGallery({silent:true})', app.context);
    assert.equal(app.state().slideshowPlaying, false);
    assert.equal(app.state().currentFolder, 'Family');
    assert.equal(app.state().mediaFiles.length, 0);
    assert.equal(app.get('warning-overlay').style.display, 'flex');
    assert.equal(app.get('warning-title').textContent, 'Album No Longer Available');
    assert.equal(app.get('btn-retry-warning').hidden, true);
    assert.equal(app.get('btn-warning-previous').textContent, 'Parent folder');
    assert.equal(app.get('btn-warning-previous').hidden, false);
    assert.equal(app.get('btn-warning-root').hidden, false);
    assert.equal(app.get('warning-server-help').hidden, true);
    assert.equal(app.get('warning-open-source').hidden, true);
    const saved = JSON.parse(app.saved.get(vm.runInContext('preferenceKey', app.context)));
    assert.equal(saved.album, 'Family');

    app.context.scanDirectory = async folder => ({
        filePaths: [`https://example.test/frame/photos/${folder}/parent.jpg`], folderNames: []
    });
    await app.get('btn-warning-previous').listeners.click();
    assert.equal(app.state().currentFolder, 'Family');
    assert.equal(app.get('warning-overlay').style.display, 'none');

    const reloaded = await boot({ initialStorage: app.saved });
    assert.equal(reloaded.state().currentFolder, 'Family');
    assert.ok(reloaded.requests.some(url => /\/photos\/Family\/$/.test(url)));
    assert.equal(reloaded.requests.some(url => /\/photos\/Family\/2026\/$/.test(url)), false);
});

test('navigation supersedes a stalled scan and late response cannot overwrite the new folder', async () => {
    const app = await boot();
    let old;
    app.context.fetch = url => url.endsWith('/Old/') ? new Promise(resolve => { old = resolve; })
        : Promise.resolve({ ok: true, text: async () => '' });
    const pending = vm.runInContext("navigateToFolder('Old')", app.context);
    await vm.runInContext("navigateToFolder('New')", app.context);
    old({ ok: true, text: async () => '' });
    await pending;
    assert.equal(app.state().currentFolder, 'New');
    assert.equal(app.get('scan-failures').hidden, true);
    assert.ok(app.state().mediaFiles[0].includes('/New/'));
});

test('root navigation failure retains previous gallery and retry targets failed destination', async () => {
    const app = await boot();
    app.context.scanDirectory = async () => {
        throw Object.assign(new Error('HTTP 500'), { name: 'HTTPError', status: 500 });
    };
    await vm.runInContext("navigateToFolder('Bad')", app.context);
    assert.equal(app.state().currentFolder, '');
    assert.equal(app.state().mediaFiles.length, 1);
    assert.match(app.get('scan-failure-text').textContent, /Bad/);
    app.context.scanDirectory = async () => ({ filePaths: [], folderNames: [] });
    await app.get('btn-retry-scan').listeners.click();
    assert.equal(app.state().currentFolder, 'Bad');
});

test('media watchdog reports stalls, skips only while playing, and ignores superseded timers', async () => {
    for (const playing of [false, true]) {
        const app = await boot();
        const timers = [];
        app.context.setTimeout = (fn, delay) => { timers.push({ fn, delay }); return timers.length; };
        vm.runInContext('enterFullScreenViewer(0)', app.context);
        if (playing) vm.runInContext('setSlideshowPlaying(true)', app.context);
        const first = timers.find(t => t.delay === 30000).fn;
        first();
        assert.match(app.get('media-error-title').textContent, /too long/);
        assert.equal(timers.some(t => t.delay === 3000 && t.fn.toString().includes('nextSlideshowMedia')), playing);
        vm.runInContext('showMedia(0)', app.context);
        const newId = vm.runInContext('mediaLoadId', app.context);
        first();
        assert.equal(vm.runInContext('mediaLoadId', app.context), newId);
        assert.equal(vm.runInContext('mediaFailed', app.context), false);
    }
});

test('HEIC grid uses generated thumbnails without conversion and cleans up offscreen', async () => {
    const app = await boot({ config: { sources: [{
        id: 'photos', label: 'Photos', path: 'photos/', thumbnailPath: 'thumbs/'
    }] } });
    const observers = [];
    app.context.window.IntersectionObserver = true;
    app.context.IntersectionObserver = class {
        constructor(callback) { this.callback = callback; this.items = []; observers.push(this); }
        observe(item) { this.items.push(item); }
        disconnect() { this.disconnected = true; }
    };
    let conversions = 0;
    app.context.getSpecialImageURL = async () => { conversions++; return 'blob:thumb'; };
    vm.runInContext("mediaFiles = ['https://example.test/frame/photos/a.heic']; renderGridView()", app.context);
    const observer = observers.find(o => o.items.length);
    const target = observer.items[0];
    observer.callback([{ target, isIntersecting: true }]);
    await Promise.resolve(); await Promise.resolve();
    assert.equal(target.src, 'https://example.test/frame/thumbs/a.heic.webp');
    assert.equal(conversions, 0);
    observer.callback([{ target, isIntersecting: false }]);
    assert.equal(target.resourceActive, false);
    observer.callback([{ target, isIntersecting: true }]);
    await Promise.resolve();
    vm.runInContext('enterFullScreenViewer(0)', app.context);
    assert.equal(conversions, 0, 'opening the viewer first tries native HEIC');
    await app.get('gallery-image').onerror();
    assert.equal(conversions, 1, 'native failure still performs viewer HEIC conversion');
    assert.equal(observer.disconnected, true);
});

test('photo information formatting validates the numeric sidecar schema and keeps strings inert', async () => {
    const app = await boot();
    const rows = JSON.parse(vm.runInContext(`JSON.stringify(normalizeExifSummary({
        captureDate: 1789223445250,
        captureDateDetails: { raw: '2026:09:12 14:30:45', utcAssumed: true, subsecond: '25' },
        cameraMake: '<ACME>', cameraModel: '<ACME> Model X', lensModel: '<script>alert(1)</script>',
        exposureTime: 0.008, fNumber: 1.8, iso: 200, focalLength: 24,
        imageWidth: 4032, imageHeight: 3024, orientation: 6,
        gps: { latitude: 0, longitude: 0 }
    }, true))`, app.context));
    assert.deepEqual(rows.map(row => row.label), ['Captured', 'Camera', 'Lens', 'Exposure', 'Aperture', 'ISO', 'Focal length', 'Dimensions', 'Orientation', 'Location']);
    assert.equal(rows[0].value, '2026-09-12 14:30:45.25');
    assert.equal(rows[0].secondary, 'Timezone unknown');
    assert.equal(rows[1].value, '<ACME> Model X');
    assert.equal(rows[2].value, '<script>alert(1)</script>');
    assert.equal(rows[3].value, '1/125 s');
    assert.equal(rows.at(-1).value, '0.000000° N, 0.000000° E');
    assert.equal(rows.at(-1).href, 'https://www.google.com/maps/search/?api=1&query=0%2C0');
    const known = JSON.parse(vm.runInContext(`JSON.stringify(normalizeExifSummary({
        captureDateDetails: { raw: '2026:09:12 14:30:45', utcAssumed: false, timezoneOffset: '-04:00' },
        cameraMake: 'ACME', cameraModel: 'Camera X', exposureTime: -1, iso: 'ISO 200',
        gps: { latitude: 91, longitude: 10 }
    }, true))`, app.context));
    assert.equal(known[0].value, '2026-09-12 14:30:45 -04:00');
    assert.equal(known.find(row => row.label === 'Camera').value, 'ACME Camera X');
    assert.equal(known.some(row => ['Exposure', 'ISO', 'Location'].includes(row.label)), false);
});

test('photo information renders validated GPS as an isolated accessible Google Maps link', async () => {
    const app = await boot();
    const rows = vm.runInContext(`normalizeExifSummary({
        gps: { latitude: 37.477706123, longitude: -77.623847456 }
    }, true)`, app.context);
    vm.runInContext('renderPhotoInfoRows(normalizeExifSummary({ gps: { latitude: 37.477706123, longitude: -77.623847456 } }, true))', app.context);
    const list = app.get('photo-info-content').children[0];
    const link = list.children[1].children[0];
    assert.equal(rows[0].href, 'https://www.google.com/maps/search/?api=1&query=37.477706123%2C-77.623847456');
    assert.equal(link.textContent, '37.477706° N, 77.623847° W');
    assert.equal(link.href, rows[0].href);
    assert.equal(link.attributes.title, 'Open location on Google Maps');
    assert.equal(link.attributes['aria-label'], 'Open location on Google Maps');
    assert.equal(link.attributes.target, '_blank');
    assert.equal(link.attributes.rel, 'noopener noreferrer');
    assert.equal(app.requests.some(url => String(url).startsWith('https://www.google.com/maps/')), false,
        'rendering the link does not request Google Maps');
    app.get('photo-info-panel').hidden = false;
    const originalIndex = vm.runInContext('currentIndex', app.context);
    let stopped = false;
    link.listeners.click({ stopPropagation() { stopped = true; } });
    assert.equal(stopped, true);
    assert.equal(vm.runInContext('currentIndex', app.context), originalIndex, 'link interaction does not navigate the viewer');
    assert.equal(app.get('photo-info-panel').hidden, false, 'link interaction does not close the panel');
    assert.equal(app.state().slideshowPlaying, false, 'link interaction does not toggle playback');

    for (const expression of [
        "normalizeExifSummary({ gps: { latitude: 0, longitude: 0 } }, false)",
        "normalizeExifSummary({ gps: { latitude: 91, longitude: 0 } }, true)",
        "normalizeExifSummary({ gps: { latitude: 0, longitude: Infinity } }, true)",
        "normalizeExifSummary({ gps: { latitude: '0', longitude: 0 } }, true)"
    ]) assert.equal(vm.runInContext(expression, app.context).some(row => row.label === 'Location'), false);
});

test('photo information is lazy, cached, retryable, and invalidated by manifest refresh', async () => {
    const app = await boot();
    vm.runInContext(`
        persistentExifUrls.set(mediaFiles[0], 'https://example.test/frame/exif.d/photo.jpg.json');
        globalThis.sidecarCalls = 0;
        resilience.request = async () => { sidecarCalls++; return { cameraMake: '<b>ACME</b>', imageWidth: 10, imageHeight: 20 }; };
        enterFullScreenViewer(0);
    `, app.context);
    assert.equal(app.context.sidecarCalls, 0);
    assert.equal(app.get('btn-photo-info').hidden, false);
    app.get('btn-photo-info').listeners.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.context.sidecarCalls, 1);
    assert.equal(app.get('photo-info-panel').hidden, false);
    const list = app.get('photo-info-content').children[0];
    assert.equal(list.children[1].textContent, '<b>ACME</b>');
    assert.equal(list.children[1].innerHTML, '');
    app.get('btn-close-photo-info').listeners.click();
    app.get('btn-photo-info').listeners.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.context.sidecarCalls, 1, 'successful summaries use the bounded memory cache');
    vm.runInContext('resetPersistentManifest()', app.context);
    assert.equal(app.get('photo-info-panel').hidden, true);
    assert.equal(vm.runInContext('exifSummaryCache.size', app.context), 0);

    vm.runInContext(`
        persistentExifUrls.set(mediaFiles[0], 'https://example.test/frame/exif.d/photo.jpg.json');
        resilience.request = async () => { sidecarCalls++; throw new Error('temporary'); };
        updatePhotoInfoAvailability(); openPhotoInfo();
    `, app.context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.get('photo-info-content').children[1].textContent, 'Retry');
    vm.runInContext("resilience.request = async () => { sidecarCalls++; return { cameraModel: 'Recovered' }; }", app.context);
    app.get('photo-info-content').children[1].listeners.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.get('photo-info-content').children[0].children[1].textContent, 'Recovered');
});

test('photo information moves into the mobile menu and Escape closes one surface at a time', async () => {
    const app = await boot({ mobile: true });
    vm.runInContext(`persistentExifUrls.set(mediaFiles[0], 'https://example.test/exif.json');
        resilience.request = async () => ({ cameraModel: 'Phone' }); enterFullScreenViewer(0)`, app.context);
    assert.equal(app.get('btn-photo-info').parentElement, app.get('photo-info-menu-slot'));
    vm.runInContext("window.matchMedia = () => ({ matches: false }); updatePhotoInfoPlacement()", app.context);
    assert.equal(app.get('btn-photo-info').parentElement, app.get('photo-info-desktop-slot'));
    vm.runInContext("window.matchMedia = () => ({ matches: true }); updatePhotoInfoPlacement()", app.context);
    app.get('btn-viewer-options').listeners.click();
    app.get('btn-photo-info').listeners.click();
    assert.equal(app.get('viewer-options-menu').hidden, true);
    assert.equal(app.get('photo-info-panel').hidden, false);
    app.get('btn-viewer-options').listeners.click();
    app.windowListeners.keydown({ key: 'Escape', target: app.get('btn-viewer-options'), preventDefault() {} });
    assert.equal(app.get('viewer-options-menu').hidden, true);
    assert.equal(app.get('photo-info-panel').hidden, false);
    app.windowListeners.keydown({ key: 'Escape', target: app.get('btn-viewer-options'), preventDefault() {} });
    assert.equal(app.get('photo-info-panel').hidden, true);
    assert.equal(app.get('btn-viewer-options').focused, true);
    assert.equal(app.state().isGridViewActive, false);
});

test('photo information cache is bounded and availability follows media, settings, TV, and controls', async () => {
    const app = await boot();
    vm.runInContext("for (let i = 0; i < 45; i++) cacheExifSummary('sidecar-' + i, { cameraModel: String(i) })", app.context);
    assert.equal(vm.runInContext('exifSummaryCache.size', app.context), 40);
    assert.equal(vm.runInContext("exifSummaryCache.has('sidecar-0')" , app.context), false);
    vm.runInContext(`persistentExifUrls.set(mediaFiles[0], 'https://example.test/exif.json'); enterFullScreenViewer(0)`, app.context);
    assert.equal(app.get('btn-photo-info').hidden, false);
    vm.runInContext('tvModeEnabled = true; updatePhotoInfoAvailability()', app.context);
    assert.equal(app.get('btn-photo-info').hidden, true);
    vm.runInContext('tvModeEnabled = false; controlsEnabled = false; updatePhotoInfoAvailability()', app.context);
    assert.equal(app.get('btn-photo-info').hidden, true);
    vm.runInContext("controlsEnabled = true; showExifPanel = false; updatePhotoInfoAvailability()", app.context);
    assert.equal(app.get('btn-photo-info').hidden, true);
    vm.runInContext('showExifPanel = true; persistentExifUrls.clear(); updatePhotoInfoAvailability()', app.context);
    assert.equal(app.get('btn-photo-info').hidden, true, 'installations without sidecars do not show a dead action');
    vm.runInContext("mediaFiles = ['https://example.test/video.mp4']; persistentExifUrls.set(mediaFiles[0], 'https://example.test/video.json'); currentIndex = 0; updatePhotoInfoAvailability()", app.context);
    assert.equal(app.get('btn-photo-info').hidden, true);
});

test('photo information suspends slideshow and navigation aborts stale information loads', async () => {
    const app = await boot();
    vm.runInContext(`
        mediaFiles.push('https://example.test/frame/photos/next.jpg');
        persistentExifUrls.set(mediaFiles[0], 'https://example.test/one.json');
        persistentExifUrls.set(mediaFiles[1], 'https://example.test/two.json');
        globalThis.requestSignal = null;
        resilience.request = (_url, options) => { requestSignal = options.signal; return new Promise(() => {}); };
        enterFullScreenViewer(0); imageReady = true; setSlideshowPlaying(true); openPhotoInfo();
    `, app.context);
    assert.equal(vm.runInContext('slideshowAnimationFrame', app.context), null);
    vm.runInContext('showMedia(1)', app.context);
    assert.equal(app.context.requestSignal.aborted, true);
    assert.equal(app.get('photo-info-panel').hidden, true);
    assert.equal(vm.runInContext('slideshowAnimationFrame', app.context), null);
});

test('photo information close follows the latest slideshow playback intent', async () => {
    const app = await boot();
    vm.runInContext(`persistentExifUrls.set(mediaFiles[0], 'https://example.test/one.json');
        resilience.request = async () => ({ cameraModel: 'Camera' });
        enterFullScreenViewer(0); imageReady = true;`, app.context);

    vm.runInContext('setSlideshowPlaying(true); openPhotoInfo()', app.context);
    assert.equal(vm.runInContext('slideshowAnimationFrame', app.context), null);
    let frames = app.animationFrames;
    vm.runInContext('closePhotoInfo()', app.context);
    assert.notEqual(vm.runInContext('slideshowAnimationFrame', app.context), null);
    assert.equal(app.animationFrames, frames + 1, 'playing close schedules exactly one fresh animation');
    assert.equal(app.get('progress-bar').style.width, '0%');

    vm.runInContext('setSlideshowPlaying(false); openPhotoInfo(); setSlideshowPlaying(true)', app.context);
    assert.equal(vm.runInContext('slideshowAnimationFrame', app.context), null);
    vm.runInContext('closePhotoInfo()', app.context);
    assert.notEqual(vm.runInContext('slideshowAnimationFrame', app.context), null, 'Play while open starts after close');

    vm.runInContext('setSlideshowPlaying(true); openPhotoInfo(); setSlideshowPlaying(false); closePhotoInfo()', app.context);
    assert.equal(app.state().slideshowPlaying, false);
    assert.equal(vm.runInContext('slideshowAnimationFrame', app.context), null, 'Pause while open remains paused');

    vm.runInContext('setSlideshowPlaying(true); openPhotoInfo(); setSlideshowPlaying(false); setSlideshowPlaying(true)', app.context);
    assert.equal(vm.runInContext('slideshowAnimationFrame', app.context), null);
    vm.runInContext('closePhotoInfo()', app.context);
    assert.notEqual(vm.runInContext('slideshowAnimationFrame', app.context), null, 'latest Play intent resumes after close');

    vm.runInContext('openPhotoInfo(); renderGridView()', app.context);
    assert.equal(app.get('photo-info-panel').hidden, true);
    assert.equal(vm.runInContext('slideshowAnimationFrame', app.context), null, 'view exit does not restart a stale timer');
});

test('photo information stays open and refreshes for arrow-key and arrow-button browsing', async () => {
    const app = await boot();
    vm.runInContext(`mediaFiles.push('https://example.test/frame/photos/second.jpg');
        persistentExifUrls.set(mediaFiles[0], 'https://example.test/one.json');
        persistentExifUrls.set(mediaFiles[1], 'https://example.test/two.json');
        resilience.request = async url => ({ cameraModel: url.endsWith('one.json') ? 'First' : 'Second' });
        enterFullScreenViewer(0); imageReady = true; openPhotoInfo();`, app.context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.get('photo-info-content').children[0].children[1].textContent, 'First');

    app.windowListeners.keydown({ key: 'ArrowRight', target: app.get('gallery-image'), preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.get('photo-info-panel').hidden, false);
    assert.equal(vm.runInContext('currentIndex', app.context), 1);
    assert.equal(vm.runInContext('exifPanelFile', app.context), 'https://example.test/frame/photos/second.jpg');
    assert.equal(app.get('photo-info-content').children[0].children[1].textContent, 'Second');

    app.get('nav-left').listeners.click();
    const navLeftIcon = {
        closest: selector => selector.split(',').map(part => part.trim()).includes('#nav-left') ? app.get('nav-left') : null
    };
    app.windowListeners.click({ target: navLeftIcon });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.get('photo-info-panel').hidden, false, 'a bubbled click from the arrow SVG keeps the panel open');
    assert.equal(vm.runInContext('currentIndex', app.context), 0);
    assert.equal(app.get('photo-info-content').children[0].children[1].textContent, 'First');

    vm.runInContext("persistentExifUrls.delete(mediaFiles[1])", app.context);
    app.get('nav-right').listeners.click();
    assert.equal(app.get('photo-info-panel').hidden, true, 'an item without a sidecar closes the unavailable panel');

    vm.runInContext(`currentIndex = 0; persistentExifUrls.set(mediaFiles[1], 'https://example.test/two.json');
        updatePhotoInfoAvailability(); openPhotoInfo(); nextMedia()`, app.context);
    assert.equal(app.get('photo-info-panel').hidden, true, 'non-arrow advancement keeps its existing close behavior');
});

test('HEIC thumbnail resizing caps the long edge at 480 pixels without upscaling', async () => {
    const app = await boot();
    const revoked = [];
    app.context.URL = class extends URL {
        static createObjectURL() { return 'blob:temporary'; }
        static revokeObjectURL(url) { revoked.push(url); }
    };
    for (const [width, height, expected] of [[4000, 2000, [480, 240]], [100, 200, [100, 200]]]) {
        app.context.Image = class {
            constructor() { this.naturalWidth = width; this.naturalHeight = height; }
            set src(value) { this.onload(); }
        };
        const canvas = { getContext: () => ({ drawImage() {} }), toBlob(callback) { callback({ size: 8 }); } };
        app.context.document.createElement = () => canvas;
        await vm.runInContext('makeThumbnail({})', app.context);
        assert.deepEqual([canvas.width, canvas.height], expected);
    }
    assert.equal(revoked.length, 2);
});

test('video progress refreshes watchdog and user pause cancels it', async () => {
    const app = await boot();
    const timers = new Map(); let id = 0;
    app.context.setTimeout = (fn, delay) => { timers.set(++id, { fn, delay }); return id; };
    app.context.clearTimeout = key => timers.delete(key);
    vm.runInContext("mediaFiles = ['https://example.test/v.mp4']; enterFullScreenViewer(0)", app.context);
    const video = app.get('gallery-video');
    video.paused = false;
    video.onplaying();
    video.currentTime = 1; video.ontimeupdate();
    assert.equal([...timers.values()].filter(t => t.delay === 30000).length, 1);
    video.currentTime = 2; video.ontimeupdate();
    assert.equal([...timers.values()].filter(t => t.delay === 30000).length, 1);
    video.paused = true; video.onpause();
    assert.equal([...timers.values()].filter(t => t.delay === 30000).length, 0);
});

test('shipped defaults preserve the index grid and isolate embed preferences', () => {
    const config = normalize(shipped);
    const index = api.resolveSettings(config, '');
    const embed = api.resolveSettings(config, '?profile=embed');
    assert.equal(index.settings.autoplay, false);
    assert.equal(index.settings.view, 'folders');
    assert.equal(index.settings.rememberPreferences, true);
    assert.equal(embed.settings.rememberPreferences, false);
    assert.notEqual(index.preferenceKey, embed.preferenceKey);
    assert.equal(index.source.url, 'https://example.test/frame/photos/');
});

test('profile defaults, saved preferences, and explicit URL options have predictable precedence', () => {
    const config = normalize({ defaults: { interval: 3, shuffle: true }, index: { interval: 10, album: 'Family' } });
    const key = api.resolveSettings(config, '').preferenceKey;
    const read = name => name === key ? JSON.stringify({ interval: 15, album: 'Saved' }) : null;
    const resolved = api.resolveSettings(config, '?interval=30&shuffle=0&album=URL', read);
    assert.equal(resolved.settings.interval, 30);
    assert.equal(resolved.settings.shuffle, false);
    assert.equal(resolved.settings.album, 'URL');
    assert.equal(api.resolveSettings(config, '', read).settings.interval, 15);
    assert.equal(api.resolveSettings(config, '?remember=0', read).settings.album, 'Family');
});

test('embed autoplay is independent of index preferences and supports explicit off overrides', () => {
    const config = normalize({ embed: { autoplay: true, interval: 10, shuffle: true, autoRefresh: false } });
    const embed = api.resolveSettings(config, '?profile=embed', () => { throw new Error('Must not read storage'); });
    assert.equal(embed.settings.autoplay, true);
    assert.deepEqual(embed.warnings, []);
    const override = api.resolveSettings(config, '?profile=embed&autoplay=0&shuffle=0&autorefresh=1');
    assert.equal(override.settings.autoplay, false);
    assert.equal(override.settings.shuffle, false);
    assert.equal(override.settings.autoRefresh, true);
    assert.equal(api.resolveSettings(config, '').settings.autoplay, false);
});

test('TV preset retains explicit overrides including paused startup', () => {
    const config = normalize({});
    const tv = api.resolveSettings(config, '?tv=1');
    assert.equal(tv.settings.autoplay, true);
    assert.equal(tv.settings.shuffle, true);
    const off = api.resolveSettings(config, '?tv=1&autoplay=0&shuffle=0&autorefresh=0&imageMode=original');
    assert.equal(off.settings.autoplay, false);
    assert.equal(off.settings.shuffle, false);
    assert.equal(off.settings.autoRefresh, false);
    assert.equal(off.settings.imageMode, 'original');
});

test('source roots, preference keys, and profile selection stay scoped', () => {
    const config = normalize({ sources: [
        { id: 'one', label: 'One', path: '/albums/a.b/' },
        { id: 'two', label: 'Two', path: 'https://media.test/library/' }
    ], defaults: { source: 'one' }, embed: { source: 'two' } });
    const one = api.resolveSettings(config, '');
    const two = api.resolveSettings(config, '?source=two');
    assert.notEqual(one.preferenceKey, two.preferenceKey);
    assert.equal(api.resolveSettings(config, '?profile=embed').source.id, 'two');
    assert.equal(api.resolveSettings(config, '?profile=embed&source=one').source.id, 'one');
    assert.equal(api.resolveSettings(config, '?source=missing').source.id, 'one');
    assert.equal(api.resolveSettings(config, '?source=missing').warnings.length, 1);
});

test('optional source thumbnail paths preserve nested filenames and reject unsafe URLs', () => {
    const config = normalize({ sources: [{
        id: 'photos', label: 'Photos', path: 'photos/', thumbnailPath: 'thumbnails/'
    }] });
    const source = config.sources[0];
    assert.equal(source.thumbnailUrl, 'https://example.test/frame/thumbnails/');
    assert.equal(api.thumbnailUrl(source, 'https://example.test/frame/photos/Family/My Photo.JPG'),
        'https://example.test/frame/thumbnails/Family/My%20Photo.JPG.webp');
    assert.equal(api.thumbnailUrl(normalize({}).sources[0], 'https://example.test/frame/photos/a.jpg'), null);
    for (const thumbnailPath of ['', 'file:///tmp/thumbs', 'https://user:pass@example.test/thumbs', 'thumbs/?x=1']) {
        assert.throws(() => normalize({ sources: [{ id: 'p', label: 'P', path: 'photos/', thumbnailPath }] }), /thumbnailPath/);
    }
});

test('legacy preferences migrate only into the original index Photos source', () => {
    const read = key => key === 'gallery.preferences' ? JSON.stringify({ folder: 'Legacy', galleryViewMode: 'all', interval: 15 }) : null;
    assert.equal(api.resolveSettings(normalize({}), '', read).settings.album, 'Legacy');
    assert.equal(api.resolveSettings(normalize({}), '?profile=embed&remember=1', read).settings.album, '');
    const moved = normalize({ sources: [{ id: 'photos', label: 'Other', path: '/different/' }] });
    assert.equal(api.resolveSettings(moved, '', read).settings.album, '');
});

test('malformed or unavailable storage never prevents startup', () => {
    const config = normalize({ index: { interval: 10 } });
    for (const read of [() => '{bad json', () => { throw new Error('Storage blocked'); }, () => '[]']) {
        const resolved = api.resolveSettings(config, '', read);
        assert.equal(resolved.settings.interval, 10);
        assert.equal(resolved.warnings.length, 1);
    }
});

test('invalid configuration fails validation and invalid URL options are ignored', () => {
    for (const raw of [null, [], { defaults: { autoplay: 'true' } }, { index: { interval: 6 } },
        { embed: { typo: true } }, { sources: [] }, { defaults: { source: 'missing' } }]) {
        assert.throws(() => normalize(raw));
    }
    for (const sourcePath of ['file:///photos/', 'javascript:alert(1)', 'C:\\Photos', 'https://user:pass@host.test/photos', '/photos/?token=secret']) {
        assert.throws(() => normalize({ sources: [{ id: 'bad', label: 'Bad', path: sourcePath }] }));
    }
    const duplicate = { id: 'same', label: 'Same', path: 'photos/' };
    assert.throws(() => normalize({ sources: [duplicate, duplicate] }));
    const resolved = api.resolveSettings(normalize({}), '?interval=6&album=../outside&autoplay=true&profile=unknown');
    assert.equal(resolved.settings.interval, 5);
    assert.equal(resolved.settings.album, '');
    assert.equal(resolved.settings.autoplay, false);
    assert.equal(resolved.warnings.length, 4);
});

test('source-relative URL construction preserves spaces, unicode, percent signs, and punctuation', () => {
    const source = normalize({ sources: [{ id: 's', label: 'S', path: '/a.b/Photo Library' }] }).sources[0];
    const url = api.mediaUrl(source, 'Family/2026 夏', '100% #1.jpg');
    assert.equal(url, 'https://example.test/a.b/Photo%20Library/Family/2026%20%E5%A4%8F/100%25%20%231.jpg');
    assert.equal(api.relativeMediaPath(source, url), 'Family/2026 夏/100% #1.jpg');
    assert.throws(() => api.directoryUrl(source, '../private'));
    assert.throws(() => api.mediaUrl(source, '', '../private.jpg'));
});

test('directory listings accept only direct child links within the requested directory', () => {
    const directory = 'https://example.test/photos/';
    assert.deepEqual(api.listingEntry('Family%20Trip/', directory), { name: 'Family Trip', directory: true });
    assert.deepEqual(api.listingEntry('/photos/test.jpg', directory), { name: 'test.jpg', directory: false });
    assert.deepEqual(api.listingEntry('photos/', directory), { name: 'photos', directory: true });
    for (const href of ['../', './', '/private/secret.jpg', 'https://evil.test/photos/a.jpg',
        'Family/nested.jpg', '?C=N;O=D', '#top', '%2E%2E/', '%2Foutside.jpg', 'bad%ZZ.jpg']) {
        assert.equal(api.listingEntry(href, directory), null, href);
    }
});

// Exercise recovery using the same minimal DOM/HTTP fixture as startup.
test('sort defaults to filename with profile, saved preference, and URL overrides', () => {
    const config = normalize({ index: { sort: 'oldest' }, embed: { sort: 'filename' } });
    assert.equal(api.resolveSettings(normalize(shipped), '').settings.sort, 'filename');
    assert.equal(api.resolveSettings(config, '').settings.sort, 'oldest');
    assert.equal(api.resolveSettings(config, '?profile=embed').settings.sort, 'filename');
    assert.equal(api.resolveSettings(config, '', () => JSON.stringify({ sort: 'filename' })).settings.sort, 'filename');
    assert.equal(api.resolveSettings(config, '?sort=newest', () => JSON.stringify({ sort: 'filename' })).settings.sort, 'newest');
    assert.throws(() => normalize({ defaults: { sort: 'random' } }), /sort must/);
    assert.ok(api.resolveSettings(config, '?sort=invalid').warnings.length);
});

test('grid density supports config, saved preference, and URL precedence', () => {
    const config = normalize({
        defaults: { gridDensity: 'spacious' },
        embed: { gridDensity: 'compact' }
    });
    assert.equal(api.resolveSettings(normalize(shipped), '').settings.gridDensity, 'comfortable');
    assert.equal(api.resolveSettings(config, '').settings.gridDensity, 'spacious');
    assert.equal(api.resolveSettings(config, '?profile=embed').settings.gridDensity, 'compact');
    assert.equal(api.resolveSettings(config, '', () => JSON.stringify({ gridDensity: 'comfortable' })).settings.gridDensity, 'comfortable');
    assert.equal(api.resolveSettings(config, '?density=compact', () => JSON.stringify({ gridDensity: 'spacious' })).settings.gridDensity, 'compact');
    assert.throws(() => normalize({ defaults: { gridDensity: 'tiny' } }), /gridDensity must/);
    assert.ok(api.resolveSettings(config, '?density=invalid').warnings.length);
});

test('grid density cycles, persists, and keeps phone virtualizer math aligned', async () => {
    const app = await boot();
    const rootStyle = app.context.document.documentElement.style;
    assert.equal(rootStyle['--grid-tile-min'], '180px');
    assert.equal(app.get('grid-density-label').textContent, 'Comfortable');

    await app.get('btn-grid-density').listeners.click();
    assert.equal(vm.runInContext('gridDensity', app.context), 'spacious');
    assert.equal(rootStyle['--grid-tile-min'], '240px');
    assert.equal(JSON.parse(app.saved.get(vm.runInContext('preferenceKey', app.context))).gridDensity, 'spacious');

    vm.runInContext("applyGridDensity('compact'); mediaFiles = Array.from({ length: 1000 }, (_, i) => 'https://example.test/' + i + '.jpg')", app.context);
    app.get('thumbnail-grid').clientWidth = 500;
    app.get('grid-view-container').clientWidth = 500;
    vm.runInContext('renderGridView()', app.context);
    const grid = app.get('thumbnail-grid');
    const bottomSpacer = grid.children[grid.children.length - 1];
    const min = 130 * 0.667, gap = 12;
    const columns = Math.floor((500 + gap) / (min + gap));
    const rowHeight = Math.max(min, (500 - gap * (columns - 1)) / columns) + gap;
    const expected = (Math.ceil(1000 / columns) - Math.ceil(100 / columns)) * rowHeight;
    assert.equal(bottomSpacer.style.height, expected + 'px');
});

test('date sorts use Last-Modified, tie by filename, and keep missing dates last', async () => {
    const app = await boot();
    const calls = [];
    const dates = { '10.jpg': 'Wed, 01 Jan 2025 00:00:00 GMT', '2.jpg': 'Wed, 01 Jan 2025 00:00:00 GMT',
        'new.jpg': 'Thu, 01 Jan 2026 00:00:00 GMT', 'unknown.jpg': 'invalid' };
    app.context.fetch = async (url, options) => {
        calls.push(options.method);
        return { ok: true, headers: { get: () => dates[url.split('/').pop()] } };
    };
    app.context.sortFiles = Object.keys(dates).map(name => 'https://example.test/' + name);
    const names = files => Array.from(files, url => url.split('/').pop());
    const newest = await vm.runInContext("sortMediaFiles(sortFiles, 'newest')", app.context);
    assert.deepEqual(names(newest.files), ['new.jpg', '2.jpg', '10.jpg', 'unknown.jpg']);
    assert.equal(newest.missingCount, 1);
    const oldest = await vm.runInContext("sortMediaFiles(sortFiles, 'oldest')", app.context);
    assert.deepEqual(names(oldest.files), ['2.jpg', '10.jpg', 'new.jpg', 'unknown.jpg']);
    assert.equal(calls.length, 4, 'reuses date metadata when changing sort');
    assert.ok(calls.every(method => method === 'HEAD'));
    const filenames = await vm.runInContext("sortMediaFiles(sortFiles, 'filename')", app.context);
    assert.deepEqual(names(filenames.files), ['2.jpg', '10.jpg', 'new.jpg', 'unknown.jpg']);
    const descending = await vm.runInContext("sortMediaFiles(sortFiles, 'filename-desc')", app.context);
    assert.deepEqual(names(descending.files), ['unknown.jpg', 'new.jpg', '10.jpg', '2.jpg']);
    assert.equal(calls.length, 4, 'filename sort makes no metadata requests');
});

test('capture-date sorting prefers image capture dates with mtime and video fallback', async () => {
    const app = await boot({ config: { defaults: { sortDateSource: 'capture' } } });
    const root = 'https://example.test/frame/photos/';
    const files = ['capture-new.jpg', 'capture-old.jpg', 'fallback.jpg', 'movie.mp4', 'missing.jpg'].map(name => root + name);
    const now = Date.now();
    vm.runInContext('loadDateCache()', app.context);
    const values = {
        'capture-new.jpg': { date: 100, captureDate: 500, checked: now },
        'capture-old.jpg': { date: 900, captureDate: 200, checked: now },
        'fallback.jpg': { date: 400, captureDate: null, checked: now },
        'movie.mp4': { date: 300, captureDate: 1000, checked: now },
        'missing.jpg': { date: null, captureDate: null, checked: now }
    };
    app.context.captureEntries = Object.entries(values).map(([name, value]) => [root + name, value]);
    vm.runInContext('for (const [file, value] of captureEntries) modifiedDateCache.set(file, value)', app.context);
    app.context.captureFiles = files;
    const newest = await vm.runInContext("sortMediaFiles(captureFiles, 'newest')", app.context);
    assert.deepEqual(Array.from(newest.files, url => url.split('/').pop()),
        ['capture-new.jpg', 'fallback.jpg', 'movie.mp4', 'capture-old.jpg', 'missing.jpg']);
    assert.equal(newest.missingCount, 1);
});

test('in-place capture-date sorting keeps loaded manifest dates after the HTTP date cache expires', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest' });
    config.defaults.sortDateSource = 'capture';
    const old = Date.parse('2025-01-01T00:00:00Z');
    const recent = Date.parse('2025-02-01T00:00:00Z');
    const a = { path: 'a.jpg', mtime: recent, captureDate: old };
    const b = { path: 'Album/b.jpg', mtime: old, captureDate: recent };
    const index = { version: 1, root: { path: '', files: [a], folders: ['Album'] },
        chunks: { Album: { file: 'album.json' } } };
    const chunk = { version: 1, root: 'Album', directories: {
        Album: { path: 'Album', files: [b], folders: [] }
    } };
    const headRequests = [];
    const app = await boot({ config, search: '?view=all&sort=filename-desc', fetchHandler: async (url, options) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/library.json')) return { ok: true, json: async () => index };
        if (path.endsWith('/album.json')) return { ok: true, json: async () => chunk };
        if (options.method === 'HEAD') headRequests.push(path);
        return { ok: true, headers: { get: () => new Date(path.endsWith('/a.jpg') ? recent : old).toUTCString() } };
    } });
    const files = () => app.state().mediaFiles.map(url => url.split('/').pop());
    assert.deepEqual(files(), ['b.jpg', 'a.jpg']);
    const clock = Date.now();
    vm.runInContext(`Date.now = () => ${clock} + DATE_CACHE_TTL + 1000; trimDateCache()`, app.context);
    assert.equal(vm.runInContext('modifiedDateCache.size', app.context), 0);
    const beforeSort = app.requests.length;
    await app.get('btn-sort').listeners.click();
    assert.equal(app.get('sort-label').textContent, 'Date ↑');
    assert.deepEqual(files(), ['a.jpg', 'b.jpg'], 'the manifest capture order wins over the opposite mtime order');
    assert.deepEqual(app.requests.slice(beforeSort), []);

    delete a.captureDate;
    delete b.captureDate;
    await vm.runInContext('loadGallery({ forceCacheClear: true })', app.context);
    assert.deepEqual(files(), ['b.jpg', 'a.jpg'], 'a refreshed manifest replaces the previous capture dates');
    assert.deepEqual(headRequests, [], 'the refreshed manifest already supplies the fallback modification dates');
});

test('incomplete All Pics refresh restores failed subtree metadata until a successful listing replaces it', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', thumbnailPath: 'thumbs/', discoveryMode: 'manifest' });
    config.defaults.sortDateSource = 'capture';
    const middle = { path: 'middle.jpg', mtime: 200, thumbnailPath: 'custom/middle-before.webp' };
    const root = { path: '', folders: ['Problem', 'Healthy'], files: [middle] };
    const index = { version: 1, root, chunks: { Problem: { file: 'problem.json' }, Healthy: { file: 'healthy.json' } } };
    const photo = { path: 'Problem/Leaf/kept.jpg', captureDate: 100, mtime: 400,
        thumbnailPath: 'custom/kept.webp', exifPath: 'exif.d/kept.json' };
    const video = { path: 'Problem/Leaf/clip.mp4', mtime: 250, thumbnailPath: 'custom/clip-poster.webp', duration: 65 };
    const leaf = { path: 'Problem/Leaf', folders: [], files: [photo, video] };
    const problem = { version: 1, root: 'Problem', directories: {
        Problem: { path: 'Problem', folders: ['Leaf'], files: [] }, 'Problem/Leaf': leaf
    } };
    const healthyAlbum = { path: 'Healthy', folders: [], files: [{ path: 'Healthy/gone.jpg', mtime: 300 }] };
    const healthy = { version: 1, root: 'Healthy', directories: { Healthy: healthyAlbum } };
    let problemAvailable = true;
    const heads = [];
    const sidecars = [];
    const app = await boot({ config, search: '?view=all&sort=oldest', fetchHandler: async (url, options) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/library.json')) return { ok: true, json: async () => index };
        if (path.endsWith('/problem.json')) return { ok: problemAvailable, status: 503, json: async () => problem };
        if (path.endsWith('/healthy.json')) return { ok: true, json: async () => healthy };
        if (path.endsWith('/exif.d/kept.json')) {
            sidecars.push(url);
            return { ok: true, json: async () => ({ cameraMake: 'Recovered Camera' }) };
        }
        if (options.method === 'HEAD') heads.push(path);
        return { ok: false, status: 503 };
    } });
    const tiles = () => app.get('thumbnail-grid').children.find(child => child.className === 'virtual-window').children;
    const displayed = () => tiles().map(tile => tile.attributes['aria-label']);
    const img = path => `https://example.test/frame/thumbs/${path}`;
    const videoLabel = 'Open clip.mp4, duration 1 minute 5 seconds';
    const refresh = () => app.get('btn-refresh-grid').listeners.click();
    app.context.queueNativeImageSource = (element, source) => { element.src = source; };
    assert.deepEqual(displayed(), ['Open kept.jpg', 'Open middle.jpg', videoLabel, 'Open gone.jpg']);
    problemAvailable = false;
    healthyAlbum.files = [];
    middle.thumbnailPath = 'custom/middle-after.webp';
    await refresh();
    assert.deepEqual(displayed(), ['Open kept.jpg', 'Open middle.jpg', videoLabel]);
    assert.match(app.get('scan-failure-text').textContent, /Problem/);
    assert.deepEqual(heads, [], 'retained files keep their manifest dates');
    assert.equal(tiles()[0].mediaElement.src, img('custom/kept.webp'));
    assert.equal(tiles()[1].mediaElement.src, img('custom/middle-after.webp'), 'the healthy sibling uses its current thumbnail');
    assert.equal(tiles()[2].mediaElement.src, img('custom/clip-poster.webp'));
    assert.equal(tiles()[2].querySelectorAll('.video-duration-badge')[0].textContent, '1:05');
    vm.runInContext('enterFullScreenViewer(0)', app.context);
    assert.equal(app.get('btn-photo-info').hidden, false);
    app.get('btn-photo-info').listeners.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sidecars, ['https://example.test/frame/exif.d/kept.json']);
    assert.equal(app.get('photo-info-content').children[0].children[1].textContent, 'Recovered Camera');
    app.get('btn-show-grid').listeners.click();

    problemAvailable = true;
    leaf.files = [
        { path: photo.path, mtime: photo.mtime, captureDate: photo.captureDate, thumbnailPath: 'new/kept.webp' },
        { path: video.path, mtime: video.mtime, thumbnailPath: 'new/clip-poster.webp' }
    ];
    await refresh();
    assert.deepEqual(displayed(), ['Open kept.jpg', 'Open middle.jpg', 'Open clip.mp4']);
    assert.equal(tiles()[0].mediaElement.src, img('new/kept.webp'));
    assert.equal(tiles()[2].mediaElement.src, img('new/clip-poster.webp'));
    assert.equal(tiles()[2].querySelectorAll('.video-duration-badge').length, 0);
    vm.runInContext('enterFullScreenViewer(0)', app.context);
    assert.equal(app.get('btn-photo-info').hidden, true, 'the healthy manifest removed the sidecar');
    app.get('btn-show-grid').listeners.click();

    leaf.files = [];
    await refresh();
    assert.deepEqual(displayed(), ['Open middle.jpg']);
    assert.equal(app.get('scan-failures').hidden, true);

    leaf.files = [photo, video];
    await refresh();
    assert.deepEqual(displayed(), ['Open kept.jpg', 'Open middle.jpg', videoLabel]);
    delete problem.directories['Problem/Leaf'];
    await vm.runInContext("navigateToFolder('Problem')", app.context);
    assert.deepEqual(displayed(), [], 'an overlapping failed descendant in a new album cannot inherit old files');

    problem.directories['Problem/Leaf'] = leaf;
    await vm.runInContext("navigateToFolder('')", app.context);
    assert.deepEqual(displayed(), ['Open kept.jpg', 'Open middle.jpg', videoLabel]);
    await app.get('btn-view-mode').listeners.click();
    assert.deepEqual(displayed(), ['Open middle.jpg'], 'By Folder has only the files from its own view');
    problemAvailable = false;
    await app.get('btn-view-mode').listeners.click();
    assert.deepEqual(displayed(), ['Open middle.jpg'], 'returning to All Pics cannot resurrect another view’s files');
});

test('only undated manifest files use HEAD, and completed fallbacks are cached', async () => {
    for (const succeeds of [true, false]) {
        const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest' });
        const index = { version: 1, chunks: {}, root: { path: '', folders: [], files: [
            { path: 'indexed.jpg', mtime: Date.parse('2025-02-01T00:00:00Z') },
            { path: 'undated.jpg', captureDate: Date.parse('2025-03-01T00:00:00Z') }
        ] } };
        const heads = [];
        const fetchHandler = async (url, options) => {
            const path = new URL(url).pathname;
            if (path.endsWith('/library.json')) return { ok: true, json: async () => index };
            if (options.method === 'HEAD') heads.push(path);
            return { ok: succeeds, headers: { get: () => 'Wed, 01 Jan 2025 00:00:00 GMT' } };
        };
        const app = await boot({ config, search: '?sort=filename-desc', fetchHandler });
        await app.get('btn-sort').listeners.click();
        assert.deepEqual(app.state().mediaFiles.map(url => url.split('/').pop()), succeeds
            ? ['undated.jpg', 'indexed.jpg'] : ['indexed.jpg', 'undated.jpg']);
        assert.deepEqual(heads, ['/frame/photos/undated.jpg']);
        assert.match(app.get('btn-sort').title, succeeds ? /0 files without usable dates/ : /1 file without a usable date/);
        await boot({ config, search: '?sort=oldest', fetchHandler, initialStorage: app.saved });
        assert.deepEqual(heads, ['/frame/photos/undated.jpg'], 'reloading the manifest retains the completed HTTP lookup');
    }
});

test('large manifest listings leave cache capacity for successful and failed HEAD lookups', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest' });
    const dated = Date.parse('2025-02-01T00:00:00Z');
    const files = Array.from({ length: 2001 }, (_, i) => ({ path: `${i + 1}.jpg`, mtime: dated }));
    const index = { version: 1, chunks: {}, root: { path: '', folders: [], files: [...files, { path: 'undated.jpg' }] } };
    for (const succeeds of [true, false]) {
        const heads = [];
        const fetchHandler = async (url, options) => {
            if (new URL(url).pathname.endsWith('/library.json')) return { ok: true, json: async () => index };
            assert.equal(options.method, 'HEAD');
            heads.push(url);
            return { ok: succeeds, status: succeeds ? 200 : 503, headers: { get: () => 'Wed, 01 Jan 2025 00:00:00 GMT' } };
        };
        const options = { config, search: '?sort=oldest', fetchHandler };
        const url = 'https://example.test/frame/photos/undated.jpg';
        const app = await boot(options);
        assert.deepEqual(heads, [url]);
        const key = vm.runInContext('dateCacheKey', app.context);
        assert.deepEqual(JSON.parse(app.saved.get(key)).map(([file]) => file), [url]);
        const reloaded = await boot({ ...options, initialStorage: app.saved });
        assert.deepEqual(heads, [url]);
        assert.equal(reloaded.state().mediaFiles[succeeds ? 0 : 2001], url);
        await reloaded.get('btn-refresh-grid').listeners.click();
        assert.deepEqual(heads, [url, url], 'manual Refresh retries the fallback only');
    }
});

test('HEAD refresh preserves manifest capture date and size when mtime is unavailable', async () => {
    const app = await boot({ config: { defaults: { sortDateSource: 'capture' } } });
    const file = 'https://example.test/frame/photos/photo.jpg';
    vm.runInContext('loadDateCache()', app.context);
    app.context.captureFile = file;
    vm.runInContext('modifiedDateCache.set(captureFile, { date: 100, captureDate: 500, size: 1234, checked: Date.now() })', app.context);
    app.context.fetch = async () => { throw new Error('HEAD unavailable'); };
    const result = await vm.runInContext("sortMediaFiles([captureFile], 'newest', true)", app.context);
    assert.deepEqual(Array.from(result.files), [file]);
    assert.equal(vm.runInContext('modifiedDateCache.get(captureFile).captureDate', app.context), 500);
    assert.equal(vm.runInContext('modifiedDateCache.get(captureFile).size', app.context), 1234);
});

test('sort button cycles current label and saves choice without changing source or folder', async () => {
    const app = await boot({ search: '?album=Family' });
    assert.equal(app.get('sort-label').textContent, '#–Z');
    for (const [label, value] of [['Z–#', 'filename-desc'], ['Date ↑', 'oldest'], ['Date ↓', 'newest'], ['#–Z', 'filename']]) {
        await app.get('btn-sort').listeners.click();
        assert.equal(app.get('sort-label').textContent, label);
        assert.equal(vm.runInContext('sortMode', app.context), value);
        assert.equal(app.state().currentFolder, 'Family');
        assert.equal(app.get('btn-sort').disabled, false);
        assert.equal(JSON.parse(app.saved.get(vm.runInContext('preferenceKey', app.context))).sort, value);
        assert.equal(app.get('folder-sort-label').textContent, '#–Z');
    }
});

test('the first All Pics batch uses either natural name order before descendant listings finish', async () => {
    const root = 'https://example.test/frame/photos/';
    const namedFiles = Array.from({ length: 317 }, (_, i) => `${root}${i + 1}.jpg`);
    const incoming = Object.freeze([...namedFiles].sort());
    const children = [`${root}Child/0.jpg`, `${root}Child/1000.jpg`];
    for (const mode of ['filename', 'filename-desc']) {
        const app = await boot({ search: `?sort=${mode}` });
        app.context.incomingFiles = incoming;
        const rootFiles = vm.runInContext('Object.freeze([...incomingFiles])', app.context);
        vm.runInContext(`
            globalThis.previewSortLengths = [];
            const originalSort = Array.prototype.sort;
            Array.prototype.sort = function (compare) {
                previewSortLengths.push(this.length);
                return originalSort.call(this, compare);
            };
        `, app.context);
        const descending = mode === 'filename-desc';
        let startChild, finishChild;
        const childStarted = new Promise(resolve => { startChild = resolve; });
        const childListing = new Promise(resolve => { finishChild = resolve; });
        app.context.scanDirectory = async (folder, options) => {
            options.onDiscovery?.('manifest');
            if (!folder) return { filePaths: rootFiles, folderNames: ['Child'] };
            startChild();
            await childListing;
            return { filePaths: children, folderNames: [] };
        };
        const loading = vm.runInContext("galleryViewMode = 'all'; loadGallery()", app.context);
        await childStarted;
        try {
            const expected = descending ? [...namedFiles].reverse() : namedFiles;
            assert.deepEqual(app.state().mediaFiles, expected.slice(0, 100));
            assert.ok(app.context.previewSortLengths.includes(100));
            assert.ok(app.context.previewSortLengths.every(length => length <= 100),
                'the first render sorts at most the preview batch');
            const window = app.get('thumbnail-grid').children.find(child => child.className === 'virtual-window');
            assert.equal(window.children[0].attributes['aria-label'], `Open ${descending ? 317 : 1}.jpg`);
        } finally {
            finishChild();
            await loading;
        }
        const expected = [children[0], ...namedFiles, children[1]];
        assert.deepEqual(app.state().mediaFiles, descending ? expected.reverse() : expected);
    }
});

test('filename sorting keeps natural numeric order and uses the full URL to break case-insensitive ties', async () => {
    const app = await boot();
    const tied = ['two/Photo02.jpg', 'zero/photo2.jpg', 'one/PHOTO2.jpg'].map(path => `https://example.test/${path}`);
    const later = 'https://example.test/Photo10.jpg';
    app.context.sortPaths = [tied[0], later, tied[1], tied[2]];
    const expected = [...tied].sort((a, b) => a.localeCompare(b)).concat(later);
    for (const [mode, order] of [['filename', expected], ['filename-desc', [...expected].reverse()]]) {
        const result = vm.runInContext(`firstFilesByName(sortPaths, '${mode}')`, app.context);
        assert.deepEqual(Array.from(result), order);
    }
});

test('file date tooltip follows completed results, survives Folder Sort, and clears in name mode', async () => {
    const app = await boot({ search: '?sort=filename-desc' });
    const root = 'https://example.test/frame/photos/';
    app.context.scanDirectory = async folder => folder
        ? { filePaths: [`${root}${folder}/cover.jpg`], folderNames: [] }
        : { filePaths: [`${root}a.jpg`, `${root}b.jpg`], folderNames: ['Album'] };
    let bHasDate = false;
    app.context.fetch = async url => ({ ok: true, headers: { get: () =>
        bHasDate || url.endsWith('/a.jpg') ? 'Wed, 01 Jan 2025 00:00:00 GMT' : null } });
    await vm.runInContext('loadGallery({ preserveView: false })', app.context);
    const fileSort = app.get('btn-sort');
    await fileSort.listeners.click();
    assert.equal(app.get('sort-label').textContent, 'Date ↑');
    assert.match(fileSort.title, /1 file without a usable date sorts last/);
    const tooltip = fileSort.title;
    await app.get('btn-folder-sort').listeners.click();
    assert.equal(fileSort.title, tooltip);

    bHasDate = true;
    await vm.runInContext('loadGallery({ forceCacheClear: true })', app.context);
    assert.match(fileSort.title, /0 files without usable dates sort last/);
    await fileSort.listeners.click();
    await fileSort.listeners.click();
    assert.equal(app.get('sort-label').textContent, '#–Z');
    assert.doesNotMatch(fileSort.title, /without usable dates|without a usable date/);
});

test('name sorts keep the other list and its tiles without fresh listings or date requests', async () => {
    const app = await boot();
    const root = 'https://example.test/frame/photos/';
    const files = [`${root}2.jpg`, `${root}10.jpg`];
    const folders = ['2', '10'];
    const requests = [];
    app.context.scanDirectory = async (folder, options) => {
        requests.push(`LIST ${folder}`);
        options?.onDiscovery?.('directory');
        return folder ? { filePaths: [`${root}${folder}/cover.jpg`], folderNames: [] }
            : { filePaths: files, folderNames: folders };
    };
    app.context.fetch = async (url, options) => {
        requests.push(`${options.method} ${url}`);
        return { ok: true, headers: { get: () => url.includes('/10')
            ? 'Thu, 02 Jan 2025 00:00:00 GMT' : 'Wed, 01 Jan 2025 00:00:00 GMT' } };
    };
    const grid = app.get('thumbnail-grid');
    const albumTiles = () => grid.children.filter(child => child.dataset.albumFolder !== undefined);
    const fileTiles = () => [...grid.children.find(child => child.className === 'virtual-window').children];
    await vm.runInContext("folderSortMode = 'newest'; loadGallery({ preserveView: false })", app.context);
    const beforeAlbums = albumTiles();
    assert.deepEqual(beforeAlbums.map(tile => tile.dataset.albumFolder), ['10', '2']);
    requests.length = 0;
    await app.get('btn-sort').listeners.click();
    assert.deepEqual(app.state().mediaFiles, [...files].reverse());
    assert.deepEqual(albumTiles(), beforeAlbums);
    assert.equal(albumTiles()[0], beforeAlbums[0]);
    assert.deepEqual(requests, []);

    await vm.runInContext("folderSortMode = 'filename'; sortMode = 'oldest'; loadGallery({ preserveView: false })", app.context);
    vm.runInContext('modifiedDateCache.clear()', app.context);
    const beforeFiles = fileTiles();
    requests.length = 0;
    await app.get('btn-folder-sort').listeners.click();
    assert.deepEqual(albumTiles().map(tile => tile.dataset.albumFolder), ['10', '2']);
    assert.deepEqual(app.state().mediaFiles, files);
    assert.equal(fileTiles()[0], beforeFiles[0]);
    assert.equal(fileTiles()[1], beforeFiles[1]);
    assert.deepEqual(requests, []);
});

test('folder sort uses manifest dates independently at the root and inside an album', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest' });
    const folderNames = ['2', '10', 'Missing', 'Old'];
    const record = (path, mtimeNs, folders = [], files = []) => ({ path, mtimeNs, folders, files });
    const files = [{ path: '10.jpg', mtime: 1 }, { path: '2.jpg', mtime: 2 }];
    const index = { version: 1, root: record('', 1, folderNames, files), chunks: {
        '2': { file: 'chunks/2.json', mtimeNs: 20 },
        '10': { file: 'chunks/10.json', mtimeNs: 20 },
        Missing: { file: 'chunks/Missing.json' }, Old: { file: 'chunks/Old.json', mtimeNs: 10 }
    } };
    const app = await boot({ config, search: '?sort=oldest', fetchHandler: async (url, options) => {
        assert.notEqual(options.method, 'HEAD');
        if (url.endsWith('/library.json')) return { ok: true, json: async () => index };
        const name = url.split('/').pop().replace('.json', '');
        const childNames = name === '2' ? folderNames : [];
        const directories = { [name]: record(name, 20, childNames) };
        for (const child of childNames) {
            const path = `${name}/${child}`;
            directories[path] = record(path, index.chunks[child].mtimeNs);
        }
        return { ok: true, json: async () => ({ version: 1, root: name, directories }) };
    } });
    const folders = () => Array.from(vm.runInContext('subfolders', app.context));
    const media = () => app.state().mediaFiles.map(url => url.split('/').pop());
    assert.deepEqual(folders(), folderNames);
    assert.deepEqual(media(), ['10.jpg', '2.jpg']);
    app.get('btn-grid-options').listeners.click();
    assert.equal(app.get('grid-options-menu').hidden, false);
    for (const [order, label, expected] of [
        ['filename-desc', 'Z–#', ['Old', 'Missing', '10', '2']],
        ['oldest', 'Date ↑', ['Old', '2', '10', 'Missing']],
        ['newest', 'Date ↓', ['2', '10', 'Old', 'Missing']]
    ]) {
        await app.get('btn-folder-sort').listeners.click();
        assert.equal(app.get('folder-sort-label').textContent, label);
        assert.deepEqual(folders(), expected);
        assert.deepEqual(media(), ['10.jpg', '2.jpg']);
        assert.equal(app.get('grid-options-menu').hidden, false);
        assert.equal(JSON.parse(app.saved.get(vm.runInContext('preferenceKey', app.context))).folderSort, order);
    }
    await vm.runInContext("navigateToFolder('2')", app.context);
    assert.deepEqual(folders(), ['2', '10', 'Old', 'Missing']);
    await app.get('btn-view-mode').listeners.click();
    assert.equal(app.get('btn-folder-sort').hidden, true);
    assert.equal(app.get('btn-sort').hidden, false);
});

test('directory folder date sort requests only the selected level and leaves unavailable dates last', async () => {
    const app = await boot();
    const heads = [];
    app.context.fetch = async (url, { method }) => {
        assert.equal(method, 'HEAD');
        heads.push(url);
        const time = url.endsWith('/2/') ? 'Sun, 01 Aug 2021 00:00:00 GMT' :
            url.endsWith('/10/') ? 'Mon, 02 Aug 2021 00:00:00 GMT' : null;
        return { ok: true, headers: { get: name => name === 'Last-Modified' ? time : null } };
    };
    const sort = async mode => Array.from(await vm.runInContext(
        `sortFolderNames({folderNames: ['10', 'Missing', '2']}, 'Parent', '${mode}', new AbortController().signal)`, app.context));
    assert.deepEqual(await sort('filename'), ['2', '10', 'Missing']);
    assert.deepEqual(heads, []);
    assert.deepEqual(await sort('newest'), ['10', '2', 'Missing']);
    assert.deepEqual(heads.sort(), ['10', '2', 'Missing'].map(name => `https://example.test/frame/photos/Parent/${name}/`));
    assert.deepEqual(await sort('oldest'), ['2', '10', 'Missing']);
});

test('folder and file sort config, saved preferences, and URL overrides are independent', () => {
    const config = normalize({ defaults: { sort: 'oldest', folderSort: 'filename-desc' } });
    const saved = () => JSON.stringify({ sort: 'newest', folderSort: 'oldest' });
    const settings = api.resolveSettings(config, '?folderSort=newest&sort=filename-desc', saved).settings;
    assert.equal(settings.sort, 'filename-desc');
    assert.equal(settings.folderSort, 'newest');
    assert.equal(api.resolveSettings(config, '?remember=0', saved).settings.folderSort, 'filename-desc');
    assert.equal(api.resolveSettings(config, '', () => JSON.stringify({ sort: 'filename' })).settings.folderSort, 'filename-desc');
    assert.throws(() => normalize({ defaults: { folderSort: 'reverse' } }), /folderSort must/);
});
test('refresh timing has profile defaults and validated config overrides', () => {
    for (const raw of [{}, shipped]) {
        const config = normalize(raw);
        assert.equal(api.resolveSettings(config, '').settings.refreshInterval, 120);
        assert.equal(api.resolveSettings(config, '?profile=embed').settings.refreshInterval, 300);
    }
    const config = normalize({ defaults: { refreshInterval: 120 }, embed: { refreshInterval: 600 } });
    assert.equal(api.resolveSettings(config, '', () => JSON.stringify({ refreshInterval: 1 })).settings.refreshInterval, 1);
    assert.equal(api.resolveSettings(config, '?profile=embed').settings.refreshInterval, 600);
    for (const value of [0, -1, 1.5, 86401, '60', null]) {
        assert.throws(() => normalize({ defaults: { refreshInterval: value } }));
    }
});

test('automatic refresh uses resolved timing and respects disabled refresh', async () => {
    for (const [search, config, seconds] of [
        ['', {}, 120], ['?profile=embed', {}, 300],
        ['', { index: { refreshInterval: 120 } }, 120]
    ]) {
        const app = await boot({ search, config });
        const delays = [];
        app.context.setInterval = (_callback, delay) => { delays.push(delay); return 1; };
        vm.runInContext('clearAutoRefreshTimer(); startAutoRefreshTimer()', app.context);
        assert.deepEqual(delays, [seconds * 1000]);
        vm.runInContext('autoRefreshEnabled = false; startAutoRefreshTimer()', app.context);
        assert.equal(delays.length, 1);
    }
});

test('a pending file sort survives Auto Refresh but cancels on album navigation', async () => {
    for (const action of ['refresh', 'navigate']) {
        const app = await boot({ search: '?sort=filename-desc&folderSort=filename-desc', trackIntervals: true });
        const root = 'https://example.test/frame/photos/';
        app.context.scanDirectory = async (folder, options) => {
            options.onDiscovery?.('directory');
            const path = folder ? `${folder}/` : '';
            return { folderNames: [], filePaths: [`${root}${path}2.jpg`, `${root}${path}10.jpg`] };
        };
        await vm.runInContext('loadGallery({ preserveView: false })', app.context);
        assert.equal(app.get('sort-label').textContent, 'Z–#');
        let holdStarted;
        let heldSignal;
        const started = new Promise(resolve => { holdStarted = resolve; });
        app.context.fetch = async (url, options) => {
            assert.equal(options.method, 'HEAD');
            if (!heldSignal) {
                heldSignal = options.signal;
                await new Promise((_, reject) => {
                    heldSignal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
                    holdStarted();
                });
            }
            return { ok: true, headers: { get: () => url.endsWith('/2.jpg')
                ? 'Wed, 01 Jan 2025 00:00:00 GMT' : 'Thu, 02 Jan 2025 00:00:00 GMT' } };
        };
        const sorting = app.get('btn-sort').listeners.click();
        await started;
        const refreshing = action === 'refresh';
        if (refreshing) {
            const load = vm.runInContext('loadGallery', app.context);
            let refresh;
            app.context.loadGallery = options => { refresh = load(options); return refresh; };
            [...app.intervals.values()][0].fn();
            assert.ok(refresh, 'the scheduled timer started a refresh');
            await refresh;
        } else {
            await vm.runInContext("navigateToFolder('Next')", app.context);
        }
        await sorting;
        assert.equal(heldSignal.aborted, true);
        assert.equal(app.state().currentFolder, refreshing ? '' : 'Next');
        assert.deepEqual(app.state().mediaFiles.map(url => url.split('/').pop()), refreshing
            ? ['2.jpg', '10.jpg'] : ['10.jpg', '2.jpg']);
        assert.equal(app.get('sort-label').textContent, refreshing ? 'Date ↑' : 'Z–#');
        assert.equal(app.get('btn-sort').disabled, false);
        const saved = JSON.parse(app.saved.get(vm.runInContext('preferenceKey', app.context)));
        assert.equal(saved.sort, refreshing ? 'oldest' : undefined, 'only a completed user selection persists');
        assert.equal(saved.folderSort, undefined, 'an untouched URL choice is not a browser preference');
    }
});

test('long slideshow intervals resolve from config saved preferences and URL and reach the timer', async () => {
    for (const interval of [300, 900, 3600]) {
        assert.equal(api.resolveSettings(normalize({ embed: { interval } }), '?profile=embed').settings.interval, interval);
        assert.equal(api.resolveSettings(normalize({}), '', () => JSON.stringify({ interval })).settings.interval, interval);
        const app = await boot({ search: '?autoplay=1&interval=' + interval });
        assert.equal(app.get('select-interval').value, String(interval));
        let tick;
        app.context.requestAnimationFrame = callback => { tick = callback; return 1; };
        vm.runInContext('imageReady = true; startSlideshowTimer()', app.context);
        tick(interval * 500);
        assert.equal(app.get('progress-bar').style.width, '50%');
    }
});

test('date cache persists across reloads and manual refresh replaces stored dates', async () => {
    const app = await boot();
    app.context.sortFiles = ['https://example.test/frame/photos/a.jpg'];
    app.context.fetch = async () => ({ ok: true, headers: { get: () => 'Thu, 01 Jan 2026 00:00:00 GMT' } });
    await vm.runInContext("sortMediaFiles(sortFiles, 'newest')", app.context);
    vm.runInContext('modifiedDateCache.get(sortFiles[0]).captureDate = 1700000000000; saveDateCache()', app.context);
    const key = vm.runInContext('dateCacheKey', app.context);
    const stored = app.saved.get(key);
    assert.equal(JSON.parse(stored).length, 1);
    const reload = await boot();
    reload.saved.set(key, stored);
    reload.context.sortFiles = app.context.sortFiles;
    let calls = 0;
    reload.context.fetch = async () => { calls++; return { ok: true, headers: { get: () => 'Fri, 02 Jan 2026 00:00:00 GMT' } }; };
    await vm.runInContext("sortMediaFiles(sortFiles, 'oldest')", reload.context);
    assert.equal(calls, 0);
    assert.equal(vm.runInContext('modifiedDateCache.get(sortFiles[0]).captureDate', reload.context), 1700000000000);
    await vm.runInContext("sortMediaFiles(sortFiles, 'oldest', true)", reload.context);
    assert.equal(calls, 1);
    assert.equal(JSON.parse(reload.saved.get(key))[0][1].date, Date.parse('2026-01-02T00:00:00Z'));
    assert.equal(JSON.parse(reload.saved.get(key))[0][1].captureDate, 1700000000000);
});

test('date cache expires after 24 hours and evicts oldest checked entries', async () => {
    const app = await boot();
    vm.runInContext('loadDateCache()', app.context);
    const key = vm.runInContext('dateCacheKey', app.context);
    const now = Date.now();
    const root = 'https://example.test/frame/photos/';
    const entries = Array.from({ length: 2002 }, (_, i) => [root + i + '.jpg', { date: i, checked: now - 5000 + i }]);
    entries.push([root + 'expired.jpg', { date: 1, checked: now - 86400000 }]);
    entries.push([root + 'future.jpg', { date: 1, checked: now + 86400000 }]);
    app.saved.set(key, JSON.stringify(entries));
    vm.runInContext('dateCacheKey = null; loadDateCache(); saveDateCache()', app.context);
    const kept = JSON.parse(app.saved.get(key));
    assert.equal(kept.length, 2000);
    assert.equal(kept[0][0], root + '2.jpg');
    assert.ok(!kept.some(([url]) => /expired|future/.test(url)));
    app.context.sortFiles = [root + 'expired.jpg'];
    let calls = 0;
    app.context.fetch = async () => { calls++; return { ok: true, headers: { get: () => null } }; };
    await vm.runInContext("sortMediaFiles(sortFiles, 'newest')", app.context);
    assert.equal(calls, 1);
    assert.equal(JSON.parse(app.saved.get(key)).length, 2000);
});

test('date cache tolerates corrupt or unavailable storage and isolates sources', async () => {
    for (const blocked of [false, true]) {
        const app = await boot({ storageBlocked: blocked });
        const key = vm.runInContext('loadDateCache(); dateCacheKey', app.context);
        app.saved.set(key, '{broken');
        vm.runInContext('dateCacheKey = null', app.context);
        app.context.sortFiles = ['https://example.test/frame/photos/a.jpg'];
        let calls = 0;
        app.context.fetch = async () => { calls++; return { ok: true, headers: { get: () => null } }; };
        if (!blocked) app.context.localStorage.setItem = () => { throw new Error('Quota exceeded'); };
        await vm.runInContext("sortMediaFiles(sortFiles, 'newest')", app.context);
        await vm.runInContext("sortMediaFiles(sortFiles, 'oldest')", app.context);
        assert.equal(calls, 1, 'memory fallback avoids repeated requests');
        vm.runInContext("activeSource = { id: 'other', url: 'https://other.test/photos/' }; loadDateCache()", app.context);
        assert.notEqual(vm.runInContext('dateCacheKey', app.context), key);
        assert.equal(vm.runInContext('modifiedDateCache.size', app.context), 0);
    }
});

test('failed date requests fall back to filenames and explicit refresh retries metadata', async () => {
    const app = await boot();
    let calls = 0;
    app.context.fetch = async () => { calls++; throw new Error('HEAD blocked'); };
    app.context.sortFiles = ['https://example.test/10.jpg', 'https://example.test/2.jpg'];
    const result = await vm.runInContext("sortMediaFiles(sortFiles, 'newest')", app.context);
    assert.equal(result.files[0], 'https://example.test/2.jpg');
    await vm.runInContext("sortMediaFiles(sortFiles, 'oldest', true)", app.context);
    assert.equal(calls, 4);
});

test('date lookup limits parallel requests and abort stops remaining work', async () => {
    const app = await boot();
    app.context.sortFiles = Array.from({ length: 12 }, (_, i) => 'https://example.test/' + i + '.jpg');
    let timeout;
    app.context.setTimeout = callback => { timeout = callback; return 77; };
    let calls = 0;
    app.context.fetch = (_, options) => {
        calls++;
        return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    };
    const pending = vm.runInContext("sortMediaFiles(sortFiles, 'newest')", app.context);
    assert.equal(calls, 4);
    timeout();
    const result = await pending;
    assert.equal(calls, 4);
    assert.equal(result.files.length, 12);
});

test('album preview selects the first naturally sorted image, skipping videos', async () => {
    const app = await boot();
    app.context.DOMParser = class { parseFromString() {
        return { querySelectorAll: () => ['10.jpg', '2.jpg', '1.mp4', 'Nested/'].map(href => ({ getAttribute: () => href })) };
    } };
    const item = app.get('test-album');
    const subtitle = app.get('test-album-subtitle');
    item.querySelector = selector => selector === '.album-subtitle' ? subtitle : null;
    const classes = new Set();
    item.classList = { add: name => classes.add(name), remove: name => classes.delete(name) };
    app.context.albumItem = item;
    await vm.runInContext("loadAlbumPreview(albumItem, 'Family', new AbortController().signal)", app.context);
    assert.equal(item.children.length, 1);
    const cover = item.children[0];
    assert.equal(cover.src, 'https://example.test/frame/photos/Family/2.jpg');
    assert.equal(cover.hidden, true);
    cover.onload();
    assert.equal(cover.hidden, false);
    assert.ok(classes.has('has-album-cover'));
    assert.equal(subtitle.textContent, '3 items');
    assert.equal(item.dataset.directFiles, '3');
    assert.equal(item.dataset.directFolders, '1');
    assert.equal(app.requests.filter(url => url.endsWith('/Family/')).length, 1, 'count reuses the cover listing');
    cover.onerror();
    assert.equal(cover.hidden, true);
    assert.equal(classes.has('has-album-cover'), false);
    assert.equal(app.requests.some(url => url.endsWith('/Nested/')), false);
});

async function albumPosterFixture(entries, folderNames = []) {
    const app = await boot();
    app.context.coverStarts = [];
    app.context.coverEntries = entries;
    app.context.coverFolders = folderNames;
    app.context.coverScans = [];
    app.context.albumItem = app.get('poster-album');
    const create = app.context.document.createElement;
    app.context.document.createElement = tag => {
        assert.notEqual(tag, 'video', 'album covers never create preview videos');
        return create(tag);
    };
    vm.runInContext(`
        activeSource = { ...activeSource, thumbnailUrl: 'https://example.test/frame/thumbs/' };
        queueNativeImageSource = (image, source, signal, options) => {
            coverStarts.push({ image, source, signal });
            options.onStart?.();
            return Promise.resolve();
        };
        scanDirectory = async folder => {
            coverScans.push(folder);
            return listingFromManifest({ path: folder, files: coverEntries,
                folders: coverFolders }, folder);
        };
    `, app.context);
    return app;
}
async function flushAlbumCover() { for (let index = 0; index < 25; index++) await Promise.resolve(); }

test('album cover chooses a manifest video poster before an image and preserves direct counts', async () => {
    const app = await albumPosterFixture([
        { path: 'Family/1.AVI', thumbnailPath: 'Family/1.AVI.webp' },
        { path: 'Family/2.jpg' }
    ], ['Nested']);
    await vm.runInContext("loadAlbumPreview(albumItem, 'Family', new AbortController().signal)", app.context);
    assert.equal(app.context.coverStarts[0].source, 'https://example.test/frame/thumbs/Family/1.AVI.webp');
    assert.equal(app.context.albumItem.dataset.directFiles, '2');
    assert.equal(app.context.albumItem.dataset.directFolders, '1');
    assert.deepEqual(Array.from(app.context.coverScans), ['Family']);
    app.context.albumItem.coverImage.onload();
    assert.equal(app.context.albumItem.coverImage.hidden, false);
    assert.equal(app.context.coverStarts.length, 1);
    assert.equal(app.requests.some(url => String(url).endsWith('.AVI')), false);
});

test('video-only album gets a poster cover; missing or invalid explicit posters skip to images', async () => {
    for (const thumbnailPath of [undefined, '../unsafe.webp', 'Family/1.mov.webp']) {
        const app = await albumPosterFixture([
            { path: 'Family/1.mov', thumbnailPath },
            ...(thumbnailPath === 'Family/1.mov.webp' ? [] : [{ path: 'Family/2.jpg' }])
        ]);
        await vm.runInContext("loadAlbumPreview(albumItem, 'Family', new AbortController().signal)", app.context);
        assert.match(app.context.coverStarts[0].source,
            thumbnailPath === 'Family/1.mov.webp' ? /1\.mov\.webp$/ : /2\.jpg\.webp$/);
        assert.equal(app.context.albumItem.hidden, false);
    }
});

test('failed video posters advance through direct candidates without loading original videos', async () => {
    const app = await albumPosterFixture([
        { path: 'Family/1.mp4', thumbnailPath: 'Family/1.mp4.webp' },
        { path: 'Family/2.webm', thumbnailPath: 'Family/2.webm.webp' }
    ]);
    await vm.runInContext("loadAlbumPreview(albumItem, 'Family', new AbortController().signal)", app.context);
    app.context.albumItem.coverImage.onerror();
    app.context.albumItem.coverImage.onerror();
    await flushAlbumCover();
    assert.match(app.context.coverStarts[1].source, /2\.webm\.webp$/);
    app.context.albumItem.coverImage.onerror();
    await flushAlbumCover();
    assert.equal(app.context.coverStarts.length, 2);
    assert.equal(app.context.albumItem.coverImage.hidden, true);
    assert.equal(app.context.albumItem.hidden, false, 'failed video covers do not hide a nonempty album');
    assert.deepEqual(Array.from(app.context.coverScans), ['Family'], 'fallback reuses the listing');
    assert.ok(app.context.coverStarts.every(load => load.source.endsWith('.webp')));
});

test('video poster timeouts advance once and cancellation prevents late fallback', async () => {
    const app = await albumPosterFixture([
        { path: 'Family/1.mp4', thumbnailPath: 'Family/1.mp4.webp' },
        { path: 'Family/2.mp4', thumbnailPath: 'Family/2.mp4.webp' }
    ]);
    const timers = new Map(); let timerId = 0;
    app.context.setTimeout = (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; };
    app.context.clearTimeout = id => timers.delete(id);
    app.context.coverOwner = new AbortController();
    await vm.runInContext("loadAlbumPreview(albumItem, 'Family', coverOwner.signal)", app.context);
    const expired = [...timers.values()].find(timer => timer.delay === 30000);
    expired.fn();
    await flushAlbumCover();
    assert.equal(app.context.coverStarts.length, 2);
    const lateError = app.context.albumItem.coverImage.onerror;
    app.context.coverOwner.abort();
    lateError();
    await flushAlbumCover();
    assert.equal(app.context.coverStarts.length, 2);
    assert.equal(timers.size, 0);
});

test('album poster fallback is bounded and ignored descendants retain the visible album', async () => {
    const app = await albumPosterFixture(Array.from({ length: 10 }, (_, i) => ({
        path: `Family/${i}.mp4`, thumbnailPath: `Family/${i}.mp4.webp`
    })));
    await vm.runInContext("loadAlbumPreview(albumItem, 'Family', new AbortController().signal)", app.context);
    for (let index = 0; index < 10; index++) {
        app.context.albumItem.coverImage.onerror();
        await flushAlbumCover();
    }
    assert.equal(app.context.coverStarts.length, 8);
    assert.equal(app.context.coverScans.length, 1);
    assert.equal(app.context.albumItem.hidden, false);
    assert.equal(app.context.albumItem.dataset.directFiles, '10');
});

test('refreshing manifest poster availability replaces or removes album video cover eligibility', async () => {
    const app = await albumPosterFixture([{ path: 'Family/1.m4v' }, { path: 'Family/2.jpg' }]);
    await vm.runInContext("loadAlbumPreview(albumItem, 'Family', new AbortController().signal)", app.context);
    assert.match(app.context.coverStarts.at(-1).source, /2\.jpg\.webp$/);
    app.context.coverEntries[0].thumbnailPath = 'Family/1.m4v.webp';
    vm.runInContext('resetPersistentManifest(); startAlbumPreviews()', app.context);
    await vm.runInContext("loadAlbumPreview(albumItem, 'Family', new AbortController().signal)", app.context);
    assert.match(app.context.coverStarts.at(-1).source, /1\.m4v\.webp$/);
    delete app.context.coverEntries[0].thumbnailPath;
    vm.runInContext('resetPersistentManifest(); startAlbumPreviews()', app.context);
    await vm.runInContext("loadAlbumPreview(albumItem, 'Family', new AbortController().signal)", app.context);
    assert.match(app.context.coverStarts.at(-1).source, /2\.jpg\.webp$/);
});

test('failed video cover tries the direct image before descending and cancelled listings cannot publish', async () => {
    const app = await albumPosterFixture([
        { path: 'Family/1.mp4', thumbnailPath: 'Family/1.mp4.webp' }, { path: 'Family/2.jpg' }
    ], ['Nested']);
    await vm.runInContext("loadAlbumPreview(albumItem, 'Family', new AbortController().signal)", app.context);
    app.context.albumItem.coverImage.onerror();
    await flushAlbumCover();
    assert.match(app.context.coverStarts.at(-1).source, /Family\/2\.jpg\.webp$/);
    assert.deepEqual(Array.from(app.context.coverScans), ['Family']);
    const stale = await albumPosterFixture([]);
    let resolve;
    stale.context.scanDirectory = () => new Promise(done => { resolve = done; });
    stale.context.coverOwner = new AbortController();
    const pending = vm.runInContext("loadAlbumPreview(albumItem, 'Family', coverOwner.signal)", stale.context);
    stale.context.coverOwner.abort();
    resolve({ filePaths: ['https://example.test/frame/photos/Family/photo.jpg'], folderNames: [] });
    await pending;
    assert.equal(stale.context.coverStarts.length, 0);
});

test('optional persistent manifest paths resolve safely and require JSON', () => {
    const source = normalize({ sources: [{
        id: 'photos', label: 'Photos', path: 'photos/',
        thumbnailPath: 'thumbnails/', manifestPath: 'folderframe-data/library.json'
    }] }).sources[0];
    assert.equal(source.manifestUrl, 'https://example.test/frame/folderframe-data/library.json');
    assert.equal(source.discoveryMode, 'auto');
    assert.equal(normalize({ sources: [{
        id: 'static', label: 'Static', path: 'photos/',
        manifestPath: 'folderframe-data/library.json', discoveryMode: 'manifest'
    }] }).sources[0].discoveryMode, 'manifest');
    assert.equal(normalize({ sources: [{
        id: 'live', label: 'Live', path: 'photos/', discoveryMode: 'directory'
    }] }).sources[0].discoveryMode, 'directory');
    assert.throws(() => normalize({ sources: [{
        id: 'bad', label: 'Bad', path: 'photos/', discoveryMode: 'manifest'
    }] }), /requires manifestPath/);
    assert.throws(() => normalize({ sources: [{
        id: 'bad', label: 'Bad', path: 'photos/', discoveryMode: 'clever'
    }] }), /discoveryMode/);
    for (const manifestPath of ['', 'file:///tmp/index.json', 'https://user:pass@example.test/index.json',
        'index.json?old=1', 'index.txt', '..\\index.json']) {
        assert.throws(() => normalize({ sources: [{ id: 'p', label: 'P', path: 'photos/', manifestPath }] }), /manifestPath/);
    }
});

test('folder-only albums flow a bounded descendant image up as their cover', async () => {
    const app = await boot();
    const calls = [];
    app.context.scanDirectory = async folder => {
        calls.push(folder);
        if (folder === '2025') return { filePaths: [], folderNames: ['January'] };
        if (folder === '2025/January') return { filePaths: [], folderNames: ['01'] };
        return { filePaths: ['https://example.test/frame/photos/2025/January/01/photo.jpg'], folderNames: [] };
    };
    app.context.albumItem = app.get('year-album');
    await vm.runInContext("loadAlbumPreview(albumItem, '2025', new AbortController().signal)", app.context);
    assert.deepEqual(calls, ['2025', '2025/January', '2025/January/01']);
    assert.equal(app.context.albumItem.children[0].src, 'https://example.test/frame/photos/2025/January/01/photo.jpg');
});

test('descendant album-cover lookup stops at its depth bound without hiding an unconfirmed album', async () => {
    const app = await boot();
    let calls = 0;
    app.context.scanDirectory = async folder => {
        calls++;
        return { filePaths: [], folderNames: ['Next'] };
    };
    app.context.albumItem = app.get('deep-album');
    await vm.runInContext("loadAlbumPreview(albumItem, 'Deep', new AbortController().signal)", app.context);
    assert.equal(calls, 5);
    assert.equal(app.context.albumItem.children.length, 0);
    assert.equal(app.context.albumItem.hidden, false);
});

test('album covers prefer generated thumbnails and fall back to originals', async () => {
    const app = await boot({ config: { sources: [{
        id: 'photos', label: 'Photos', path: 'photos/', thumbnailPath: 'thumbs/'
    }] } });
    app.context.DOMParser = class { parseFromString() {
        return { querySelectorAll: () => [{ getAttribute: () => 'cover.jpg' }] };
    } };
    const item = app.get('thumbnail-album');
    app.context.thumbnailAlbum = item;
    await vm.runInContext("loadAlbumPreview(thumbnailAlbum, 'Family', new AbortController().signal)", app.context);
    const cover = item.children[0];
    assert.equal(cover.src, 'https://example.test/frame/thumbs/Family/cover.jpg.webp');
    cover.onerror();
    await Promise.resolve();
    assert.equal(cover.src, 'https://example.test/frame/photos/Family/cover.jpg');
});

test('empty, video-only, and failed album listings retain the folder fallback', async () => {
    const app = await boot();
    app.context.albumItem = app.get('test-album');
    for (const entries of [[], ['clip.mp4', 'Nested/']]) {
        app.context.DOMParser = class { parseFromString() {
            return { querySelectorAll: () => entries.map(href => ({ getAttribute: () => href })) };
        } };
        await vm.runInContext("loadAlbumPreview(albumItem, 'Empty', new AbortController().signal)", app.context);
        assert.equal(app.context.albumItem.children.length, 0);
    }
    app.context.fetch = async () => { throw new Error('offline'); };
    await vm.runInContext("loadAlbumPreview(albumItem, 'Offline', new AbortController().signal)", app.context);
    assert.equal(app.context.albumItem.children.length, 0);
});

test('HEIC album covers use generated previews only and never fall back to conversion', async () => {
    const app = await boot({ config: { sources: [{
        id: 'photos', label: 'Photos', path: 'photos/', thumbnailPath: 'thumbs/'
    }] } });
    app.context.albumItem = app.get('test-album');
    app.context.DOMParser = class { parseFromString() {
        return { querySelectorAll: () => [{ getAttribute: () => 'cover.heic' }] };
    } };
    vm.runInContext("specialCalls = 0; getSpecialImageURL = async () => { specialCalls++; return 'blob:cover'; }", app.context);
    await vm.runInContext("loadAlbumPreview(albumItem, 'Family', new AbortController().signal)", app.context);
    const cover = app.context.albumItem.children[0];
    assert.equal(cover.src, 'https://example.test/frame/thumbs/Family/cover.heic.webp');
    cover.onerror();
    await Promise.resolve();
    assert.equal(vm.runInContext('specialCalls', app.context), 0);
    assert.equal(cover.hidden, true);
    assert.equal(app.context.albumItem.children.length, 1);
});

test('sort date source defaults to mtime and supports profile and URL overrides', () => {
    const config = normalize({
        defaults: { sortDateSource: 'capture' },
        index: { sortDateSource: 'mtime' },
        embed: { sortDateSource: 'capture' }
    });
    assert.equal(api.resolveSettings(normalize({}), '').settings.sortDateSource, 'mtime');
    assert.equal(api.resolveSettings(config, '').settings.sortDateSource, 'mtime');
    assert.equal(api.resolveSettings(config, '?profile=embed').settings.sortDateSource, 'capture');
    assert.equal(api.resolveSettings(config, '?sortDate=capture').settings.sortDateSource, 'capture');
    assert.equal(api.resolveSettings(config, '?sortDate=mtime').settings.sortDateSource, 'mtime');
    assert.equal(api.resolveSettings(config, '', () => JSON.stringify({ sortDateSource: 'capture' })).settings.sortDateSource, 'mtime',
        'date-source policy is not a saved user preference');
    assert.throws(() => normalize({ defaults: { sortDateSource: 'taken' } }), /sortDateSource must/);
    assert.ok(api.resolveSettings(config, '?sortDate=taken').warnings.length);
});

test('album cover queue limits concurrent lookups and cancels queued work', async () => {
    const app = await boot();
    const pending = [];
    let calls = 0;
    app.context.loadAlbumPreview = async () => {
        calls++;
        await new Promise(resolve => pending.push(resolve));
    };
    const observe = vm.runInContext('startAlbumPreviews()', app.context);
    for (let i = 0; i < 8; i++) observe({ dataset: { albumFolder: 'Album' + i } });
    assert.equal(calls, 3);
    pending.shift()();
    await Promise.resolve(); await Promise.resolve();
    assert.equal(calls, 4);
    vm.runInContext('stopAlbumPreviews()', app.context);
    pending.forEach(resolve => resolve());
    await Promise.resolve(); await Promise.resolve();
    assert.equal(calls, 4);
});

test('logo returns index and embed to the current source root without restarting playback', async () => {
    for (const profile of ['index', 'embed']) {
        const app = await boot({ search: '?profile=' + profile + '&album=Family/2026',
            config: { sources: [{ id: 'family', label: 'Family', path: '/family/' }] } });
        app.get('grid-view-container').scrollTop = 300;
        vm.runInContext("galleryViewMode = 'all'; updateControlStates()", app.context);
        await app.get('btn-gallery-home').listeners.click();
        assert.equal(app.state().currentFolder, '');
        assert.equal(app.state().activeSource.id, 'family');
        assert.equal(app.state().isGridViewActive, true);
        assert.equal(app.state().slideshowPlaying, false);
        assert.equal(vm.runInContext('galleryViewMode', app.context), 'folders');
        assert.equal(app.get('grid-view-container').scrollTop, 0);
        assert.ok(app.requests.includes('https://example.test/family/'));
    }
});

test('fitted-photo swipes navigate, while upward, short and cancelled gestures do not', async () => {
    const app = await boot({ search: '?autoplay=1' });
    vm.runInContext("mediaFiles.push('https://example.test/second.jpg')", app.context);
    const viewport = app.get('media-viewport');
    const point = (x, y) => ({ identifier: 1, clientX: x, clientY: y });
    const swipe = (x, y) => {
        viewport.listeners.touchstart({ touches: [point(200, 200)] });
        viewport.listeners.touchend({ touches: [], changedTouches: [point(x, y)] });
    };
    swipe(100, 205);
    assert.equal(vm.runInContext('currentIndex', app.context), 1);
    swipe(300, 205);
    assert.equal(vm.runInContext('currentIndex', app.context), 0);
    swipe(190, 200);
    swipe(170, 50);
    assert.equal(vm.runInContext('currentIndex', app.context), 0);
    viewport.listeners.touchstart({ touches: [point(200, 200)] });
    viewport.listeners.touchcancel();
    viewport.listeners.touchend({ touches: [], changedTouches: [point(100, 200)] });
    assert.equal(vm.runInContext('currentIndex', app.context), 0);
    vm.runInContext('zoom = 2', app.context);
    swipe(100, 200);
    assert.equal(vm.runInContext('currentIndex', app.context), 0);
    vm.runInContext("zoom = 1; imageMode = 'original'", app.context);
    swipe(100, 200);
    assert.equal(vm.runInContext('currentIndex', app.context), 0);
});

test('optional scan manifest validates and reuses an unchanged directory listing', async () => {
    const config = JSON.parse(JSON.stringify(shipped));
    config.sources[0].scanCache = true;
    assert.equal(normalize(config).sources[0].scanCache, true);
    config.sources[0].scanCache = 'yes';
    assert.throws(() => normalize(config), /scanCache must be true or false/);
    config.sources[0].scanCache = true;

    const app = await boot({ config });
    let listings = 0, heads = 0;
    app.context.fetch = async (_url, options = {}) => {
        if (options.method === 'HEAD') {
            heads++;
            return { ok: true, headers: { get: name => name === 'Last-Modified' ? 'Sun, 31 Aug 2026 12:00:00 GMT' : null } };
        }
        listings++;
        return { ok: true, text: async () => '' };
    };
    await vm.runInContext("scanDirectory('Cached')", app.context);
    await vm.runInContext("scanDirectory('Cached')", app.context);
    assert.equal(heads, 2);
    assert.equal(listings, 1);
    const key = [...app.saved.keys()].find(item => item.includes('scan-manifest'));
    const manifest = JSON.parse(app.saved.get(key));
    assert.equal(manifest.directories.Cached.files[0].size, null);
    assert.ok('thumbnailPath' in manifest.directories.Cached.files[0]);
});

test('persistent manifest supplies listings, dates, sizes, and generated thumbnails without directory requests', async () => {
    const config = normalizeConfigCopy({
        manifestPath: 'folderframe-data/library.json', thumbnailPath: 'thumbs/'
    });
    let directoryRequests = 0;
    const index = {
        version: 1, generatedAt: '2026-08-31T12:00:00Z',
        root: { path: '', mtimeNs: 1, files: [], folders: ['2026'] },
        chunks: { '2026': { file: 'library.d/year.json', directories: 1 } }, errors: []
    };
    const chunk = {
        version: 1, root: '2026', directories: {
            '2026': { path: '2026', mtimeNs: 2, folders: [], files: [{
                path: '2026/photo.jpg', mtime: 1788177600000, size: 12345,
                captureDate: 1788000000000, thumbnailPath: '2026/photo.jpg.webp',
                exifPath: 'exif.d/2026/photo.jpg.json'
            }, { path: '2026/clip.mp4', mtime: 1788177600001, size: 54321, duration: 12.5 }] }
        }
    };
    const app = await boot({ config, fetchHandler: async (url, options = {}) => {
        if (url.endsWith('/folderframe-data/library.json')) return { ok: true, json: async () => index };
        if (url.endsWith('/folderframe-data/library.d/year.json')) return { ok: true, json: async () => chunk };
        directoryRequests++;
        return { ok: true, text: async () => '' };
    } });
    const listing = await vm.runInContext("const indexedMetadata = new Map(); scanDirectory('2026', { manifestMetadata: indexedMetadata })", app.context);
    assert.deepEqual(JSON.parse(JSON.stringify(listing)), {
        filePaths: [
            'https://example.test/frame/photos/2026/photo.jpg',
            'https://example.test/frame/photos/2026/clip.mp4'
        ], folderNames: []
    });
    assert.equal(directoryRequests, 0);
    assert.equal(vm.runInContext("indexedMetadata.get('https://example.test/frame/photos/2026/photo.jpg').size", app.context), 12345);
    assert.equal(vm.runInContext("indexedMetadata.get('https://example.test/frame/photos/2026/photo.jpg').captureDate", app.context), 1788000000000);
    assert.equal(vm.runInContext('modifiedDateCache.size', app.context), 0);
    assert.equal(vm.runInContext("persistentThumbnailUrl('https://example.test/frame/photos/2026/photo.jpg')", app.context),
        'https://example.test/frame/thumbs/2026/photo.jpg.webp');
    assert.equal(vm.runInContext("persistentExifUrls.get('https://example.test/frame/photos/2026/photo.jpg')", app.context),
        'https://example.test/frame/folderframe-data/exif.d/2026/photo.jpg.json');
    assert.equal(vm.runInContext("persistentVideoDurations.get('https://example.test/frame/photos/2026/clip.mp4')", app.context), 12.5);
    assert.equal(directoryRequests, 0, 'sidecar URLs are recorded but never fetched');
    assert.equal(app.get('btn-auto-refresh').hidden, true);
    assert.equal(app.get('refresh-grid-label').textContent, 'Refresh');

    app.context.replacementRecord = {
        path: '2026', folders: [], files: [{ path: '2026/photo.jpg', mtime: 1788177600000, size: 12345 }]
    };
    vm.runInContext("listingFromManifest(replacementRecord, '2026', indexedMetadata)", app.context);
    assert.equal(vm.runInContext("indexedMetadata.get('https://example.test/frame/photos/2026/photo.jpg').captureDate", app.context), null);
    assert.equal(vm.runInContext("persistentExifUrls.has('https://example.test/frame/photos/2026/photo.jpg')", app.context), false);
    assert.equal(vm.runInContext("persistentVideoDurations.has('https://example.test/frame/photos/2026/clip.mp4')", app.context), false);
});

test('manifest video durations validate, format, render accessibly, refresh in place, and clear when absent', async () => {
    const app = await boot();
    assert.equal(vm.runInContext('formatVideoDuration(59.9)', app.context), '0:59');
    assert.equal(vm.runInContext('formatVideoDuration(222.4)', app.context), '3:42');
    assert.equal(vm.runInContext('formatVideoDuration(3923)', app.context), '1:05:23');
    assert.equal(vm.runInContext('formatVideoDuration(0.4)', app.context), '0:00');
    for (const value of ['0', '-1', 'Infinity', 'NaN', 'null', "'12'", 'true']) {
        assert.equal(vm.runInContext(`formatVideoDuration(${value})`, app.context), null);
    }

    app.context.durationRecord = { path: '', folders: [], files: [
        { path: 'clip.mp4', duration: 222.4 },
        { path: 'photo.jpg', duration: 40 },
        { path: 'invalid.webm', duration: '90' }
    ] };
    vm.runInContext(`{
        const listing = listingFromManifest(durationRecord, '');
        mediaFiles = listing.filePaths;
        renderGridView();
    }`, app.context);
    assert.equal(vm.runInContext("persistentVideoDurations.get('https://example.test/frame/photos/clip.mp4')", app.context), 222.4);
    assert.equal(vm.runInContext("persistentVideoDurations.has('https://example.test/frame/photos/photo.jpg')", app.context), false);
    assert.equal(vm.runInContext("persistentVideoDurations.has('https://example.test/frame/photos/invalid.webm')", app.context), false);
    let badges = app.get('thumbnail-grid').querySelectorAll('.video-duration-badge');
    assert.equal(badges.length, 1);
    assert.equal(badges[0].textContent, '3:42');
    assert.equal(badges[0].attributes['aria-hidden'], 'true');
    const videoTile = badges[0].parentElement;
    assert.equal(videoTile.attributes['aria-label'], 'Open clip.mp4, duration 3 minutes 42 seconds');

    app.context.durationRecord.files[0].duration = 3923;
    vm.runInContext(`{
        const listing = listingFromManifest(durationRecord, '');
        mediaFiles = listing.filePaths;
        renderGridView();
    }`, app.context);
    badges = app.get('thumbnail-grid').querySelectorAll('.video-duration-badge');
    assert.equal(badges[0].textContent, '1:05:23', 'same file path receives refreshed manifest metadata');

    delete app.context.durationRecord.files[0].duration;
    vm.runInContext(`{
        const listing = listingFromManifest(durationRecord, '');
        mediaFiles = listing.filePaths;
        renderGridView();
    }`, app.context);
    assert.equal(app.get('thumbnail-grid').querySelectorAll('.video-duration-badge').length, 0);
    assert.equal(vm.runInContext("persistentVideoDurations.has('https://example.test/frame/photos/clip.mp4')", app.context), false);

    vm.runInContext("persistentVideoDurations.set('https://example.test/frame/photos/clip.mp4', 10)", app.context);
    app.context.durationRecord.files = [];
    vm.runInContext("listingFromManifest(durationRecord, '')", app.context);
    assert.equal(vm.runInContext('persistentVideoDurations.size', app.context), 0, 'removed manifest files leave no stale duration');

    vm.runInContext("persistentVideoDurations.set('https://example.test/frame/photos/clip.mp4', 10); resetPersistentManifest()", app.context);
    assert.equal(vm.runInContext('persistentVideoDurations.size', app.context), 0, 'manifest/source reset clears stale durations');
});

test('media filters default off, validate their types, and are scoped to each source', () => {
    const [family, archive] = normalize({ sources: [
        { id: 'family', label: 'Family', path: 'family/', hideLivePhotoCompanions: true, minVideoDurationSeconds: 5.25 },
        { id: 'archive', label: 'Archive', path: 'archive/' }
    ] }).sources;
    assert.equal(family.hideLivePhotoCompanions, true);
    assert.equal(family.minVideoDurationSeconds, 5.25);
    assert.equal(family.maxVideoDurationSeconds, 0);
    assert.equal(archive.hideLivePhotoCompanions, false);
    assert.equal(archive.minVideoDurationSeconds, 0);
    assert.equal(archive.maxVideoDurationSeconds, 0);
    assert.equal(normalize(shipped).sources[0].hideLivePhotoCompanions, false);
    assert.equal(normalize(shipped).sources[0].minVideoDurationSeconds, 0);
    for (const value of [null, 'true', 1]) {
        assert.throws(() => normalize(normalizeConfigCopy({ hideLivePhotoCompanions: value })), /hideLivePhotoCompanions/);
    }
    for (const value of [null, '5', true, -1, Infinity, NaN]) {
        for (const key of api.DURATION_KEYS) {
            assert.throws(() => normalize(normalizeConfigCopy({ [key]: value })), new RegExp(key));
        }
    }
});

test('minimum and maximum manifest durations use raw inclusive boundaries independently', async () => {
    const files = [
        { path: 'below.mp4', duration: 4.99 }, { path: 'minimum.mp4', duration: 5 },
        { path: 'middle.mp4', duration: 60 }, { path: 'maximum.mp4', duration: 120 },
        { path: 'above.mp4', duration: 120.01 }, { path: 'unknown.mp4' },
        { path: 'invalid.mp4', duration: '130' }, { path: 'negative.mp4', duration: -1 },
        { path: 'zero.mp4', duration: 0 }, { path: 'photo.jpg', duration: 1000 }
    ];
    for (const [minVideoDurationSeconds, maxVideoDurationSeconds, hidden] of [
        [0, 0, []], [5, 0, ['below.mp4']], [0, 120, ['above.mp4']],
        [5, 120, ['below.mp4', 'above.mp4']],
        [4.99, 120.01, []], [5, 5, ['below.mp4', 'middle.mp4', 'maximum.mp4', 'above.mp4']],
        [5.01, 119.99, ['below.mp4', 'minimum.mp4', 'maximum.mp4', 'above.mp4']]
    ]) {
        const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest',
            minVideoDurationSeconds, maxVideoDurationSeconds });
        const app = await boot({ config, search: '?view=all', fetchHandler: async () => ({
            ok: true, json: async () => ({ version: 1, root: { path: '', folders: [], files }, chunks: {} })
        }) });
        const visible = Array.from(app.state().mediaFiles, file => file.split('/').pop()).sort();
        assert.deepEqual(visible, files.map(file => file.path).filter(name => !hidden.includes(name)).sort());
        assert.equal(app.requests.some(url => url.includes('/photos/')), false);
    }
    assert.throws(() => normalize(normalizeConfigCopy({ minVideoDurationSeconds: 5, maxVideoDurationSeconds: 4.99 })),
        /Minimum video length must not exceed maximum/);
});

test('manifest discovery applies the two media filters independently and together', async () => {
    const root = { path: '', folders: ['Child'], files: [
        { path: 'Fête.01.HeIc' }, { path: 'FÊTE.01.MoV', duration: 6 },
        { path: 'Live.HeIf' }, { path: 'live.MOV' },
        { path: 'IMG_E1234.HEIC' }, { path: 'IMG_1234.MOV' },
        { path: 'Across.HEIF' }, { path: 'Standalone.mov' },
        { path: 'below.mkv', duration: 5.24 }, { path: 'equal.mp4', duration: 5.25 },
        { path: 'above.webm', duration: 5.26 }, { path: 'unknown.m4v' },
        { path: 'invalid.avi', duration: '4' }, { path: 'zero.mpg', duration: 0 },
        { path: 'negative.wmv', duration: -1 }
    ] };
    const child = { path: 'Child', folders: [], files: [{ path: 'Child/across.MOV', duration: 8 }] };
    const index = { version: 1, root, chunks: { Child: { file: 'chunks/child.json' } } };
    const chunk = { version: 1, root: 'Child', directories: { Child: child } };
    const rawPaths = [...root.files, ...child.files].map(({ path }) => path);
    const settings = [[false, 0], [true, 0], [false, 5.25], [true, 5.25], [true, 5.24]];
    for (const [hideLivePhotoCompanions, minVideoDurationSeconds] of settings) {
        const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest',
            hideLivePhotoCompanions, minVideoDurationSeconds });
        const app = await boot({ config, search: '?view=all', fetchHandler: async url => ({
            ok: true, json: async () => url.endsWith('/library.json') ? index : chunk
        }) });
        const hidden = hideLivePhotoCompanions ? ['FÊTE.01.MoV', 'live.MOV'] : [];
        if (minVideoDurationSeconds > 5.24) hidden.push('below.mkv');
        const visible = app.state().mediaFiles.map(file => decodeURIComponent(new URL(file).pathname.slice('/frame/photos/'.length)));
        assert.deepEqual(new Set(visible), new Set(rawPaths.filter(path => !hidden.includes(path))));
        assert.equal(app.requests.some(url => url.includes('/photos/')), false, 'manifest filters add no media requests');
    }
});

test('fresh and cached directory fallback filter companions and ignore stale manifest durations', async () => {
    const source = { manifestPath: 'library.json', scanCache: true, hideLivePhotoCompanions: true, minVideoDurationSeconds: 5.25 };
    const mediaEntries = ['A.HeIf', 'a.mOv', 'Standalone.mov', 'clip.mp4'];
    let listings = 0;
    const fetchHandler = async (url, { method }) => {
        if (url.endsWith('/library.json')) return { ok: false, status: 404 };
        if (method === 'HEAD') return { ok: true, headers: { get: () => 'Sun, 31 Aug 2026 12:00:00 GMT' } };
        listings++;
        return { ok: true, text: async () => '' };
    };
    const app = await boot({ config: normalizeConfigCopy(source), mediaEntries, fetchHandler });
    const names = files => Array.from(files, url => url.split('/').pop()).sort();
    const expected = ['A.HeIf', 'Standalone.mov', 'clip.mp4'];
    assert.deepEqual(names(app.state().mediaFiles), expected);
    assert.equal(listings, 1);

    for (const bypassCache of [false, true]) {
        vm.runInContext("persistentVideoDurations.set(mediaUrlFor('clip.mp4'), 4.9)", app.context);
        const listing = await vm.runInContext(`scanDirectory('', { bypassCache: ${bypassCache} })`, app.context);
        assert.deepEqual(names(listing.filePaths), expected);
        assert.equal(vm.runInContext('persistentVideoDurations.size', app.context), 0);
        assert.equal(listings, bypassCache ? 2 : 1);
    }
    const cache = JSON.parse([...app.saved].find(([key]) => key.includes('scan-manifest'))[1]);
    assert.deepEqual(names(cache.directories[''].files.map(file => file.path)), [...mediaEntries].sort());

    const unfiltered = normalizeConfigCopy({ ...source, hideLivePhotoCompanions: false, minVideoDurationSeconds: 0 });
    const reloaded = await boot({ config: unfiltered, initialStorage: app.saved, mediaEntries, fetchHandler });
    assert.deepEqual(names(reloaded.state().mediaFiles), [...mediaEntries].sort());
    assert.equal(listings, 2, 'reloading restores the companion from the warm cache');
});

test('startup repairs a malformed percent escape in one cached directory listing', async () => {
    const config = normalizeConfigCopy({ scanCache: true, hideLivePhotoCompanions: true });
    const root = 'https://example.test/frame/photos/';
    const pair = ['100%25.HEIC', '100%25.MOV'];
    const timestamp = 'Sun, 31 Aug 2026 12:00:00 GMT';
    const listings = [], heads = [];
    let listingUnavailable = false;
    const fetchHandler = async (url, { method }) => {
        if (method === 'HEAD') {
            heads.push(url);
            return { ok: true, headers: { get: name => name === 'Last-Modified' ? timestamp : null } };
        }
        listings.push(url);
        return listingUnavailable ? { ok: false, status: 503 } : { ok: true, text: async () => '' };
    };
    const start = (initialStorage, search = '', mediaEntries = pair) => boot({ config, initialStorage, search, mediaEntries, fetchHandler });
    const visibleStill = app => {
        assert.equal(app.get('warning-overlay').style.display, 'none', app.get('warning-message').textContent);
        assert.deepEqual(app.state().mediaFiles, [root + pair[0]]);
        assert.deepEqual(app.get('thumbnail-grid').querySelectorAll('.media-tile').map(tile => tile.attributes['aria-label']),
            ['Open 100%.HEIC']);
    };

    const fresh = await start();
    visibleStill(fresh);
    const warm = await start(fresh.saved);
    visibleStill(warm);
    assert.deepEqual(listings, [root], 'the valid percent pair also works on a cache hit');

    const sibling = await start(warm.saved, '?album=Sibling', ['neighbor.jpg']);
    const key = [...sibling.saved.keys()].find(key => key.includes('scan-manifest'));
    const damaged = JSON.parse(sibling.saved.get(key));
    const still = damaged.directories[''].files.find(file => file.path === root + pair[0]);
    still.path = still.path.replace('%25', '%');
    const damagedStorage = new Map(warm.saved);
    damagedStorage.set(key, JSON.stringify(damaged));

    for (const needsRetry of [false, true]) {
        const initialGets = listings.length;
        listingUnavailable = needsRetry;
        const repaired = await start(damagedStorage);
        if (needsRetry) {
            assert.equal(repaired.get('warning-overlay').style.display, 'flex');
            assert.equal(repaired.get('warning-title').textContent, 'Could not scan this folder');
            assert.equal(repaired.saved.get(key), damagedStorage.get(key), 'failed repair does not write a replacement');
            const retry = repaired.get('btn-retry-warning');
            assert.equal(retry.textContent, 'Scan Again');
            assert.equal(retry.hidden, false);
            listingUnavailable = false;
            await retry.listeners.click();
        }
        visibleStill(repaired);
        assert.deepEqual(listings.slice(initialGets), needsRetry ? [root, root] : [root], 'only the damaged folder is fetched');
        const saved = JSON.parse(repaired.saved.get(key));
        assert.deepEqual(saved.directories[''].files.map(file => file.path).sort(), pair.map(name => root + name).sort(),
            'storage contains the canonical URLs immediately after repair');
        assert.equal(saved.directories[''].mtime, Date.parse(timestamp));
        assert.deepEqual(saved.directories.Sibling, damaged.directories.Sibling);

        const getsBeforeReload = listings.length;
        const headsBeforeReload = heads.length;
        const reloaded = await start(repaired.saved);
        visibleStill(reloaded);
        assert.equal(listings.length, getsBeforeReload, 'the next reload does not fetch a directory listing');
        assert.deepEqual(heads.slice(headsBeforeReload), [root], 'the next reload checks the directory timestamp');
    }
});

test('filtered album counts, covers, and progressive All Pics share the visible listing', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', thumbnailPath: 'thumbs/', discoveryMode: 'manifest',
        hideLivePhotoCompanions: true, minVideoDurationSeconds: 5.25, maxVideoDurationSeconds: 120 });
    const root = { path: '', folders: ['Album'], files: [{ path: 'root.jpg' },
        { path: 'root-short.mp4', duration: 5.24 }, { path: 'root-long.mp4', duration: 120.01 }] };
    const index = { version: 1, root, chunks: { Album: { file: 'chunks/album.json' } } };
    const files = [
        { path: 'Album/0.mp4', duration: 120.01, thumbnailPath: 'Album/0.mp4.webp' },
        { path: 'Album/1.mp4', duration: 5.24, thumbnailPath: 'Album/1.mp4.webp' },
        { path: 'Album/2.MOV', duration: 6, thumbnailPath: 'Album/2.MOV.webp' },
        { path: 'Album/2.heic', thumbnailPath: 'Album/2.heic.webp' }
    ];
    const chunk = { version: 1, root: 'Album', directories: { Album: { path: 'Album', folders: [], files } } };
    const app = await boot({ config, fetchHandler: async url => ({
        ok: true, json: async () => url.includes('/library.json') ? index : chunk
    }) });
    await flushAlbumCover();
    const [card] = app.get('thumbnail-grid').querySelectorAll('.album-card');
    assert.equal(card.dataset.directFiles, '1');
    assert.match(card.coverImage.src, /\/Album\/2\.heic\.webp$/);
    const { directCount } = await vm.runInContext("findAlbumCover('Album', new AbortController().signal)", app.context);
    assert.equal(directCount.hasVideo, false);

    app.context.gridRenders = [];
    vm.runInContext(`{
        const render = renderGridView;
        renderGridView = (...args) => {
            gridRenders.push(mediaFiles.map(url => url.split('/').pop()));
            return render(...args);
        };
    }`, app.context);
    await app.get('btn-view-mode').listeners.click();
    assert.deepEqual(Array.from(app.context.gridRenders[0]), ['root.jpg'], 'first progressive render is filtered');
    assert.deepEqual(app.state().mediaFiles.map(url => url.split('/').pop()), ['2.heic', 'root.jpg']);
});

test('confirmed deletion of a Live Photo still reveals its eligible MOV in the viewer', async () => {
    for (const [status, duration, anotherStill] of [[404, 8, false], [410, 8, false], [404, 2, false],
        [404, 8, true], [503, 8, false], [404, 120, false], [410, 120.01, false]]) {
        const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest',
            hideLivePhotoCompanions: true, minVideoDurationSeconds: 5, maxVideoDurationSeconds: 120 });
        const root = { path: '', folders: [], files: [
            { path: 'A.HEIC' }, { path: 'A.MOV', duration }, ...(anotherStill ? [{ path: 'a.heif' }] : [])
        ] };
        const index = { version: 1, root, chunks: {} };
        const requests = [];
        const app = await boot({ config, search: '?autoplay=1&shuffle=1', fetchHandler: async url => {
            requests.push(new URL(url).pathname);
            return url.includes('/library.json') ? { ok: true, json: async () => index } : { ok: false, status };
        } });
        const names = () => app.state().mediaFiles.map(file => file.split('/').pop());
        assert.deepEqual(names(), anotherStill ? ['A.HEIC', 'a.heif'] : ['A.HEIC']);
        await app.get('gallery-image').onerror();

        const reveals = status !== 503 && duration >= 5 && duration <= 120 && !anotherStill;
        assert.deepEqual(names(), reveals ? ['A.MOV'] : status === 503 ? ['A.HEIC'] : anotherStill ? ['a.heif'] : []);
        assert.equal(app.state().slideshowPlaying, reveals || anotherStill || status === 503);
        if (reveals) {
            assert.match(app.get('gallery-video').src, /\/A\.MOV$/);
            assert.equal(app.state().isGridViewActive, false);
            assert.equal(vm.runInContext('persistentVideoDurations.get(mediaUrlFor("A.MOV"))', app.context), duration);
            assert.deepEqual(Array.from(vm.runInContext('shuffleHistory', app.context), url => url.split('/').pop()), ['A.MOV']);
        }
        if (duration < 5 || duration > 120) assert.equal(app.get('warning-message').textContent, 'No media matches this source’s filters.');
        if (status === 503) assert.equal(app.get('video-error-overlay').style.display, 'flex');
        assert.deepEqual(requests, ['/frame/library.json', '/frame/photos/A.HEIC']);
    }
});

test('activating a stale still tile reveals its companion without rescanning the folder', async () => {
    const config = normalizeConfigCopy({ thumbnailPath: 'thumbs/', hideLivePhotoCompanions: true, minVideoDurationSeconds: 5 });
    const requests = [];
    const app = await boot({ config, mediaEntries: ['A.HEIC', 'A.MOV'], fetchHandler: async (url, { method }) => {
        requests.push([new URL(url).pathname, method]);
        return method === 'HEAD' ? { ok: false, status: 410 } : { ok: true, text: async () => '' };
    } });
    const [still] = app.get('thumbnail-grid').querySelectorAll('.media-tile');
    assert.equal(still.attributes['aria-label'], 'Open A.HEIC');
    await still.listeners.click();
    const [video] = app.get('thumbnail-grid').querySelectorAll('.media-tile');
    assert.equal(video.attributes['aria-label'], 'Open A.MOV');
    assert.equal(app.state().isGridViewActive, true);
    assert.equal(app.get('warning-overlay').style.display, 'none');
    assert.deepEqual(requests, [['/frame/photos/', undefined], ['/frame/photos/A.HEIC', 'HEAD']]);
});

test('revealing a companion preserves forward shuffle history and survives an in-flight refresh', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest', hideLivePhotoCompanions: true });
    const root = { path: '', folders: ['Album'], files: [{ path: 'A.HEIC' }, { path: 'A.MOV', duration: 8 }] };
    const index = { version: 1, root, chunks: { Album: { file: 'chunks/album.json' } } };
    const chunk = { version: 1, root: 'Album', directories: { Album: { path: 'Album', folders: [],
        files: [{ path: 'Album/B.jpg' }, { path: 'Album/C.jpg' }] } } };
    let pauseChunk = false, resumeChunk, startedChunk;
    const chunkStarted = new Promise(resolve => { startedChunk = resolve; });
    const app = await boot({ config, search: '?view=all&autoplay=1&shuffle=1', fetchHandler: async url => {
        if (url.endsWith('/library.json')) return { ok: true, json: async () => index };
        if (!url.endsWith('/chunks/album.json')) return { ok: false, status: 404 };
        if (pauseChunk) await new Promise(resolve => { resumeChunk = resolve; startedChunk(); });
        return { ok: true, json: async () => chunk };
    } });
    const current = () => vm.runInContext('mediaFiles[currentIndex].split("/").pop()', app.context);
    const next = () => app.get('nav-right').listeners.click();
    const previous = () => app.get('nav-left').listeners.click();
    vm.runInContext('Math.random = () => 0', app.context);
    next(); next(); previous(); previous();
    assert.equal(current(), 'A.HEIC');

    pauseChunk = true;
    const refresh = vm.runInContext('loadGallery({ silent: true })', app.context);
    await chunkStarted;
    await app.get('gallery-image').onerror();
    assert.equal(current(), 'C.jpg', 'the next surviving history entry is replayed');
    resumeChunk();
    await refresh;
    assert.equal(current(), 'C.jpg');
    next();
    assert.equal(current(), 'B.jpg');
    next();
    assert.equal(current(), 'A.MOV', 'the revealed video joins the current round as unseen');
    assert.match(app.get('gallery-video').src, /\/A\.MOV$/);
    previous();
    assert.equal(current(), 'B.jpg');
    next();
    assert.equal(current(), 'A.MOV');
});

test('empty gallery explains filtering only when the current view excluded media', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest', minVideoDurationSeconds: 5 });
    const root = { path: '', folders: ['Album'], files: [] };
    const child = { path: 'Album', folders: [], files: [{ path: 'Album/short.mp4', duration: 2 }] };
    const index = { version: 1, root, chunks: { Album: { file: 'chunks/album.json' } } };
    const chunk = { version: 1, root: 'Album', directories: { Album: child } };
    const fetchHandler = async url => ({ ok: true, json: async () => url.endsWith('/library.json') ? index : chunk });
    const message = 'No media matches this source’s filters.';

    const folders = await boot({ config, fetchHandler });
    assert.notEqual(folders.get('warning-message').textContent, message, 'a descendant is outside the direct folder view');
    await flushAlbumCover();
    const [album] = folders.get('thumbnail-grid').querySelectorAll('.album-card');
    assert.equal(album.hidden, false, 'an album containing filtered media stays navigable');
    await album.listeners.click();
    assert.equal(folders.get('warning-overlay').style.display, 'flex');
    assert.equal(folders.get('warning-message').textContent, message);

    const all = await boot({ config, search: '?view=all', fetchHandler });
    assert.equal(all.get('warning-overlay').style.display, 'flex');
    assert.equal(all.get('warning-message').textContent, message);

    const incomplete = await boot({ config, search: '?view=all', fetchHandler: (url, options) =>
        url.endsWith('/album.json') ? { ok: false, status: 503 } : fetchHandler(url, options) });
    assert.equal(incomplete.get('scan-failures').hidden, false);
    assert.equal(incomplete.get('warning-overlay').style.display, 'none');

    root.folders = [];
    root.files = [{ path: 'short.mp4', duration: 2 }];
    const direct = await boot({ config, fetchHandler });
    assert.equal(direct.get('warning-message').textContent, message);
    root.files = [];
    const empty = await boot({ config, fetchHandler });
    assert.match(empty.get('warning-message').textContent, /Regenerate and redeploy the index after adding files/);
    const unavailable = await boot({ config, fetchHandler: async () => ({ ok: false, status: 503 }) });
    assert.equal(unavailable.get('warning-title').textContent, 'Published Library Unavailable');
});

for (const [order, duringRefresh, knownMovieDate] of [['oldest', false, false], ['newest', false, true],
    ['oldest', true, true], ['newest', true, false]]) {
    test(`revealing a MOV preserves ${order} date order ${duringRefresh ? 'during refresh' : 'immediately'}`, async () => {
        const config = normalizeConfigCopy({ hideLivePhotoCompanions: true });
        const photos = Array.from({ length: 2004 }, (_, i) => `photo-${i + 1}.jpg`);
        const undated = duringRefresh && !knownMovieDate ? ['0-unknown.jpg', 'Z-unknown.jpg'] : [];
        const epoch = Date.UTC(2026, 0, 1);
        const names = app => app.state().mediaFiles.map(url => url.split('/').pop());
        const heads = [];
        let pause = false, unblock, started;
        const blocked = new Promise(resolve => { started = resolve; });
        const app = await boot({ config, mediaEntries: [...photos, ...undated, 'A.HEIC', 'A.MOV'], search: `?sort=${order}`,
            fetchHandler: async (url, { method }) => {
                if (method !== 'HEAD') {
                    if (url.endsWith('/A.HEIC')) return { ok: false, status: 410 };
                    return { ok: true, text: async () => '' };
                }
                const name = url.split('/').pop();
                heads.push(name);
                if (pause && name === photos[0]) await new Promise(resolve => { unblock = resolve; started(); });
                const seconds = name === 'A.HEIC' ? 1000 : Number(/^photo-(\d+)/.exec(name)?.[1]);
                return { ok: true, headers: { get: () => new Date(epoch + seconds * 1000).toUTCString() } };
            } });
        const oldest = order === 'oldest';
        const ordered = [...(oldest ? photos : [...photos].reverse()), ...undated];
        assert.deepEqual(names(app).filter(name => name !== 'A.HEIC'), ordered);
        assert.equal(vm.runInContext('fileDateMissingCount', app.context), undated.length);
        assert.equal(vm.runInContext('modifiedDateCache.size', app.context), 2000);
        if (knownMovieDate) {
            app.context.movieDate = epoch + 1_000_500;
            // Reuse a date already cached when this MOV was independently visible.
            vm.runInContext(`modifiedDateCache.delete(mediaUrlFor(${JSON.stringify(photos[500])}));
                modifiedDateCache.set(mediaUrlFor('A.MOV'), {date: movieDate, checked: Date.now()})`, app.context);
        }
        vm.runInContext("enterFullScreenViewer(mediaFiles.indexOf(mediaUrlFor('A.HEIC'))); setSlideshowPlaying(true)", app.context);
        let refresh;
        if (duringRefresh) {
            pause = true;
            refresh = vm.runInContext('loadGallery({ silent: true })', app.context);
            await blocked;
            await new Promise(setImmediate);
        }
        const beforeDelete = heads.length;
        await app.get('gallery-image').onerror();
        const immediate = { names: names(app), missing: vm.runInContext('fileDateMissingCount', app.context) };
        assert.equal(heads.length, beforeDelete, 'revealing the MOV makes no date or availability probe');
        if (refresh) { unblock(); await refresh; }

        const expected = [...ordered];
        const movieIndex = knownMovieDate ? (oldest ? 1000 : photos.length - 1000) : photos.length + Math.min(1, undated.length);
        expected.splice(movieIndex, 0, 'A.MOV');
        const missing = undated.length + Number(!knownMovieDate);
        if (duringRefresh) {
            assert.deepEqual(names(app), expected, 'the in-flight refresh uses its own complete date results');
            assert.equal(vm.runInContext('fileDateMissingCount', app.context), missing);
        }
        assert.deepEqual(immediate.names, expected, 'revealing the MOV preserves surviving photo order');
        assert.equal(immediate.missing, missing);
        assert.ok(vm.runInContext('modifiedDateCache.size', app.context) <= 2000);
        assert.equal(heads.includes('A.MOV'), false);
    });
}

test('the last confirmed-empty album card exposes the filtered-empty warning', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest', minVideoDurationSeconds: 5 });
    const root = { path: '', folders: ['Child'], files: [{ path: 'short.mp4', duration: 2 }] };
    const index = { version: 1, root, chunks: { Child: { file: 'chunks/child.json' } } };
    const child = { path: 'Child', folders: [], files: [] };
    const chunk = { version: 1, root: 'Child', directories: { Child: child } };
    const fetchHandler = async url => ({ ok: true, json: async () => url.endsWith('/library.json') ? index : chunk });
    const app = await boot({ config, fetchHandler });
    await flushAlbumCover();
    const [card] = app.get('thumbnail-grid').querySelectorAll('.album-card');
    assert.equal(card.hidden, true);
    assert.equal(app.get('warning-overlay').style.display, 'flex');
    assert.equal(app.get('warning-message').textContent, 'No media matches this source’s filters.');

    child.files = [{ path: 'Child/short.mp4', duration: 2 }];
    const filtered = await boot({ config, fetchHandler });
    await flushAlbumCover();
    assert.equal(filtered.get('thumbnail-grid').querySelectorAll('.album-card')[0].hidden, false);
    assert.equal(filtered.get('warning-overlay').style.display, 'none');

    const incomplete = await boot({ config, search: '?view=all', fetchHandler: url =>
        url.endsWith('/child.json') ? { ok: false, status: 503 } : fetchHandler(url) });
    assert.equal(incomplete.get('scan-failures').hidden, false);
    assert.equal(incomplete.get('warning-overlay').style.display, 'none');
});

test('filtered-empty auto manifest hides server and offline guidance while a scan failure shows it', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', minVideoDurationSeconds: 5 });
    const index = { version: 1, root: { path: '', folders: [], files: [{ path: 'short.mp4', duration: 2 }] }, chunks: {} };
    let failed = false;
    const app = await boot({ config, fetchHandler: async () => failed
        ? { ok: false, status: 503 } : { ok: true, json: async () => index } });
    const help = ['warning-server-help', 'warning-offline-note'];
    assert.equal(app.get('warning-overlay').style.display, 'flex');
    assert.equal(app.get('warning-message').textContent, 'No media matches this source’s filters.');
    for (const id of help) assert.equal(app.get(id).hidden, true, `${id} is hidden for filtered-empty views`);

    failed = true;
    await app.get('btn-refresh-grid').listeners.click();
    assert.equal(app.get('warning-overlay').style.display, 'flex');
    assert.equal(app.get('warning-title').textContent, 'Could not scan this folder');
    for (const id of help) assert.equal(app.get(id).hidden, false, `${id} is visible after a genuine scan failure`);
});

for (const folder of ['', 'Parent']) {
    test(`Scan Again restores troubleshooting after the last ${folder ? 'nested' : 'root'} album card is hidden`, async () => {
        const config = normalizeConfigCopy({ manifestPath: 'library.json', minVideoDurationSeconds: 5 });
        const prefix = folder ? `${folder}/` : '';
        const listing = { path: folder, folders: ['Child'], files: [{ path: `${prefix}short.mp4`, duration: 2 }] };
        const top = folder || 'Child';
        const root = folder ? { path: '', folders: [top], files: [] } : listing;
        const index = { version: 1, root, chunks: { [top]: { file: 'chunks/album.json' } } };
        const chunk = { version: 1, root: top, directories: {
            ...(folder ? { [folder]: listing } : {}),
            [`${prefix}Child`]: { path: `${prefix}Child`, folders: [], files: [] }
        } };
        let failed = false;
        const app = await boot({ config, search: folder ? `?album=${folder}` : '', fetchHandler: async url => failed
            ? { ok: false, status: 503 }
            : { ok: true, json: async () => url.includes('/library.json') ? index : chunk } });
        await flushAlbumCover();
        const [card] = app.get('thumbnail-grid').querySelectorAll('.album-card');
        const help = ['warning-source-summary', 'warning-server-help', 'warning-offline-note', 'warning-open-source'];
        const retry = app.get('btn-retry-warning');
        assert.equal(card.hidden, true);
        assert.equal(app.get('warning-overlay').style.display, 'flex');
        assert.equal(app.get('warning-message').textContent, 'No media matches this source’s filters.');
        for (const id of help) assert.equal(app.get(id).hidden, true);
        assert.equal(retry.textContent, 'Scan Again');

        failed = true;
        assert.equal(await retry.listeners.click(), false);
        assert.equal(app.get('warning-overlay').style.display, 'flex');
        assert.equal(app.get('warning-title').textContent, 'Could not scan this folder');
        for (const id of help) assert.equal(app.get(id).hidden, false, `${id} is visible after Scan Again fails`);
        assert.equal(app.get('warning-open-source').href, 'https://example.test/frame/photos/');
        assert.equal(app.get('scan-failures').hidden, false);
    });
}

test('manifest EXIF sidecar URLs are manifest-relative, encoded, and reject unsafe paths', async () => {
    const app = await boot({ config: normalizeConfigCopy({ manifestPath: 'folderframe-data/library.json' }) });
    app.context.sidecarRecord = {
        path: '', folders: [], files: [
            { path: 'snow #100% 日本.jpg', exifPath: 'exif.d/snow #100% 日本.jpg.json' },
            { path: 'unsafe.jpg', exifPath: '../private.json' }
        ]
    };
    vm.runInContext("listingFromManifest(sidecarRecord, '')", app.context);
    assert.equal(vm.runInContext("persistentExifUrls.get('https://example.test/frame/photos/snow%20%23100%25%20%E6%97%A5%E6%9C%AC.jpg')", app.context),
        'https://example.test/frame/folderframe-data/exif.d/snow%20%23100%25%20%E6%97%A5%E6%9C%AC.jpg.json');
    assert.equal(vm.runInContext("persistentExifUrls.has('https://example.test/frame/photos/unsafe.jpg')", app.context), false);
});

test('manifest preflight and discovery reject unpaired surrogates but accept valid Unicode pairs', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest' });
    let hooks;
    const optionsApi = { init(value) { hooks = value; } };
    const root = { path: '', folders: [], files: [{ path: 'photo-\ud83d\udcf7.jpg' }] };
    const index = { version: 1, root, chunks: {} };
    const load = () => boot({ config, optionsApi, fetchHandler: async () => ({ ok: true, json: async () => index }) });
    const app = await load();
    assert.ok(app.state().mediaFiles[0].endsWith('photo-%F0%9F%93%B7.jpg'));
    const folder = 'Trip-\ud83d\udcf7';
    assert.equal(hooks.validManifest({ ...index, root: { ...root, folders: [folder] },
        chunks: { [folder]: { file: 'library.d/trip.json' } } }, base + 'library.json'), true);
    for (const bad of ['bad\ud800', 'bad\udfff', '\ud800x\udfff']) {
        for (const record of [{ files: [{ path: bad + '.jpg' }] }, { folders: [bad] }]) {
            index.root = { ...root, ...record };
            assert.equal(hooks.validManifest(index, base + 'library.json'), false);
            const invalid = await load();
            assert.equal(invalid.get('warning-title').textContent, 'Published Library Unavailable');
        }
    }
});

test('Options requires a usable chunk reference per visible top-level folder without fetching chunks', async () => {
    let hooks;
    const app = await boot({ optionsApi: { init(value) { hooks = value; } } });
    const before = app.requests.length;
    const root = { path: '', folders: ['Trip', 'Family', '@eaDir', '.Trash-1000'], files: [] };
    const url = 'https://gallery.example/frame/data/library.json';
    const chunks = { Family: { file: 'library.d/family.json' } };
    const index = { version: 1, root, chunks };
    assert.equal(hooks.validManifest(index, url), false);
    for (const descriptor of [null, [], {}, { file: 42 }, ...[
        '', ' ', '../outside.json', '%2e%2e/outside.json', 'https://other.example/trip.json', ' //other.example/trip.json',
        'library.d/', 'trip.json?x', 'trip.json#x', 'bad\ud800.json', 'library.d\\trip.json',
        '/frame/data-other/trip.json', 'https://gallery.example:8443/frame/data/trip.json',
        'https://user@gallery.example/frame/data/trip.json', 'bad%2Fname.json', 'bad%5Cname.json', 'bad%.json'
    ].map(file => ({ file }))]) {
        chunks.Trip = descriptor;
        assert.equal(hooks.validManifest(index, url), false, JSON.stringify(descriptor));
    }
    chunks.Trip = { file: 'library.d/trip.json' };
    assert.equal(hooks.validManifest(index, url), true);
    assert.equal(hooks.validManifest(index, 'https://gallery.example/frame/data/library.d/trip.json'), true);
    chunks.Trip = { file: '/frame/data/library.d/trip.json' };
    assert.equal(hooks.validManifest(index, 'https://gallery.example/frame/data/library.d/trip.json'), false);
    assert.equal(app.requests.length, before);
});

test('manifest preflight and runtime agree on contained chunk URLs and index aliases', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'data/library.json', discoveryMode: 'manifest' });
    const url = new URL('data/library.json', base).href;
    const allowed = ['library.d/Trip.json', '/frame/data/library.d/Trip.json',
        'https://example.test:443/frame/data/library.d/Trip.json', 'library.d/../Trip.json', '100%25.json',
        'https://example.test/frame/data/old/../library.d/Trip.json'];
    const rejected = ['library.json', './library.json', 'library.d/../library.json', '%6cibrary.json',
        '/frame/data/library.json', url, 'library.d/%2e%2e/library.json',
        'https://example.test/frame/data/library.d/../library.json'];
    for (const prefix of ['', '/frame/data/', '//example.test/frame/data/', 'https://example.test/frame/data/']) {
        allowed.push(prefix + 'sub//../library.json', prefix + 'sub//%2e%2e/library.json');
        rejected.push(prefix + 'sub//../../library.json', prefix + 'sub/..//library.json');
    }
    rejected.push('///frame/data/trip.json', '////frame/data/trip.json', 'https:///frame/data/trip.json');
    allowed.push('///example.test/frame/data/trip.json');
    for (const file of [...allowed, ...rejected]) {
        let hooks;
        const index = { version: 1, root: { path: '', files: [], folders: ['Trip'] }, chunks: { Trip: { file } } };
        const calls = [];
        const app = await boot({ config, search: '?album=Trip', optionsApi: { init(value) { hooks = value; } },
            fetchHandler: async request => {
                calls.push(request);
                if (request === url) return { ok: true, json: async () => index };
                return { ok: true, json: async () => ({ version: 1, root: 'Trip', directories: {
                    Trip: { path: 'Trip', folders: [], files: [{ path: 'Trip/a.jpg' }] }
                } }) };
            } });
        const valid = allowed.includes(file);
        assert.equal(hooks.validManifest(index, url), valid, file);
        assert.deepEqual(calls, valid ? [url, new URL(file, url).href] : [url], file);
        assert.equal(app.state().mediaFiles.length, valid ? 1 : 0, file);
        if (!valid) assert.equal(app.get('warning-title').textContent, 'Published Library Unavailable');
    }
});

test('auto discovery falls back from an invalid manifest and refresh revalidates it', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'folderframe-data/library.json' });
    let manifestRequests = 0, directoryRequests = 0;
    let manifestValid = false;
    const validIndex = {
        version: 1, root: { path: '', files: [], folders: [] }, chunks: {}, errors: []
    };
    const app = await boot({ config, fetchHandler: async url => {
        if (new URL(url).pathname.endsWith('/folderframe-data/library.json')) {
            manifestRequests++;
            return { ok: true, json: async () => manifestValid ? validIndex : ({ version: 99 }) };
        }
        directoryRequests++;
        return { ok: true, text: async () => '' };
    } });
    assert.ok(manifestRequests >= 1);
    assert.ok(directoryRequests >= 1);
    assert.ok(app.warnings.some(message => message.includes('persistent media index unavailable')));
    assert.equal(app.get('btn-auto-refresh').hidden, false);
    assert.equal(app.get('refresh-grid-label').textContent, 'Refresh');
    const before = manifestRequests;
    await vm.runInContext("scanDirectory('Nested')", app.context);
    await vm.runInContext("scanDirectory('Nested/Child')", app.context);
    assert.equal(manifestRequests, before);
    await vm.runInContext("scanDirectory('Live', { bypassCache: true })", app.context);
    assert.equal(manifestRequests, before, 'one scan does not retry an already failed manifest');
    manifestValid = true;
    await app.get('btn-refresh-grid').listeners.click();
    assert.ok(manifestRequests > before, 'explicit refresh starts a new manifest validation');
    assert.ok(directoryRequests >= 3);
    assert.equal(app.get('btn-auto-refresh').hidden, true, 'manifest recovery hides periodic refresh');
    assert.equal(app.get('refresh-grid-label').textContent, 'Refresh');
});

test('optional worker status paths resolve safely and require JSON', () => {
    const source = normalize({ sources: [{
        id: 'photos', label: 'Photos', path: 'photos/',
        workerStatusPath: 'folderframe-data/worker-status.json'
    }] }).sources[0];
    assert.equal(source.workerStatusUrl, 'https://example.test/frame/folderframe-data/worker-status.json');
    assert.equal(normalize({ sources: [{ id: 'plain', label: 'Plain', path: 'photos/' }] })
        .sources[0].workerStatusUrl, null);
    for (const workerStatusPath of ['', 'file:///tmp/status.json', 'https://user:pass@example.test/status.json',
        'status.json?old=1', 'status.txt', '..\\status.json']) {
        assert.throws(() => normalize({ sources: [{ id: 'p', label: 'P', path: 'photos/', workerStatusPath }] }),
            /workerStatusPath/);
    }
});

test('worker status distinguishes live, stale, completed, warning, and failed updates without refreshing the gallery', async () => {
    const app = await boot();
    vm.runInContext(`
        activeSource.workerStatusUrl = 'https://example.test/frame/folderframe-data/worker-status.json';
        activeSource.manifestUrl = 'https://example.test/frame/folderframe-data/library.json';
        runtimeDiscoveryMode = 'manifest';
        globalThis.workerGalleryLoads = 0;
        loadGallery = async () => { workerGalleryLoads++; return true; };
        renderWorkerStatus(null);
    `, app.context);
    assert.equal(app.get('worker-status-button').hidden, false);
    assert.equal(app.requests.some(url => String(url).includes('worker-status.json')), false,
        'sources without an endpoint are never probed');
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    vm.runInContext(`handleWorkerStatus({version:1,outcome:'complete',startedAt:'${old}',completedAt:'2026-01-01T00:00:00Z',mediaFiles:12})`, app.context);
    assert.equal(app.get('worker-status-reload').hidden, true, 'first completion establishes the baseline');
    vm.runInContext(`handleWorkerStatus({version:1,outcome:'running',startedAt:'${now}'})`, app.context);
    assert.equal(app.get('worker-status-label').textContent, 'Updating library');
    vm.runInContext(`handleWorkerStatus({version:1,outcome:'running',startedAt:'${old}'})`, app.context);
    assert.equal(app.get('worker-status-label').textContent, 'Last reported updating');

    vm.runInContext(`handleWorkerStatus({version:1,outcome:'complete_with_warnings',startedAt:'${old}',completedAt:'2026-01-02T00:00:00Z',mediaFiles:13,previewFailures:2})`, app.context);
    assert.equal(app.get('worker-status-label').textContent, 'Update warnings');
    assert.equal(app.get('worker-status-reload').hidden, false);
    const announcement = app.get('worker-status-announcer').textContent;
    vm.runInContext('renderWorkerStatus(workerStatusLastPayload)', app.context);
    assert.equal(app.get('worker-status-reload').hidden, false, 'pending completion remains actionable after rerender');
    vm.runInContext('handleWorkerStatus(workerStatusLastPayload)', app.context);
    assert.equal(app.get('worker-status-announcer').textContent, announcement, 'duplicate polls are not re-announced');
    vm.runInContext("handleWorkerStatus({version:1,outcome:'complete',startedAt:'2025-12-31T23:00:00Z',completedAt:'2025-12-31T23:30:00Z',mediaFiles:1})", app.context);
    assert.equal(app.get('worker-status-label').textContent, 'Update warnings', 'older completions cannot replace the latest state');
    assert.equal(app.get('worker-status-reload').hidden, false, 'older completions cannot clear the pending action');
    assert.equal(app.get('worker-status-announcer').textContent, announcement, 'older completions are not announced');
    assert.equal(vm.runInContext('workerGalleryLoads', app.context), 0, 'status changes never reload in the background');
    await app.get('worker-status-reload').listeners.click({ stopPropagation() {} });
    assert.equal(vm.runInContext('workerGalleryLoads', app.context), 1, 'reload remains an explicit user action');
    assert.equal(app.get('worker-status-reload').hidden, true, 'successful reload acknowledges the completion');

    vm.runInContext(`handleWorkerStatus({version:1,outcome:'failed',startedAt:'${old}',completedAt:'2026-01-03T00:00:00Z'})`, app.context);
    assert.equal(app.get('worker-status-label').textContent, 'Update failed');
    assert.equal(vm.runInContext('workerGalleryLoads', app.context), 1);
    assert.throws(() => vm.runInContext("handleWorkerStatus({version:2,outcome:'running',startedAt:'2026-01-01T00:00:00Z'})", app.context),
        /Unsupported worker status/);

    vm.runInContext('controlsEnabled = false; renderWorkerStatus(workerStatusLastPayload)', app.context);
    assert.equal(app.get('worker-status-button').hidden, true);
    vm.runInContext('controlsEnabled = true; tvModeEnabled = true; renderWorkerStatus(workerStatusLastPayload)', app.context);
    assert.equal(app.get('worker-status-button').hidden, true);
});

test('worker status polls only a configured endpoint and ignores a response cancelled by lifecycle teardown', async () => {
    const running = { version: 1, outcome: 'running', startedAt: new Date().toISOString() };
    const config = normalizeConfigCopy({ workerStatusPath: 'folderframe-data/worker-status.json' });
    const responsive = await boot({ config, fetchHandler: async url => {
        if (url.includes('worker-status.json')) return { ok: true, json: async () => running };
        return { ok: true, url, text: async () => '' };
    } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(responsive.requests.filter(url => String(url).includes('worker-status.json')).length, 1);
    assert.equal(responsive.get('worker-status-label').textContent, 'Updating library');

    let releaseStatus;
    const delayed = new Promise(resolve => { releaseStatus = resolve; });
    const cancelled = await boot({ config, fetchHandler: async url => {
        if (url.includes('worker-status.json')) return delayed;
        return { ok: true, url, text: async () => '' };
    } });
    const generation = vm.runInContext('workerStatusGeneration', cancelled.context);
    vm.runInContext('stopWorkerStatusPolling()', cancelled.context);
    releaseStatus({ ok: true, json: async () => running });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(vm.runInContext('workerStatusGeneration', cancelled.context) > generation);
    assert.notEqual(cancelled.get('worker-status-label').textContent, 'Updating library',
        'late status from a stopped lifecycle cannot update the UI');
});

test('legacy cached-only warning completion stays neutral while preserving notification and reload behavior', async () => {
    const app = await boot();
    const classes = new Set();
    app.get('worker-status-button').classList = {
        add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        toggle() {},
    };
    vm.runInContext(`
        activeSource.workerStatusUrl = 'https://example.test/frame/folderframe-data/worker-status.json';
        activeSource.manifestUrl = 'https://example.test/frame/folderframe-data/library.json';
        runtimeDiscoveryMode = 'manifest';
        handleWorkerStatus({version:1,outcome:'complete',completedAt:'2026-09-27T12:00:00Z',
            previewFailures:0,unchangedFailuresSkipped:0,thumbnailPruneWarnings:0,metadataWarnings:0,manifestErrors:0});
        handleWorkerStatus({version:1,outcome:'complete_with_warnings',completedAt:'2026-09-27T13:00:00Z',
            previewFailures:0,unchangedFailuresSkipped:543,thumbnailPruneWarnings:0,metadataWarnings:0,manifestErrors:0});
    `, app.context);
    assert.equal(app.get('worker-status-label').textContent, 'Update completed');
    assert.equal(app.get('worker-status-warnings').textContent, '');
    assert.ok(classes.has('is-complete'));
    assert.equal(classes.has('is-warning'), false);
    assert.equal(app.get('worker-status-reload').hidden, false);
    assert.equal(app.get('worker-status-announcer').textContent,
        'Update completed. Refresh is available.');
});

test('worker warning details separate cached, current-scan, cleanup, and metadata warnings from routine counts', async () => {
    const app = await boot();
    const classes = new Set();
    app.get('worker-status-button').classList = {
        add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
        toggle() {},
    };
    vm.runInContext(`
        activeSource.workerStatusUrl = 'https://example.test/frame/folderframe-data/worker-status.json';
        activeSource.manifestUrl = 'https://example.test/frame/folderframe-data/library.json';
        runtimeDiscoveryMode = 'manifest';
    `, app.context);
    const render = status => vm.runInContext(
        `renderWorkerStatus(normalizeWorkerStatus(${JSON.stringify(status)}))`, app.context);
    const base = {
        version: 1, outcome: 'complete_with_warnings',
        startedAt: '2026-09-27T12:00:00Z', completedAt: '2026-09-27T12:10:00Z',
        mediaFiles: 16249, thumbnailsGenerated: 0, thumbnailsCurrent: 13940,
        thumbnailsPruned: 0, metadataExtracted: 0, metadataReused: 14483,
        previewFailures: 0, unchangedFailuresSkipped: 0, thumbnailPruneWarnings: 0,
        metadataWarnings: 0, manifestErrors: 0,
    };

    render({ ...base, unchangedFailuresSkipped: 543 });
    assert.equal(app.get('worker-status-warnings').textContent, '');
    assert.match(app.get('worker-status-counts').textContent, /13940 thumbnails reused/);
    assert.match(app.get('worker-status-counts').textContent, /14483 metadata records reused/);
    assert.match(app.get('worker-status-counts').textContent, /543 previously unavailable previews skipped/);
    assert.match(app.get('worker-status-counts').textContent, /not retried because they have not changed/);
    assert.equal(classes.has('is-warning'), false);
    assert.ok(classes.has('is-complete'));

    render({ ...base, previewFailures: 2 });
    assert.equal(app.get('worker-status-warnings').textContent, '2 new preview failures in this scan');
    render({ ...base, thumbnailPruneWarnings: 1 });
    assert.equal(app.get('worker-status-warnings').textContent, '1 thumbnail cleanup warning');
    render({ ...base, metadataWarnings: 3 });
    assert.equal(app.get('worker-status-warnings').textContent, '3 metadata warnings');
    render({ ...base, previewFailures: 2, unchangedFailuresSkipped: 5,
        thumbnailPruneWarnings: 1, metadataWarnings: 3 });
    assert.match(app.get('worker-status-warnings').textContent, /2 new preview failures in this scan/);
    assert.doesNotMatch(app.get('worker-status-warnings').textContent, /previously unavailable|not retried/);
    assert.match(app.get('worker-status-counts').textContent, /5 previously unavailable previews skipped/);
    assert.match(app.get('worker-status-warnings').textContent, /1 thumbnail cleanup warning/);
    assert.match(app.get('worker-status-warnings').textContent, /3 metadata warnings/);

    render(base);
    assert.equal(app.get('worker-status-warnings').textContent,
        'The server reported warnings without detailed counts. Check the worker logs.');
    assert.ok(classes.has('is-warning'));

    render({ ...base, outcome: 'complete', thumbnailsPruned: 12 });
    assert.equal(app.get('worker-status-warnings').textContent, '');
    assert.equal(classes.has('is-warning'), false);
    assert.ok(classes.has('is-complete'));
    assert.match(app.get('worker-status-counts').textContent, /12 thumbnails pruned/);

    render({ ...base, unchangedFailuresSkipped: 543, previewFailures: '0' });
    assert.equal(app.get('worker-status-warnings').textContent,
        'The server reported warnings without detailed counts. Check the worker logs.');
    assert.ok(classes.has('is-warning'), 'invalid counters cannot prove a legacy warning is clean');

    render({ ...base, outcome: 'failed', manifestErrors: 2 });
    assert.equal(app.get('worker-status-warnings').textContent, '2 manifest errors');
});

test('auto discovery restores Auto Refresh when the current manifest subtree falls back to a directory', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'folderframe-data/library.json' });
    const index = {
        version: 1,
        root: { path: '', files: [], folders: ['2026'] },
        chunks: {},
        errors: []
    };
    let directoryRequests = 0;
    const app = await boot({ config, fetchHandler: async url => {
        if (new URL(url).pathname.endsWith('/folderframe-data/library.json')) {
            return { ok: true, json: async () => index };
        }
        directoryRequests++;
        return { ok: true, text: async () => '' };
    } });
    assert.equal(app.get('btn-auto-refresh').hidden, true);
    vm.runInContext("currentFolder = '2026'", app.context);
    await vm.runInContext('loadGallery()', app.context);
    assert.ok(directoryRequests >= 1);
    assert.equal(app.get('btn-auto-refresh').hidden, false);
    assert.equal(app.get('refresh-grid-label').textContent, 'Refresh');
});

test('active manifest suppresses automatic timer, visibility, EXIF interruption, and TV mode refresh', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'folderframe-data/library.json' });
    config.defaults.autoRefresh = true;
    const index = { version: 1, root: { path: '', files: [], folders: [] }, chunks: {}, errors: [] };
    const app = await boot({ config, trackIntervals: true, fetchHandler: async url => {
        if (new URL(url).pathname.endsWith('/folderframe-data/library.json')) {
            return { ok: true, json: async () => index };
        }
        throw new Error(`Unexpected directory request: ${url}`);
    } });
    assert.equal(app.get('btn-auto-refresh').hidden, true);
    assert.equal(vm.runInContext('autoRefreshEnabled', app.context), true, 'saved preference remains enabled');
    assert.equal(app.intervals.size, 0);

    app.get('photo-info-panel').hidden = false;
    vm.runInContext('globalThis.automaticRefreshCalls = 0; loadGallery = async () => { automaticRefreshCalls++; }', app.context);
    assert.equal(vm.runInContext('requestAutomaticRefresh()', app.context), false);
    app.documentListeners.visibilitychange();
    assert.equal(app.context.automaticRefreshCalls, 0);
    assert.equal(app.get('photo-info-panel').hidden, false, 'suppressed refresh cannot close Photo info');

    await vm.runInContext('toggleTvMode()', app.context);
    assert.equal(vm.runInContext('autoRefreshEnabled', app.context), true);
    assert.equal(app.intervals.size, 0, 'TV mode obeys the manifest refresh policy');
});

test('directory to manifest transition clears its interval and invalidates a queued callback', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'folderframe-data/library.json' });
    config.defaults.autoRefresh = true;
    let manifestValid = false;
    const index = { version: 1, root: { path: '', files: [], folders: [] }, chunks: {}, errors: [] };
    const app = await boot({ config, trackIntervals: true, fetchHandler: async url => {
        if (new URL(url).pathname.endsWith('/folderframe-data/library.json')) {
            return { ok: true, json: async () => manifestValid ? index : ({ version: 99 }) };
        }
        return { ok: true, text: async () => '' };
    } });
    assert.equal(app.intervals.size, 1);
    const staleTick = [...app.intervals.values()][0].fn;

    manifestValid = true;
    await app.get('btn-refresh-grid').listeners.click();
    assert.equal(vm.runInContext('runtimeDiscoveryMode', app.context), 'manifest');
    assert.equal(app.intervals.size, 0);

    vm.runInContext('globalThis.automaticRefreshCalls = 0; loadGallery = async () => { automaticRefreshCalls++; }', app.context);
    app.get('photo-info-panel').hidden = false;
    staleTick();
    app.documentListeners.visibilitychange();
    assert.equal(app.context.automaticRefreshCalls, 0);
    assert.equal(app.get('photo-info-panel').hidden, false);
});

test('manifest directory fallback reconciles exactly one interval from the saved preference', async () => {
    for (const enabled of [true, false]) {
        const config = normalizeConfigCopy({ manifestPath: 'folderframe-data/library.json' });
        config.defaults.autoRefresh = enabled;
        const index = {
            version: 1, root: { path: '', files: [], folders: ['MissingChunk'] }, chunks: {}, errors: []
        };
        const app = await boot({ config, trackIntervals: true, fetchHandler: async url => {
            if (new URL(url).pathname.endsWith('/folderframe-data/library.json')) {
                return { ok: true, json: async () => index };
            }
            return { ok: true, text: async () => '' };
        } });
        assert.equal(app.intervals.size, 0);
        vm.runInContext("currentFolder = 'MissingChunk'", app.context);
        await vm.runInContext('loadGallery()', app.context);
        assert.equal(vm.runInContext('runtimeDiscoveryMode', app.context), 'directory');
        assert.equal(app.intervals.size, enabled ? 1 : 0);
        vm.runInContext('reconcileAutoRefreshTimer(); reconcileAutoRefreshTimer()', app.context);
        assert.equal(app.intervals.size, enabled ? 1 : 0, 'reconciliation does not duplicate intervals');
    }
});

test('strict manifest failure never schedules automatic refresh', async () => {
    const config = normalizeConfigCopy({
        manifestPath: 'folderframe-data/library.json', discoveryMode: 'manifest'
    });
    config.defaults.autoRefresh = true;
    const app = await boot({ config, trackIntervals: true, fetchHandler: async url => {
        if (new URL(url).pathname.endsWith('/folderframe-data/library.json')) {
            return { ok: true, json: async () => ({ version: 99 }) };
        }
        throw new Error(`Unexpected directory request: ${url}`);
    } });
    assert.equal(vm.runInContext('runtimeDiscoveryMode', app.context), 'manifest');
    assert.equal(vm.runInContext('autoRefreshEnabled', app.context), true);
    assert.equal(app.intervals.size, 0);
    assert.equal(vm.runInContext('requestAutomaticRefresh()', app.context), false);
    app.documentListeners.visibilitychange();
    assert.equal(app.intervals.size, 0);
});

test('superseded scans cannot apply stale automatic-refresh policy', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'folderframe-data/library.json' });
    config.defaults.autoRefresh = true;
    const app = await boot({ config, trackIntervals: true, fetchHandler: async url => {
        if (new URL(url).pathname.endsWith('/folderframe-data/library.json')) {
            return { ok: true, json: async () => ({ version: 99 }) };
        }
        return { ok: true, text: async () => '' };
    } });
    assert.equal(app.intervals.size, 1);

    let calls = 0, releaseFirst;
    app.context.scanDirectory = (folder, options) => {
        calls++;
        if (calls === 1) {
            return new Promise(resolve => {
                releaseFirst = () => {
                    options.onDiscovery('manifest');
                    resolve({ filePaths: [], folderNames: [] });
                };
            });
        }
        options.onDiscovery('directory');
        return Promise.resolve({ filePaths: [], folderNames: [] });
    };
    const stale = vm.runInContext('loadGallery()', app.context);
    const current = vm.runInContext('loadGallery()', app.context);
    await current;
    assert.equal(vm.runInContext('runtimeDiscoveryMode', app.context), 'directory');
    assert.equal(app.intervals.size, 1);
    releaseFirst();
    await stale;
    assert.equal(vm.runInContext('runtimeDiscoveryMode', app.context), 'directory');
    assert.equal(app.intervals.size, 1, 'late manifest result cannot clear the current directory timer');
});

test('manifest discovery rejects an invalid index without attempting directory listings', async () => {
    const config = normalizeConfigCopy({
        manifestPath: 'folderframe-data/library.json', discoveryMode: 'manifest', scanCache: true
    });
    let manifestRequests = 0, directoryRequests = 0;
    const app = await boot({ config, fetchHandler: async url => {
        if (url.includes('/folderframe-data/library.json')) {
            manifestRequests++;
            return { ok: true, json: async () => ({ version: 99 }) };
        }
        directoryRequests++;
        return { ok: true, text: async () => '<a href="photo.jpg">photo</a>' };
    } });
    assert.equal(manifestRequests, 1);
    assert.equal(directoryRequests, 0);
    assert.equal(app.get('warning-title').textContent, 'Published Library Unavailable');
    assert.match(app.get('warning-message').textContent, /Regenerate and redeploy/);
    assert.equal(app.get('refresh-grid-label').textContent, 'Refresh');
    assert.equal(app.get('btn-auto-refresh').hidden, true);
    assert.match(app.get('btn-refresh-grid').title, /New files appear after/);
    assert.equal([...app.saved.keys()].some(key => key.includes('scan-manifest')), false,
        'strict manifest mode ignores browser scanCache');
});

test('manifest discovery accepts an empty index and cache-busts explicit reloads', async () => {
    const config = normalizeConfigCopy({
        manifestPath: 'folderframe-data/library.json', discoveryMode: 'manifest', scanCache: true
    });
    const manifestUrls = [];
    const index = {
        version: 1, generatedAt: '2026-09-01T12:00:00Z',
        root: { path: '', files: [], folders: [] }, chunks: {}, errors: []
    };
    const app = await boot({ config, fetchHandler: async url => {
        if (url.includes('/folderframe-data/library.json')) {
            manifestUrls.push(url);
            return { ok: true, json: async () => index };
        }
        throw new Error(`Unexpected directory request: ${url}`);
    } });
    assert.equal(app.get('warning-title').textContent, 'No Media Detected');
    assert.match(app.get('warning-message').textContent, /published media index contains no supported media/i);
    assert.equal(manifestUrls.length, 1);
    await app.get('btn-refresh-grid').listeners.click();
    assert.equal(manifestUrls.length, 2);
    assert.match(manifestUrls[1], /[?&]ff_refresh=/);
    assert.equal([...app.saved.keys()].some(key => key.includes('scan-manifest')), false);
});

test('directory discovery never requests a configured manifest', async () => {
    const config = normalizeConfigCopy({
        manifestPath: 'folderframe-data/library.json', discoveryMode: 'directory'
    });
    let manifestRequests = 0, directoryRequests = 0;
    const app = await boot({ config, fetchHandler: async url => {
        if (url.includes('/folderframe-data/library.json')) {
            manifestRequests++;
            return { ok: true, json: async () => ({ version: 1 }) };
        }
        directoryRequests++;
        return { ok: true, text: async () => '' };
    } });
    assert.equal(manifestRequests, 0);
    assert.ok(directoryRequests >= 1);
    assert.equal(app.get('btn-auto-refresh').hidden, false);
    assert.equal(app.get('refresh-grid-label').textContent, 'Refresh');
});

test('manifest discovery treats a missing referenced chunk as a hard index error', async () => {
    const config = normalizeConfigCopy({
        manifestPath: 'folderframe-data/library.json', discoveryMode: 'manifest'
    });
    const index = {
        version: 1,
        root: { path: '', files: [], folders: ['2026'] },
        chunks: {},
        errors: []
    };
    const app = await boot({ config, fetchHandler: async url => {
        if (url.includes('/folderframe-data/library.json')) return { ok: true, json: async () => index };
        throw new Error(`Unexpected directory request: ${url}`);
    } });
    await assert.rejects(vm.runInContext("scanDirectory('2026')", app.context), /no chunk/);
});

test('all-files discovery paints the current directory before a deeper folder finishes', async () => {
    const app = await boot();
    let releaseChild;
    let markChildStarted;
    const child = new Promise(resolve => { releaseChild = resolve; });
    const childStarted = new Promise(resolve => { markChildStarted = resolve; });
    app.context.scanDirectory = async folder => {
        if (!folder) return {
            filePaths: Array.from({ length: 120 }, (_, index) => `https://example.test/frame/photos/root-${index}.jpg`),
            folderNames: ['Deep']
        };
        markChildStarted();
        await child;
        return { filePaths: ['https://example.test/frame/photos/Deep/child.jpg'], folderNames: [] };
    };
    vm.runInContext("galleryViewMode = 'all'; sortMode = 'filename'", app.context);
    const loading = vm.runInContext('loadGallery()', app.context);
    await childStarted;
    assert.equal(app.state().mediaFiles.length, 100);
    assert.equal(app.get('grid-view-container').style.display, 'flex');
    releaseChild();
    await loading;
    assert.equal(app.state().mediaFiles.length, 121);
    assert.ok(app.state().mediaFiles.some(file => file.endsWith('/Deep/child.jpg')));
});

test('recursive scan worker pool is bounded, completes deep trees, and isolates a failed branch', async () => {
    const app = await boot();
    let active = 0, maxActive = 0;
    const completed = [];
    app.context.scanDirectory = async folder => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active--;
        if (folder === 'Year-3/Day-1') throw new Error('unreadable');
        if (/^Year-\d+$/.test(folder)) return { filePaths: [], folderNames: ['Day-1', 'Day-2', 'Day-3'] };
        return { filePaths: [`https://example.test/frame/photos/${folder}/photo.jpg`], folderNames: [] };
    };
    app.context.rootListing = {
        filePaths: [],
        folderNames: Array.from({ length: 8 }, (_, index) => 'Year-' + index)
    };
    app.context.scanController = new AbortController();
    const scan = vm.runInContext(`scanDirectoryRecursive('', new Set(), rootListing, scanController.signal, null, {
        onTopComplete: path => topCompletions.push(path)
    })`, app.context);
    app.context.topCompletions = completed;
    const result = await Promise.race([
        scan,
        new Promise((_, reject) => setTimeout(() => reject(new Error('recursive scan deadlocked')), 1000))
    ]);
    assert.equal(maxActive, 5);
    assert.equal(result.files.length, 23);
    assert.deepEqual(Array.from(result.failedFolders), ['Year-3/Day-1']);
    assert.deepEqual(completed.sort(), app.context.rootListing.folderNames.sort());
});

test('recursive scan cancellation rejects and does not start queued folders', async () => {
    const app = await boot();
    const started = [];
    app.context.scanDirectory = (folder, options) => {
        started.push(folder);
        return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => {
            const error = new Error('Aborted');
            error.name = 'AbortError';
            reject(error);
        }, { once: true }));
    };
    app.context.rootListing = {
        filePaths: [],
        folderNames: Array.from({ length: 12 }, (_, index) => 'Folder-' + index)
    };
    app.context.scanController = new AbortController();
    const pending = vm.runInContext("scanDirectoryRecursive('', new Set(), rootListing, scanController.signal)", app.context);
    await Promise.resolve();
    app.context.scanController.abort();
    await assert.rejects(pending, error => error?.name === 'AbortError');
    assert.equal(started.length, 5);
});

test('video grid loads only visible tiles and releases limited slots on frame, timeout and cancellation', async () => {
    const app = await boot({ empty: true });
    const observers = [], timers = new Map();
    let timerId = 0;
    app.context.setTimeout = (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; };
    app.context.clearTimeout = id => timers.delete(id);
    app.context.window.IntersectionObserver = true;
    app.context.IntersectionObserver = class {
        constructor(callback) { this.callback = callback; this.items = []; observers.push(this); }
        observe(item) { this.items.push(item); }
        disconnect() {}
    };
    vm.runInContext("mediaFiles = Array.from({length: 6}, (_, i) => 'https://example.test/' + i + '.mp4'); renderGridView()", app.context);
    const observer = observers.find(o => o.items.length);
    assert.equal(observer.items.length, 6);
    assert.ok(observer.items.every(el => !el.src), 'detached and offscreen video tiles make no requests');
    observer.callback(observer.items.map(target => ({ target, isIntersecting: true })));
    assert.equal(observer.items.filter(el => el.src).length, 2);
    const first = observer.items[0];
    assert.equal(first.onloadedmetadata, undefined, 'metadata does not mean a frame is available');
    first.onloadeddata();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.equal(observer.items.filter(el => el.src).length, 3);
    const timeout = [...timers.values()].find(timer => timer.delay === 8000);
    assert.ok(timeout);
    timeout.fn();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.equal(vm.runInContext('videoThumbnailQueue.stats().active', app.context), 2);
    observer.callback(observer.items.map(target => ({ target, isIntersecting: false })));
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert.equal(vm.runInContext('videoThumbnailQueue.stats().active', app.context), 0);
    assert.equal(vm.runInContext('videoThumbnailQueue.stats().queued', app.context), 0);
});

test('thumbnail watchdog preserves the replacement source started by its error fallback', async () => {
    const app = await boot({ empty: true });
    let deadline;
    app.context.setTimeout = fn => { deadline = fn; return 1; };
    app.context.timeoutImage = app.context.document.createElement('img');
    app.context.timeoutTile = app.context.document.createElement('button');
    vm.runInContext("watchThumbnail(timeoutImage, timeoutTile); timeoutImage.fallbackSrc = 'original.jpg'; timeoutImage.startDeadline()", app.context);
    deadline();
    assert.equal(app.context.timeoutImage.src, 'original.jpg');
});

test('native HEIC success uses the original and never requests a decoder', async () => {
    const app = await boot();
    vm.runInContext("mediaFiles = ['https://example.test/frame/photos/photo.heic']; enterFullScreenViewer(0)", app.context);
    assert.equal(app.get('gallery-image').src, 'https://example.test/frame/photos/photo.heic');
    app.get('gallery-image').onload();
    assert.equal(app.context.document.head.children.length, 0);
    assert.equal(vm.runInContext('specialImagePool', app.context), null);
});

test('native HEIC failure converts once and retains normal error recovery', async () => {
    const app = await boot();
    app.context.fetch = async () => ({ ok: true, arrayBuffer: async () => bmff('heic', ['mif1']) });
    vm.runInContext("mediaFiles = ['https://example.test/frame/photos/photo.heic']; enterFullScreenViewer(0)", app.context);
    const failed = app.get('gallery-image').onerror();
    for (let i = 0; i < 20 && !app.context.document.head.children.length; i++) await Promise.resolve();
    const script = app.context.document.head.children[0];
    assert.ok(script);
    let calls = 0;
    app.context.HeicTo = async ({ type }) => { calls++; assert.equal(type, 'image/jpeg'); return new Blob(['jpeg']); };
    script.onload();
    await failed;
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.match(app.get('gallery-image').src, /^blob:/);
    assert.equal(calls, 1);
    await app.get('gallery-image').onerror();
    assert.equal(calls, 1);
    assert.equal(app.get('video-error-overlay').style.display, 'flex');
});

test('video fallback is lazy, checks original availability, and transitions only once', async () => {
    const app = await boot();
    const requests = [];
    app.context.fetch = async (url, options) => {
        requests.push([url, options.method]);
        return { ok: true, json: async () => ({ videoTranscode: true, mediaPath: '/photos/' }), text: async () => '' };
    };
    vm.runInContext("mediaFiles = ['https://example.test/photos/nested/Apple%20clip.mov']; enterFullScreenViewer(0)", app.context);
    const video = app.get('gallery-video');
    video.oncanplay();
    assert.equal(requests.length, 0);
    assert.match(video.src, /Apple%20clip.mov$/);
    video.error = { code: 4 };
    await video.onerror();
    assert.match(video.src, /folderframe-api\/transcode\?path=nested%2FApple\+clip.mov$/);
    assert.equal(requests.length, 2);
    assert.equal(requests[1][1], 'HEAD');
    await video.onerror();
    assert.equal(requests.length, 2);
    assert.equal(app.get('video-error-overlay').style.display, 'flex');
});

test('compatible playback can recover a video with no native decode error', async () => {
    const app = await boot();
    const requests = [];
    app.context.fetch = async (url, options) => {
        requests.push([url, options.method]);
        return { ok: true, json: async () => ({ videoTranscode: true, mediaPath: '/photos/' }), text: async () => '' };
    };
    vm.runInContext("mediaFiles = ['https://example.test/photos/clip.WMV', 'https://example.test/photos/photo.jpg']; enterFullScreenViewer(0)", app.context);
    const video = app.get('gallery-video');
    video.oncanplay();
    assert.equal(requests.length, 0);
    vm.runInContext('setViewerOptionsOpen(true)', app.context);
    await flushAlbumCover();
    const action = app.get('btn-compatible-playback');
    assert.equal(action.hidden, false);
    assert.match(video.src, /\/clip.WMV$/);
    assert.equal(requests.length, 1);

    action.listeners.click();
    action.listeners.click();
    await flushAlbumCover();
    assert.match(video.src, /folderframe-api\/transcode\?path=clip.WMV$/);
    assert.equal(action.hidden, true);
    assert.equal(requests.filter(([, method]) => method === 'HEAD').length, 1);
    vm.runInContext('nextMedia()', app.context);
    assert.equal(action.hidden, true);
});

test('static playback leaves compatible action hidden and offers the original', async () => {
    const app = await boot();
    app.context.fetch = async (_url, options) => options.method === 'HEAD' ? { ok: true } : { ok: false, status: 404 };
    vm.runInContext("mediaFiles = ['https://example.test/photos/clip.ASF']; enterFullScreenViewer(0); setViewerOptionsOpen(true)", app.context);
    await flushAlbumCover();
    assert.equal(app.get('btn-compatible-playback').hidden, true);
    const video = app.get('gallery-video');
    assert.match(video.src, /\/clip.ASF$/);
    video.error = { code: 4 };
    await video.onerror();
    assert.equal(app.get('video-error-overlay').style.display, 'flex');
    assert.equal(app.get('media-error-original').href, 'https://example.test/photos/clip.ASF');
});

test('unavailable originals and services, network errors, and autoplay denial do not transcode', async () => {
    for (const failure of ['missing', 'service', 'network', 'autoplay', 'off']) {
        const app = await boot();
        const requests = [];
        app.context.fetch = async (url, options) => {
            requests.push(url);
            const ok = options.method === 'HEAD' ? failure !== 'missing' : failure !== 'service';
            return { ok, status: ok ? 200 : 404,
                json: async () => ({ videoTranscode: true, mediaPath: '/photos/' }), text: async () => '' };
        };
        const video = app.get('gallery-video');
        if (failure === 'autoplay') video.play = () => Promise.reject({ name: 'NotAllowedError' });
        vm.runInContext("mediaFiles = ['https://example.test/photos/clip.mp4']; enterFullScreenViewer(0)", app.context);
        if (failure === 'off') vm.runInContext("videoTranscodeFallback = 'off'", app.context);
        if (failure === 'autoplay') await Promise.resolve();
        else { video.error = { code: failure === 'network' ? 2 : 4 }; await video.onerror(); }
        assert.equal(vm.runInContext('viewerSession?.videoMode', app.context), undefined);
        assert.equal(app.get('video-error-overlay').style.display, failure === 'missing' ? 'none' : 'flex');
        if (['network', 'off', 'missing'].includes(failure)) {
            assert.equal(requests.filter(url => url.endsWith('/clip.mp4')).length, 1);
        }
        if (failure === 'autoplay') assert.equal(requests.length, 0);
    }
});

test('unattended startup retries blocked sound once and advances with sound on the next video', async () => {
    for (const search of ['?autoplay=1', '?tv=1&shuffle=0']) {
        const plays = [];
        const app = await boot({ search, mediaEntries: ['1.mp4', '2.mp4'], videoPlay() {
            plays.push(this.muted);
            return plays.length === 1 ? Promise.reject({ name: 'NotAllowedError' }) : Promise.resolve();
        } });
        await new Promise(setImmediate);
        const video = app.get('gallery-video');
        assert.deepEqual(plays, [false, true]);
        assert.equal(video.muted, true);
        assert.notEqual(app.get('video-error-overlay').style.display, 'flex');
        assert.equal(app.state().slideshowPlaying, true);
        video.onended();
        assert.match(video.src, /2\.mp4$/);
        assert.deepEqual(plays, [false, true, false]);
    }
});

test('a rejected muted retry uses the playback error path without requesting a transcode', async () => {
    const plays = [];
    const app = await boot({ search: '?autoplay=1', mediaEntries: ['1.mp4'], videoPlay() {
        plays.push(this.muted);
        return Promise.reject({ name: 'NotAllowedError' });
    } });
    await new Promise(setImmediate);
    assert.deepEqual(plays, [false, true]);
    assert.match(app.get('video-error-text').textContent, /blocked/);
    assert.equal(app.get('video-error-overlay').style.display, 'flex');
    assert.ok(!app.requests.some(url => url.includes('folderframe-api')));
    assert.equal(app.get('gallery-video').muted, false, 'the failed attempt releases the temporary mute');
    app.get('btn-retry-media-error').listeners.click();
    await new Promise(setImmediate);
    assert.deepEqual(plays, [false, true, false], 'manual Retry stays a single attempt even while the slideshow is running');
});

test('manually opening or browsing videos does not retry muted', async () => {
    const plays = [];
    const app = await boot({ mediaEntries: ['1.mp4', '2.mp4'], videoPlay() {
        plays.push(this.muted);
        return plays.length === 1 ? Promise.resolve() : Promise.reject({ name: 'NotAllowedError' });
    } });
    vm.runInContext('enterFullScreenViewer(0)', app.context);
    app.get('btn-play-pause').listeners.click();
    app.get('nav-right').listeners.click();
    await new Promise(setImmediate);
    assert.deepEqual(plays, [false, false, false]);
    assert.match(app.get('video-error-text').textContent, /blocked/);

    const manual = [];
    const paused = await boot({ mediaEntries: ['1.mp4'], videoPlay() {
        manual.push(this.muted);
        return Promise.reject({ name: 'NotAllowedError' });
    } });
    vm.runInContext('enterFullScreenViewer(0)', paused.context);
    await new Promise(setImmediate);
    assert.deepEqual(manual, [false]);
    assert.equal(paused.get('video-error-overlay').style.display, 'flex');
});

test('explicit mute carries to the next video and blocked muted playback is attempted only once', async () => {
    const plays = [];
    const app = await boot({ search: '?autoplay=1', mediaEntries: ['1.mp4', '2.mp4'], videoPlay() {
        plays.push(this.muted);
        return plays.length === 1 ? Promise.resolve() : Promise.reject({ name: 'NotAllowedError' });
    } });
    const video = app.get('gallery-video');
    video.muted = true;
    video.listeners.volumechange();
    video.onended();
    await new Promise(setImmediate);
    assert.deepEqual(plays, [false, true]);
    assert.equal(video.muted, true);
    assert.match(app.get('video-error-text').textContent, /blocked/);

    const controlsFreePlays = [];
    const controlsFree = await boot({ search: '?controls=0&autoplay=1', mediaEntries: ['1.mp4'], videoPlay() {
        controlsFreePlays.push(this.muted);
        return Promise.reject({ name: 'NotAllowedError' });
    } });
    await new Promise(setImmediate);
    assert.deepEqual(controlsFreePlays, [true]);
    assert.equal(controlsFree.get('gallery-video').muted, true);
});

test('late autoplay denial after navigation or pause cannot mute or interrupt the active video', async () => {
    for (const action of ['next', 'pause', 'pause and resume', 'leave TV mode']) {
        let rejectFirst;
        const firstAttempt = new Promise((_, reject) => { rejectFirst = reject; });
        const plays = [];
        const app = await boot({ search: action === 'leave TV mode' ? '?tv=1' : '?autoplay=1',
            mediaEntries: ['1.mp4', '2.mp4'], videoPlay() {
                plays.push(this.muted);
                return plays.length === 1 ? firstAttempt : Promise.resolve();
            } });
        if (action === 'next') app.get('nav-right').listeners.click();
        else if (action === 'leave TV mode') app.documentListeners.fullscreenchange();
        else {
            app.get('btn-play-pause').listeners.click();
            if (action === 'pause and resume') app.get('btn-play-pause').listeners.click();
        }
        rejectFirst({ name: 'NotAllowedError' });
        await new Promise(setImmediate);
        assert.deepEqual(plays, ['next', 'pause and resume'].includes(action) ? [false, false] : [false], action);
        assert.equal(app.get('gallery-video').muted, false, action);
        assert.notEqual(app.get('video-error-overlay').style.display, 'flex', action);
    }
});

test('navigation cancels pending fallback and clears an active video request', async () => {
    const app = await boot();
    let release;
    app.context.fetch = () => new Promise(resolve => { release = resolve; });
    vm.runInContext("mediaFiles = ['https://example.test/photos/clip.mov', 'https://example.test/photos/a.jpg']; enterFullScreenViewer(0)", app.context);
    const video = app.get('gallery-video');
    let resets = 0;
    video.load = () => { resets++; };
    video.error = { code: 3 };
    const pending = video.onerror();
    vm.runInContext('nextMedia()', app.context);
    release({ ok: true, json: async () => ({ videoTranscode: true, mediaPath: '/photos/' }) });
    await pending;
    assert.equal(app.get('gallery-image').src, 'https://example.test/photos/a.jpg');
    assert.ok(resets > 0);
});

test('video fallback setting honors defaults, profile, and URL without an always mode', () => {
    const config = normalize({ defaults: { videoTranscodeFallback: 'off' }, embed: { videoTranscodeFallback: 'auto' } });
    assert.equal(api.resolveSettings(config, '').settings.videoTranscodeFallback, 'off');
    assert.equal(api.resolveSettings(config, '?profile=embed').settings.videoTranscodeFallback, 'auto');
    assert.equal(api.resolveSettings(config, '?profile=embed&videoTranscodeFallback=off').settings.videoTranscodeFallback, 'off');
    assert.throws(() => normalize({ defaults: { videoTranscodeFallback: 'always' } }));
});

test('HEIC decoder loads only when requested and concurrent callers share one script', async () => {
    const app = await boot();
    const head = app.context.document.head;
    assert.equal(head.children.length, 0);

    const first = vm.runInContext('loadHeicDecoder()', app.context);
    const second = vm.runInContext('loadHeicDecoder()', app.context);
    assert.equal(head.children.length, 1);
    assert.equal(head.children[0].src, 'vendor/heic-to-1.5.2/heic-to.js');

    const decoder = async () => new Blob();
    app.context.HeicTo = decoder;
    head.children[0].onload();
    assert.equal(await first, decoder);
    assert.equal(await second, decoder);
    assert.equal(head.children.length, 1);
});

test('native viewer and thumbnail loads use independent bounded priority queues', async () => {
    const app = await boot({ empty: true });
    app.context.queueElements = Array.from({ length: 14 }, () => app.context.document.createElement('img'));
    app.context.queueControllers = Array.from({ length: 14 }, () => new AbortController());
    vm.runInContext(`gridQueueLoads = queueElements.map((element, index) =>
        queueNativeImageSource(element, 'grid-' + index + '.jpg', queueControllers[index].signal,
            { priority: NATIVE_IMAGE_PRIORITY.grid }))`, app.context);
    assert.equal(app.context.queueElements.filter(element => element.src).length, 12);
    assert.ok(app.context.queueElements.filter(element => element.src).every(element => element.loading === 'eager'));

    app.context.albumElement = app.context.document.createElement('img');
    app.context.albumController = new AbortController();
    vm.runInContext(`albumQueueLoad = queueNativeImageSource(albumElement, 'album.jpg', albumController.signal,
        { priority: NATIVE_IMAGE_PRIORITY.album })`, app.context);

    app.context.viewerElements = Array.from({ length: 3 }, () => app.context.document.createElement('img'));
    app.context.viewerControllers = Array.from({ length: 3 }, () => new AbortController());
    vm.runInContext(`viewerQueueLoads = viewerElements.map((element, index) =>
        queueNativeImageSource(element, 'viewer-' + index + '.jpg', viewerControllers[index].signal,
            { priority: NATIVE_IMAGE_PRIORITY.viewer }))`, app.context);
    assert.deepEqual(app.context.viewerElements.map(element => element.src || ''),
        ['viewer-0.jpg', 'viewer-1.jpg', '']);

    app.context.queueElements[0].onload();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.equal(app.context.albumElement.src, 'album.jpg', 'album work outranks queued grid thumbnails');
    assert.equal(app.context.queueElements[12].src || '', '');

    const cancelled = assert.rejects(app.context.gridQueueLoads[12], { name: 'AbortError' });
    app.context.queueControllers[12].abort();
    await cancelled;
    app.context.albumElement.onload();
    app.context.viewerElements[0].onload();
    for (let index = 0; index < 20 && (!app.context.queueElements[13].src || !app.context.viewerElements[2].src); index++) {
        await Promise.resolve();
    }
    assert.equal(app.context.queueElements[13].src, 'grid-13.jpg');
    assert.equal(app.context.viewerElements[2].src, 'viewer-2.jpg');
    for (const element of [...app.context.queueElements, ...app.context.viewerElements]) element.onload?.();
    await Promise.allSettled([...app.context.gridQueueLoads, app.context.albumQueueLoad, ...app.context.viewerQueueLoads]);
    assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(nativeViewerImageQueue.stats())', app.context)),
        { active: 0, queued: 0, concurrency: 2 });
    assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(nativeThumbnailImageQueue.stats())', app.context)),
        { active: 0, queued: 0, concurrency: 12 });
});

test('container detection distinguishes AVIF, genuine HEIC, QuickTime, ordinary images, and garbage', async () => {
    const app = await boot();
    const cases = [
        [bmff('avif', ['mif1']), 'avif'],
        [bmff('mif1', ['avis']), 'avif'],
        [bmff('heic', ['mif1', 'hvc1']), 'heic'],
        [bmff('qt  ', ['hvc1']), 'quicktime'],
        [bmff('isom', ['mp42', 'avc1']), 'quicktime'],
        [Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]).buffer, 'jpeg'],
        [Uint8Array.from([1, 2, 3, 4, 5]).buffer, 'unknown']
    ];
    for (const [data, expected] of cases) {
        app.context.sampleContainer = data;
        assert.equal(vm.runInContext('detectContainer(sampleContainer)', app.context), expected);
    }
});

test('special-image decode keeps AVIF native, sends genuine HEIC to heic-to, and reclassifies QuickTime', async () => {
    const app = await boot();
    vm.runInContext(`window.FolderFrameResilience.createImagePool = options => {
        globalThis.capturedImagePoolOptions = options;
        return { acquire() { throw new Error('not used'); }, invalidate() {} };
    }; specialImagePool = null; getImagePool();`, app.context);
    let decoderCalls = 0;
    app.context.HeicTo = async () => { decoderCalls++; return new Blob(['jpeg'], { type: 'image/jpeg' }); };
    app.context.sampleContainer = bmff('heic', ['mif1', 'hvc1']);
    const still = await vm.runInContext('capturedImagePoolOptions.decode(sampleContainer)', app.context);
    assert.equal(still.type, 'image/jpeg');
    assert.equal(decoderCalls, 1);

    app.context.sampleContainer = bmff('avif', ['mif1']);
    const avif = await vm.runInContext('capturedImagePoolOptions.decode(sampleContainer)', app.context);
    assert.equal(avif.type, 'image/avif');
    assert.equal(decoderCalls, 1);

    app.context.sampleContainer = bmff('qt  ', ['hvc1']);
    await assert.rejects(vm.runInContext('capturedImagePoolOptions.decode(sampleContainer)', app.context), error => {
        assert.equal(error.name, 'MediaReclassificationError');
        assert.equal(error.container, 'quicktime');
        assert.equal(error.data, app.context.sampleContainer);
        return true;
    });
    assert.equal(decoderCalls, 1);
});

test('common image and video extensions use native directory-listing paths', async () => {
    const app = await boot();
    for (const extension of ['jpg', 'png', 'avif', 'bmp']) {
        assert.equal(vm.runInContext(`isImageFile('photo.${extension}')`, app.context), true);
    }
    const videoExtensions = ['mp4', 'mov', 'webm', 'm4v', 'AVI', 'wmv', 'ASF', 'mpg', 'mpeg', 'mkv', '3gp', '3g2'];
    for (const extension of videoExtensions) {
        assert.equal(vm.runInContext(`isVideoFile('clip.${extension}')`, app.context), true);
    }
    assert.equal(vm.runInContext("isHeicFile('photo.avif')", app.context), false);
    assert.equal(vm.runInContext("isHeicFile('photo.heic')", app.context), true);
    const supportedFiles = ['photo.avif', 'scan.bmp', ...videoExtensions.map(extension => `clip.${extension}`)];
    app.context.DOMParser = class { parseFromString() {
        return { querySelectorAll: () => [...supportedFiles, 'notes.txt', 'camcorder.m2ts', 'script.ts']
            .map(href => ({ getAttribute: () => href })) };
    } };
    const listing = await vm.runInContext("scanDirectory('Formats', { bypassCache: true })", app.context);
    assert.deepEqual(Array.from(listing.filePaths, file => file.split('/').pop()).sort(), supportedFiles.sort());
});

test('mislabeled HEIC becomes a Live Photo video without a second download and has specific HEVC guidance', async () => {
    const app = await boot();
    app.context.motionBytes = bmff('qt  ', ['hvc1']);
    vm.runInContext(`getSpecialImageURL = async () => {
        throw reclassifiedContainerError('quicktime', motionBytes);
    }; mediaFiles = ['https://example.test/IMG_1211.heic']; enterFullScreenViewer(0);`, app.context);
    await app.get('gallery-image').onerror();
    await Promise.resolve(); await Promise.resolve();
    const video = app.get('gallery-video');
    assert.match(video.src, /^blob:/);
    assert.equal(vm.runInContext('reclassifiedVideoActive', app.context), true);
    assert.equal(vm.runInContext('isPhotoActive()', app.context), false);
    assert.equal(app.get('btn-copy-link').disabled, true);
    video.error = { code: 4 };
    await video.onerror();
    assert.match(app.get('media-error-title').textContent, /Apple Live Photo motion clip/);
    assert.match(app.get('video-error-text').textContent, /HEVC/);
    assert.match(app.get('video-error-ffmpeg').textContent, /matching still/);
});

test('failed JPEG lazily sniffs QuickTime and retries the original URL as Live Photo video', async () => {
    const app = await boot();
    app.context.sniffContainer = async () => ({ container: 'quicktime', data: bmff('qt  ', ['avc1']) });
    vm.runInContext("mediaFiles = ['https://example.test/mislabeled.jpg']; enterFullScreenViewer(0)", app.context);
    await app.get('gallery-image').onerror();
    assert.equal(app.get('gallery-video').src, 'https://example.test/mislabeled.jpg');
    assert.equal(vm.runInContext('reclassifiedVideoActive', app.context), true);
});

test('failed JPEG with HEIC bytes uses the HEIC viewer fallback once', async () => {
    const app = await boot();
    app.context.sniffContainer = async () => ({ container: 'heic', data: bmff('heic', ['mif1']) });
    vm.runInContext(`specialCalls = 0;
        getSpecialImageURL = async () => { specialCalls++; return 'blob:mislabeled-heic'; };
        mediaFiles = ['https://example.test/70+1.jpg']; enterFullScreenViewer(0);`, app.context);
    await app.get('gallery-image').onerror();
    await Promise.resolve(); await Promise.resolve();
    assert.equal(vm.runInContext('specialCalls', app.context), 1);
    assert.equal(app.get('gallery-image').src, 'blob:mislabeled-heic');
    await app.get('gallery-image').onerror();
    assert.equal(vm.runInContext('specialCalls', app.context), 1, 'a failed conversion does not loop');
    assert.match(app.get('media-error-title').textContent, /HEIC/);
});

test('range sniffer accepts a server that returns the whole body and preserves aborts', async () => {
    const app = await boot();
    const fullBody = bmff('qt  ', ['hvc1']);
    app.context.fetch = async (_url, options) => {
        app.context.lastSniffOptions = options;
        return { ok: true, arrayBuffer: async () => fullBody };
    };
    const result = await vm.runInContext("sniffContainer('https://example.test/fake.jpg', new AbortController().signal)", app.context);
    assert.equal(result.container, 'quicktime');
    assert.equal(app.context.lastSniffOptions.headers.Range, 'bytes=0-63');
    const controller = new AbortController(); controller.abort(); app.context.abortedSniff = controller;
    await assert.rejects(vm.runInContext("sniffContainer('https://example.test/fake.jpg', abortedSniff.signal)", app.context), { name: 'AbortError' });
});

test('HEIC grid without a generated thumbnail stays a clickable placeholder', async () => {
    const app = await boot();
    vm.runInContext(`specialCalls = 0;
        getSpecialImageURL = async () => { specialCalls++; return 'blob:unexpected'; };
        mediaFiles = ['https://example.test/IMG_1211.heic']; renderGridView();`, app.context);
    await Promise.resolve(); await Promise.resolve();
    const tile = app.get('thumbnail-grid').querySelectorAll('.media-tile')[0];
    assert.equal(tile.mediaElement.tagName, 'IMG');
    assert.equal(vm.runInContext('specialCalls', app.context), 0);
    assert.ok(tile.querySelectorAll('.heic-fallback').length);
    assert.ok(tile.querySelectorAll('.thumbnail-unavailable').length);
    await tile.listeners.click();
    assert.equal(app.state().isGridViewActive, false);
});

test('ordinary MOV remains on the native video path and Live Photo slideshow errors keep the normal delay', async () => {
    const app = await boot({ search: '?autoplay=1' });
    vm.runInContext("mediaFiles = ['https://example.test/clip.mov']; showMedia(0)", app.context);
    assert.equal(app.get('gallery-video').src, 'https://example.test/clip.mov');
    assert.equal(vm.runInContext('reclassifiedVideoActive', app.context), false);
    const timers = new Map(); let id = 200;
    app.context.setTimeout = (fn, delay) => { timers.set(++id, { fn, delay }); return id; };
    app.context.clearTimeout = key => timers.delete(key);
    vm.runInContext("mediaFiles.push('https://example.test/next.jpg'); slideshowPlaying = true; showMediaError('live-photo', mediaFiles[0], { code: 4 })", app.context);
    const timerId = vm.runInContext('slideshowTimer', app.context);
    assert.equal(timers.get(timerId).delay, 3000);
});

test('fitted-photo swipe down previews dismissal, snaps back when short, and returns to grid past threshold', async () => {
    const app = await boot({ search: '?autoplay=1' });
    const viewport = app.get('media-viewport');
    viewport.clientHeight = 600;
    const point = (x, y) => ({ identifier: 7, clientX: x, clientY: y });
    let prevented = false;

    viewport.listeners.touchstart({ touches: [point(200, 200)] });
    viewport.listeners.touchmove({
        touches: [point(205, 260)],
        preventDefault() { prevented = true; }
    });
    assert.equal(prevented, true);
    assert.match(app.get('media-container').style.transform, /translateY\(51\.6px\)/);
    assert.ok(Number(app.get('media-container').style.opacity) < 1);
    viewport.listeners.touchend({ touches: [], changedTouches: [point(205, 260)] });
    assert.equal(app.state().isGridViewActive, false);
    assert.equal(app.get('media-container').style.opacity, '');

    viewport.listeners.touchstart({ touches: [point(200, 200)] });
    viewport.listeners.touchmove({ touches: [point(205, 350)], preventDefault() {} });
    viewport.listeners.touchend({ touches: [], changedTouches: [point(205, 350)] });
    assert.equal(app.state().isGridViewActive, true);
});

test('zoomed-photo vertical swipe remains pan and never dismisses viewer', async () => {
    const app = await boot({ search: '?autoplay=1' });
    const viewport = app.get('media-viewport');
    const point = (x, y) => ({ identifier: 8, clientX: x, clientY: y });
    vm.runInContext('zoom = 2', app.context);
    viewport.listeners.touchstart({ touches: [point(200, 200)] });
    viewport.listeners.touchmove({ touches: [point(205, 360)], preventDefault() {} });
    viewport.listeners.touchend({ touches: [], changedTouches: [point(205, 360)] });
    assert.equal(app.state().isGridViewActive, false);
    assert.equal(vm.runInContext('panY', app.context), 160);
});

test('filename setting validates booleans and supports profile and URL precedence', async () => {
    const config = normalize({ embed: { showFilenames: false } });
    assert.equal(api.resolveSettings(config, '').settings.showFilenames, true);
    assert.equal(api.resolveSettings(config, '?profile=embed').settings.showFilenames, false);
    assert.equal(api.resolveSettings(config, '?profile=embed&showFilenames=1').settings.showFilenames, true);
    assert.throws(() => normalize({ defaults: { showFilenames: 'no' } }), /showFilenames/);
    const app = await boot({ search: '?showFilenames=0&autoplay=1' });
    assert.equal(app.get('gallery-image').alt, 'photo.jpg');
});

test('download and copy buttons are independently configurable by profile and URL', async () => {
    const config = normalize({ embed: { showDownloadButton: false, showCopyButton: false, showButtonLabels: true } });
    assert.equal(api.resolveSettings(config, '').settings.showDownloadButton, true);
    assert.equal(api.resolveSettings(config, '?profile=embed').settings.showCopyButton, false);
    const enabled = api.resolveSettings(config, '?profile=embed&download=1&copy=1').settings;
    assert.equal(enabled.showDownloadButton, true);
    assert.equal(enabled.showCopyButton, true);
    assert.equal(api.resolveSettings(config, '?profile=embed').settings.showButtonLabels, true);
    assert.equal(api.resolveSettings(config, '?profile=embed&buttonLabels=0').settings.showButtonLabels, false);
    assert.throws(() => normalize({ defaults: { showDownloadButton: 'yes' } }), /showDownloadButton/);
    assert.throws(() => normalize({ defaults: { showButtonLabels: 'yes' } }), /showButtonLabels/);
    assert.ok(api.resolveSettings(config, '?download=yes').warnings.length);
});

test('viewer actions download the original, copy the displayed image, and show the current shuffle icon', async () => {
    const app = await boot({ search: '?autoplay=1' });
    const file = app.state().mediaFiles[0];
    assert.equal(app.get('btn-download').href, file);
    assert.equal(app.get('btn-download').download, 'photo.jpg');
    app.get('gallery-image').naturalWidth = 100;
    app.get('gallery-image').naturalHeight = 80;
    app.get('gallery-image').onload();
    const blob = { type: 'image/png' };
    app.context.imageClipboardBlob = async () => blob;
    let copied;
    app.context.navigator.clipboard.write = async value => { copied = value; };
    await app.get('btn-copy-link').listeners.click();
    assert.equal(await copied[0].items['image/png'], blob);

    const icons = { '.shuffle-on-icon': { hidden: true }, '.shuffle-off-icon': { hidden: false }, '.button-label': { textContent: '' } };
    app.get('btn-shuffle').querySelector = selector => icons[selector];
    vm.runInContext('shuffleEnabled = false; updateControlStates()', app.context);
    assert.equal(icons['.shuffle-on-icon'].hidden, true);
    assert.equal(icons['.shuffle-off-icon'].hidden, false);
    vm.runInContext('shuffleEnabled = true; updateControlStates()', app.context);
    assert.equal(icons['.shuffle-on-icon'].hidden, false);
    assert.equal(icons['.shuffle-off-icon'].hidden, true);

    app.context.window.isSecureContext = false;
    vm.runInContext('showMedia(0)', app.context);
    assert.equal(app.get('btn-copy-link').disabled, true);
    assert.equal(app.get('btn-copy-link').hidden, true);
    assert.equal(app.get('btn-copy-filename').hidden, true);
    assert.match(app.get('btn-copy-link').title, /requires HTTPS/);

    const hidden = await boot({ config: { defaults: { showDownloadButton: false, showCopyButton: false } } });
    assert.equal(hidden.get('btn-download').hidden, true);
    assert.equal(hidden.get('btn-copy-link').hidden, true);
    assert.equal(hidden.get('btn-copy-filename').hidden, true);
});

test('returning to the grid restores the original tile and scroll position after browsing', async () => {
    const app = await boot();
    app.get('grid-view-container').scrollTop = 640;
    vm.runInContext("mediaFiles.push('https://example.test/second.jpg'); enterFullScreenViewer(0); nextMedia()", app.context);
    app.get('grid-view-container').scrollTop = 0;
    const create = app.context.document.createElement;
    const marked = [];
    app.context.document.createElement = () => {
        const el = create();
        el.classList.add = name => { if (name === 'returned-tile') marked.push(el); };
        return el;
    };
    vm.runInContext('renderGridView()', app.context);
    assert.equal(app.get('grid-view-container').scrollTop, 640);
    assert.equal(marked.length, 1);
    assert.equal(marked[0].children[0].src, 'https://example.test/frame/photos/photo.jpg');
    assert.equal(vm.runInContext('gridReturn', app.context), null);
});

test('gallery controls refit after rotating while the photo viewer is open', async () => {
    const app = await boot();
    vm.runInContext("subfolders = ['Album']; renderGridView()", app.context);
    const controls = ['btn-view-mode', 'btn-folder-sort', 'btn-sort', 'btn-grid-density'];
    const slots = ['grid-view-mode', 'grid-folder-sort', 'grid-sort', 'grid-density'];
    let width = 740;
    const grid = app.get('grid-view-container');
    Object.defineProperty(app.get('grid-header'), 'clientWidth', {
        get: () => grid.style.display === 'none' ? 0 : width
    });
    vm.runInContext(`
        gridHeaderMain.scrollWidth = 215;
        Object.defineProperty(gridActions, 'scrollWidth', {
            get: () => 56 + 90 * [gridViewModeSlot, gridFolderSortSlot, gridSortSlot, gridDensitySlot]
                .filter(slot => slot.children.length > 0).length
        });
        updateGalleryHeaderLayout();
    `, app.context);
    const currentSlots = () => controls.map(id => app.get(id).parentElement);
    const inline = slots.map(slot => app.get(slot + '-slot'));
    const menu = slots.map(slot => app.get(slot + '-menu-slot'));
    assert.deepEqual(currentSlots(), inline);

    vm.runInContext('enterFullScreenViewer(0)', app.context);
    width = 360;
    vm.runInContext('updateGalleryHeaderLayout()', app.context);
    assert.deepEqual(currentSlots(), inline);
    app.get('btn-show-grid').listeners.click();
    assert.deepEqual(currentSlots(), menu);

    vm.runInContext('enterFullScreenViewer(0)', app.context);
    width = 740;
    vm.runInContext('updateGalleryHeaderLayout()', app.context);
    assert.deepEqual(currentSlots(), menu);
    app.get('btn-show-grid').listeners.click();
    assert.deepEqual(currentSlots(), inline);
});

test('TV mode is not restored from saved preferences but explicit defaults still apply', () => {
    const saved = () => JSON.stringify({ tvMode: true, interval: 10 });
    const resolved = api.resolveSettings(normalize({}), '', saved);
    assert.equal(resolved.settings.tvMode, false);
    assert.equal(resolved.settings.autoplay, false);
    assert.equal(resolved.settings.interval, 10);
    assert.equal(api.resolveSettings(normalize({}), '?tv=1', saved).settings.tvMode, true);
    assert.equal(api.resolveSettings(normalize({ index: { tvMode: true } }), '', saved).settings.tvMode, true);
});

test('exiting fullscreen clears TV mode, pauses, and resumes worker-status polling', async () => {
    const config = normalizeConfigCopy({ workerStatusPath: 'folderframe-data/worker-status.json' });
    const running = { version: 1, outcome: 'running', startedAt: new Date().toISOString() };
    const app = await boot({ search: '?tv=1', config, fetchHandler: async url => {
        if (url.includes('worker-status.json')) return { ok: true, json: async () => running };
        return { ok: true, url, text: async () => '' };
    } });
    assert.equal(app.requests.some(url => String(url).includes('worker-status.json')), false,
        'TV mode suppresses polling');
    app.context.document.fullscreenElement = {};
    vm.runInContext('handleFullscreenChange()', app.context);
    assert.equal(vm.runInContext('tvModeEnabled', app.context), true);
    app.context.document.fullscreenElement = null;
    vm.runInContext('handleFullscreenChange()', app.context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(vm.runInContext('tvModeEnabled', app.context), false);
    assert.equal(app.state().slideshowPlaying, false);
    assert.equal(app.get('gallery-video').controls, true);
    assert.equal(app.get('worker-status-button').hidden, false);
    assert.equal(app.requests.filter(url => String(url).includes('worker-status.json')).length, 1,
        'native fullscreen exit restarts polling once');
    for (const value of app.saved.values()) assert.equal('tvMode' in JSON.parse(value), false);
    vm.runInContext('setSlideshowPlaying(true); handleFullscreenChange()', app.context);
    assert.equal(app.state().slideshowPlaying, true);
});

test('automatic slideshow transitions preserve hidden controls until interaction', async () => {
    for (const search of ['?autoplay=1', '?tv=1']) {
        const app = await boot({ search });
        app.context.document.activeElement = { closest: () => ({}), matches: () => false };
        vm.runInContext('hideUI()', app.context);
        assert.equal(vm.runInContext('uiVisible', app.context), false);
        const idle = vm.runInContext('idleTimer', app.context);
        vm.runInContext('nextSlideshowMedia()', app.context);
        assert.equal(vm.runInContext('uiVisible', app.context), false);
        assert.equal(vm.runInContext('idleTimer', app.context), idle);
        vm.runInContext('enterFullScreenViewer(0)', app.context);
        assert.equal(vm.runInContext('uiVisible', app.context), false);
        app.get('gallery-image').onerror();
        assert.equal(vm.runInContext('uiVisible', app.context), false);
        vm.runInContext('resetIdleTimer()', app.context);
        assert.equal(vm.runInContext('uiVisible', app.context), true);
    }
});

test('photo information and GPS display support defaults, profiles, URL overrides, and validation', () => {
    const config = normalize({ defaults: { showExifPanel: false }, embed: { showExifPanel: true, showGps: false } });
    const index = api.resolveSettings(config, '').settings;
    assert.equal(index.showExifPanel, false);
    assert.equal(index.showGps, true);
    const embed = api.resolveSettings(config, '?profile=embed').settings;
    assert.equal(embed.showExifPanel, true);
    assert.equal(embed.showGps, false);
    const overridden = api.resolveSettings(config, '?profile=embed&exif=0&gps=1').settings;
    assert.equal(overridden.showExifPanel, false);
    assert.equal(overridden.showGps, true);
    assert.ok(api.resolveSettings(config, '?exif=yes&gps=maybe').warnings.length >= 2);
    assert.throws(() => normalize({ defaults: { showExifPanel: 'yes' } }), /showExifPanel/);
    assert.throws(() => normalize({ defaults: { showGps: 1 } }), /showGps/);
});

test('shuffle navigation replays browser-style history before choosing another random item', async () => {
    const app = await boot();
    vm.runInContext(`
        mediaFiles = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'];
        shuffleEnabled = true;
        Math.random = () => 0;
        enterFullScreenViewer(0);
        nextMedia();
        nextMedia();
    `, app.context);
    const before = JSON.parse(vm.runInContext('JSON.stringify(shuffleHistory)', app.context));
    assert.equal(new Set(before).size, 3);
    vm.runInContext('prevMedia()', app.context);
    assert.equal(vm.runInContext('mediaFiles[currentIndex]', app.context), before[1]);
    vm.runInContext('nextMedia()', app.context);
    assert.equal(vm.runInContext('mediaFiles[currentIndex]', app.context), before[2]);
    assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(shuffleHistory)', app.context)), before);
    vm.runInContext('nextMedia()', app.context);
    assert.ok(!before.includes(vm.runInContext('mediaFiles[currentIndex]', app.context)));
});

test('shuffle visits two full rounds of more than 100 URLs while history stays capped', async () => {
    const app = await boot({ search: '?autoplay=1', mediaEntries: Array.from({ length: 137 }, (_, index) => `${index}.jpg`) });
    vm.runInContext('Math.random = () => 0', app.context);
    app.get('btn-shuffle').listeners.click();
    const files = app.state().mediaFiles;
    const current = () => vm.runInContext('mediaFiles[currentIndex]', app.context);
    const shown = [current()];
    for (let i = 1; i < files.length * 2; i++) {
        if (i % 2) app.get('nav-right').listeners.click();
        else vm.runInContext('nextSlideshowMedia()', app.context);
        shown.push(current());
        assert.equal(vm.runInContext('shuffleHistory.length', app.context), Math.min(i + 1, 100));
    }
    assert.deepEqual(new Set(shown.slice(0, files.length)), new Set(files));
    assert.deepEqual(new Set(shown.slice(files.length)), new Set(files));
    assert.notEqual(shown[files.length - 1], shown[files.length]);
});

test('shuffle handles empty, one-item, and two-item galleries', async () => {
    for (const count of [0, 1, 2]) {
        const app = await boot({ mediaEntries: ['a.jpg', 'b.jpg'].slice(0, count) });
        vm.runInContext('Math.random = () => 0; enterFullScreenViewer(0)', app.context);
        app.get('btn-shuffle').listeners.click();
        const shown = [];
        for (let step = 0; step < 4; step++) {
            app.get('nav-right').listeners.click();
            shown.push(vm.runInContext('mediaFiles[currentIndex]?.split("/").pop()', app.context));
        }
        if (count === 2) assert.deepEqual(shown, ['b.jpg', 'a.jpg', 'b.jpg', 'a.jpg']);
        else assert.deepEqual(shown, Array(4).fill(count === 1 ? 'a.jpg' : undefined));
    }
});

test('replaying history across a shuffle round boundary does not consume a pick', async () => {
    const app = await boot({ mediaEntries: ['a.jpg', 'b.jpg', 'c.jpg'] });
    vm.runInContext('Math.random = () => 0; enterFullScreenViewer(0)', app.context);
    app.get('btn-shuffle').listeners.click();
    const current = () => vm.runInContext('mediaFiles[currentIndex]', app.context);
    const next = () => app.get('nav-right').listeners.click();
    const previous = () => app.get('nav-left').listeners.click();
    next();
    next();
    const lastOfFirstRound = current();
    next();
    const firstOfSecondRound = current();
    previous();
    assert.equal(current(), lastOfFirstRound);
    next();
    assert.equal(current(), firstOfSecondRound);
    const secondRound = [current()];
    next(); secondRound.push(current());
    next(); secondRound.push(current());
    assert.deepEqual(new Set(secondRound), new Set(app.state().mediaFiles));
});

test('changing album or view or toggling Shuffle starts a new round', async () => {
    const app = await boot();
    const base = 'https://example.test/frame/photos/';
    app.context.scanDirectory = async folder => folder === 'Child'
        ? { filePaths: [`${base}Child/a.jpg`, `${base}Child/b.jpg`, `${base}Child/c.jpg`], folderNames: [] }
        : { filePaths: [`${base}a.jpg`, `${base}b.jpg`, `${base}c.jpg`], folderNames: ['Child'] };
    await vm.runInContext('Math.random = () => 0; loadGallery()', app.context);
    const enter = () => vm.runInContext('enterFullScreenViewer(0)', app.context);
    const seen = () => Array.from(vm.runInContext('shuffleRound.seen', app.context));
    const shuffle = () => app.get('btn-shuffle').listeners.click();
    const next = () => app.get('nav-right').listeners.click();
    enter(); shuffle(); next();
    assert.equal(seen().length, 2);
    shuffle(); shuffle();
    assert.deepEqual(seen(), [vm.runInContext('mediaFiles[currentIndex]', app.context)]);
    next();
    vm.runInContext('renderGridView()', app.context);
    await app.get('btn-view-mode').listeners.click();
    enter();
    assert.equal(app.state().mediaFiles.length, 6);
    assert.deepEqual(seen(), [app.state().mediaFiles[0]]);
    next();
    await vm.runInContext("navigateToFolder('Child')", app.context);
    enter();
    assert.equal(app.state().mediaFiles.length, 3);
    assert.deepEqual(seen(), [`${base}Child/a.jpg`]);
});

test('shuffle refresh keeps seen URLs, forgets deleted history, and adds new files to the current round', async () => {
    const entries = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'];
    const app = await boot({ mediaEntries: entries });
    vm.runInContext('Math.random = () => 0; enterFullScreenViewer(0)', app.context);
    app.get('btn-shuffle').listeners.click();
    const current = () => vm.runInContext('mediaFiles[currentIndex]?.split("/").pop()', app.context);
    const seen = [current()];
    for (let i = 0; i < 2; i++) {
        app.get('nav-right').listeners.click();
        seen.push(current());
    }
    const unplayed = entries.find(name => !seen.includes(name));
    entries.splice(entries.indexOf(seen[1]), 1, 'e.jpg');
    await app.get('btn-refresh-grid').listeners.click();
    assert.equal(current(), seen[2]);
    assert.deepEqual(Array.from(vm.runInContext('shuffleHistory', app.context), url => url.split('/').pop()), [seen[0], seen[2]]);
    assert.ok(!Array.from(vm.runInContext('shuffleRound.seen', app.context)).some(url => url.endsWith(`/${seen[1]}`)));

    await app.get('btn-sort').listeners.click();
    app.get('nav-left').listeners.click();
    assert.equal(current(), seen[0]);
    app.get('nav-right').listeners.click();
    assert.equal(current(), seen[2]);
    const nextTwo = [];
    for (let i = 0; i < 2; i++) {
        app.get('nav-right').listeners.click();
        nextTwo.push(current());
    }
    assert.deepEqual(new Set(nextTwo), new Set([unplayed, 'e.jpg']));
});

test('Auto Refresh replaces a removed shuffle item with an unseen photo and keeps earlier history', async () => {
    const entries = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'];
    const app = await boot({ search: '?autoplay=1', mediaEntries: entries, trackIntervals: true });
    vm.runInContext('Math.random = () => 0', app.context);
    app.get('btn-shuffle').listeners.click();
    const current = () => vm.runInContext('mediaFiles[currentIndex].split("/").pop()', app.context);
    const history = () => Array.from(vm.runInContext('shuffleHistory', app.context), url => url.split('/').pop());
    vm.runInContext('nextSlideshowMedia(); nextSlideshowMedia()', app.context);
    assert.deepEqual(history(), ['a.jpg', 'd.jpg', 'c.jpg']);

    entries.splice(entries.indexOf('c.jpg'), 1);
    app.intervals.get(vm.runInContext('autoRefreshTimer', app.context)).fn();
    await new Promise(setImmediate);

    assert.equal(current(), 'b.jpg');
    assert.deepEqual(history(), ['a.jpg', 'd.jpg', 'b.jpg']);
    assert.equal(app.state().slideshowPlaying, true);
    app.get('nav-left').listeners.click();
    assert.equal(current(), 'd.jpg');
    app.get('nav-right').listeners.click();
    assert.equal(current(), 'b.jpg');
});

test('Auto Refresh keeps forward shuffle history when the replayed photo disappears', async () => {
    const entries = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'];
    const app = await boot({ mediaEntries: entries, trackIntervals: true });
    vm.runInContext('Math.random = () => 0; enterFullScreenViewer(0)', app.context);
    app.get('btn-shuffle').listeners.click();
    const current = () => vm.runInContext('mediaFiles[currentIndex].split("/").pop()', app.context);
    const next = () => app.get('nav-right').listeners.click();
    const previous = () => app.get('nav-left').listeners.click();
    // The next round begins at A. Rewind past its boundary to C in the prior round.
    for (let step = 0; step < 4; step++) next();
    previous(); previous();
    assert.equal(current(), 'c.jpg');

    entries.splice(entries.indexOf('c.jpg'), 1, 'e.jpg');
    app.intervals.get(vm.runInContext('autoRefreshTimer', app.context)).fn();
    await new Promise(setImmediate);

    assert.equal(current(), 'b.jpg', 'replay resumes at the next surviving history entry');
    assert.deepEqual(Array.from(vm.runInContext('shuffleRound.seen', app.context), url => url.split('/').pop()), ['a.jpg']);
    previous();
    assert.equal(current(), 'd.jpg');
    next();
    assert.equal(current(), 'b.jpg');
    next();
    assert.equal(current(), 'a.jpg');
    const fresh = new Set();
    for (let step = 0; step < 3; step++) { next(); fresh.add(current()); }
    assert.deepEqual(fresh, new Set(['b.jpg', 'd.jpg', 'e.jpg']));
});

test('shuffle history caps at 100, tolerates small libraries, and removes stale paths', async () => {
    const app = await boot();
    vm.runInContext(`
        mediaFiles = Array.from({ length: 102 }, (_, index) => index + '.jpg');
        shuffleEnabled = true;
        Math.random = () => 0;
        enterFullScreenViewer(0);
        for (let index = 0; index < 101; index++) nextMedia();
    `, app.context);
    assert.equal(vm.runInContext('shuffleHistory.length', app.context), 100);
    assert.equal(vm.runInContext('shuffleHistoryIndex', app.context), 99);

    vm.runInContext(`
        mediaFiles = ['a.jpg', 'b.jpg'];
        currentIndex = 0;
        setShuffleEnabled(false);
        setShuffleEnabled(true);
        nextMedia();
        nextMedia();
    `, app.context);
    assert.equal(vm.runInContext('mediaFiles[currentIndex]', app.context), 'a.jpg');
    vm.runInContext('prevMedia()', app.context);
    assert.equal(vm.runInContext('mediaFiles[currentIndex]', app.context), 'b.jpg');

    vm.runInContext(`
        mediaFiles = ['a.jpg', 'b.jpg', 'c.jpg'];
        currentIndex = 2;
        shuffleHistory = ['a.jpg', 'b.jpg', 'c.jpg'];
        shuffleHistoryIndex = 2;
        mediaFiles = ['a.jpg', 'c.jpg'];
        currentIndex = 1;
        reconcileShuffleHistory();
    `, app.context);
    assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(shuffleHistory)', app.context)), ['a.jpg', 'c.jpg']);
    assert.equal(vm.runInContext('shuffleHistoryIndex', app.context), 1);
});

test('directory listings honor folderframe.ignore and filter conservative system junk', async () => {
    const app = await boot();
    app.context.DOMParser = class { parseFromString() {
        return { querySelectorAll: () => [
            'folderframe.ignore', 'visible.jpg', 'Nested/', '@eaDir/', '.Trash-1000/',
            '.hidden.jpg', 'partial.jpg.part', 'normal.tmp.jpg'
        ].map(href => ({ getAttribute: () => href })) };
    } };
    const ignored = await vm.runInContext("scanDirectory('Secret', { bypassCache: true })", app.context);
    assert.equal(ignored.ignored, true);
    assert.deepEqual(Array.from(ignored.filePaths), []);
    assert.deepEqual(Array.from(ignored.folderNames), []);

    app.context.DOMParser = class { parseFromString() {
        return { querySelectorAll: () => [
            'visible.jpg', 'Nested/', '@eaDir/', '.Trash-1000/', '.hidden.jpg',
            'copy.jpg.partial', '~$draft.jpg', 'normal.tmp.jpg'
        ].map(href => ({ getAttribute: () => href })) };
    } };
    const listing = await vm.runInContext("scanDirectory('Visible', { bypassCache: true })", app.context);
    assert.deepEqual(Array.from(listing.folderNames), ['Nested']);
    assert.equal(listing.filePaths.some(file => file.endsWith('/visible.jpg')), true);
    assert.equal(listing.filePaths.some(file => file.endsWith('/normal.tmp.jpg')), true);
    assert.equal(listing.filePaths.length, 2);
});

test('ignored albums disappear when their normal cover lookup sees the sentinel', async () => {
    const app = await boot();
    app.context.DOMParser = class { parseFromString() {
        return { querySelectorAll: () => ['folderframe.ignore', 'cover.jpg', 'Nested/']
            .map(href => ({ getAttribute: () => href })) };
    } };
    const item = app.get('ignored-album');
    app.context.ignoredAlbum = item;
    await vm.runInContext("loadAlbumPreview(ignoredAlbum, 'Private', new AbortController().signal)", app.context);
    assert.equal(item.hidden, true);
    assert.equal(item.dataset.ignoredAlbum, 'true');
    assert.equal(item.children.length, 0);
});

test('ignored album-cover descendants do not hide their visible parent or siblings', async () => {
    const app = await boot();
    const calls = [];
    app.context.scanDirectory = async folder => {
        calls.push(folder);
        if (folder === 'demo-photos') return { filePaths: [], folderNames: ['Architecture', 'Landscapes', 'Space'] };
        if (folder === 'demo-photos/Architecture') return { filePaths: [], folderNames: [], ignored: true };
        if (folder === 'demo-photos/Landscapes') return {
            filePaths: ['https://example.test/frame/photos/demo-photos/Landscapes/cover.jpg'], folderNames: []
        };
        return { filePaths: [], folderNames: [] };
    };
    const item = app.get('demo-album');
    app.context.demoAlbum = item;
    await vm.runInContext("loadAlbumPreview(demoAlbum, 'demo-photos', new AbortController().signal)", app.context);
    assert.equal(item.hidden, false);
    assert.equal(item.dataset.ignoredAlbum, undefined);
    assert.equal(item.children[0].src, 'https://example.test/frame/photos/demo-photos/Landscapes/cover.jpg');
    assert.deepEqual(calls, ['demo-photos', 'demo-photos/Architecture', 'demo-photos/Landscapes']);
});

test('thumbnail manifest generator prunes ignored subtrees and junk files', { timeout: 10000 }, () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'folderframe-ignore-'));
    try {
        const media = path.join(temporary, 'photos');
        const manifest = path.join(temporary, 'data', 'library.json');
        fs.mkdirSync(path.join(media, 'Keep'), { recursive: true });
        fs.mkdirSync(path.join(media, 'Private', 'Nested'), { recursive: true });
        fs.mkdirSync(path.join(media, '@eaDir'), { recursive: true });
        fs.writeFileSync(path.join(media, 'Keep', 'photo.jpg'), 'x');
        fs.writeFileSync(path.join(media, 'Keep', 'image.avif'), 'x');
        fs.writeFileSync(path.join(media, 'Keep', 'image.bmp'), 'x');
        fs.writeFileSync(path.join(media, 'Keep', 'clip.webm'), 'x');
        fs.writeFileSync(path.join(media, 'Keep', 'clip.m4v'), 'x');
        fs.writeFileSync(path.join(media, 'Keep', '.hidden.jpg'), 'x');
        fs.writeFileSync(path.join(media, 'Keep', 'unfinished.jpg.part'), 'x');
        fs.writeFileSync(path.join(media, 'Private', 'Nested', 'secret.jpg'), 'x');
        fs.writeFileSync(path.join(media, '@eaDir', 'system.jpg'), 'x');
        const python = process.platform === 'win32' ? 'python' : 'python3';
        let result = spawnSync(python, [path.join(__dirname, '..', 'generate_thumbnails.py'), media,
            '--manifest', manifest, '--manifest-only'], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr || result.stdout);
        assert.equal(JSON.parse(fs.readFileSync(manifest, 'utf8')).root.folders.includes('Private'), true);
        fs.writeFileSync(path.join(media, 'Private', 'folderframe.ignore'), '');
        result = spawnSync(python, [path.join(__dirname, '..', 'generate_thumbnails.py'), media,
            '--manifest', manifest, '--manifest-only'], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr || result.stdout);
        const index = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        assert.deepEqual(index.root.folders, ['Keep']);
        const descriptor = index.chunks.Keep;
        const chunk = JSON.parse(fs.readFileSync(path.join(path.dirname(manifest), descriptor.file), 'utf8'));
        assert.deepEqual(chunk.directories.Keep.files.map(file => file.path),
            ['Keep/clip.m4v', 'Keep/clip.webm', 'Keep/image.avif', 'Keep/image.bmp', 'Keep/photo.jpg']);
        assert.equal(Object.keys(index.chunks).includes('Private'), false);
        assert.equal(Object.keys(index.chunks).includes('@eaDir'), false);
    } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
    }
});

test('deep breadcrumbs preserve clickable first and last ancestors with collapsible middle segments', async () => {
    const app = await boot({ search: '?album=Family/2024/Summer/Beach' });
    const children = app.get('breadcrumb').children;
    const crumbs = children.filter(child => String(child.className || '').includes('breadcrumb-segment'));
    assert.deepEqual(crumbs.map(child => child.textContent), ['Family', '2024', 'Summer']);
    assert.match(crumbs[0].className, /crumb-first/);
    assert.doesNotMatch(crumbs[0].className, /crumb-middle/);
    assert.match(crumbs[1].className, /crumb-middle/);
    assert.match(crumbs[2].className, /crumb-tail/);
    assert.equal(typeof crumbs[0].listeners.click, 'function');
    assert.equal(typeof crumbs[2].listeners.click, 'function');
    const ellipsis = children.find(child => child.className === 'crumb-ellipsis');
    assert.equal(ellipsis.textContent, '› …');
    const css = fs.readFileSync(path.join(__dirname, '../styles.css'), 'utf8');
    assert.match(css, /container-name:\s*headernav/);
    assert.match(css, /@container headernav \(max-width:520px\)/);
});

test('manifest-backed sources default Auto Refresh off but preserve explicit choices', () => {
    const raw = { sources: [{ id: 'photos', label: 'Photos', path: 'photos/',
        manifestPath: 'data/library.json', discoveryMode: 'manifest' }] };
    const config = normalize(raw);
    assert.equal(api.resolveSettings(config, '').settings.autoRefresh, false);
    assert.equal(api.resolveSettings(config, '?autorefresh=1').settings.autoRefresh, true);
    assert.equal(api.resolveSettings(normalize({ ...raw, defaults: { autoRefresh: true } }), '').settings.autoRefresh, true);
    const automatic = normalize({ sources: [{ id: 'photos', label: 'Photos', path: 'photos/',
        manifestPath: 'data/library.json', discoveryMode: 'auto' }] });
    assert.equal(api.resolveSettings(automatic, '').settings.autoRefresh, false);
    assert.equal(api.resolveSettings(normalize({ sources: [{ id: 'photos', label: 'Photos', path: 'photos/' }] }), '')
        .settings.autoRefresh, true);
});

test('viewer arrow browsing does not reveal hidden controls or extend their idle timer', async () => {
    const app = await boot();
    vm.runInContext('enterFullScreenViewer(0)', app.context);
    app.context.document.activeElement = { closest: () => null, matches: () => false };
    vm.runInContext('hideUI()', app.context);
    const idle = vm.runInContext('idleTimer', app.context);
    let prevented = false;
    app.windowListeners.keydown({ key: 'ArrowRight', target: app.get('media-viewport'),
        preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(vm.runInContext('uiVisible', app.context), false);
    assert.equal(vm.runInContext('idleTimer', app.context), idle);
});

test('viewer loading clears on image success, failure, and grid navigation', async () => {
    const app = await boot({ search: '?autoplay=1' });
    assert.equal(app.get('media-loading').hidden, false);
    assert.equal(app.get('media-loading-text').textContent, 'Loading image…');
    app.get('gallery-image').onload();
    assert.equal(app.get('media-loading').hidden, true);
    vm.runInContext('showMedia(0)', app.context);
    await app.get('gallery-image').onerror();
    assert.equal(app.get('media-loading').hidden, true);
    vm.runInContext('showMedia(0); renderGridView()', app.context);
    assert.equal(app.get('media-loading').hidden, true);
});

test('video buffering is reported and controls-free loading stays invisible', async () => {
    const app = await boot({ search: '?autoplay=1' });
    vm.runInContext("mediaFiles = ['https://example.test/clip.mp4']; showMedia(0)", app.context);
    app.get('gallery-video').onwaiting();
    assert.equal(app.get('media-loading-text').textContent, 'Buffering video…');
    app.get('gallery-video').oncanplay();
    assert.equal(app.get('media-loading').hidden, true);
    const embed = await boot({ search: '?controls=0&autoplay=1' });
    assert.equal(embed.get('media-loading').hidden, true);
});

test('refresh preserves existing thumbnails while scanning and reports failure separately', async () => {
    const app = await boot();
    const fetchOriginal = app.context.fetch;
    let finish;
    app.context.fetch = () => new Promise(resolve => { finish = resolve; });
    const existing = app.get('thumbnail-grid').children[0];
    const refresh = vm.runInContext('loadGallery()', app.context);
    assert.equal(app.get('scan-loading').hidden, false);
    assert.equal(app.get('btn-refresh-grid').disabled, true);
    assert.equal(app.get('thumbnail-grid').children[0], existing);
    finish({ ok: true, text: async () => '' });
    await refresh;
    assert.equal(app.get('scan-loading').hidden, true);
    assert.equal(app.get('btn-refresh-grid').disabled, false);
    assert.equal(app.get('thumbnail-grid').children[0], existing);
    app.context.fetch = async () => { throw new Error('offline'); };
    await vm.runInContext('loadGallery()', app.context);
    assert.match(app.get('scan-status').textContent, /Scan failed/);
    assert.equal(app.get('scan-loading').hidden, true);
    assert.equal(app.get('thumbnail-grid').children[0], existing);
    app.context.fetch = fetchOriginal;
});

test('thumbnail success and failure settle the placeholder without disabling the tile', async () => {
    const app = await boot();
    const classes = new Set();
    const item = { classList: { add: name => classes.add(name), remove: name => classes.delete(name) }, appendChild(child) { this.fallback = child; } };
    const element = { classList: { add() {} } };
    app.context.testTile = item; app.context.testThumb = element;
    vm.runInContext('watchThumbnail(testThumb, testTile)', app.context);
    assert.ok(classes.has('thumb-loading'));
    element.onload();
    assert.equal(classes.has('thumb-loading'), false);
    vm.runInContext('watchThumbnail(testThumb, testTile)', app.context);
    element.onerror();
    assert.equal(classes.has('thumb-loading'), false);
    assert.equal(item.fallback.textContent, 'Preview unavailable');
});

test('generated grid thumbnails fall back to originals without failing the tile', async () => {
    const config = { sources: [{ id: 'photos', label: 'Photos', path: 'photos/', thumbnailPath: 'thumbs/' }] };
    const app = await boot({ config });
    let tile = app.get('thumbnail-grid').querySelectorAll('.media-tile')[0];
    let image = tile.children[0];
    assert.equal(image.src, 'https://example.test/frame/thumbs/photo.jpg.webp');
    image.onerror();
    assert.equal(image.src, 'https://example.test/frame/photos/photo.jpg');
    image.onload();
    assert.equal(tile.failedPreview, undefined);

});

test('confirmed missing originals remove stale generated-thumbnail tiles on activation', async () => {
    const config = { sources: [{ id: 'photos', label: 'Photos', path: 'photos/', thumbnailPath: 'thumbs/' }] };
    const app = await boot({ config, fetchHandler: async (url, options) => {
        if (options.method === 'HEAD' && url.endsWith('/photo.jpg')) return { ok: false, status: 404 };
        return { ok: true, url, text: async () => '' };
    } });
    const tile = app.get('thumbnail-grid').querySelectorAll('.media-tile')[0];
    assert.ok(tile);
    await tile.listeners.click();
    assert.equal(vm.runInContext('mediaFiles.length', app.context), 0);
    assert.equal(app.state().isGridViewActive, true);
});

test('a viewer failure confirms 404 or 410 once and advances from A through missing B to C', async () => {
    for (const status of [404, 410]) {
        const app = await boot({ search: '?autoplay=1', mediaEntries: ['a.jpg', 'b.mp4', 'c.jpg'] });
        const requests = [], timers = [];
        app.context.fetch = async (url, { method }) => { requests.push([url, method]); return { ok: false, status }; };
        app.context.setTimeout = (fn, delay) => timers.push({ fn, delay });
        app.get('nav-right').listeners.click();
        const video = app.get('gallery-video');
        video.error = { code: 2 };
        const failed = video.onerror;
        const loadId = vm.runInContext('mediaLoadId', app.context);
        await Promise.all([failed(), failed()]);
        assert.deepEqual(requests, [['https://example.test/frame/photos/b.mp4', 'HEAD']]);
        assert.equal(vm.runInContext('mediaLoadId', app.context), loadId + 1);
        assert.match(app.get('gallery-image').src, /c\.jpg$/);
        assert.equal(app.get('media-index').textContent, '2 / 2');
        assert.equal(app.state().slideshowPlaying, true);
        assert.ok(!timers.some(timer => timer.delay === 3000));
        app.get('nav-left').listeners.click();
        assert.match(app.get('gallery-image').src, /a\.jpg$/);
    }
});

test('a 410 from the original image request skips deletion verification HEAD', async () => {
    const app = await boot({ search: '?autoplay=1', mediaEntries: ['a.jpg', 'b.jpg', 'c.jpg'] });
    const requests = [];
    app.context.fetch = async (url, { method, headers }) => {
        requests.push([url, method, headers?.Range]);
        return { ok: false, status: 410 };
    };
    app.get('nav-right').listeners.click();
    await app.get('gallery-image').onerror();
    assert.deepEqual(requests, [['https://example.test/frame/photos/b.jpg', undefined, 'bytes=0-63']]);
    assert.match(app.get('gallery-image').src, /c\.jpg$/);
    assert.equal(app.state().mediaFiles.length, 2);
});

test('an inconclusive original HEAD keeps the failed video and uses the normal error path', async () => {
    for (const status of [403, 405, 503]) {
        const app = await boot({ search: '?autoplay=1', mediaEntries: ['a.mp4', 'b.jpg'] });
        app.context.fetch = async () => ({ ok: false, status });
        const video = app.get('gallery-video');
        video.error = { code: 2 };
        await video.onerror();
        assert.equal(app.state().mediaFiles.length, 2);
        assert.equal(app.get('video-error-overlay').style.display, 'flex');
        assert.match(app.get('media-error-status').textContent, /skipping this file in 3 seconds/);
    }
});

test('a stalled original HEAD times out without removing the video', async () => {
    const app = await boot({ search: '?autoplay=1', mediaEntries: ['a.mp4', 'b.jpg'] });
    const timers = new Map(); let id = 100, signal;
    app.context.setTimeout = (fn, delay) => { timers.set(++id, { fn, delay }); return id; };
    app.context.clearTimeout = timer => timers.delete(timer);
    app.context.fetch = (_url, options) => { signal = options.signal; return new Promise(() => {}); };
    const video = app.get('gallery-video');
    video.error = { code: 2 };
    const pending = video.onerror();
    assert.ok(![...timers.values()].some(timer => timer.delay === 3000));
    [...timers.values()].find(timer => timer.delay === 8000).fn();
    await pending;
    assert.equal(signal.aborted, true);
    assert.equal(app.state().mediaFiles.length, 2);
    assert.equal(app.get('video-error-overlay').style.display, 'flex');
    assert.ok([...timers.values()].some(timer => timer.delay === 3000));
});

test('navigation cancels deletion checks and pausing prevents automatic advancement', async () => {
    for (const action of ['navigate', 'pause']) {
        const app = await boot({ search: '?autoplay=1', mediaEntries: ['a.jpg', 'b.mp4', 'c.jpg'] });
        let respond, signal;
        app.context.fetch = (_url, options) => new Promise(resolve => { respond = resolve; signal = options.signal; });
        app.get('nav-right').listeners.click();
        const video = app.get('gallery-video');
        video.error = { code: 2 };
        const pending = video.onerror();
        app.get(action === 'navigate' ? 'nav-right' : 'btn-play-pause').listeners.click();
        assert.equal(signal.aborted, action === 'navigate');
        respond({ ok: false, status: 404 });
        await pending;
        if (action === 'navigate') {
            assert.match(app.get('gallery-image').src, /c\.jpg$/);
            assert.equal(app.state().mediaFiles.length, 3);
        } else {
            assert.equal(app.state().slideshowPlaying, false);
            assert.equal(app.state().isGridViewActive, true);
            assert.equal(app.state().mediaFiles.length, 2);
            assert.equal(app.get('gallery-image').src, '');
        }
    }
});

test('deleting the only viewer item stops playback and shows the empty gallery', async () => {
    for (const controls of [true, false]) {
        const app = await boot({ search: `?autoplay=1&controls=${Number(controls)}`, mediaEntries: ['only.mp4'] });
        app.context.fetch = async () => ({ ok: false, status: 410 });
        const video = app.get('gallery-video');
        video.error = { code: 2 };
        await video.onerror();
        assert.deepEqual(app.state().mediaFiles, []);
        assert.equal(app.state().slideshowPlaying, false);
        assert.equal(app.state().isGridViewActive, true);
        assert.equal(app.get('warning-overlay').style.display, 'flex');
        if (controls) assert.equal(app.get('grid-count').textContent, '0 Files');
    }

    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest' });
    const path = 'Album/only.mp4';
    const index = { version: 1, root: { path: '', folders: ['Album'], files: [] },
        chunks: { Album: { file: 'chunks/album.json' } } };
    const chunk = { version: 1, root: 'Album', directories: {
        Album: { path: 'Album', folders: [], files: [{ path }] }
    } };
    const fetchHandler = async (url, { method }) => {
        if (method === 'HEAD' && url.endsWith(`/${path}`)) return { ok: false, status: 410 };
        return { ok: true, json: async () => url.endsWith('/library.json') ? index : chunk };
    };
    const allPics = await boot({ config, search: '?view=all&autoplay=1&controls=1', fetchHandler });
    const video = allPics.get('gallery-video');
    assert.ok(video.src.endsWith(`/${path}`));
    assert.equal(allPics.state().slideshowPlaying, true);
    video.error = { code: 2 };
    await video.onerror();
    assert.equal(allPics.state().slideshowPlaying, false);
    assert.equal(allPics.state().isGridViewActive, true);
    assert.deepEqual(allPics.state().mediaFiles, []);
    assert.equal(allPics.get('grid-count').textContent, '0 Files • All Folders');
    assert.equal(allPics.get('warning-overlay').style.display, 'flex');

    const byFolder = await boot({ config, search: '?view=folders&controls=1', fetchHandler });
    assert.deepEqual(byFolder.state().mediaFiles, []);
    assert.equal(byFolder.get('warning-overlay').style.display, 'none');
    const [album] = byFolder.get('thumbnail-grid').querySelectorAll('.album-card');
    assert.equal(album.hidden, false);
    await album.listeners.click();
    assert.equal(byFolder.state().currentFolder, 'Album');
    assert.equal(byFolder.state().mediaFiles.length, 1);

    const incomplete = await boot({ config, search: '?view=all&controls=1', fetchHandler: (url, options) =>
        url.endsWith('/album.json') ? { ok: false, status: 503 } : fetchHandler(url, options) });
    assert.deepEqual(incomplete.state().mediaFiles, []);
    assert.equal(incomplete.get('scan-failures').hidden, false);
    assert.equal(incomplete.get('warning-overlay').style.display, 'none');
});

test('deletion preserves the forward and back entries of an active shuffle history', async () => {
    const app = await boot({ search: '?autoplay=1', mediaEntries: ['a.jpg', 'b.mp4', 'c.jpg', 'd.jpg'] });
    app.context.fetch = async () => ({ ok: false, status: 404 });
    vm.runInContext('showMedia(1); shuffleEnabled = true; shuffleHistory = [mediaFiles[0], mediaFiles[1], mediaFiles[3], mediaFiles[2]]; shuffleHistoryIndex = 1', app.context);
    const video = app.get('gallery-video');
    video.error = { code: 2 };
    await video.onerror();
    assert.match(app.get('gallery-image').src, /d\.jpg$/);
    app.get('nav-left').listeners.click();
    await flushAlbumCover();
    assert.match(app.get('gallery-image').src, /a\.jpg$/);
    app.get('nav-right').listeners.click();
    await flushAlbumCover();
    assert.match(app.get('gallery-image').src, /d\.jpg$/);
    app.get('nav-right').listeners.click();
    await flushAlbumCover();
    assert.match(app.get('gallery-image').src, /c\.jpg$/);
});

test('confirmed deletion after Auto Refresh prunes repeated shuffle history before picking a successor', async () => {
    const entries = ['A.mp4', 'B.jpg'];
    const app = await boot({ search: '?autoplay=1', mediaEntries: entries, trackIntervals: true });
    const video = app.get('gallery-video');
    const current = () => vm.runInContext('mediaFiles[currentIndex].split("/").pop()', app.context);
    const history = () => Array.from(vm.runInContext('shuffleHistory', app.context), url => url.split('/').pop());
    const next = () => app.get('nav-right').listeners.click();
    const previous = () => app.get('nav-left').listeners.click();
    vm.runInContext('Math.random = () => 0', app.context);
    app.get('btn-shuffle').listeners.click();
    assert.equal(current(), 'A.mp4');
    video.onended();
    assert.equal(current(), 'B.jpg');
    next();
    assert.equal(current(), 'A.mp4');
    previous(); previous();
    assert.equal(vm.runInContext('shuffleHistoryIndex', app.context), 0);

    entries.splice(1, 1, 'C.jpg', 'D.jpg');
    app.intervals.get(vm.runInContext('autoRefreshTimer', app.context)).fn();
    await new Promise(setImmediate);
    assert.deepEqual(history(), ['A.mp4', 'A.mp4']);

    const requests = [];
    app.context.fetch = async (url, { method }) => { requests.push([url, method]); return { ok: false, status: 404 }; };
    video.error = { code: 2 };
    await video.onerror();
    assert.deepEqual(requests, [['https://example.test/frame/photos/A.mp4', 'HEAD']]);
    const afterDeletion = [current()];
    next();
    afterDeletion.push(current());
    assert.deepEqual(afterDeletion, ['C.jpg', 'D.jpg']);
    assert.deepEqual(history(), ['C.jpg', 'D.jpg']);
    assert.equal(app.state().slideshowPlaying, true);

    previous();
    assert.equal(current(), 'C.jpg');
    next();
    assert.equal(current(), 'D.jpg');
    next();
    assert.equal(current(), 'C.jpg');
});

test('stale manifest refresh cannot reinsert a removed original until an explicit Refresh verifies restoration', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', thumbnailPath: 'thumbs/', discoveryMode: 'manifest' });
    const original = '/frame/photos/Album/b.mp4';
    const index = { version: 1, root: { path: '', folders: ['Album'], files: [{ path: 'a.jpg' }, { path: 'c.jpg' }] },
        chunks: { Album: { file: 'chunks/album.json' } } };
    const chunk = { version: 1, root: 'Album', directories: { Album: { path: 'Album', folders: [], files: [
        { path: 'Album/b.mp4', mtime: 5, thumbnailPath: 'Album/b.webp', duration: 42 }
    ] } } };
    const heads = [];
    let originalStatus = 404, chunkStatus = 200, indexReads = 0;
    const app = await boot({ config, search: '?view=all&autoplay=1', fetchHandler: async (url, { method }) => {
        const path = new URL(url).pathname;
        if (method === 'HEAD') {
            heads.push(path);
            return { ok: originalStatus === 200, status: originalStatus };
        }
        if (path.endsWith('/library.json')) { indexReads++; return { ok: true, json: async () => index }; }
        return { ok: chunkStatus === 200, status: chunkStatus, json: async () => chunk };
    } });
    const names = () => app.state().mediaFiles.map(url => url.split('/').pop());
    const tileNames = () => app.get('thumbnail-grid').querySelectorAll('.media-tile').map(tile => tile.attributes['aria-label']);
    app.get('nav-right').listeners.click();
    const video = app.get('gallery-video');
    video.error = { code: 2 };
    await video.onerror();
    assert.deepEqual(names(), ['a.jpg', 'c.jpg']);
    assert.match(app.get('gallery-image').src, /c\.jpg$/);
    chunkStatus = 503;
    await vm.runInContext('loadGallery({ silent: true })', app.context);
    assert.deepEqual(names(), ['a.jpg', 'c.jpg'], 'failed-subtree recovery cannot restore the deletion');
    chunkStatus = 200;
    vm.runInContext('renderGridView()', app.context);
    await vm.runInContext('loadGallery()', app.context);
    assert.deepEqual(tileNames(), ['Open a.jpg', 'Open c.jpg']);
    assert.deepEqual(heads, [original], 'ordinary scans do not recheck deleted files');
    await app.get('btn-refresh-grid').listeners.click();
    assert.deepEqual(names(), ['a.jpg', 'c.jpg']);
    assert.ok(indexReads >= 4, 'Refresh actually reads the stale manifest');
    assert.deepEqual(heads, [original, original]);
    vm.runInContext('enterFullScreenViewer(0); nextSlideshowMedia()', app.context);
    assert.match(app.get('gallery-image').src, /c\.jpg$/);
    vm.runInContext('renderGridView()', app.context);

    originalStatus = 200;
    await vm.runInContext('loadGallery()', app.context);
    assert.deepEqual(names(), ['a.jpg', 'c.jpg'], 'a background scan still respects the deletion');
    await app.get('btn-refresh-grid').listeners.click();
    assert.deepEqual(names(), ['a.jpg', 'b.mp4', 'c.jpg']);
    assert.deepEqual(tileNames(), ['Open a.jpg', 'Open b.mp4, duration 42 seconds', 'Open c.jpg']);
    assert.deepEqual(heads, [original, original, original], 'only the previously confirmed original is checked');

    originalStatus = 410;
    await app.get('thumbnail-grid').querySelectorAll('.media-tile')[1].listeners.click();
    assert.deepEqual(names(), ['a.jpg', 'c.jpg']);
    await app.get('btn-refresh-grid').listeners.click();
    assert.deepEqual(names(), ['a.jpg', 'c.jpg'], 'tile removal uses the same stale-listing suppression');
    assert.ok(heads.every(path => path === original));
});

test('large grids render incrementally and keep a bounded media-tile DOM window', async () => {
    const app = await boot();
    app.context.largeFiles = Array.from({ length: 15633 }, (_, index) =>
        `https://example.test/frame/photos/image-${String(index).padStart(5, '0')}.jpg`);
    vm.runInContext('mediaFiles = largeFiles; renderGridView()', app.context);
    const grid = app.get('thumbnail-grid');
    const mediaCount = () => grid.querySelectorAll('.media-tile').length;
    assert.equal(mediaCount(), 100);
    assert.equal(grid.querySelectorAll('.virtual-spacer').length, 2);
    const initialSpacers = grid.querySelectorAll('.virtual-spacer');
    const virtualWindow = grid.querySelectorAll('.virtual-window')[0];
    const container = app.get('grid-view-container');
    container.clientHeight = 900;
    app.get('thumbnail-grid').clientWidth = 1200;
    container.scrollTop = 4000;
    container.scrollHeight = 1000000;
    vm.runInContext('gridVirtualizer.update()', app.context);
    assert.equal(vm.runInContext('gridVirtualizer.start', app.context), 0);
    assert.equal(mediaCount(), 300);
    const reusedTile = grid.querySelectorAll('.media-tile')
        .find(tile => tile.dataset.mediaIndex === '150');
    container.scrollTop = 9000;
    vm.runInContext('gridVirtualizer.update()', app.context);
    assert.equal(vm.runInContext('gridVirtualizer.start', app.context), 100);
    assert.equal(grid.querySelectorAll('.media-tile')
        .find(tile => tile.dataset.mediaIndex === '150'), reusedTile);
    assert.equal(grid.querySelectorAll('.media-tile')
        .some(tile => tile.dataset.mediaIndex === '0'), false);
    assert.ok(vm.runInContext('gridSession.cleanups.size', app.context) <= 600);
    container.scrollTop = 20000;
    vm.runInContext('gridVirtualizer.update()', app.context);
    assert.ok(mediaCount() <= 300);
    const forwardStart = vm.runInContext('gridVirtualizer.start', app.context);
    assert.ok(forwardStart > 0);
    container.scrollTop = 500000;
    const replaceWindow = virtualWindow.replaceChildren.bind(virtualWindow);
    virtualWindow.replaceChildren = (...nodes) => {
        // Simulate a browser attempting to clamp scrollTop during a live
        // window replacement. FolderFrame must preserve the requested offset.
        container.scrollTop = 0;
        replaceWindow(...nodes);
    };
    container.listeners.scroll();
    assert.equal(container.scrollTop, 500000);
    assert.ok(vm.runInContext('gridVirtualizer.start', app.context) > forwardStart);
    assert.ok(mediaCount() <= 300);
    assert.equal(grid.querySelectorAll('.virtual-spacer')[0], initialSpacers[0]);
    assert.equal(grid.querySelectorAll('.virtual-spacer')[1], initialSpacers[1]);
    container.scrollTop = 0;
    container.scrollHeight = 1000000;
    container.listeners.scroll();
    assert.ok(vm.runInContext('gridVirtualizer.start', app.context) < forwardStart);
    assert.ok(mediaCount() <= 300);

    let blurred = 0;
    app.context.document.activeElement = {
        closest: selector => selector === '.grid-item' ? { blur() { blurred++; } } : null
    };
    let prevented = false;
    app.windowListeners.keydown({ key: 'End', target: app.get('focused-grid-tile'),
        preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(blurred, 1);
    assert.equal(vm.runInContext('gridVirtualizer.start', app.context), 15633 - 300);
    assert.equal(vm.runInContext('gridVirtualizer.end', app.context), 15633);
    assert.equal(container.scrollTop, container.scrollHeight);
    assert.ok(mediaCount() <= 300);
});

test('confirmed empty albums disappear and scrolling reveals Back to Top', async () => {
    const app = await boot({ search: '?folderSort=filename-desc' });
    const button = app.get('btn-folder-sort');
    const slot = app.get('grid-folder-sort-slot');
    assert.equal(button.hidden, true, 'a files-only gallery hides Folder Sort');
    assert.equal(slot.hidden, true, 'the hidden control takes up no toolbar space');
    assert.equal(app.get('btn-sort').hidden, false);
    vm.runInContext("subfolders = ['Empty']; renderGridView()", app.context);
    const item = app.get('thumbnail-grid').children.find(child => child.dataset.albumFolder === 'Empty');
    assert.equal(button.hidden, false, 'a visible album shows Folder Sort');
    app.context.emptyAlbumItem = item;
    const parser = app.context.DOMParser;
    app.context.DOMParser = class { parseFromString() { return { querySelectorAll: () => [] }; } };
    await vm.runInContext("loadAlbumPreview(emptyAlbumItem, 'Empty', new AbortController().signal)", app.context);
    assert.equal(item.hidden, true);
    assert.equal(item.dataset.emptyAlbum, 'true');
    assert.equal(button.hidden, true, 'hiding the last album also hides Folder Sort');
    assert.equal(slot.hidden, true);
    app.context.DOMParser = parser;
    vm.runInContext("subfolders = ['Album']; renderGridView()", app.context);
    assert.equal(button.hidden, false);
    assert.equal(app.get('folder-sort-label').textContent, 'Z–#', 'the saved sort survives hiding the control');
    const container = app.get('grid-view-container');
    container.scrollTop = 500;
    container.listeners.scroll();
    assert.equal(app.get('btn-back-to-top').hidden, false);
    app.get('btn-back-to-top').listeners.click();
    assert.equal(container.scrollTop, 0);
});

test('compact viewer labels remain correct after sizing and fullscreen changes', async () => {
    const app = await boot();
    const fitIcon = {};
    const originalIcon = {};
    app.get('btn-image-mode').querySelector = selector => selector === '.fit-mode-icon' ? fitIcon : originalIcon;
    vm.runInContext('updateControlStates()', app.context);
    assert.equal(app.get('image-mode-text').textContent, 'Fit');
    assert.equal(fitIcon.hidden, false);
    assert.equal(originalIcon.hidden, true);
    vm.runInContext('toggleImageMode()', app.context);
    assert.equal(app.get('image-mode-text').textContent, 'Original');
    assert.equal(fitIcon.hidden, true);
    assert.equal(originalIcon.hidden, false);
    const label = {};
    app.get('btn-fullscreen').querySelector = () => label;
    vm.runInContext('updateFullscreenButton()', app.context);
    assert.equal(label.textContent, 'Full');
    app.context.document.fullscreenElement = {};
    vm.runInContext('updateFullscreenButton()', app.context);
    assert.equal(label.textContent, 'Exit Full');
});

test('Rotate turns only the current photo clockwise and resets on media change', async () => {
    const app = await boot();
    const image = app.get('gallery-image');
    const viewport = app.get('media-viewport');
    image.clientWidth = 800; image.clientHeight = 1200;
    image.naturalWidth = 800; image.naturalHeight = 1200;
    viewport.clientWidth = 2400; viewport.clientHeight = 900;
    vm.runInContext('enterFullScreenViewer(0)', app.context);
    image.onload();
    const originalSource = image.src;
    const rotate = app.get('btn-rotate');
    assert.equal(rotate.disabled, false);
    for (const expected of [90, 180, 270, 0]) {
        rotate.listeners.click();
        assert.equal(vm.runInContext('imageRotation', app.context), expected);
        assert.match(image.style.transform, new RegExp(`rotate\\(${expected}deg\\)`));
        if (expected === 90 || expected === 270) assert.match(image.style.transform, /scale\(1\.5\)/);
        assert.equal(image.src, originalSource);
        assert.equal(vm.runInContext('zoom === 1 && panX === 0 && panY === 0', app.context), true);
    }
    app.windowListeners.keydown({ key: 'r', target: image, preventDefault() {} });
    assert.equal(vm.runInContext('imageRotation', app.context), 90);
    vm.runInContext("mediaFiles = ['https://example.test/clip.mp4']; showMedia(0)", app.context);
    assert.equal(vm.runInContext('imageRotation', app.context), 0);
    assert.equal(rotate.disabled, true);
});

test('native image context menus remain available without enabling native dragging', async () => {
    const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
    const css = fs.readFileSync(path.join(__dirname, '../styles.css'), 'utf8');
    assert.match(html, /id="gallery-image"[^>]*draggable="false"/);
    assert.ok(css.includes('#gallery-image { pointer-events:auto'));
    assert.ok(css.includes('.grid-item img { pointer-events:auto'));
    assert.ok(!css.includes('.grid-item img,.grid-item video { width:100%; height:100%; object-fit:cover; pointer-events:none'));

    const app = await boot();
    vm.runInContext("imageMode = 'original'; isDragging = false", app.context);
    vm.runInContext('handleMouseDown({ button: 2, clientX: 10, clientY: 10 })', app.context);
    assert.equal(vm.runInContext('isDragging', app.context), false);
});

test('viewer videos expand to the viewport while preserving their aspect ratio', () => {
    const css = fs.readFileSync(path.join(__dirname, '../styles.css'), 'utf8');
    assert.match(css, /#gallery-video\s*\{[^}]*width:100%;[^}]*height:100%;[^}]*object-fit:contain;/);
});

test('controls config is boolean, profile-scoped, and explicitly overridable', () => {
    const config = normalize({ embed: { controls: false, autoplay: true } });
    assert.equal(api.resolveSettings(config, '').settings.controls, true);
    assert.equal(api.resolveSettings(config, '?profile=embed').settings.controls, false);
    assert.equal(api.resolveSettings(config, '?profile=embed&controls=1').settings.controls, true);
    assert.equal(api.resolveSettings(config, '?controls=0').settings.controls, false);
    assert.throws(() => normalize({ defaults: { controls: 'false' } }), /controls must/);
    assert.ok(api.resolveSettings(config, '?controls=no').warnings.length);
});

test('controls-free mode opens viewer, disables photo gestures and mutes video', async () => {
    const app = await boot({ search: '?profile=embed', config: { embed: { controls: false, autoplay: true } } });
    assert.equal(vm.runInContext('controlsEnabled', app.context), false);
    assert.equal(app.state().isGridViewActive, false);
    assert.equal(app.state().slideshowPlaying, true);
    app.get('gallery-image').onload();
    assert.ok(app.animationFrames > 0);
    app.get('media-viewport').listeners.touchstart({ touches: [{ clientX: 1, clientY: 1 }, { clientX: 10, clientY: 10 }] });
    assert.equal(vm.runInContext('isPinching', app.context), false);
    vm.runInContext("mediaFiles = ['https://example.test/clip.mp4']; showMedia(0)", app.context);
    assert.equal(app.get('gallery-video').controls, false);
    assert.equal(app.get('gallery-video').muted, true);
    app.get('gallery-video').error = { code: 3 };
    await app.get('gallery-video').onerror();
    assert.equal(app.state().slideshowPlaying, true);
    assert.notEqual(vm.runInContext('slideshowTimer', app.context), null);
});

test('controls-free empty startup stays safe and URL override restores normal grid', async () => {
    const config = { embed: { controls: false } };
    const empty = await boot({ search: '?profile=embed', config, empty: true });
    assert.equal(empty.state().slideshowPlaying, false);
    assert.equal(empty.get('warning-overlay').style.display, 'flex');
    const restored = await boot({ search: '?profile=embed&controls=1', config });
    assert.equal(vm.runInContext('controlsEnabled', restored.context), true);
    assert.equal(restored.state().isGridViewActive, true);
    const still = await boot({ search: '?profile=embed', config });
    assert.equal(still.state().isGridViewActive, false);
    assert.equal(still.state().slideshowPlaying, false);
});

test('image errors preserve playback, survive unchanged rescans, and support retry/gallery', async () => {
    const app = await boot({ search: '?autoplay=1' });
    await app.get('gallery-image').onerror();
    assert.equal(app.state().slideshowPlaying, true);
    assert.equal(app.get('video-error-overlay').style.display, 'flex');
    assert.equal(app.get('btn-next-media-error').disabled, true);
    assert.match(app.get('media-error-title').textContent, /image/);
    await vm.runInContext('loadGallery({ silent: true })', app.context);
    assert.equal(app.get('video-error-overlay').style.display, 'flex');
    app.get('btn-retry-media-error').listeners.click();
    assert.equal(app.get('video-error-overlay').style.display, 'none');
    app.get('gallery-image').onload();
    assert.equal(app.get('gallery-image').style.display, 'block');
    app.get('btn-close-video-error').listeners.click();
    assert.equal(app.state().isGridViewActive, true);
});

test('video errors distinguish network, decoding, and blocked autoplay', async () => {
    const app = await boot();
    vm.runInContext("mediaFiles = ['https://example.test/clip.mp4']; enterFullScreenViewer(0)", app.context);
    const video = app.get('gallery-video');
    video.error = { code: 2 };
    await video.onerror();
    assert.match(app.get('video-error-text').textContent, /network/);
    app.get('btn-retry-media-error').listeners.click();
    video.error = { code: 3 };
    await video.onerror();
    assert.match(app.get('video-error-text').textContent, /decode/);
    video.play = () => Promise.reject({ name: 'NotAllowedError' });
    app.get('btn-retry-media-error').listeners.click();
    await Promise.resolve();
    assert.match(app.get('video-error-text').textContent, /blocked/);
    assert.equal(app.state().slideshowPlaying, false);
});

test('HEIC guidance distinguishes decoder and download errors', async () => {
    const app = await boot();
    vm.runInContext("showMediaError('heic', 'https://example.test/a.heic', new Error('HEIC decoder library did not load'))", app.context);
    assert.match(app.get('video-error-ffmpeg').textContent, /heic-to\.js/);
    vm.runInContext("showMediaError('heic', 'https://example.test/a.heic', new Error('HTTP 404'))", app.context);
    assert.match(app.get('video-error-text').textContent, /downloaded/);
    vm.runInContext("showMediaError('heic', 'https://example.test/a.heic', new Error('conversion failed'))", app.context);
    assert.match(app.get('video-error-ffmpeg').textContent, /JPEG or PNG/);
});

test('late HEIC results cannot replace a newer image or reopen a closed viewer', async () => {
    const app = await boot();
    let resolve;
    app.context.pendingImage = new Promise(done => { resolve = done; });
    vm.runInContext("getSpecialImageURL = () => pendingImage; mediaFiles = ['https://example.test/a.heic', 'https://example.test/b.jpg']; enterFullScreenViewer(0);", app.context);
    const decoding = app.get('gallery-image').onerror();
    vm.runInContext('nextMedia()', app.context);
    resolve('blob:stale');
    await decoding;
    await Promise.resolve();
    assert.equal(app.get('gallery-image').src, 'https://example.test/b.jpg');
    let reject;
    app.context.pendingImage = new Promise((_, fail) => { reject = fail; });
    vm.runInContext('showMedia(0)', app.context);
    const failing = app.get('gallery-image').onerror();
    vm.runInContext('renderGridView()', app.context);
    reject(new Error('late failure'));
    await failing;
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(app.get('video-error-overlay').style.display, 'none');
    assert.equal(app.state().isGridViewActive, true);
});

// Run the real app startup without claiming to simulate layout or media codecs.
test('slideshow skips errors after a bounded delay and Pause cancels the skip', async () => {
    const app = await boot({ search: '?autoplay=1' });
    const timers = new Map();
    let id = 100; // Avoid IDs allocated by the startup fixture.
    app.context.setTimeout = (fn, delay) => { timers.set(++id, { fn, delay }); return id; };
    app.context.clearTimeout = key => timers.delete(key);
    vm.runInContext("mediaFiles.push('https://example.test/second.jpg')", app.context);
    await app.get('gallery-image').onerror();
    const timerId = vm.runInContext('slideshowTimer', app.context);
    assert.equal(timers.get(timerId).delay, 3000);
    timers.get(timerId).fn();
    assert.equal(app.get('gallery-image').src, 'https://example.test/second.jpg');
    assert.equal(app.state().slideshowPlaying, true);
    await app.get('gallery-image').onerror();
    const pending = vm.runInContext('slideshowTimer', app.context);
    app.get('btn-play-pause').listeners.click();
    assert.equal(timers.has(pending), false);
    assert.equal(app.state().slideshowPlaying, false);
    app.get('btn-play-pause').listeners.click();
    assert.equal(app.state().slideshowPlaying, true);
    assert.ok(timers.has(vm.runInContext('slideshowTimer', app.context)));
    app.get('btn-close-video-error').listeners.click();
    assert.equal(vm.runInContext('slideshowTimer', app.context), null);
});

async function backdropViewer(search, files, source = {}, fetchHandler = null) {
    const config = normalizeConfigCopy(source);
    let plays = 0;
    const app = await boot({ search, config, mediaEntries: files, fetchHandler,
        videoPlay() { plays++; return Promise.resolve(); } });
    return { ...watchBackdrop(app), get plays() { return plays; } };
}

function watchBackdrop(app) {
    const run = code => vm.runInContext(code, app.context);
    const canvas = app.get('media-backdrop');
    canvas.hidden = true;
    const draws = [];
    const context = { filter: 'none', save() {}, restore() {}, translate() {}, rotate() {}, fillRect() {},
        drawImage(image) { draws.push({ image, width: canvas.width, height: canvas.height }); } };
    canvas.getContext = () => context;
    const timers = new Map();
    let id = 20;
    app.context.setTimeout = (fn, delay) => { timers.set(++id, { fn, delay }); return id; };
    app.context.clearTimeout = id => timers.delete(id);
    const scheduled = () => [...timers].filter(([, timer]) => timer.delay === run('BACKDROP_DELAY'));
    const flush = () => {
        for (const [id, { fn }] of scheduled()) { timers.delete(id); fn(); }
    };
    const created = [];
    const createElement = app.context.document.createElement;
    app.context.document.createElement = tag => {
        const node = createElement(tag);
        created.push(node);
        return node;
    };
    const img = Object.assign(app.get('gallery-image'), { naturalWidth: 3000, naturalHeight: 6000 });
    const video = Object.assign(app.get('gallery-video'), { videoWidth: 480, videoHeight: 640 });
    const viewport = Object.assign(app.get('media-viewport'), { clientWidth: 1000, clientHeight: 800 });
    const open = index => run('enterFullScreenViewer(' + index + ')');
    return { app, run, canvas, draws, scheduled, flush, img, video, viewport, open,
        posters: () => created.filter(node => node.fetchPriority === 'low') };
}

async function openProgressiveVideo(inspect, { search = '?view=all', directoryFallback = false } = {}) {
    const config = normalizeConfigCopy({ discoveryMode: 'auto', manifestPath: 'library.json', thumbnailPath: 'thumbs/' });
    const index = { version: 1, root: { path: '', folders: ['Album'],
        files: [{ path: 'Z.mp4', thumbnailPath: 'art/clip.webp' }] }, chunks: { Album: { file: 'album.json' } } };
    const album = { version: 1, root: 'Album', directories: {
        Album: { path: 'Album', folders: [], files: [{ path: 'Album/A.jpg' }] }
    } };
    let startChild, finishChild, fixture, viewer, pauses = 0, plays = 0;
    const childStarted = new Promise(resolve => { startChild = resolve; });
    const childListing = new Promise(resolve => { finishChild = resolve; });
    const app = await boot({ search, config, videoPlay() { plays++; return Promise.resolve(); },
        fetchHandler: async url => {
            const pathname = new URL(url).pathname;
            if (pathname.endsWith('/library.json')) {
                return directoryFallback ? { ok: false, status: 404 } : { ok: true, json: async () => index };
            }
            if (pathname.endsWith('/album.json') || pathname.endsWith('/photos/Album/')) {
                startChild();
                await childListing;
                return directoryFallback ? { ok: true, text: async () => 'child listing' }
                    : { ok: true, json: async () => album };
            }
            return { ok: true, text: async () => 'root listing' };
        },
        duringStartup: async ({ context, get }) => {
            if (directoryFallback) {
                context.DOMParser = class {
                    parseFromString(html) {
                        const links = html === 'root listing' ? ['Z.mp4', 'Album/'] : ['A.jpg'];
                        return { querySelectorAll: () => links.map(href => ({ getAttribute: () => href })) };
                    }
                };
            }
            try {
                await childStarted;
                fixture = watchBackdrop({ context, get });
                const tiles = get('thumbnail-grid').children.find(node => node.className === 'virtual-window');
                assert.equal(tiles.children.length, 1);
                assert.equal(tiles.children[0].attributes['aria-label'], 'Open Z.mp4');
                await tiles.children[0].listeners.click();
                viewer = fixture.run('viewerSession');
                assert.ok(viewer);
                assert.equal(fixture.run('runtimeDiscoveryMode'), 'pending');
                fixture.video.pause = () => { pauses++; };
                fixture.video.currentTime = 12;
                fixture.video.onloadedmetadata();
                inspect?.(fixture);
            } finally {
                finishChild();
            }
        }
    });
    return { ...fixture, app, viewer, pauses, plays };
}

test('initial All Pics completion preserves a video opened from the progressive grid', async () => {
    const { app, run, viewer, video, pauses, plays } = await openProgressiveVideo();
    assert.equal(app.state().isGridViewActive, false);
    assert.equal(run('viewerSession'), viewer);
    assert.equal(video.currentTime, 12);
    assert.equal(pauses, 0);
    assert.equal(plays, 1);
    assert.deepEqual(app.state().mediaFiles.map(file => file.split('/').pop()), ['A.jpg', 'Z.mp4']);
    assert.equal(app.get('media-index').textContent, '2 / 2', 'the completed list reindexes the same media');
    app.get('nav-left').listeners.click();
    assert.match(app.get('gallery-image').src, /\/Album\/A\.jpg$/);
});

test('a known manifest poster draws while a newly opened All Pics video is still scanning', async () => {
    const { canvas, draws, posters } = await openProgressiveVideo(({ run, canvas, flush, posters }) => {
        flush();
        assert.equal(posters().length, 1, 'a known poster is requested before the descendant finishes');
        assert.equal(posters()[0].src, 'https://example.test/frame/thumbs/art/clip.webp');
        Object.assign(posters()[0], { naturalWidth: 300, naturalHeight: 400 }).onload();
        assert.equal(canvas.hidden, false);
        assert.equal(run('isScanning'), true);
    }, { search: '?view=all&blurredBackground=all' });
    assert.equal(canvas.hidden, false);
    assert.equal(posters().length, 1);
    assert.equal(draws.length, 1);
});

test('Automatic directory fallback uses the video poster before descendant listings finish', async () => {
    const result = await openProgressiveVideo(({ run, canvas, flush, posters }) => {
        flush();
        assert.equal(posters().length, 1, 'the listed video can use its directory poster during discovery');
        assert.equal(posters()[0].src, 'https://example.test/frame/thumbs/Z.mp4.webp');
        Object.assign(posters()[0], { naturalWidth: 300, naturalHeight: 400 }).onload();
        assert.equal(canvas.hidden, false);
        assert.equal(run('isScanning'), true);
    }, { search: '?view=all&blurredBackground=all', directoryFallback: true });
    assert.equal(result.run('runtimeDiscoveryMode'), 'directory');
    assert.equal(result.run('viewerSession'), result.viewer);
    assert.equal(result.canvas.hidden, false);
    assert.equal(result.posters().length, 1);
    assert.equal(result.draws.length, 1);
    assert.equal(result.plays, 1);
});

test('blurred backgrounds inherit, default off in TV mode, and validate browser and URL choices', () => {
    const baseConfig = normalize({});
    assert.equal(api.resolveSettings(baseConfig, '?tv=1').settings.blurredBackground, 'off');
    assert.equal(api.resolveSettings(baseConfig, '?profile=embed&tv=1').settings.blurredBackground, 'off');
    assert.equal(api.resolveSettings(normalize(shipped), '').settings.blurredBackground, 'off');
    const config = normalize({ defaults: { blurredBackground: 'photos' }, index: { tvMode: true },
        embed: { blurredBackground: 'all' } });
    assert.equal(api.resolveSettings(config, '').settings.blurredBackground, 'photos');
    assert.equal(api.resolveSettings(config, '?profile=embed').settings.blurredBackground, 'all');
    assert.equal(api.resolveSettings(config, '?blurredBackground=off', () => '{"blurredBackground":"all"}').settings.blurredBackground, 'off');
    assert.equal(api.resolveSettings(config, '?remember=0', () => '{"blurredBackground":"all"}').settings.blurredBackground, 'photos');
    assert.equal(api.resolveSettings(config, '?remember=0', undefined, { blurredBackground: 'all' }).settings.blurredBackground, 'all');
    const invalid = api.resolveSettings(config, '?blurredBackground=enabled');
    assert.equal(invalid.settings.blurredBackground, 'photos');
    assert.match(invalid.warnings.join(' '), /Ignored URL option.*blurredBackground/);
    assert.throws(() => normalize({ index: { blurredBackground: true } }), /blurredBackground/);
});

test('photo backdrops reuse the decoded image, skip full-fit and covered views, and release on viewer exit', async () => {
    const off = await backdropViewer('', ['A.jpg']);
    off.open(0);
    off.img.onload();
    assert.equal(off.canvas.hidden, true);
    assert.equal(off.scheduled().length, 0);

    const fixture = await backdropViewer('?blurredBackground=photos', ['A.jpg']);
    const { app, run, canvas, draws, img, viewport, flush } = fixture;
    img.naturalWidth = 1000;
    img.naturalHeight = 800;
    fixture.open(0);
    img.onload();
    assert.equal(fixture.scheduled().length, 0);
    viewport.clientWidth = 1600;
    app.documentListeners.fullscreenchange();
    flush();
    assert.equal(canvas.hidden, false);
    assert.deepEqual(draws, [{ image: img, width: 320, height: 256 }]);
    assert.equal(fixture.posters().length, 0);
    run('zoom = 2; applyTransform()');
    assert.equal(canvas.hidden, true);
    run('zoom = 1; applyTransform()');
    assert.equal(canvas.hidden, false);
    app.get('btn-image-mode').listeners.click();
    assert.equal(canvas.hidden, true);
    app.get('btn-image-mode').listeners.click();
    assert.equal(canvas.hidden, false);
    assert.equal(draws.length, 1, 'uncovering the existing backdrop should not repaint it');
    app.get('btn-show-grid').listeners.click();
    assert.equal(canvas.hidden, true);
    assert.equal(canvas.width, 1);
});

test('a canvas without filter support still draws a small static backdrop', async () => {
    const fixture = await backdropViewer('?blurredBackground=photos', ['A.jpg']);
    delete fixture.canvas.getContext().filter;
    fixture.open(0);
    fixture.img.onload();
    fixture.flush();
    assert.deepEqual(fixture.draws.map(({ width, height }) => [width, height]), [[12, 24]]);
    assert.equal(fixture.canvas.hidden, false);
});

test('converted HEIC backdrop uses the displayed resource without fetching or converting again', async () => {
    const fixture = await backdropViewer('?blurredBackground=photos', ['A.heic']);
    let downloads = 0, conversions = 0;
    fixture.app.context.fetch = async () => {
        downloads++;
        return { ok: true, arrayBuffer: async () => bmff('heic', ['mif1']) };
    };
    fixture.app.context.HeicTo = async () => { conversions++; return new Blob(['jpeg']); };
    fixture.open(0);
    await fixture.img.onerror();
    for (let i = 0; i < 20 && !fixture.img.src.startsWith('blob:'); i++) await Promise.resolve();
    assert.match(fixture.img.src, /^blob:/);
    fixture.img.onload();
    fixture.flush();
    assert.equal(fixture.draws[0].image, fixture.img);
    assert.equal(downloads, 1);
    assert.equal(conversions, 1);
    assert.equal(fixture.posters().length, 0);
});

test('video backdrops load one manifest poster only in All mode and reject stale or failed loads', async () => {
    const files = ['A.mp4', 'B.mp4', 'C.jpg'];
    const config = { thumbnailPath: 'thumbs/' };
    const photoOnly = await backdropViewer('?blurredBackground=photos', files, config);
    photoOnly.open(0);
    photoOnly.video.onloadedmetadata();
    assert.equal(photoOnly.scheduled().length, 0);

    const { app, run, canvas, draws, flush, posters, video, img, open } = await backdropViewer('?blurredBackground=all', files, config);
    const poster = 'https://example.test/frame/thumbs/explicit.webp';
    run(`runtimeDiscoveryMode = 'manifest'; persistentThumbnailUrls.set(mediaFiles[0], '${poster}')`);
    open(0);
    video.onloadedmetadata();
    flush();
    assert.equal(posters().length, 1);
    assert.equal(posters()[0].src, poster);
    const staleLoad = posters()[0].onload;
    app.get('nav-right').listeners.click();
    video.onloadedmetadata();
    flush();
    assert.equal(posters().length, 1, 'the second video has no published poster');
    staleLoad();
    assert.equal(canvas.hidden, true);
    assert.equal(draws.length, 0);
    app.get('nav-right').listeners.click();
    img.onload();
    flush();
    assert.equal(canvas.hidden, false);
    assert.equal(draws[0].image, img);
    staleLoad();
    assert.equal(draws.length, 1);
    open(0);
    video.onloadedmetadata();
    flush();
    posters()[1].onerror();
    app.documentListeners.fullscreenchange();
    flush();
    assert.equal(posters().length, 2, 'a broken poster is not retried on resize');
    assert.equal(canvas.hidden, true);
    assert.equal(run('mediaFailed'), false);
    assert.match(video.src, /A\.mp4$/);
});

test('changing the backdrop preference through Options preserves playback and persists only when enabled', async () => {
    const config = normalizeConfigCopy({});
    const fixture = await openOptionsFixture(config, { search: '?autoplay=1' });
    const { app, byId } = fixture;
    await fixture.open();
    fixture.navigate('Slideshow');
    const select = fixture.field('browser', 'blurredBackground');
    assert.deepEqual(select.children.map(option => option.textContent), ['Default · Off', 'Off', 'Photos only', 'Photos and videos']);
    assert.match(byId('fields').find(node => node.id === 'blurred-background-help').textContent, /May affect performance/);
    const before = vm.runInContext('setShuffleEnabled(true); viewerSession', app.context);
    const frames = app.animationFrames;
    fixture.edit('browser', 'blurredBackground', 'photos');
    await byId('save').onclick();
    assert.equal(vm.runInContext('blurredBackground', app.context), 'photos');
    assert.equal(vm.runInContext('viewerSession', app.context), before);
    assert.equal(vm.runInContext('shuffleEnabled', app.context), true);
    assert.equal(app.state().slideshowPlaying, true);
    assert.equal(app.animationFrames, frames);
    const key = vm.runInContext('preferenceKey', app.context);
    const reloaded = await boot({ config, initialStorage: app.saved });
    assert.equal(vm.runInContext('blurredBackground', reloaded.context), 'photos');
    assert.equal(JSON.parse(app.saved.get(key)).blurredBackground, 'photos');
    await fixture.open();
    byId('restore').onclick();
    await byId('save').onclick();
    assert.equal(vm.runInContext('blurredBackground', app.context), 'off');

    const session = await openOptionsFixture(config, { search: '?remember=0' });
    await session.open();
    session.navigate('Slideshow', true);
    session.edit('browser', 'blurredBackground', 'all');
    await session.byId('save').onclick();
    assert.equal(vm.runInContext('blurredBackground', session.app.context), 'all');
    assert.equal(session.app.saved.has(key), false);
});

test('cross-tab hides preserve a playing video backdrop during and after Automatic directory fallback', async () => {
    let manifest = null;
    const files = ['A.mp4', 'B.jpg'];
    const config = { allowHide: true, discoveryMode: 'auto', manifestPath: 'library.json', thumbnailPath: 'thumbs/' };
    const fixture = await backdropViewer('?blurredBackground=all', files, config, async url =>
        new URL(url).pathname.endsWith('/library.json')
            ? (manifest ? { ok: true, json: async () => manifest } : { ok: false, status: 404 })
            : { ok: true, text: async () => '' });
    const { app, run, canvas, open, video, flush, posters, draws } = fixture;
    assert.equal(run('runtimeDiscoveryMode'), 'directory');
    open(0);
    video.onloadedmetadata();
    flush();
    assert.equal(posters()[0].src, 'https://example.test/frame/thumbs/A.mp4.webp');
    Object.assign(posters()[0], { naturalWidth: 300, naturalHeight: 400 }).onload();
    assert.equal(canvas.hidden, false);

    const viewer = run('viewerSession');
    const key = run('hiddenStorage(activeSource).key');
    const hideInAnotherTab = files => {
        app.saved.set(key, browserHiddenRecord(files));
        return app.windowListeners.storage({ key, storageArea: app.context.localStorage });
    };
    await hideInAnotherTab(['B.jpg']);
    assert.equal(run('runtimeDiscoveryMode'), 'directory');
    assert.deepEqual(app.state().mediaFiles.map(url => url.split('/').pop()), ['A.mp4']);
    assert.equal(canvas.hidden, false, 'a completed directory fallback keeps the backdrop without resizing');

    const refresh = hideInAnotherTab([]);
    assert.equal(run('runtimeDiscoveryMode'), 'pending');
    app.documentListeners.fullscreenchange();
    const hiddenDuringRefresh = canvas.hidden;
    await refresh;
    assert.equal(hiddenDuringRefresh, false, 'geometry updates can reuse the poster while discovery is pending');
    assert.equal(canvas.hidden, false);
    assert.equal(fixture.scheduled().length, 0);
    assert.equal(posters().length, 1);
    assert.equal(draws.length, 1);

    // A successful manifest now explicitly has no video poster.
    manifest = { version: 1, root: { path: '', folders: [], files: files.map(path => ({ path })) }, chunks: {} };
    await hideInAnotherTab(['B.jpg']);
    assert.equal(run('runtimeDiscoveryMode'), 'manifest');
    assert.equal(canvas.hidden, true);
    assert.equal(fixture.scheduled().length, 0);
    assert.equal(run('viewerSession'), viewer);
    assert.equal(fixture.plays, 1);
});

test('compatible playback keeps the same cached backdrop and never requests another poster', async () => {
    const fixture = await backdropViewer('?blurredBackground=all', ['A.mp4'], { thumbnailPath: 'thumbs/' });
    const { app, run, video, canvas, flush, open, posters } = fixture;
    open(0);
    video.onloadedmetadata();
    flush();
    Object.assign(posters()[0], { naturalWidth: 300, naturalHeight: 400 }).onload();
    assert.equal(canvas.hidden, false);
    run("videoFallbackUrl = async () => 'https://example.test/folderframe-api/transcode?clip=A'");
    video.error = { code: 4 };
    await video.onerror();
    assert.match(video.src, /folderframe-api\/transcode/);
    video.onloadedmetadata();
    flush();
    assert.equal(fixture.plays, 2);
    assert.equal(posters().length, 1);
    assert.equal(fixture.draws.length, 1);
    assert.equal(canvas.hidden, false);
    assert.equal(app.requests.some(url => url.includes('transcode')), false, 'the backdrop never contacts the video endpoint');
});

test('disabling the backdrop clears a painted video poster without restarting playback', async () => {
    const fixture = await backdropViewer('', ['A.mp4'], { thumbnailPath: 'thumbs/' });
    await applyOptions(fixture.app, { blurredBackground: 'all' });
    fixture.open(0);
    fixture.video.onloadedmetadata();
    fixture.flush();
    const poster = Object.assign(fixture.posters()[0], { naturalWidth: 300, naturalHeight: 400 });
    poster.onload();
    assert.equal(fixture.canvas.hidden, false);
    assert.equal(fixture.draws[0].image, poster);
    assert.equal(fixture.plays, 1);
    await applyOptions(fixture.app, {});
    assert.equal(fixture.canvas.hidden, true);
    assert.equal(fixture.canvas.width, 1);
    assert.equal(fixture.plays, 1);
});

test('video posters use image queue and fall back once while preserving badges and activation', async () => {
    const app = await boot();
    app.context.posterStarts = [];
    app.context.previewStarts = [];
    vm.runInContext(`
        mediaFiles = ['https://example.test/frame/photos/clip.mp4'];
        persistentThumbnailUrls.set(mediaFiles[0], 'https://example.test/frame/thumbs/clip.mp4.webp');
        persistentVideoDurations.set(mediaFiles[0], 75);
        queueNativeImageSource = (el, source, signal) => { posterStarts.push({ el, source, signal }); };
        queueVideoThumbnail = (el, source, signal) => { previewStarts.push({ el, source, signal }); };
        renderGridView();
    `, app.context);
    const tile = app.get('thumbnail-grid').children.find(child => child.className === 'virtual-window').children[0];
    assert.equal(tile.mediaElement.tagName, 'IMG');
    assert.equal(tile.children.filter(child => child.tagName === 'VIDEO').length, 0);
    assert.equal(app.context.posterStarts.length, 1);
    assert.equal(app.context.previewStarts.length, 0);
    assert.match(tile.attributes['aria-label'], /duration 1 minute 15 seconds/);
    assert.equal(tile.children.find(child => child.className === 'video-duration-badge').textContent, '1:15');
    const poster = tile.mediaElement;
    poster.onload();
    assert.equal(app.context.previewStarts.length, 0);
    poster.onerror();
    await Promise.resolve();
    assert.equal(tile.mediaElement.tagName, 'VIDEO');
    assert.equal(app.context.previewStarts.length, 1);
    assert.equal(poster.onerror, null);
    assert.equal(app.context.posterStarts[0].signal.aborted, true);
    tile.mediaElement.onerror();
    assert.equal(app.context.previewStarts.length, 1);
    app.context.document.createElement = tag => { throw new Error('activation does not create a preview'); };
    vm.runInContext('enterFullScreenViewer = index => { globalThis.openedVideo = mediaFiles[index]; }', app.context);
    await tile.listeners.click();
    assert.match(app.context.openedVideo, /clip.mp4$/);
});

test('legacy video tiles retain browser previews and detached posters cannot start fallback', async () => {
    const app = await boot();
    app.context.previewStarts = [];
    vm.runInContext(`
        mediaFiles = ['https://example.test/frame/photos/clip.webm'];
        queueVideoThumbnail = (el, source, signal) => { previewStarts.push({ el, source, signal }); };
        renderGridView();
    `, app.context);
    assert.equal(app.context.previewStarts.length, 1);
    vm.runInContext(`
        persistentThumbnailUrls.set(mediaFiles[0], 'https://example.test/frame/thumbs/clip.webm.webp');
        queueNativeImageSource = () => {};
        renderGridView();
    `, app.context);
    const tile = app.get('thumbnail-grid').children.find(child => child.className === 'virtual-window').children[0];
    const oldFallback = tile.mediaElement.generatedFallback;
    vm.runInContext('stopGridSession()', app.context);
    await oldFallback();
    assert.equal(app.context.previewStarts.length, 1);
});

async function boot({ search = '', config = shipped, configFailure = false, storageBlocked = false,
    storageWriteBlocked = false, empty = false, initialStorage = new Map(), fetchHandler = null, hiddenDocument = null, mobile = false, trackIntervals = false, aboutApi = null,
    mediaEntries = ['photo.jpg'], videoPlay = null, historyState = null, optionsApi = null, duringStartup = null } = {}) {
    class Element {
        constructor() { this.style = {}; this.children = []; this.listeners = {}; this.dataset = {}; this.hidden = false; this._innerHTML = ''; this.classList = { add() {}, remove() {}, toggle() {} }; }
        addEventListener(name, fn) { this.listeners[name] = fn; }
        querySelector(selector) {
            if (selector === '.album-card:not([hidden])') {
                return this.children.find(child => child.dataset.albumFolder !== undefined && !child.hidden) ?? null;
            }
            return new Element();
        }
        querySelectorAll(selector) {
            const classes = selector.split(',').map(part => part.trim().replace(/^\./, ''));
            return this.children.filter(child => classes.some(name => (child.className || '').split(/\s+/).includes(name)));
        }
        setAttribute(name, value) { this.attributes ||= {}; this.attributes[name] = String(value); }
        removeAttribute(name) { if (this.attributes) delete this.attributes[name]; }
        appendChild(child) {
            if (child.isFragment) {
                [...child.children].forEach(node => this.appendChild(node));
                child.children = [];
                return child;
            }
            if (child.parentNode) child.parentNode.children = child.parentNode.children.filter(item => item !== child);
            child.parentNode = this; child.parentElement = this; this.children.push(child); return child;
        }
        insertBefore(child, reference) {
            if (!reference) return this.appendChild(child);
            if (child.isFragment) {
                [...child.children].forEach(node => this.insertBefore(node, reference));
                child.children = [];
                return child;
            }
            const index = this.children.indexOf(reference);
            child.parentNode = this;
            this.children.splice(index < 0 ? this.children.length : index, 0, child);
            return child;
        }
        get firstChild() { return this.children[0] || null; }
        replaceChildren(...nodes) {
            this.children.forEach(child => { child.parentNode = null; });
            this.children = [];
            nodes.forEach(node => this.appendChild(node));
        }
        querySelectorAll(selector) {
            const classes = selector.split(',').map(part => {
                const name = part.trim();
                return name.startsWith('.') ? name.slice(1) : name;
            });
            const matches = [];
            this.children.forEach(child => {
                const childClasses = String(child.className || '').split(' ').filter(Boolean);
                if (classes.some(name => childClasses.includes(name))) matches.push(child);
                if (child.querySelectorAll) matches.push(...child.querySelectorAll(selector));
            });
            return matches;
        }
        remove() {
            if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
            this.parentNode = null; this.parentElement = null;
        }
        set innerHTML(value) { this._innerHTML = value; if (value === '') this.children = []; }
        get innerHTML() { return this._innerHTML; }
        pause() {}
        play() { return Promise.resolve(); }
        focus() { this.focused = true; }
        showModal() { this.open = true; }
        close() { this.open = false; this.onclose?.(); }
    }
    const elements = new Map();
    const get = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
    if (videoPlay) get('gallery-video').play = videoPlay;
    const listeners = {};
    const documentListeners = {};
    const intervals = new Map();
    let nextIntervalId = 0;
    const requests = [];
    const saved = new Map(initialStorage);
    const sourceLabels = [new Element(), new Element()];
    const warnings = [];
    const historyCalls = { push: [], replace: [] };
    function recordHistory(mode, url) {
        historyCalls[mode].push(String(url));
        context.location.href = String(url);
        context.location.search = new URL(url).search;
    }
    let animationFrames = 0;
    const documentElement = new Element();
    documentElement.style.setProperty = (name, value) => { documentElement.style[name] = value; };
    const context = vm.createContext({
        URL, URLSearchParams, AbortController, Blob, TextEncoder,
        ClipboardItem: class { constructor(items) { this.items = items; } },
        navigator: { clipboard: { writeText: async () => {}, write: async () => {} } },
        console: { warn(...items) { warnings.push(items.map(String).join(' ')); }, info() {}, log() {}, error() {} },
        window: { FolderFrameAbout: aboutApi, FolderFrameOptions: optionsApi, FolderFrameSettings: api,
            isSecureContext: true, innerWidth: mobile ? 480 : 1280,
            matchMedia() { return { matches: mobile }; }, addEventListener(name, fn) { listeners[name] = fn; },
            history: { state: historyState, pushState(state, title, url) { this.state = state; recordHistory('push', url); },
                replaceState(state, title, url) { this.state = state; recordHistory('replace', url); } } },
        document: { getElementById: get, createElement: tag => Object.assign(new Element(), { tagName: String(tag).toUpperCase() }), head: new Element(),
            createDocumentFragment: () => { const fragment = new Element(); fragment.isFragment = true; return fragment; },
            querySelectorAll: () => sourceLabels,
            addEventListener(name, fn) { documentListeners[name] = fn; }, body: new Element(), documentElement, hidden: false },
        location: { href: base + search, search, assign(url) { this.assigned = url; } },
        localStorage: { removeItem(key) { saved.delete(key); }, getItem(key) { if (storageBlocked) throw new Error('Blocked'); return saved.get(key) || null; },
            setItem(key, value) { if (storageBlocked || storageWriteBlocked) throw new Error('Blocked'); saved.set(key, value); } },
        fetch: async (url, options = {}) => {
            if (url === './folderframe.hidden.json') {
                if (!hiddenDocument) return { ok: false, status: 404 };
                const json = async () => typeof hiddenDocument === 'function' ? hiddenDocument(options) : hiddenDocument;
                return { ok: true, json, text: async () => {
                    const data = await json();
                    return typeof data === 'string' ? data : JSON.stringify(data);
                } };
            }
            requests.push(url);
            if (url === './folderframe.config.json') return { ok: !configFailure, status: configFailure ? 404 : 200, json: async () => config };
            if (fetchHandler) return fetchHandler(String(url), options);
            return { ok: true, url, text: async () => '' };
        },
        DOMParser: class { parseFromString() { return { querySelectorAll: () => empty ? [] : mediaEntries.map(href => ({ getAttribute: () => href })) }; } },
        setTimeout: () => 1, clearTimeout() {},
        setInterval: trackIntervals ? ((fn, delay) => { const id = ++nextIntervalId; intervals.set(id, { fn, delay }); return id; }) : (() => 1),
        clearInterval: trackIntervals ? (id => intervals.delete(id)) : (() => {}),
        requestAnimationFrame: () => { animationFrames++; return 1; }, cancelAnimationFrame() {}, performance: { now: () => 0 }
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../resilience.js'), 'utf8'), context);
    context.window.FolderFrameResilience = context.FolderFrameResilience;
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8'), context);
    const startup = listeners.DOMContentLoaded();
    if (duringStartup) await duringStartup({ context, get, listeners, requests });
    await startup;
    const state = () => JSON.parse(vm.runInContext('JSON.stringify({ currentFolder, galleryViewMode, imageMode, slideshowInterval, slideshowPlaying, isGridViewActive, mediaFiles, activeSource, rememberPreferences })', context));
    return { context, get, state, requests, saved, sourceLabels, warnings, historyCalls,
        windowListeners: listeners, documentListeners, intervals, get animationFrames() { return animationFrames; } };
}

test('pinch zoom transitions smoothly to one-finger pan and cancellation clears gestures', async () => {
    const app = await boot({ search: '?autoplay=1' });
    app.get('media-viewport').getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 600 });
    const viewport = app.get('media-viewport');
    const point = (clientX, clientY) => ({ clientX, clientY });
    let prevented = false;
    viewport.listeners.touchstart({ touches: [point(150, 300), point(250, 300)] });
    viewport.listeners.touchmove({ touches: [point(100, 300), point(300, 300)], preventDefault() { prevented = true; } });
    assert.equal(vm.runInContext('zoom', app.context), 2);
    assert.equal(prevented, true);
    viewport.listeners.touchend({ touches: [point(300, 300)] });
    viewport.listeners.touchmove({ touches: [point(320, 330)], preventDefault() {} });
    assert.equal(vm.runInContext('panX', app.context), 20);
    assert.equal(vm.runInContext('panY', app.context), 30);
    viewport.listeners.touchcancel();
    assert.equal(vm.runInContext('isDragging || isPinching', app.context), false);
    vm.runInContext('resetZoomAndPan()', app.context);
    assert.equal(vm.runInContext('zoom', app.context), 1);
});

test('off-center pinch is stable across repeated moves, zoom out, and midpoint movement', async () => {
    const app = await boot({ search: '?autoplay=1' });
    const viewport = app.get('media-viewport');
    viewport.getBoundingClientRect = () => ({ left: 10, top: 20, width: 400, height: 600 });
    app.get('media-container').getBoundingClientRect = () => { throw new Error('Do not measure transformed bounds'); };
    const touches = (distance, x = 310, y = 420) => [
        { clientX: x - distance / 2, clientY: y },
        { clientX: x + distance / 2, clientY: y }
    ];
    viewport.listeners.touchstart({ touches: touches(100) });
    const move = (distance, x, y) => viewport.listeners.touchmove({ touches: touches(distance, x, y), preventDefault() {} });
    move(200);
    assert.equal(vm.runInContext('panX', app.context), -100);
    assert.equal(vm.runInContext('panY', app.context), -100);
    move(200);
    assert.equal(vm.runInContext('panX', app.context), -100);
    move(150);
    assert.equal(vm.runInContext('panX', app.context), -50);
    move(200, 330, 450);
    assert.equal(vm.runInContext('panX', app.context), -80);
    assert.equal(vm.runInContext('panY', app.context), -70);
    move(100);
    assert.equal(vm.runInContext('zoom', app.context), 1);
    assert.equal(vm.runInContext('panX', app.context), 0);
});

test('touch controls, video, and error cards do not start image gestures', async () => {
    const app = await boot({ search: '?autoplay=1' });
    const viewport = app.get('media-viewport');
    const touches = [{ clientX: 1, clientY: 1 }, { clientX: 10, clientY: 10 }];
    viewport.listeners.touchstart({ touches, target: { closest: () => ({}) } });
    assert.equal(vm.runInContext('isPinching', app.context), false);
    vm.runInContext("mediaFiles = ['https://example.test/clip.mp4']; enterFullScreenViewer(0)", app.context);
    viewport.listeners.touchstart({ touches });
    assert.equal(vm.runInContext('isPinching', app.context), false);
    vm.runInContext("showMediaError('video', mediaFiles[0], { code: 3 })", app.context);
    viewport.listeners.touchstart({ touches });
    assert.equal(vm.runInContext('isPinching', app.context), false);
});

test('focused viewer controls remain visible while idle', async () => {
    const app = await boot({ search: '?autoplay=1' });
    app.context.document.activeElement = { closest: () => ({}), matches: () => true };
    vm.runInContext('hideUI()', app.context);
    assert.equal(vm.runInContext('uiVisible', app.context), true);
    app.context.document.activeElement = null;
    vm.runInContext('hideUI()', app.context);
    assert.equal(vm.runInContext('uiVisible', app.context), false);
});

test('real startup opens and plays the viewer for embed autoplay, even with blocked storage', async () => {
    const app = await boot({ search: '?profile=embed', config: { embed: { autoplay: true, interval: 10 } }, storageBlocked: true });
    assert.equal(app.state().slideshowPlaying, true);
    assert.equal(app.state().isGridViewActive, false);
    assert.equal(app.state().slideshowInterval, 10);
    assert.equal(app.animationFrames, 0, 'wait for the image to decode before timing its slide');
    app.get('gallery-image').onload();
    assert.ok(app.animationFrames > 0);
    assert.equal(app.get('grid-view-container').style.display, 'none');
    assert.equal(app.state().mediaFiles[0], 'https://example.test/frame/photos/photo.jpg');
});

test('real startup respects paused overrides and avoids starting an empty slideshow', async () => {
    const paused = await boot({ search: '?profile=embed&autoplay=0', config: { embed: { autoplay: true } } });
    assert.equal(paused.state().isGridViewActive, true);
    assert.equal(paused.state().slideshowPlaying, false);
    const empty = await boot({ search: '?autoplay=1', empty: true });
    assert.equal(empty.state().slideshowPlaying, false);
    assert.equal(empty.get('warning-overlay').style.display, 'flex');
});

test('real startup falls back visibly on missing/invalid config and tolerates storage denial', async () => {
    for (const options of [{ configFailure: true }, { config: { defaults: { interval: 'oops' } } }]) {
        const app = await boot({ ...options, storageBlocked: true });
        assert.equal(app.state().activeSource.id, 'photos');
        assert.equal(app.state().isGridViewActive, true);
        assert.equal(app.get('config-notice').hidden, false);
        assert.match(app.get('config-notice').textContent, /built-in defaults/);
    }
});

test('real startup scans the selected root and source switching keeps the embed profile', async () => {
    const app = await boot({ search: '?profile=embed&source=two', config: { sources: [
        { id: 'one', label: 'One', path: 'photos/' }, { id: 'two', label: 'Two', path: '/library/' }
    ] } });
    assert.ok(app.requests.includes('https://example.test/library/'));
    assert.equal(app.get('source-control').hidden, false);
    assert.equal(app.get('select-source').children.length, 2);
    assert.equal(app.sourceLabels[0].textContent, '/library/');
    app.get('select-source').listeners.change({ target: { value: 'one' } });
    const next = new URL(app.context.location.assigned);
    assert.equal(next.searchParams.get('profile'), 'embed');
    assert.equal(next.searchParams.get('source'), 'one');
    assert.equal(next.searchParams.get('album'), '');
});
test('optional refresh endpoints are explicitly configured and same-origin only', () => {
    const source = normalize({ sources: [{ id: 'docker', label: 'Docker', path: 'photos/',
        manifestPath: 'folderframe-data/library.json', refreshPath: 'folderframe-api/refresh' }] }).sources[0];
    assert.equal(source.refreshUrl, 'https://example.test/frame/folderframe-api/refresh');
    assert.equal(normalize({ sources: [{ id: 'plain', label: 'Plain', path: 'photos/' }] }).sources[0].refreshUrl, null);
    for (const refreshPath of ['', 'https://other.test/refresh', 'https://user:pass@example.test/refresh',
        'folderframe-api/refresh?force=1', '..\\refresh']) {
        assert.throws(() => normalize({ sources: [{ id: 'p', label: 'P', path: 'photos/', refreshPath }] }), /refreshPath/);
    }
});
test('advertised manual Refresh posts once and auto-loads only its correlated completion', async () => {
    const app = await boot();
    vm.runInContext(`
        activeSource.refreshUrl = 'https://example.test/frame/folderframe-api/refresh';
        activeSource.workerStatusUrl = 'https://example.test/frame/folderframe-data/worker-status.json';
        activeSource.manifestUrl = 'https://example.test/frame/folderframe-data/library.json';
        runtimeDiscoveryMode = 'manifest';
        document.hidden = true;
        globalThis.manualLoads = 0;
        loadGallery = async () => { manualLoads++; return true; };
        resilience.request = async (_url, options) => ({accepted:true, requestId:options.headers['X-FolderFrame-Request-ID']});
    `, app.context);
    await vm.runInContext('requestRefresh()', app.context);
    const requestId = vm.runInContext('manualRefreshRequest.requestId', app.context);
    assert.ok(requestId);
    vm.runInContext("handleWorkerStatus({version:1,outcome:'complete',startedAt:'2026-01-01T00:00:00Z',completedAt:'2026-01-01T00:01:00Z',requestId:'older_request'})", app.context);
    assert.equal(vm.runInContext('manualLoads', app.context), 0, 'an unrelated completion cannot satisfy the request');
    vm.runInContext(`handleWorkerStatus({version:1,outcome:'complete',startedAt:'2026-01-01T00:02:00Z',completedAt:'2026-01-01T00:03:00Z',requestId:'${requestId}'})`, app.context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(vm.runInContext('manualLoads', app.context), 1);
    assert.equal(vm.runInContext('manualRefreshRequest', app.context), null);
});
test('manual Refresh reconciles retained outcomes after worker status is overwritten', async () => {
    const app = await boot();
    vm.runInContext(`
        activeSource.refreshUrl = 'https://example.test/frame/folderframe-api/refresh';
        activeSource.manifestUrl = 'https://example.test/frame/folderframe-data/library.json';
        runtimeDiscoveryMode = 'manifest';
        manualRefreshRequest = {requestId:'retained_request',sourceId:activeSource.id,completed:false};
        globalThis.retainedLoads = 0;
        loadGallery = async () => { retainedLoads++; return true; };
        resilience.request = async url => {
            if (String(url).includes('requestId=retained_request')) return {requestId:'retained_request',state:'complete',outcome:'complete',completedAt:'2026-10-04T12:00:00Z'};
            throw new Error('unexpected request');
        };
    `, app.context);
    await vm.runInContext('pollManualRefreshOutcome(workerStatusGeneration)', app.context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(vm.runInContext('retainedLoads', app.context), 1);
    assert.equal(vm.runInContext('manualRefreshRequest', app.context), null);
});

test('ambiguous Refresh retry reuses its request ID', async () => {
    const app = await boot();
    vm.runInContext(`
        activeSource.refreshUrl = 'https://example.test/frame/folderframe-api/refresh';
        activeSource.manifestUrl = 'https://example.test/frame/folderframe-data/library.json';
        runtimeDiscoveryMode = 'manifest';
        document.hidden = true;
        globalThis.refreshIds = [];
        globalThis.failRefreshAck = true;
        resilience.request = async (_url, options) => {
            refreshIds.push(options.headers['X-FolderFrame-Request-ID']);
            if (failRefreshAck) throw new Error('timeout');
            return {accepted:true,requestId:options.headers['X-FolderFrame-Request-ID']};
        };
    `, app.context);
    await vm.runInContext('requestRefresh()', app.context);
    assert.equal(vm.runInContext('manualRefreshRequest.retryable', app.context), true);
    assert.equal(app.get('btn-refresh-grid').disabled, false);
    vm.runInContext('failRefreshAck = false', app.context);
    await vm.runInContext('requestRefresh()', app.context);
    assert.deepEqual(Array.from(app.context.refreshIds), [app.context.refreshIds[0], app.context.refreshIds[0]]);
});

test('visibility changes leave a failed Refresh POST and unknown outcome retryable', async () => {
    const app = await boot();
    const pending = vm.runInContext(`
        activeSource.refreshUrl = 'https://example.test/frame/folderframe-api/refresh';
        activeSource.manifestUrl = 'https://example.test/frame/folderframe-data/library.json';
        runtimeDiscoveryMode = 'manifest';
        globalThis.rejectRefreshPost = null;
        resilience.request = () => new Promise((_resolve, reject) => { rejectRefreshPost = reject; });
        requestRefresh();
    `, app.context);
    await new Promise(resolve => setImmediate(resolve));
    vm.runInContext(`
        const originalRequestId = manualRefreshRequest.requestId;
        document.hidden = true;
        stopWorkerStatusPolling();
        rejectRefreshPost(new Error('timeout'));
        globalThis.originalRefreshRequestId = originalRequestId;
    `, app.context);
    await pending;
    assert.equal(vm.runInContext('manualRefreshRequest.requestId', app.context), app.context.originalRefreshRequestId);
    assert.equal(vm.runInContext('manualRefreshRequest.retryable', app.context), true);
    assert.equal(app.get('btn-refresh-grid').disabled, false);

    vm.runInContext(`
        manualRefreshRequest.retryable = false;
        resilience.request = async () => { const error = new Error('not found'); error.status = 404; throw error; };
    `, app.context);
    await vm.runInContext('pollManualRefreshOutcome(workerStatusGeneration)', app.context);
    assert.equal(vm.runInContext('manualRefreshRequest.requestId', app.context), app.context.originalRefreshRequestId);
    assert.equal(vm.runInContext('manualRefreshRequest.retryable', app.context), true);
    assert.equal(app.get('btn-refresh-grid').disabled, false);
});

test('shared Gallery return applies a completed deferred Refresh', async () => {
    const app = await boot();
    vm.runInContext(`
        globalThis.deferredLoads = 0;
        loadGallery = async () => { deferredLoads++; return true; };
        isGridViewActive = false;
        manualRefreshRequest = {requestId:'deferred_request',sourceId:activeSource.id,completed:true,ready:true,
            result:{requestId:'deferred_request',outcome:'complete',completedAt:'2026-10-04T12:00:00Z'}};
        renderGridView();
    `, app.context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(vm.runInContext('deferredLoads', app.context), 1);
    assert.equal(vm.runInContext('manualRefreshRequest', app.context), null);
});


test('About suspends viewer playback, blocks shortcuts, and preserves Photo Info', async () => {
    let hooks;
    const app = await boot({ aboutApi: { init(value) { hooks = value; } } });
    vm.runInContext("mediaFiles.push('https://example.test/frame/photos/other.jpg'); enterFullScreenViewer(0); setSlideshowPlaying(true)", app.context);
    app.get('photo-info-panel').hidden = false;
    app.get('about-dialog').open = true;
    hooks.onOpen();
    assert.equal(app.state().slideshowPlaying, false);
    assert.equal(app.get('photo-info-panel').hidden, false);
    app.windowListeners.keydown({ key: 'ArrowRight', preventDefault() { throw new Error('About owns the keyboard'); } });
    app.windowListeners.click({ target: { closest() { return null; } } });
    assert.equal(vm.runInContext('currentIndex', app.context), 0);
    assert.equal(app.get('photo-info-panel').hidden, false);
    app.get('about-dialog').open = false;
    hooks.onClose();
    assert.equal(app.state().slideshowPlaying, true);
    assert.equal(app.get('photo-info-panel').hidden, false);
});

// Exercise the same callbacks used by the options dialog, including all async rescans.
async function applyOptions(app, changes, persistent = true) {
    const load = app.context.loadGallery;
    let pending;
    app.context.loadGallery = options => { pending = load(options); return pending; };
    try {
        const saved = app.context.applyBrowserPreferences(changes, persistent);
        await pending;
        return saved;
    } finally { app.context.loadGallery = load; }
}

test('options save explicit preferences only, preserve URL priority and reset this profile only', async () => {
    const app = await boot({ search: '?sort=newest&interval=60', trackIntervals: true });
    const key = vm.runInContext('preferenceKey', app.context);
    const embedKey = key.replace(':index:', ':embed:');
    app.saved.set(embedKey, '{"interval":30}');
    assert.equal(app.saved.has(key), false);
    const choices = { showFilenames: false, interval: 10, refreshInterval: 17, minVideoDurationSeconds: 0 };
    assert.ok(await applyOptions(app, choices));
    assert.equal(app.state().slideshowInterval, 60);
    assert.equal([...app.intervals.values()][0].delay, 17000);
    assert.deepEqual(JSON.parse(app.saved.get(key)), choices);
    app.get('btn-grid-density').listeners.click();
    assert.deepEqual(JSON.parse(app.saved.get(key)), { ...choices, gridDensity: 'spacious' });
    const again = await boot({ initialStorage: app.saved });
    assert.equal(again.state().slideshowInterval, 10);
    assert.equal(vm.runInContext('sortMode', again.context), 'filename');
    await applyOptions(again, {});
    assert.equal(again.state().slideshowInterval, 5);
    assert.deepEqual(JSON.parse(again.saved.get(key)), {});
    assert.equal(again.saved.get(embedKey), '{"interval":30}');
});

test('options apply only to the session with disabled or unavailable storage, and report a failed write', async () => {
    for (const options of [{ storageBlocked: true }, { search: '?remember=0' }]) {
        const app = await boot(options);
        assert.equal(app.context.browserContext().sessionOnly, true);
        assert.ok(await applyOptions(app, { interval: 10 }, false));
        assert.equal(app.state().slideshowInterval, 10);
        assert.equal(app.saved.has(vm.runInContext('preferenceKey', app.context)), false);
    }
    const app = await boot();
    app.context.localStorage.setItem = () => { throw new Error('full'); };
    assert.equal(await applyOptions(app, { interval: 10 }), false);
    assert.equal(app.state().slideshowInterval, 5);
    assert.equal(app.context.browserContext().sessionOnly, true);
});

test('maximum duration preferences inherit per library, persist, and tolerate changed defaults', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', minVideoDurationSeconds: 5,
        maxVideoDurationSeconds: 120 });
    config.sources.push({ id: 'archive', label: 'Archive', path: 'archive/', maxVideoDurationSeconds: 60 });
    const index = { version: 1, root: { path: '', folders: [], files: [
        { path: 'short.mp4', duration: 6.5 }, { path: 'long.mp4', duration: 20 }
    ] }, chunks: {} };
    const fetchHandler = async () => ({ ok: true, json: async () => index });
    const app = await boot({ config, fetchHandler });
    const key = vm.runInContext('preferenceKey', app.context);
    await applyOptions(app, { maxVideoDurationSeconds: 6.5, interval: 10 });
    assert.deepEqual(Array.from(app.state().mediaFiles, file => file.split('/').pop()), ['short.mp4']);
    assert.equal(JSON.parse(app.saved.get(key)).maxVideoDurationSeconds, 6.5);
    await assert.rejects(applyOptions(app, { maxVideoDurationSeconds: 4.99 }), /Minimum video length/);
    assert.equal(JSON.parse(app.saved.get(key)).maxVideoDurationSeconds, 6.5);
    const reload = await boot({ config, fetchHandler, initialStorage: app.saved });
    assert.equal(reload.state().mediaFiles.length, 1);
    const normalized = normalize(config);
    assert.equal(api.resolveSettings(normalized, '?source=archive', k => app.saved.get(k)).source.maxVideoDurationSeconds, 60);
    const session = await boot({ config, search: '?remember=0', fetchHandler });
    await applyOptions(session, { maxVideoDurationSeconds: 6.5 }, false);
    assert.equal(session.state().mediaFiles.length, 1);
    assert.equal(session.saved.has(key), false);
    await applyOptions(session, {}, false);
    assert.equal(session.state().mediaFiles.length, 2);
    const changed = normalizeConfigCopy({ manifestPath: 'library.json', minVideoDurationSeconds: 8,
        maxVideoDurationSeconds: 120 });
    changed.sources.push(config.sources[1]);
    const load = app.context.loadGallery;
    let pending;
    app.context.loadGallery = options => { pending = load(options); return pending; };
    app.get('select-source').options = [];
    app.context.applyDeploymentDefaults(changed);
    await pending;
    assert.deepEqual(Array.from(app.state().mediaFiles, file => file.split('/').pop()), ['long.mp4']);
    assert.equal(app.context.browserContext().preferences.maxVideoDurationSeconds, undefined);
    assert.equal(app.state().slideshowInterval, 10);
    assert.deepEqual(JSON.parse(app.saved.get(key)), { interval: 10 });
    assert.match(app.get('config-notice').textContent, /Cleared incompatible duration preferences/);
    app.context.loadGallery = load;
    const recovered = await boot({ config: changed, fetchHandler, initialStorage: app.saved });
    assert.deepEqual(Array.from(recovered.state().mediaFiles, file => file.split('/').pop()), ['long.mp4']);
    assert.equal(recovered.state().slideshowInterval, 10);
    assert.equal(recovered.context.browserContext().preferences.maxVideoDurationSeconds, undefined);
    assert.equal(recovered.get('config-notice').hidden, true);
    await applyOptions(recovered, { minVideoDurationSeconds: 0, maxVideoDurationSeconds: 0 });
    assert.equal(recovered.state().mediaFiles.length, 2);
});

async function applyDeploymentOptions(app, config) {
    const load = app.context.loadGallery;
    let pending;
    app.context.loadGallery = options => { pending = load(options); return pending; };
    try {
        app.get('select-source').options = [];
        app.context.applyDeploymentDefaults(config);
        await pending;
    } finally { app.context.loadGallery = load; }
}

test('incompatible duration preferences are durably cleared at startup and during deployment updates', async () => {
    for (const [draft, value, restriction, limit] of [
        ['maxVideoDurationSeconds', 30, 'minVideoDurationSeconds', 60],
        ['minVideoDurationSeconds', 60, 'maxVideoDurationSeconds', 30]
    ]) {
        const config = normalizeConfigCopy({});
        config.sources.push({ id: 'archive', label: 'Archive', path: 'archive/' });
        config.embed = { ...config.embed, rememberPreferences: true };
        const normalized = normalize(config);
        const key = api.resolveSettings(normalized, '').preferenceKey;
        const archiveKey = api.resolveSettings(normalized, '?source=archive').preferenceKey;
        const embedKey = api.resolveSettings(normalized, '?profile=embed').preferenceKey;
        const original = { [draft]: value, interval: 10 };
        const seed = new Map([[key, JSON.stringify(original)], [archiveKey, JSON.stringify(original)],
            [embedKey, JSON.stringify(original)]]);
        const changed = JSON.parse(JSON.stringify(config));
        changed.sources[0][restriction] = limit;

        // The resolver reports the discard without mutating its input or storage.
        const resolved = api.resolveSettings(normalize(changed), '', k => seed.get(k));
        assert.deepEqual(resolved.discardedDurationPreferences, [[draft, value]]);
        assert.deepEqual(resolved.storedDurationPreferences, { [draft]: value });
        assert.equal(api.resolveSettings(normalize(changed), '?remember=0', k => seed.get(k)).storedDurationPreferences, null);
        assert.equal(api.resolveSettings(normalize(changed), '', undefined, original).storedDurationPreferences, null);
        assert.deepEqual(resolved.preferences, { interval: 10 });
        assert.deepEqual(JSON.parse(seed.get(key)), original);

        for (const startup of [true, false]) {
            const app = await boot({ config: startup ? changed : config, initialStorage: seed, search: '?sort=invalid' });
            if (!startup) await applyDeploymentOptions(app, changed);
            assert.deepEqual(JSON.parse(app.saved.get(key)), { interval: 10 });
            assert.equal(app.saved.get(archiveKey), seed.get(archiveKey));
            assert.equal(app.saved.get(embedKey), seed.get(embedKey));
            assert.match(app.get('config-notice').textContent, /Cleared incompatible duration preferences/);
            assert.equal(app.get('config-notice').hidden, false);
            assert.equal(vm.runInContext('activeSource.' + draft, app.context), 0);
            assert.equal(app.state().slideshowInterval, 10);

            // A subsequent load or deployment edit cannot revive the removed bound.
            const reloaded = await boot({ config, initialStorage: app.saved });
            assert.equal(vm.runInContext('activeSource.' + draft, reloaded.context), 0);
            assert.equal(reloaded.get('config-notice').hidden, true);
            await applyDeploymentOptions(app, config);
            assert.equal(vm.runInContext('activeSource.' + draft, app.context), 0);
            assert.doesNotMatch(app.get('config-notice').textContent, /incompatible duration preferences/);
            assert.match(app.get('config-notice').textContent, /Ignored URL option/);
            assert.deepEqual(JSON.parse(app.saved.get(key)), { interval: 10 });
        }

        const session = await boot({ config, search: '?remember=0', initialStorage: seed });
        await applyOptions(session, original, false);
        await applyDeploymentOptions(session, changed);
        assert.equal(vm.runInContext('activeSource.' + draft, session.context), 0);
        assert.match(session.get('config-notice').textContent, /Cleared incompatible duration preferences for this session/);
        assert.deepEqual(JSON.parse(session.saved.get(key)), original, 'remember=0 leaves saved choices alone');
        await applyDeploymentOptions(session, config);
        assert.equal(vm.runInContext('activeSource.' + draft, session.context), 0);
        assert.equal(session.get('config-notice').hidden, true);

        const unavailable = await boot({ config, initialStorage: seed });
        const store = unavailable.context.localStorage.setItem;
        unavailable.context.localStorage.setItem = () => { throw new Error('Blocked write'); };
        await applyDeploymentOptions(unavailable, changed);
        assert.equal(unavailable.context.browserContext().sessionOnly, true);
        assert.equal(vm.runInContext('activeSource.' + draft, unavailable.context), 0);
        assert.match(unavailable.get('config-notice').textContent, /Could not clear incompatible duration preferences from browser storage/);
        assert.deepEqual(JSON.parse(unavailable.saved.get(key)), original);
        await applyDeploymentOptions(unavailable, config);
        assert.equal(vm.runInContext('activeSource.' + draft, unavailable.context), 0,
            'failed persistence cannot revive a discarded bound in this session');
        assert.match(unavailable.get('config-notice').textContent, /Could not clear incompatible duration preferences/);
        unavailable.context.localStorage.setItem = store;
        await applyDeploymentOptions(unavailable, config);
        assert.deepEqual(JSON.parse(unavailable.saved.get(key)), { interval: 10 },
            'a later writable storage operation repairs the saved record without saving session changes');
        const repaired = await boot({ config, initialStorage: unavailable.saved });
        assert.equal(vm.runInContext('activeSource.' + draft, repaired.context), 0);
        assert.equal(repaired.get('config-notice').hidden, true);

        const blocked = await boot({ config, initialStorage: seed, storageBlocked: true });
        assert.equal(blocked.context.browserContext().sessionOnly, true);
        await applyOptions(blocked, original, false);
        await applyDeploymentOptions(blocked, changed);
        assert.equal(vm.runInContext('activeSource.' + draft, blocked.context), 0);
        assert.deepEqual(JSON.parse(blocked.saved.get(key)), original);
        await applyOptions(blocked, { interval: 10 }, false);
        assert.doesNotMatch(blocked.get('config-notice').textContent, /incompatible duration preferences/);
    }
});

test('live filters reuse All Pics manifest records and keep the shuffle round on restore', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json' });
    const root = { path: '', files: [{ path: 'live.HEIC' }, { path: 'live.MOV', duration: 8 }], folders: ['Child'] };
    const index = { version: 1, root, chunks: { Child: { file: 'child.json' } } };
    const child = { path: 'Child', folders: [], files: [{ path: 'Child/clip.mp4', duration: 4.9 }] };
    const chunk = { version: 1, root: 'Child', directories: { Child: child } };
    let gets = 0;
    const app = await boot({ config, search: '?view=all&shuffle=1', fetchHandler: async url => {
        gets++;
        return { ok: true, json: async () => url.endsWith('/library.json') ? index : chunk };
    } });
    assert.equal(app.state().mediaFiles.length, 3);
    vm.runInContext('ensureShuffleHistory(); markShuffleSeen(mediaFiles.find(name => name.endsWith(".HEIC")))', app.context);
    await applyOptions(app, { hideLivePhotoCompanions: false, minVideoDurationSeconds: 5, maxVideoDurationSeconds: 7 });
    assert.deepEqual(app.state().mediaFiles.map(file => file.split('/').pop()), ['live.HEIC']);
    await applyOptions(app, { hideLivePhotoCompanions: true, minVideoDurationSeconds: 5, maxVideoDurationSeconds: 0 });
    assert.deepEqual(app.state().mediaFiles.map(file => file.split('/').pop()), ['live.HEIC']);
    assert.equal(vm.runInContext('shuffleRound.seen.has(mediaFiles[0])', app.context), true);
    await applyOptions(app, {});
    assert.equal(app.state().mediaFiles.length, 3);
    assert.equal(vm.runInContext('shuffleRound.remaining.length', app.context), 2);
    assert.equal(gets, 2, 'one manifest and one chunk for all three renders');
});

test('directory filters reuse original names and a fallback threshold applies again after Refresh', async () => {
    const app = await boot({ mediaEntries: ['photo.HEIC', 'photo.MOV'] });
    const count = app.requests.length;
    await applyOptions(app, { hideLivePhotoCompanions: true });
    assert.equal(app.state().mediaFiles.length, 1);
    await applyOptions(app, {});
    assert.equal(app.state().mediaFiles.length, 2);
    assert.equal(app.requests.length, count);

    let offline = true;
    const config = normalizeConfigCopy({ manifestPath: 'library.json', minVideoDurationSeconds: 5 });
    const fallback = await boot({ config, mediaEntries: ['short.mp4'], fetchHandler: async url => {
        if (new URL(url).pathname.endsWith('/library.json')) return offline ? { ok: false, status: 404 } : {
            ok: true, json: async () => ({ version: 1, chunks: {},
                root: { path: '', folders: [], files: [{ path: 'short.mp4', duration: 4.9 }] } })
        };
        return { ok: true, text: async () => '' };
    } });
    assert.match(fallback.get('scan-status').textContent, /without durations/);
    assert.equal(fallback.state().mediaFiles.length, 1);
    offline = false;
    await vm.runInContext('loadGallery({ forceCacheClear: true })', fallback.context);
    assert.equal(fallback.state().mediaFiles.length, 0);
    assert.doesNotMatch(fallback.get('scan-status').textContent, /without durations/);
    await applyOptions(fallback, { minVideoDurationSeconds: 0 });
    assert.equal(fallback.state().mediaFiles.length, 1);
    assert.equal(fallback.get('warning-overlay').style.display, 'none');
});

test('maximum duration survives directory fallback and reappears after Refresh without stale data', async () => {
    let offline = true;
    const config = normalizeConfigCopy({ manifestPath: 'library.json', maxVideoDurationSeconds: 120 });
    const app = await boot({ config, mediaEntries: ['long.mp4'], trackIntervals: true, fetchHandler: async url => {
        if (new URL(url).pathname.endsWith('/library.json')) return offline ? { ok: false, status: 404 } : {
            ok: true, json: async () => ({ version: 1, chunks: {},
                root: { path: '', folders: [], files: [{ path: 'long.mp4', duration: 120.01 }] } })
        };
        return { ok: true, text: async () => '' };
    } });
    assert.match(app.get('scan-status').textContent, /without durations/);
    assert.equal(app.state().mediaFiles.length, 1);
    offline = false;
    const load = app.context.loadGallery;
    let pending;
    app.context.loadGallery = options => { pending = load(options); return pending; };
    [...app.intervals.values()][0].fn();
    assert.ok(pending, 'the directory fallback timer starts a refresh');
    await pending;
    app.context.loadGallery = load;
    // Automatic refresh continues the directory fallback. Manual Refresh
    // revalidates the published index and applies its known durations.
    assert.equal(app.state().mediaFiles.length, 1);
    assert.match(app.get('scan-status').textContent, /without durations/);
    await app.get('btn-refresh-grid').listeners.click();
    assert.equal(app.state().mediaFiles.length, 0);
    assert.equal(app.get('warning-message').textContent, 'No media matches this source’s filters.');
    assert.equal(app.get('warning-server-help').hidden, true);
    await applyOptions(app, { maxVideoDurationSeconds: 0 });
    assert.equal(app.state().mediaFiles.length, 1);
    assert.equal(app.get('warning-overlay').style.display, 'none');
    await applyOptions(app, {});
    await app.get('btn-refresh-grid').listeners.click();
    assert.equal(app.state().mediaFiles.length, 0);
});

test('starting album changes survive reload without replacing explicit album links or breaking Back', async () => {
    const first = { ...shipped, defaults: { ...shipped.defaults, album: 'Old' } };
    const next = { ...first, defaults: { ...first.defaults, album: 'New' } };
    for (const query of ['?sort=filename-desc', '?album=Linked', '?album=']) {
        const app = await boot({ config: first, search: query });
        const expected = query.includes('album=') ? query.slice(7) : 'New';
        app.get('select-source').options = [];
        app.context.applyDeploymentDefaults(next);
        const url = new URL(app.historyCalls.replace.at(-1));
        assert.equal(url.search, query);
        const reloaded = await boot({ config: next, search: url.search, initialStorage: app.saved });
        assert.equal(reloaded.state().currentFolder, expected);
    }
    const app = await boot({ config: first });
    const state = app.context.window.history.state;
    await vm.runInContext("navigateToFolder('Other')", app.context);
    await app.windowListeners.popstate({ state });
    assert.equal(app.state().currentFolder, 'Old');
});

test('browser and deployment starting albums supersede generated navigation on reload', async () => {
    const config = { ...shipped, defaults: { ...shipped.defaults, album: 'Old' } };
    for (const scope of ['browser', 'deployment']) {
        for (const reloadFirst of [false, true]) {
            let app = await boot({ config, search: '?sort=oldest' });
            const reload = next => boot({ config: next, search: app.context.location.search,
                historyState: app.context.window.history.state, initialStorage: app.saved });
            await app.context.navigateToFolder('Trip');
            assert.equal(app.context.location.search, '?sort=oldest&album=Trip');
            if (reloadFirst) app = await reload(config);
            assert.equal(app.state().currentFolder, 'Trip');
            await applyOptions(app, { ...app.context.browserContext().preferences, interval: 10 });
            assert.equal(app.context.location.search, '?sort=oldest&album=Trip');
            let next = config;
            if (scope === 'browser') {
                await applyOptions(app, { interval: 10, album: 'New' });
            } else {
                next = { ...config, defaults: { ...config.defaults, album: 'New' } };
                app.get('select-source').options = [];
                app.context.applyDeploymentDefaults(next);
            }
            assert.equal(app.context.location.search, '?sort=oldest', scope);
            assert.equal(app.historyCalls.push.length, reloadFirst ? 0 : 1);
            const loaded = await reload(next);
            assert.equal(loaded.state().currentFolder, 'New', scope);
            assert.equal(loaded.state().slideshowInterval, 10);
        }
    }
});

test('session album respects explicit links including the root without navigating or rescanning', async () => {
    const config = { ...shipped, defaults: { ...shipped.defaults, album: 'Old' } };
    for (const album of ['Linked', '']) {
        const search = '?album=' + album + '&remember=0';
        const app = await boot({ config, search });
        const before = app.requests.length;
        assert.ok(await applyOptions(app, { album: 'SessionNew', interval: 10 }, false));
        assert.equal(app.state().currentFolder, album);
        assert.equal(app.state().slideshowInterval, 10);
        assert.equal(app.context.location.search, search);
        assert.equal(app.historyCalls.push.length, 0);
        assert.equal(app.requests.length, before);
    }
});

test('repeated session album choices keep a generated album URL separate from the displayed folder', async () => {
    const app = await boot({ search: '?remember=0' });
    await app.context.navigateToFolder('Trip');
    const search = app.context.location.search;
    assert.equal(new URLSearchParams(search).get('album'), 'Trip');
    const states = [];
    for (const album of ['New', 'Second', '']) {
        await applyOptions(app, { album }, false);
        assert.equal(app.state().currentFolder, album);
        assert.equal(app.context.location.search, search);
        assert.equal(Object.hasOwn(app.context.browserContext().overrides, 'album'), false);
        states.push(app.context.window.history.state);
    }
    for (const state of [states[1], states[0], states[1]]) {
        app.context.window.history.state = state;
        await app.windowListeners.popstate({ state });
        assert.equal(app.state().currentFolder, state.folderFrameAlbum);
        assert.equal(Object.hasOwn(app.context.browserContext().overrides, 'album'), false);
    }
    const reload = await boot({ search, historyState: states[1] });
    assert.equal(reload.state().currentFolder, 'Trip');
    await applyOptions(reload, { album: 'Third' }, false);
    assert.equal(reload.state().currentFolder, 'Third');
    const link = await boot({ search });
    await applyOptions(link, { album: 'Third' }, false);
    assert.equal(link.state().currentFolder, 'Trip');
});

test('session album applies immediately through navigation with no preference write or extra scan', async () => {
    const config = { ...shipped, defaults: { ...shipped.defaults, album: 'Old' } };
    for (const options of [{ search: '?remember=0' }, { storageBlocked: true }]) {
        const app = await boot({ config, ...options });
        const landing = app.context.window.history.state;
        const before = app.requests.length;
        await applyOptions(app, { album: 'New', sort: 'filename-desc' }, false);
        assert.equal(app.state().currentFolder, 'New');
        assert.equal(app.requests.length - before, 1);
        assert.equal(app.historyCalls.push.length, 1);
        assert.equal(app.context.location.search, options.search ?? '');
        const reloaded = await boot({ config, ...options, initialStorage: app.saved,
            historyState: app.context.window.history.state });
        assert.equal(reloaded.state().currentFolder, 'Old');
        assert.equal(app.saved.has(vm.runInContext('preferenceKey', app.context)), false);
        const changed = app.context.window.history.state;
        await app.windowListeners.popstate({ state: landing });
        assert.equal(app.state().currentFolder, 'Old');
        await app.windowListeners.popstate({ state: changed });
        assert.equal(app.state().currentFolder, 'New');
    }
});

test('filter edits reapply both rules to failed All Pics subtrees including previously hidden media', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest',
        hideLivePhotoCompanions: true, minVideoDurationSeconds: 5, maxVideoDurationSeconds: 120 });
    const index = { version: 1, root: { path: '', folders: ['Child'], files: [{ path: 'root.jpg', mtime: 20 }] },
        chunks: { Child: { file: 'child.json' } } };
    const child = { path: 'Child', folders: [], files: [
        { path: 'Child/kept.jpg', mtime: 10 }, { path: 'Child/live.HEIC', mtime: 30 },
        { path: 'Child/live.MOV', mtime: 40, duration: 8 }, { path: 'Child/short.mp4', mtime: 50, duration: 3 },
        { path: 'Child/long.mp4', mtime: 60, duration: 121 }
    ] };
    let failing = false;
    const app = await boot({ config, search: '?view=all&sort=oldest', fetchHandler: async url => {
        if (new URL(url).pathname.endsWith('/library.json')) return { ok: true, json: async () => index };
        if (failing) return { ok: false, status: 503 };
        return { ok: true, json: async () => ({ version: 1, root: 'Child', directories: { Child: child } }) };
    } });
    const files = () => app.state().mediaFiles.map(url => url.split('/').pop());
    const refresh = () => app.get('btn-refresh-grid').listeners.click();
    const visible = ['kept.jpg', 'root.jpg', 'live.HEIC'];
    assert.deepEqual(files(), visible);
    failing = true;
    await refresh();
    assert.deepEqual(files(), visible);
    await applyOptions(app, { hideLivePhotoCompanions: false });
    assert.deepEqual(files(), [...visible, 'live.MOV']);
    await applyOptions(app, { minVideoDurationSeconds: 0 });
    assert.deepEqual(files(), [...visible, 'short.mp4']);
    await applyOptions(app, { minVideoDurationSeconds: 12 });
    assert.deepEqual(files(), visible);
    await refresh();
    await applyOptions(app, { hideLivePhotoCompanions: false, minVideoDurationSeconds: 0 });
    assert.deepEqual(files(), [...visible, 'live.MOV', 'short.mp4']);
    assert.equal(vm.runInContext('persistentVideoDurations.get(mediaFiles.at(-1))', app.context), 3);
    await applyOptions(app, { hideLivePhotoCompanions: false, minVideoDurationSeconds: 0, maxVideoDurationSeconds: 0 });
    assert.deepEqual(files(), [...visible, 'live.MOV', 'short.mp4', 'long.mp4']);
    assert.equal(vm.runInContext('persistentVideoDurations.get(mediaFiles.at(-1))', app.context), 121);
    await applyOptions(app, { hideLivePhotoCompanions: false, minVideoDurationSeconds: 0, maxVideoDurationSeconds: 120 });
    assert.deepEqual(files(), [...visible, 'live.MOV', 'short.mp4']);
    assert.equal(app.get('scan-failures').hidden, false);
    failing = false;
    child.files = [];
    await refresh();
    assert.deepEqual(files(), ['root.jpg']);
    await applyOptions(app, {});
    assert.deepEqual(files(), ['root.jpg']);
});

// Use the real Options handlers with a small DOM stand-in so navigation and
// draft persistence regressions run in the regular Node suite.
async function openOptionsFixture(config, options = {}) {
    let hooks;
    const app = await boot({ ...options, config, optionsApi: { init(value) { hooks = value; } } });
    app.get('select-source').options = [];
    let focused = null, clipboardText;
    class Element {
        constructor(tag = 'div') {
            this.tag = tag; this.children = []; this.attributes = {}; this.value = ''; this.hidden = false;
        }
        append(...children) { this.children.push(...children); }
        prepend(...children) { this.children.unshift(...children); }
        replaceChildren(...children) { this.children = children; }
        add(option) { this.append(option); }
        setAttribute(name, value) { this.attributes[name] = String(value); }
        removeAttribute(name) { delete this.attributes[name]; }
        get value() { return this._value; }
        set value(value) { this._value = String(value); }
        get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
        find(predicate) {
            for (const child of this.children) {
                if (predicate(child)) return child;
                const match = child.find(predicate);
                if (match) return match;
            }
            return null;
        }
        querySelector(selector) {
            return this.find(node => selector === '[aria-invalid=true]' ? node.attributes['aria-invalid'] === 'true' :
                selector.startsWith('.') ? node.className === selector.slice(1) : node.tag === selector);
        }
        focus() { focused = this.id; }
        getClientRects() { return [1]; }
        showModal() { this.open = true; }
        close() { this.open = false; this.onclose?.(); }
    }
    const ids = ['dialog', 'rail', 'picker', 'content', 'save', 'status', 'reload', 'restore', 'browser',
        'deployment', 'heading', 'summary', 'fields', 'scope', 'cancel', 'close'];
    const elements = new Map(ids.map(id => {
        const element = new Element();
        element.id = 'options-' + id;
        return [element.id, element];
    }));
    for (const id of ['btn-edit-config', 'btn-warning-options', 'btn-grid-options']) {
        const button = new Element('button');
        button.id = id; elements.set(id, button);
    }
    const get = id => elements.get(id) || elements.get('options-dialog').find(node => node.id === id);
    const byId = id => get('options-' + id);
    const shell = new Element();
    shell.className = 'options-shell';
    byId('dialog').append(shell);
    shell.append(byId('fields'));
    const runtime = JSON.parse(JSON.stringify(config));
    let revision = 0;
    const remote = () => ({ revision: String(revision), runtime, saved: runtime, managed: {} });
    const context = vm.createContext({
        window: { FolderFrameSettings: api, confirm: () => true }, location: { href: base },
        navigator: { clipboard: { writeText: async text => { clipboardText = text; } } },
        document: { getElementById: get, createElement: tag => new Element(tag) },
        Option: class extends Element { constructor(text, value) { super('option'); this.textContent = text; this.value = value; } },
        AbortController, setTimeout, clearTimeout,
        fetch: async (url, request) => {
            if (url.endsWith('/hidden-files')) return app.context.fetch(url, request);
            if (request.method === 'POST') {
                for (const [group, changes] of Object.entries(JSON.parse(request.body).changes)) {
                    const target = group.startsWith('sources.') ? runtime.sources.find(source => 'sources.' + source.id === group)
                        : (runtime[group] ||= {});
                    for (const [key, value] of Object.entries(changes)) {
                        if (value === null) delete target[key];
                        else target[key] = value;
                    }
                }
                revision++;
            }
            const value = url.endsWith('capabilities') ? { configEditor: true, hiddenFiles: true } : remote();
            return { ok: true, json: async () => JSON.parse(JSON.stringify(value)) };
        }
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../options.js'), 'utf8'), context);
    app.context.testOptions = context.window.FolderFrameOptions.init(hooks);
    vm.runInContext("if (typeof hiddenOptions !== 'undefined') hiddenOptions = testOptions", app.context);
    const open = () => get('btn-edit-config').onclick({ currentTarget: get('btn-edit-config') });
    const field = (group, key) => get('option-' + group + '-' + key);
    const edit = (group, key, value) => {
        const input = field(group, key);
        input.value = String(value);
        if (input.tag === 'select') input.onchange();
        else input.oninput();
    };
    const navigate = (section, mobile) => {
        if (mobile) {
            byId('picker').value = section;
            byId('picker').onchange();
        } else {
            byId('rail').children.find(button => button.textContent === section).onclick();
        }
    };
    return { app, open, byId, field, edit, navigate, focused: () => focused, copied: () => clipboardText };
}


test('hidden item paths preserve literal names, separate path types and preview ambiguous imports', () => {
    const document = { version: 1, sources: { photos: {
        files: ['Vacation/100% #é.JPG', 'Vacation/100% #é.JPG', 'A/%252e.jpg'],
        folders: ['Vacation/Outtakes', 'Screenshots']
    } } };
    const paths = api.hiddenDocument(document).get('photos');
    assert.deepEqual(api.hiddenItemLists(paths), {
        files: ['Vacation/100% #é.JPG', 'A/%252e.jpg'], folders: ['Vacation/Outtakes', 'Screenshots']
    });
    assert.equal(api.hiddenFileUrl({ url: 'https://example.test/photos/' }, 'Vacation/100% #é.JPG'),
        'https://example.test/photos/Vacation/100%25%20%23%C3%A9.JPG');
    const known = new Set(['Vacation/IMG.jpg', 'Family/IMG.jpg', 'One/DSC.jpg']);
    const review = api.reviewHiddenPaste(' Vacation / odd %.jpg\r\nScreenshots/\r\nVacation\\Outtakes\\\nIMG.jpg\nDSC.jpg\nnone.jpg\n../bad.jpg\nC:\\bad.jpg\n/\nDSC.jpg\n', known);
    assert.deepEqual([...review.paths], [' Vacation / odd %.jpg', 'Screenshots/', 'Vacation/Outtakes/', 'One/DSC.jpg']);
    assert.deepEqual(review.ambiguous, [{ name: 'IMG.jpg', paths: ['Vacation/IMG.jpg', 'Family/IMG.jpg'] }]);
    assert.deepEqual(review.unresolved, ['none.jpg']);
    assert.deepEqual(review.invalid, ['../bad.jpg', 'C:\\bad.jpg', '/']);
    for (const path of ['/', '../bad', 'A//B.jpg', '/A.jpg', 'A/./B.jpg', 'C:/absolute.jpg', 'A/\ud800.jpg']) {
        assert.throws(() => api.hiddenItemPath(path));
    }
    assert.throws(() => api.hiddenDocument({ version: 2, sources: {} }));
    assert.throws(() => api.hiddenDocument({ version: 1, sources: { a: ['old'] } }));
    assert.equal(normalize({ sources: [{ id: 'p', label: 'P', path: 'photos/' }] }).sources[0].allowHide, false);
});

function typedHidden(files = [], folders = []) {
    return { version: 1, sources: { photos: { files, folders } } };
}

function hiddenAlbumFixture() {
    const folders = ['Vacation', 'Vacation 2025'];
    const root = { path: '', files: [{ path: 'root.jpg' }], folders };
    const records = {
        Vacation: { Vacation: { path: 'Vacation', files: [{ path: 'Vacation/Duplicate.jpg' }], folders: ['Outtakes'] },
            'Vacation/Outtakes': { path: 'Vacation/Outtakes', files: [{ path: 'Vacation/Outtakes/new.mp4', duration: 30 }], folders: [] } },
        'Vacation 2025': { 'Vacation 2025': {
            path: 'Vacation 2025', files: [{ path: 'Vacation 2025/Duplicate.jpg' }, { path: 'Vacation 2025/100% #é.JPG' }], folders: []
        } }
    };
    const index = { version: 1, root, chunks: { Vacation: { file: 'vacation.json' }, 'Vacation 2025': { file: 'sibling.json' } } };
    let failVacation = false;
    return {
        fail(value) { failVacation = value; },
        fetchHandler: async url => {
            const pathname = new URL(url).pathname;
            if (pathname.endsWith('/vacation.json') && failVacation) return { ok: false, status: 503 };
            const folder = pathname.endsWith('/vacation.json') ? 'Vacation' : 'Vacation 2025';
            return { ok: true, json: async () => pathname.endsWith('/library.json') ? index
                : { version: 1, root: folder, directories: records[folder] } };
        }
    };
}

test('shared folder exclusions prune recursive manifest discovery and direct hidden album URLs', async () => {
    const { fetchHandler } = hiddenAlbumFixture();
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest', allowHide: false });
    const hiddenDocument = typedHidden(['Vacation 2025/100% #é.JPG'], ['Vacation']);
    const app = await boot({ config, search: '?view=all', fetchHandler, hiddenDocument });
    const names = Array.from(app.state().mediaFiles, url => decodeURIComponent(url.split('/photos/')[1]));
    assert.deepEqual(names, ['Vacation 2025/Duplicate.jpg', 'root.jpg']);
    assert.equal(app.requests.some(url => url.endsWith('/vacation.json')), false);
    const direct = await boot({ config, search: '?album=Vacation/Outtakes', fetchHandler, hiddenDocument });
    assert.equal(direct.state().mediaFiles.length, 0);
    assert.equal(direct.get('warning-title').textContent, 'Folder Is Hidden');
    assert.equal(direct.get('btn-warning-hidden').hidden, true, 'editing can be disabled without revealing content');
    assert.equal(direct.requests.some(url => url.endsWith('/vacation.json')), false);
});

test('replacement startup scans wait for the shared exclusions before opening any manifest listings', async () => {
    const { fetchHandler } = hiddenAlbumFixture();
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest' });
    let publish, startRead, reads = 0;
    const loading = new Promise(resolve => { startRead = resolve; });
    const held = new Promise(resolve => { publish = resolve; });
    const app = await boot({ config, fetchHandler, hiddenDocument: () => { reads++; startRead(); return held; },
        duringStartup: async ({ get, requests }) => {
            await loading;
            const replacement = get('btn-view-mode').listeners.click();
            await new Promise(setImmediate);
            const premature = requests.some(url => url.endsWith('/library.json') || url.endsWith('/vacation.json'));
            publish(typedHidden(['root.jpg'], ['Vacation']));
            await replacement;
            assert.equal(premature, false);
        }
    });
    assert.equal(reads, 1);
    assert.equal(app.state().galleryViewMode, 'all');
    assert.equal(app.state().mediaFiles.length, 2);
    assert.ok(app.state().mediaFiles.every(url => url.includes('/Vacation%202025/')));
    assert.equal(app.requests.some(url => url.endsWith('/vacation.json')), false);
});

test('shared Hide offers Undo only for a new exclusion and uses the acknowledged revision', async () => {
    const config = normalizeConfigCopy({ allowHide: true });
    const names = new Set();
    const posts = [];
    let revision = 0;
    const snapshot = () => ({ ...typedHidden([...names]), revision: String(revision) });
    const app = await boot({ config, mediaEntries: ['A.jpg', 'B.jpg'], search: '?autoplay=1',
        fetchHandler: async (url, request) => {
            if (url.endsWith('/capabilities')) return { ok: true, json: async () => ({ hiddenFiles: true }) };
            if (!url.endsWith('/hidden-files')) return { ok: true, text: async () => '' };
            if (!request.body) return { ok: true, json: async () => snapshot() };
            const payload = JSON.parse(request.body);
            posts.push(payload);
            if (payload.revision !== String(revision)) {
                return { ok: false, status: 409, json: async () => ({ error: 'Hidden files changed elsewhere.' }) };
            }
            const { add, remove } = payload.changes.photos;
            const created = add.filter(path => !names.has(path));
            for (const path of created) names.add(path);
            if (created.length || remove.some(path => names.delete(path))) revision++;
            return { ok: true, json: async () => ({ ...snapshot(), added: { photos: created } }) };
        }
    });
    const openShared = async () => {
        app.get('btn-hide-media').listeners.click();
        await new Promise(setImmediate);
        assert.equal(app.get('hide-scope').hidden, false);
        app.get('hide-scope-all').checked = true;
    };
    await openShared();
    names.add('A.jpg'); revision++;
    await app.get('btn-hide-confirm').onclick();
    assert.equal(app.get('btn-hidden-undo').hidden, true);
    assert.deepEqual([...names], ['A.jpg']);

    await openShared();
    await app.get('btn-hide-confirm').onclick();
    assert.equal(app.get('btn-hidden-undo').hidden, false);
    const acknowledged = String(revision);
    // Another device restores and hides B while the same text list remains in effect.
    revision += 2;
    await app.get('btn-hidden-undo').onclick();
    assert.equal(posts.at(-1).revision, acknowledged);
    assert.match(app.get('hidden-feedback-text').textContent, /changed elsewhere/);
    assert.deepEqual([...names], ['A.jpg', 'B.jpg']);
});

function browserHiddenRecord(files = [], folders = []) {
    return JSON.stringify({ version: 1, files, folders });
}

test('Refresh and storage events reconcile browser exclusions without adopting other storage scopes', async () => {
    const config = normalizeConfigCopy({ allowHide: true });
    const mediaEntries = ['A.jpg', 'B.jpg', 'C.jpg'];
    const app = await boot({ config, mediaEntries });
    const key = vm.runInContext('hiddenStorage(activeSource).key', app.context);
    const names = () => app.state().mediaFiles.map(file => file.split('/').pop());
    const event = key => app.windowListeners.storage({ key, storageArea: app.context.localStorage });
    app.saved.set(key, browserHiddenRecord(['A.jpg']));
    await app.get('btn-refresh-grid').listeners.click();
    assert.deepEqual(names(), ['B.jpg', 'C.jpg']);
    app.saved.set(key, browserHiddenRecord(['B.jpg']));
    await event('folderframe.hidden:unrelated');
    assert.deepEqual(names(), ['B.jpg', 'C.jpg']);
    await event(key);
    assert.deepEqual(names(), ['A.jpg', 'C.jpg']);

    await vm.runInContext("saveBrowserHidden(activeSource, {add:['C.jpg'],remove:[]}, true)", app.context);
    app.saved.set(key, browserHiddenRecord(['A.jpg']));
    await event(key);
    assert.deepEqual(names(), ['B.jpg'], 'session edits layer over updated persisted exclusions');
    assert.equal(app.saved.get(key), browserHiddenRecord(['A.jpg']));
    const session = await boot({ config, mediaEntries, search: '?remember=0', initialStorage: app.saved });
    await session.get('btn-refresh-grid').listeners.click();
    assert.equal(session.state().mediaFiles.length, 3);
    assert.equal(session.saved.get(key), app.saved.get(key));
});

for (const deliverEvents of [true, false]) {
    test(`browser Undo preserves a newer hide ${deliverEvents ? 'after storage events' : 'before storage events arrive'}`, async () => {
        const config = normalizeConfigCopy({ allowHide: true });
        const mediaEntries = ['A.jpg', 'B.jpg'];
        const first = await boot({ config, mediaEntries, search: '?autoplay=1' });
        first.get('btn-hide-media').listeners.click();
        await first.get('btn-hide-confirm').onclick();
        assert.equal(first.get('btn-hidden-undo').hidden, false);
        const key = vm.runInContext('hiddenStorage(activeSource).key', first.context);
        const original = first.saved.get(key);
        const second = await boot({ config, mediaEntries, initialStorage: first.saved });
        const syncStorage = async () => {
            first.saved.set(key, second.saved.get(key));
            if (deliverEvents) await first.windowListeners.storage({ key, storageArea: first.context.localStorage });
        };
        await vm.runInContext("saveBrowserHidden(activeSource, {add:[],remove:['A.jpg']})", second.context);
        await syncStorage();
        await vm.runInContext("saveBrowserHidden(activeSource, {add:['A.jpg'],remove:[]})", second.context);
        await syncStorage();
        const newer = second.saved.get(key);

        await first.get('btn-hidden-undo').onclick();
        assert.equal(first.saved.get(key), newer, 'Undo leaves the newer saved exclusion intact');
        assert.match(first.get('hidden-feedback-text').textContent, /changed.+cannot be undone/i);
        assert.notEqual(newer, original, 'identical lists from separate writes have distinct revisions');
        const reloaded = await boot({ config, mediaEntries, initialStorage: first.saved });
        assert.deepEqual(reloaded.state().mediaFiles.map(url => url.split('/').pop()), ['B.jpg']);
    });
}

test('browser Undo can still restore a newly hidden item in session-only mode', async () => {
    const app = await boot({ config: normalizeConfigCopy({ allowHide: true }),
        search: '?remember=0&autoplay=1', mediaEntries: ['A.jpg', 'B.jpg'] });
    app.get('btn-hide-media').listeners.click();
    await app.get('btn-hide-confirm').onclick();
    assert.deepEqual(app.state().mediaFiles.map(url => url.split('/').pop()), ['B.jpg']);
    await app.get('btn-hidden-undo').onclick();
    assert.deepEqual(app.state().mediaFiles.map(url => url.split('/').pop()), ['A.jpg', 'B.jpg']);
    assert.equal([...app.saved.keys()].some(key => key.startsWith('folderframe.hidden:')), false);
});

test('Hidden Items lists, exports, and saves only the current scope while marking overlapping hides', async () => {
    let shared = { ...typedHidden(['Both.jpg', 'Shared.jpg'], ['Trip']), revision: 'original' };
    const posts = [];
    const fixture = await openOptionsFixture(normalizeConfigCopy({ allowHide: true }), {
        mediaEntries: ['Both.jpg', 'Shared.jpg', 'Local.jpg'],
        hiddenDocument: shared,
        fetchHandler: async (url, options) => {
            if (!url.endsWith('/hidden-files')) return { ok: true, text: async () => '' };
            if (options.method === 'POST') {
                posts.push(JSON.parse(options.body));
                shared = { ...typedHidden(['Both.jpg'], ['Trip']), revision: 'updated' };
            }
            return { ok: true, json: async () => shared };
        }
    });
    const { app, byId } = fixture;
    const key = vm.runInContext('hiddenStorage(activeSource).key', app.context);
    app.saved.set(key, browserHiddenRecord(['Both.jpg', 'Local.jpg', 'Trip/Inside.jpg', 'Trip 2025/Outside.jpg']));
    await app.get('btn-refresh-grid').listeners.click();
    await fixture.open();
    fixture.navigate('Hidden Items');
    const rows = () => byId('fields').find(node => node.className === 'hidden-list').children;
    const rowPaths = () => rows().filter(node => node.className === 'hidden-item-row')
        .map(node => node.children[0].attributes['aria-label'].slice('Select '.length));
    const row = path => rows().find(node => node.children[0]?.attributes['aria-label'] === 'Select ' + path);
    const action = label => byId('fields').find(node => node.tag === 'button' && node.textContent === label);
    const sharedMark = path => row(path).find(node => node.tag === 'small' && node.textContent.includes('Also hidden on all devices'));
    const unhide = path => row(path).find(node => node.textContent === 'Unhide').onclick();

    assert.deepEqual(rowPaths(), ['Both.jpg', 'Local.jpg', 'Trip 2025/Outside.jpg', 'Trip/Inside.jpg']);
    assert.ok(sharedMark('Both.jpg'));
    assert.ok(sharedMark('Trip/Inside.jpg'));
    assert.equal(sharedMark('Trip 2025/Outside.jpg'), null);
    await action('Copy entire list').onclick();
    assert.deepEqual(fixture.copied().split('\n'), rowPaths());
    unhide('Both.jpg');
    await byId('save').onclick();
    assert.deepEqual(JSON.parse(app.saved.get(key)).files, ['Local.jpg', 'Trip/Inside.jpg', 'Trip 2025/Outside.jpg']);
    assert.equal(app.state().mediaFiles.some(url => url.endsWith('/Both.jpg')), false);
    assert.deepEqual(posts, []);

    byId('deployment').onclick();
    await new Promise(setImmediate);
    assert.deepEqual(rowPaths(), ['Both.jpg', 'Shared.jpg', 'Trip/']);
    await action('Copy entire list').onclick();
    assert.deepEqual(fixture.copied().split('\n'), rowPaths());
    const before = app.saved.get(key);
    unhide('Shared.jpg');
    await byId('save').onclick();
    assert.deepEqual(posts, [{ revision: 'original', changes: { photos: { add: [], remove: ['Shared.jpg'] } } }]);
    assert.equal(app.saved.get(key), before);
    assert.ok(app.state().mediaFiles.some(url => url.endsWith('/Shared.jpg')));
});

test('Hidden Items keeps browser drafts when storage changes in another tab', async () => {
    const fixture = await openOptionsFixture(normalizeConfigCopy({ allowHide: true }), { mediaEntries: ['A.jpg', 'B.jpg'] });
    const { app, byId } = fixture;
    const key = vm.runInContext('hiddenStorage(activeSource).key', app.context);
    app.saved.set(key, browserHiddenRecord(['A.jpg']));
    await app.get('btn-refresh-grid').listeners.click();
    await fixture.open();
    fixture.navigate('Hidden Items');
    const field = text => byId('fields').find(node => node.textContent === text && node.tag === 'button');
    field('Unhide all').onclick();
    assert.equal(byId('save').disabled, false);
    app.saved.set(key, browserHiddenRecord(['A.jpg', 'B.jpg']));
    await app.windowListeners.storage({ key, storageArea: app.context.localStorage });
    assert.equal(byId('save').disabled, false);
    await byId('save').onclick();
    assert.deepEqual(JSON.parse(app.saved.get(key)).files, ['B.jpg']);
    assert.equal(app.state().mediaFiles.length, 1);
    assert.match(app.state().mediaFiles[0], /A\.jpg$/);
});

test('TV mode keeps both scopes of Hidden Items read-only while applying existing exclusions', async () => {
    const config = normalizeConfigCopy({ allowHide: true });
    let posts = 0;
    const shared = { ...typedHidden(['A.jpg']), revision: 'one' };
    const fixture = await openOptionsFixture(config, { search: '?tv=1&autoplay=0', mediaEntries: ['A.jpg', 'B.jpg'],
        hiddenDocument: shared, fetchHandler: async (url, options) => {
            if (options.method === 'POST') posts++;
            return { ok: true, text: async () => '', json: async () => shared };
        }
    });
    const { app, byId } = fixture;
    assert.equal(vm.runInContext('tvModeEnabled', app.context), true);
    assert.ok(!app.state().mediaFiles.some(file => file.endsWith('/A.jpg')));
    await fixture.open();
    fixture.navigate('Hidden Items');
    const note = () => byId('fields').find(node => node.tag === 'p' && /read-only in this mode/.test(node.textContent));
    assert.ok(note());
    assert.equal(byId('save').disabled, true);
    byId('deployment').onclick();
    await new Promise(setImmediate);
    assert.ok(note());
    assert.equal(byId('save').disabled, true);
    await assert.rejects(vm.runInContext("saveSharedHidden('one',{photos:{add:['B.jpg']}})", app.context), /read-only/);
    await assert.rejects(vm.runInContext("saveBrowserHidden(activeSource,{add:['B.jpg'],remove:[]})", app.context), /read-only/);
    assert.equal(posts, 0);
});

test('missing optional hidden JSON served as HTML is quiet until a valid shared list was loaded', async () => {
    const shell = '<!DOCTYPE html><html><title>FolderFrame</title></html>';
    let shared = shell;
    const app = await boot({ hiddenDocument: () => shared, mediaEntries: ['A.jpg', 'B.jpg'] });
    assert.ok(!app.get('hidden-feedback-text').textContent);
    await app.get('btn-refresh-grid').listeners.click();
    assert.ok(!app.get('hidden-feedback-text').textContent);
    shared = '{not-json}';
    await app.get('btn-refresh-grid').listeners.click();
    assert.match(app.get('hidden-feedback-text').textContent, /could not be read/);
    shared = typedHidden(['A.jpg']);
    await app.get('btn-refresh-grid').listeners.click();
    shared = shell;
    app.get('hidden-feedback-text').textContent = '';
    await app.get('btn-refresh-grid').listeners.click();
    assert.match(app.get('hidden-feedback-text').textContent, /could not be read/);
    assert.equal(app.state().mediaFiles.length, 1);
    assert.match(app.state().mediaFiles[0], /B\.jpg$/);
});

test('browser folder and file exclusions persist independently, survive preference restore and keep shared exclusions', async () => {
    const { fetchHandler } = hiddenAlbumFixture();
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest', allowHide: true });
    config.sources.push({ id: 'archive', label: 'Archive', path: 'archive/', allowHide: true });
    const shared = typedHidden(['Vacation 2025/Duplicate.jpg']);
    const app = await boot({ config, search: '?view=all', fetchHandler, hiddenDocument: shared });
    const change = async (add, remove = []) => {
        app.context.hiddenTestEdits = { add, remove };
        await vm.runInContext('saveBrowserHidden(activeSource, hiddenTestEdits)', app.context);
    };
    await change(['Vacation/', 'Vacation/Outtakes/', 'Vacation/Duplicate.jpg']);
    let files = () => Array.from(app.state().mediaFiles, url => decodeURIComponent(url.split('/photos/')[1]));
    assert.deepEqual(files(), ['Vacation 2025/100% #é.JPG', 'root.jpg']);
    const [key] = [...app.saved.keys()].filter(key => key.startsWith('folderframe.hidden:'));
    const { revision, ...saved } = JSON.parse(app.saved.get(key));
    assert.ok(revision);
    assert.deepEqual(saved, { version: 1, files: ['Vacation/Duplicate.jpg'], folders: ['Vacation', 'Vacation/Outtakes'] });
    await change([], ['Vacation/']);
    assert.deepEqual(files(), ['Vacation 2025/100% #é.JPG', 'root.jpg']);
    await applyOptions(app, {});
    assert.ok(app.saved.has(key));
    const reloaded = await boot({ config, search: '?view=all', fetchHandler, hiddenDocument: shared, initialStorage: app.saved });
    assert.deepEqual(Array.from(reloaded.state().mediaFiles, url => decodeURIComponent(url.split('/photos/')[1])),
        ['Vacation 2025/100% #é.JPG', 'root.jpg']);
    assert.equal(vm.runInContext('hiddenLibrary(galleryConfig.sources[1]).browser.size', reloaded.context), 0);
    await change([], ['Vacation/Outtakes/']);
    assert.ok(files().includes('Vacation/Outtakes/new.mp4'));
    assert.ok(!files().includes('Vacation/Duplicate.jpg'));
    assert.ok(!files().includes('Vacation 2025/Duplicate.jpg'));
});

test('hidden items never return through failed subtree recovery and retain raw files for unhide', async () => {
    const fixture = hiddenAlbumFixture();
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest', allowHide: true });
    const app = await boot({ config, search: '?view=all', fetchHandler: fixture.fetchHandler });
    await vm.runInContext("saveBrowserHidden(activeSource, {add:['Vacation/Duplicate.jpg'],remove:[]})", app.context);
    fixture.fail(true);
    await vm.runInContext('loadGallery({forceCacheClear:true})', app.context);
    assert.equal(app.get('scan-failures').hidden, false);
    assert.ok(app.state().mediaFiles.some(file => file.includes('/Outtakes/')));
    assert.ok(!app.state().mediaFiles.some(file => file.includes('/Vacation/Duplicate.jpg')));
    await vm.runInContext("saveBrowserHidden(activeSource, {add:[],remove:['Vacation/Duplicate.jpg']})", app.context);
    assert.ok(app.state().mediaFiles.some(file => file.includes('/Vacation/Duplicate.jpg')));
});

test('hide viewer callbacks advance active slideshows, reconcile Shuffle, support Undo and stop at the last item', async () => {
    const config = normalizeConfigCopy({ allowHide: true });
    const app = await boot({ config, search: '?autoplay=1&shuffle=1', mediaEntries: ['A.jpg', 'B.mp4'] });
    const [first] = app.state().mediaFiles;
    app.get('btn-hide-media').listeners.click();
    assert.equal(app.get('hide-item-name').textContent, 'A.jpg');
    await app.get('btn-hide-confirm').onclick();
    assert.equal(app.state().slideshowPlaying, true);
    assert.equal(app.state().mediaFiles.length, 1);
    assert.equal(app.state().mediaFiles[0].endsWith('/B.mp4'), true);
    assert.equal(vm.runInContext('shuffleHistory.includes(' + JSON.stringify(first) + ')', app.context), false);
    await app.get('btn-hidden-undo').onclick();
    assert.equal(app.state().mediaFiles.length, 2);
    app.get('btn-hide-media').listeners.click();
    await app.get('btn-hide-confirm').onclick();
    app.get('btn-hide-media').listeners.click();
    await app.get('btn-hide-confirm').onclick();
    assert.equal(app.state().mediaFiles.length, 0);
    assert.equal(app.state().slideshowPlaying, false);
    assert.equal(app.get('warning-message').textContent, 'All media in this folder is hidden.');
});

test('manual still hiding preserves companion pairing and respects both duration boundaries', async () => {
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest', allowHide: true,
        hideLivePhotoCompanions: true, minVideoDurationSeconds: 10, maxVideoDurationSeconds: 40 });
    const index = { version: 1, root: { path: '', folders: [], files: [{ path: 'A.HEIC' }, { path: 'A.MOV', duration: 20 },
        { path: 'short.mp4', duration: 5 }, { path: 'long.mp4', duration: 45 }, { path: 'valid.mp4', duration: 40 }] }, chunks: {} };
    const app = await boot({ config, fetchHandler: async () => ({ ok: true, json: async () => index }) });
    await vm.runInContext("saveBrowserHidden(activeSource, {add:['A.HEIC'],remove:[]})", app.context);
    assert.deepEqual(Array.from(app.state().mediaFiles, url => url.split('/').pop()), ['valid.mp4']);
    await vm.runInContext("saveBrowserHidden(activeSource, {add:[],remove:['A.HEIC']})", app.context);
    await vm.runInContext("removeConfirmedMedia(mediaUrlFor('A.HEIC'))", app.context);
    assert.deepEqual(Array.from(app.state().mediaFiles, url => url.split('/').pop()), ['A.MOV', 'valid.mp4']);
});

test('hidden browser writes fail without changing visibility and support explicit session-only recovery', async () => {
    const config = normalizeConfigCopy({ allowHide: true });
    const app = await boot({ config, storageWriteBlocked: true, mediaEntries: ['photo.jpg'] });
    const attempt = "saveBrowserHidden(activeSource,{add:['photo.jpg'],remove:[]}";
    await assert.rejects(vm.runInContext(attempt + ')', app.context), /for this session/);
    assert.equal(app.state().mediaFiles.length, 1);
    await vm.runInContext(attempt + ',true)', app.context);
    assert.equal(app.state().mediaFiles.length, 0);
    assert.equal([...app.saved.keys()].some(key => key.startsWith('folderframe.hidden:')), false);
    const disabled = await boot({ config, search: '?remember=0', mediaEntries: ['photo.jpg'] });
    await vm.runInContext(attempt + ')', disabled.context);
    assert.equal(disabled.state().mediaFiles.length, 0);
    assert.equal([...disabled.saved.keys()].some(key => key.startsWith('folderframe.hidden:')), false);
});


test('shared hidden refresh changes directory results and retains the last valid list after corruption', async () => {
    let shared = typedHidden(['A.jpg']);
    const app = await boot({ config: normalizeConfigCopy({ allowHide: true }), trackIntervals: true,
        mediaEntries: ['A.jpg', 'B.mp4'], hiddenDocument: () => shared });
    const names = () => Array.from(app.state().mediaFiles, file => file.split('/').pop());
    assert.deepEqual(names(), ['B.mp4']);
    shared = { version: 2, sources: {} };
    await app.get('btn-refresh-grid').listeners.click();
    assert.deepEqual(names(), ['B.mp4']);
    assert.match(app.get('hidden-feedback-text').textContent, /could not be read/);
    shared = typedHidden(['B.mp4']);
    const load = app.context.loadGallery;
    let pending;
    app.context.loadGallery = options => { pending = load(options); return pending; };
    [...app.intervals.values()][0].fn();
    assert.ok(pending);
    await pending;
    app.context.loadGallery = load;
    assert.deepEqual(names(), ['A.jpg']);
    shared = typedHidden();
    await app.get('btn-refresh-grid').listeners.click();
    assert.deepEqual(names(), ['A.jpg', 'B.mp4']);
});

test('album covers and counts use the visible files and preserve remaining sibling folders', async () => {
    const { fetchHandler } = hiddenAlbumFixture();
    const config = normalizeConfigCopy({ manifestPath: 'library.json', discoveryMode: 'manifest', allowHide: true });
    const app = await boot({ config, fetchHandler, hiddenDocument: typedHidden(['Vacation 2025/Duplicate.jpg'], ['Vacation']) });
    const cover = await vm.runInContext("findAlbumCover('Vacation 2025',new AbortController().signal,{listingCache:new Map()})", app.context);
    assert.match(decodeURIComponent(cover.file), /Vacation 2025\/100% #é\.JPG$/);
    assert.equal(cover.directCount.files, 1);
    assert.equal(app.requests.some(url => url.endsWith('/vacation.json')), false);
});

function durationRecoveryFixture(draft, value, restriction, limit) {
    const config = normalizeConfigCopy({});
    config.sources.push({ id: 'archive', label: 'Archive', path: 'archive/' });
    config.embed = { ...config.embed, rememberPreferences: true };
    const changed = JSON.parse(JSON.stringify(config));
    changed.sources[0][restriction] = limit;
    const normalized = normalize(config);
    const key = api.resolveSettings(normalized, '').preferenceKey;
    const siblings = [
        api.resolveSettings(normalized, '?source=archive').preferenceKey,
        api.resolveSettings(normalized, '?profile=embed').preferenceKey,
        api.resolveSettings(api.normalizeConfig(config, 'https://example.test/other/index.html'), '').preferenceKey
    ];
    const original = { [draft]: value, interval: 10 };
    const seed = new Map([[key, JSON.stringify(original)],
        ...siblings.map(other => [other, JSON.stringify(original)])]);
    return { config, changed, key, siblings, original, seed };
}

const durationRecoveryCases = [
    ['maxVideoDurationSeconds', 30, 'minVideoDurationSeconds', 60, 90],
    ['minVideoDurationSeconds', 60, 'maxVideoDurationSeconds', 30, 20]
];

function allowStorageWrites(app) {
    const writes = [];
    app.context.localStorage.setItem = (key, value) => {
        if (key.startsWith('folderframe.preferences:')) writes.push(key);
        app.saved.set(key, value);
    };
    return writes;
}

test('Options retains the saved duration origin when its storage probe fails', async () => {
    for (const [draft, value, restriction, limit] of durationRecoveryCases) {
        const { config, key, siblings, seed, original } = durationRecoveryFixture(draft, value, restriction, limit);
        for (const timing of ['before-open', 'saved-here', 'during-deployment-save']) {
            const initialStorage = new Map(seed);
            if (timing === 'saved-here') initialStorage.delete(key);
            const ui = await openOptionsFixture(config, { initialStorage });
            if (timing === 'saved-here') await applyOptions(ui.app, original);
            const app = ui.app;
            if (timing === 'during-deployment-save') await ui.open();
            app.context.localStorage.setItem = () => { throw new Error('Blocked write'); };
            if (timing !== 'during-deployment-save') {
                await ui.open();
                assert.match(ui.byId('save').textContent, /session/);
            }
            ui.byId('deployment').onclick();
            ui.edit('sources.photos', restriction, limit);
            await ui.byId('save').onclick();
            assert.equal(vm.runInContext('Boolean(pendingDurationCleanup)', app.context), true);
            assert.equal(vm.runInContext('activeSource.' + draft, app.context), 0);
            assert.match(app.get('config-notice').textContent, /Could not clear incompatible duration preferences/);
            assert.deepEqual(JSON.parse(app.saved.get(key)), original);

            const writes = allowStorageWrites(app);
            ui.edit('sources.photos', restriction, 0);
            await ui.byId('save').onclick();
            assert.equal(vm.runInContext('pendingDurationCleanup', app.context), null);
            assert.deepEqual(JSON.parse(app.saved.get(key)), { interval: 10 });
            assert.deepEqual(writes, [key]);
            for (const other of siblings) assert.equal(app.saved.get(other), seed.get(other));
            const reload = await boot({ config, initialStorage: app.saved });
            assert.equal(vm.runInContext('activeSource.' + draft, reload.context), 0);
            assert.equal(reload.get('config-notice').hidden, true);
        }
    }
});

test('queued startup duration cleanup retries through toolbar and Options callbacks without saving session edits', async () => {
    for (const [draft, value, restriction, limit] of durationRecoveryCases) {
        const { config, changed, key, siblings, seed, original } = durationRecoveryFixture(draft, value, restriction, limit);
        for (const action of ['btn-sort', 'btn-folder-sort', 'btn-grid-density', 'browser', 'deployment']) {
            const ui = await openOptionsFixture(changed, { initialStorage: seed, storageWriteBlocked: true });
            const app = ui.app;
            assert.equal(vm.runInContext('Boolean(pendingDurationCleanup)', app.context), true);
            assert.equal(vm.runInContext('activeSource.' + draft, app.context), 0);
            assert.match(app.get('config-notice').textContent, /Could not clear incompatible duration preferences/);
            let failures = 0;
            app.context.localStorage.setItem = name => {
                if (name === key) failures++;
                throw new Error('Still blocked');
            };
            await app.get('btn-sort').listeners.click();
            await app.get('btn-folder-sort').listeners.click();
            assert.equal(failures, 2, 'repeated toolbar changes retry one pending cleanup each');
            assert.equal(vm.runInContext('Boolean(pendingDurationCleanup)', app.context), true);
            assert.deepEqual(JSON.parse(app.saved.get(key)), original);
            const writes = allowStorageWrites(app);
            if (action === 'browser') {
                await ui.open();
                ui.navigate('Slideshow', false);
                ui.edit('browser', 'interval', 15);
                await ui.byId('save').onclick();
                assert.equal(app.state().slideshowInterval, 15);
            } else if (action === 'deployment') {
                await ui.open();
                ui.byId('deployment').onclick();
                ui.edit('sources.photos', restriction, 0);
                await ui.byId('save').onclick();
            } else {
                await app.get(action).listeners.click();
            }
            assert.equal(vm.runInContext('pendingDurationCleanup', app.context), null, action);
            assert.deepEqual(writes, [key], action);
            assert.deepEqual(JSON.parse(app.saved.get(key)), { interval: 10 }, 'session edits never leak into storage');
            assert.equal(app.context.browserContext().sessionOnly, true);
            assert.match(app.get('config-notice').textContent, /Cleared incompatible duration preferences/);
            for (const other of siblings) assert.equal(app.saved.get(other), seed.get(other));
            await applyDeploymentOptions(app, config);
            assert.equal(app.get('config-notice').hidden, true);
            const reload = await boot({ config, initialStorage: app.saved });
            assert.equal(vm.runInContext('activeSource.' + draft, reload.context), 0);
            assert.equal(app.state().slideshowInterval, action === 'browser' ? 15 : 10);
            assert.equal(reload.state().slideshowInterval, 10);
        }
    }
});

test('duration cleanup preserves newer cross-tab values and tracks saved bounds separately from session overrides', async () => {
    for (const [draft, value, restriction, limit, validValue] of durationRecoveryCases) {
        const { config, changed, key, seed } = durationRecoveryFixture(draft, value, restriction, limit);
        const newer = { [draft]: validValue, interval: 30, gridDensity: 'compact' };
        const queued = await boot({ config: changed, initialStorage: seed, storageWriteBlocked: true });
        queued.saved.set(key, JSON.stringify(newer));
        const writes = allowStorageWrites(queued);
        await queued.get('btn-grid-density').listeners.click();
        assert.equal(vm.runInContext('pendingDurationCleanup', queued.context), null);
        assert.deepEqual(JSON.parse(queued.saved.get(key)), newer);
        assert.deepEqual(writes, [], 'a newer value does not need to be rewritten');
        assert.equal(queued.get('config-notice').hidden, true);

        const unrelated = await boot({ config: changed, initialStorage: seed, storageWriteBlocked: true });
        const editedElsewhere = { [draft]: value, interval: 30, gridDensity: 'compact' };
        unrelated.saved.set(key, JSON.stringify(editedElsewhere));
        const unrelatedWrites = allowStorageWrites(unrelated);
        await unrelated.get('btn-grid-density').listeners.click();
        assert.deepEqual(unrelatedWrites, [key]);
        assert.deepEqual(JSON.parse(unrelated.saved.get(key)), { interval: 30, gridDensity: 'compact' });
        assert.equal(vm.runInContext('pendingDurationCleanup', unrelated.context), null);

        // A compatible session override must not mask an incompatible saved value.
        const masked = await boot({ config, initialStorage: seed });
        masked.context.localStorage.setItem = () => { throw new Error('Blocked'); };
        assert.equal(masked.context.browserContext().sessionOnly, true);
        await applyOptions(masked, { [draft]: validValue, interval: 15 }, false);
        await applyDeploymentOptions(masked, changed);
        assert.equal(vm.runInContext('activeSource.' + draft, masked.context), validValue);
        assert.equal(vm.runInContext('Boolean(pendingDurationCleanup)', masked.context), true);
        allowStorageWrites(masked);
        await masked.get('btn-sort').listeners.click();
        assert.deepEqual(JSON.parse(masked.saved.get(key)), { interval: 10 });
        assert.equal(vm.runInContext('activeSource.' + draft, masked.context), validValue);

        // An incompatible session choice must not delete a compatible saved one.
        const separate = await boot({ config, initialStorage: new Map([[key, JSON.stringify(newer)]]) });
        separate.context.localStorage.setItem = () => { throw new Error('Blocked'); };
        assert.equal(separate.context.browserContext().sessionOnly, true);
        await applyOptions(separate, { [draft]: value }, false);
        await applyDeploymentOptions(separate, changed);
        assert.equal(vm.runInContext('activeSource.' + draft, separate.context), 0);
        assert.equal(vm.runInContext('pendingDurationCleanup', separate.context), null);
        const separateWrites = allowStorageWrites(separate);
        await separate.get('btn-sort').listeners.click();
        assert.deepEqual(separateWrites, []);
        assert.deepEqual(JSON.parse(separate.saved.get(key)), newer);
    }
});

test('explicitly disabled preferences leave stored bounds and queued cleanup untouched', async () => {
    for (const [draft, value, restriction, limit] of durationRecoveryCases) {
        const { config, changed, key, seed, original } = durationRecoveryFixture(draft, value, restriction, limit);
        for (const byUrl of [true, false]) {
            const disabled = JSON.parse(JSON.stringify(changed));
            if (!byUrl) disabled.defaults.rememberPreferences = false;
            const app = await boot({ config: disabled, search: byUrl ? '?remember=0' : '', initialStorage: seed });
            const writes = allowStorageWrites(app);
            await app.get('btn-sort').listeners.click();
            await applyOptions(app, { interval: 15 }, false);
            await applyDeploymentOptions(app, disabled);
            assert.equal(vm.runInContext('pendingDurationCleanup', app.context), null);
            assert.deepEqual(writes, []);
            assert.deepEqual(JSON.parse(app.saved.get(key)), original);
        }

        const app = await boot({ config: changed, initialStorage: seed, storageWriteBlocked: true });
        const disabled = JSON.parse(JSON.stringify(config));
        disabled.defaults.rememberPreferences = false;
        const writes = allowStorageWrites(app);
        await applyDeploymentOptions(app, disabled);
        await app.get('btn-grid-density').listeners.click();
        await applyOptions(app, { interval: 15 }, false);
        assert.deepEqual(writes, []);
        assert.equal(vm.runInContext('Boolean(pendingDurationCleanup)', app.context), true);
        assert.deepEqual(JSON.parse(app.saved.get(key)), original);
        await applyDeploymentOptions(app, config);
        assert.deepEqual(writes, [key]);
        assert.deepEqual(JSON.parse(app.saved.get(key)), { interval: 10 });
        assert.equal(vm.runInContext('pendingDurationCleanup', app.context), null);
    }
});

test('Options rescopes conflicting browser drafts to Libraries on desktop and mobile', async () => {
    for (const [mobile, draft, value, restriction, limit, corrected] of [
        [false, 'maxVideoDurationSeconds', 30, 'minVideoDurationSeconds', 60, 90],
        [true, 'minVideoDurationSeconds', 60, 'maxVideoDurationSeconds', 30, 20]
    ]) {
        const ui = await openOptionsFixture(normalizeConfigCopy({}));
        await ui.open();
        ui.navigate('Gallery', mobile);
        ui.edit('browser', 'gridDensity', 'compact');
        ui.navigate('Libraries', mobile);
        ui.edit('browser', draft, value);
        ui.byId('deployment').onclick();
        ui.edit('sources.photos', restriction, limit);
        ui.navigate('Gallery', mobile);
        await ui.byId('save').onclick();
        ui.byId('browser').onclick();
        assert.equal(ui.byId('heading').textContent, 'Libraries');
        assert.equal(ui.byId('picker').value, 'Libraries');
        assert.equal(ui.focused(), 'option-browser-' + draft);
        assert.equal(ui.field('browser', draft).value, String(value));
        assert.equal(ui.byId('save').disabled, true);
        assert.match(ui.byId('status').textContent, /Minimum video length must not exceed maximum/);
        ui.edit('browser', draft, corrected);
        assert.equal(ui.byId('save').disabled, false);
        ui.navigate('Gallery', mobile);
        assert.equal(ui.field('browser', 'gridDensity').value, 'compact');
        await ui.byId('save').onclick();
        const key = vm.runInContext('preferenceKey', ui.app.context);
        assert.deepEqual(JSON.parse(ui.app.saved.get(key)), { [draft]: corrected, gridDensity: 'compact' });
    }
});

test('deployment save rebases unrelated browser edits without restoring a discarded saved bound', async () => {
    const ui = await openOptionsFixture(normalizeConfigCopy({}));
    await applyOptions(ui.app, { maxVideoDurationSeconds: 30 });
    await ui.open();
    ui.navigate('Gallery', false);
    ui.edit('browser', 'gridDensity', 'compact');
    ui.navigate('Libraries', false);
    ui.byId('deployment').onclick();
    ui.edit('sources.photos', 'minVideoDurationSeconds', 60);
    await ui.byId('save').onclick();
    ui.byId('browser').onclick();
    assert.equal(ui.field('browser', 'maxVideoDurationSeconds').value, '');
    assert.equal(ui.byId('save').disabled, false);
    ui.navigate('Gallery', false);
    assert.equal(ui.field('browser', 'gridDensity').value, 'compact');
    await ui.byId('save').onclick();
    const key = vm.runInContext('preferenceKey', ui.app.context);
    assert.deepEqual(JSON.parse(ui.app.saved.get(key)), { gridDensity: 'compact' });
    assert.equal(ui.app.get('config-notice').hidden, true);
});

test('deployment draft preserves explicit overrides, masks and TV presets without mutating the saved config', () => {
    const runtime = {
        sources: [{ id: 'one', label: 'Main', path: 'photos/' }, { id: 'two', label: 'Archive', path: 'archive/' }],
        defaults: { interval: 15, shuffle: false }, embed: { interval: 30, shuffle: false, tvMode: true }
    };
    const edits = {};
    const remote = { runtime, saved: { ...runtime, defaults: { interval: 10, shuffle: false } } };
    const before = JSON.stringify(remote);
    const context = vm.createContext({ window: { FolderFrameSettings: api }, location: { href: base + '?interval=900' } });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../options.js'), 'utf8'), context);
    const { preview, setChange } = context.window.FolderFrameOptions;
    const model = () => preview(remote, edits);
    assert.equal(model().index.interval, 15);
    assert.equal(model().embed.interval, 30);
    assert.equal(model().index.refreshInterval, 120);
    assert.equal(model().embed.refreshInterval, 300);
    assert.equal(model().embed.autoplay, true);
    assert.equal(model().embed.shuffle, false);
    setChange(remote, edits, 'embed', 'interval', undefined);
    setChange(remote, edits, 'embed', 'shuffle', undefined);
    setChange(remote, edits, 'index', 'shuffle', false);
    setChange(remote, edits, 'sources.two', 'minVideoDurationSeconds', 0);
    assert.equal(model().embed.shuffle, true);
    assert.equal(model().embed.interval, 15);
    assert.deepEqual(JSON.parse(JSON.stringify(edits)), {
        embed: { interval: null, shuffle: null }, index: { shuffle: false }, 'sources.two': { minVideoDurationSeconds: 0 }
    });
    setChange(remote, edits, 'index', 'shuffle', undefined);
    assert.equal(Object.hasOwn(edits, 'index'), false);
    setChange(remote, edits, 'sources.two', 'minVideoDurationSeconds', 5);
    setChange(remote, edits, 'sources.two', 'maxVideoDurationSeconds', 4);
    assert.throws(model, /Minimum video length/);
    setChange(remote, edits, 'sources.two', 'maxVideoDurationSeconds', 5);
    assert.equal(model().config.sources[1].maxVideoDurationSeconds, 5);
    setChange(remote, edits, 'sources.two', 'maxVideoDurationSeconds', undefined);
    assert.equal(model().config.sources[1].maxVideoDurationSeconds, 0);
    assert.equal(JSON.stringify(remote), before);
});
