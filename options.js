// Gallery options. Drafts contain explicit values only. Previews use the same
// layer resolver as startup, independently of the browser's current URL.
(function (api) {
    'use strict';
    const byId = name => document.getElementById('options-' + name);
    const labels = { defaults: 'Shared', index: 'Main gallery', embed: 'Embed', browser: 'This browser' };
    const onOff = [[true, 'On'], [false, 'Off']];
    const orders = [['filename', 'Name (#–Z)'], ['filename-desc', 'Name (Z–#)'], ['oldest', 'Oldest first'], ['newest', 'Newest first']];
    const filters = [
        ['hideLivePhotoCompanions', 'Hide Live Photo companions', onOff, 'Hide MOVs paired with a HEIC or HEIF in this folder.'],
        ['minVideoDurationSeconds', 'Minimum video length (seconds)', 'number', 'Hides videos shorter than this when the manifest includes a duration. Unknown lengths stay visible. Zero disables this filter.'],
        ['maxVideoDurationSeconds', 'Maximum video length (seconds)', 'number', 'Hides videos longer than this when the manifest includes a duration. Unknown lengths stay visible. Zero disables this filter.']
    ];
    const sections = {
        Libraries: [
            ['label', 'Display name', 'text', 'The library ID and media path stay the same.'],
            ['discoveryMode', 'Discovery', [['auto', 'Automatic'], ['directory', 'Directory'], ['manifest', 'Manifest only']]],
            ['scanCache', 'Cache directory scans', onOff],
            ['allowHide', 'Allow manual hiding', onOff, 'Allow hiding files and folders in this library. Existing exclusions remain active.'], ...filters
        ],
        Gallery: [
            ['source', 'Starting library', 'sources'],
            ['album', 'Starting album', 'text', 'Relative folder path. Leave blank for the root.'],
            ['view', 'Startup view', [['folders', 'By Folder'], ['all', 'All Pics']]],
            ['gridDensity', 'Grid density', [['compact', 'Compact'], ['comfortable', 'Comfortable'], ['spacious', 'Spacious']]],
            ['sort', 'File sort', orders], ['folderSort', 'Folder sort', orders],
            ['sortDateSource', 'File date', [['mtime', 'Modified'], ['capture', 'Captured']]]
        ],
        Slideshow: [
            ['interval', 'Interval', api.INTERVALS.map(n => [n, n < 60 ? n + ' seconds' : n === 3600 ? '1 hour' : n / 60 + ' min'])],
            ['shuffle', 'Shuffle', onOff], ['autoplay', 'Autoplay', onOff],
            ['tvMode', 'TV mode', onOff, 'Turns on Shuffle, autoplay, Fit and Auto Refresh unless explicitly overridden.'],
            ['imageMode', 'Image sizing', [['fit', 'Fit'], ['original', 'Original']]],
            ['blurredBackground', 'Blurred background', [['off', 'Off'], ['photos', 'Photos only'], ['all', 'Photos and videos']],
                'Fills unused screen space with a blurred background. Videos use their generated poster when available. May affect performance on lower-powered devices.'],
            ['videoTranscodeFallback', 'Compatible playback', [['auto', 'Automatic'], ['off', 'Off']], 'Requires server support.']
        ],
        Controls: [
            ['controls', 'Show controls', onOff], ['showFilenames', 'Filenames', onOff],
            ['showButtonLabels', 'Button labels', onOff], ['showDownloadButton', 'Download', onOff],
            ['showCopyButton', 'Copy', onOff], ['showExifPanel', 'Photo Info', onOff], ['showGps', 'GPS', onOff]
        ],
        Refresh: [
            ['autoRefresh', 'Auto Refresh', onOff, 'Applies to directory scans. Published libraries use Refresh.'],
            ['refreshInterval', 'Refresh interval', 'number', '1 to 86400 seconds. This does not change the server scan schedule.'],
            ['rememberPreferences', 'Remember preferences', onOff]
        ]
    };
    const element = (tag, text, className) => {
        const node = document.createElement(tag);
        if (text != null) node.textContent = text;
        if (className) node.className = className;
        return node;
    };

    async function request(url, payload) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), payload ? 15000 : 5000);
        try {
            const response = await fetch(url, { cache: 'no-store', signal: controller.signal, redirect: 'error',
                ...(payload && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }) });
            if (!response.ok) {
                const error = new Error('Request failed (' + response.status + ')');
                error.status = response.status;
                throw error;
            }
            return await response.json();
        } finally { clearTimeout(timer); }
    }

    const original = (remote, group) => group.startsWith('sources.')
        ? remote.saved.sources.find(source => 'sources.' + source.id === group)
        : remote.saved[group] || {};

    function setChange(remote, edits, group, key, value) {
        const fields = edits[group] ||= {};
        if (value === original(remote, group)[key]) delete fields[key];
        else fields[key] = value ?? null;
        if (!Object.keys(fields).length) delete edits[group];
    }

    function preview(remote, edits) {
        const raw = JSON.parse(JSON.stringify(remote.runtime));
        for (const [group, changes] of Object.entries(edits)) {
            const target = group.startsWith('sources.')
                ? raw.sources.find(source => 'sources.' + source.id === group)
                : (raw[group] ||= {});
            for (const [key, value] of Object.entries(changes)) {
                if (value === null) delete target[key];
                else target[key] = value;
            }
        }
        const config = api.normalizeConfig(raw, location.href);
        const resolve = (model, profile) => api.resolveSettings(model, '?profile=' + profile).settings;
        return { config, defaults: resolve({ ...config, index: {} }, 'index'),
            index: resolve(config, 'index'), embed: resolve(config, 'embed') };
    }

    function init(hooks) {
        const dialog = byId('dialog');
        const rail = byId('rail'), picker = byId('picker'), content = byId('content');
        const save = byId('save'), status = byId('status'), reload = byId('reload');
        const endpoint = './folderframe-api/config';

        const hiddenSection = 'Hidden Items';
        let hiddenLibraryId, hiddenPanels, hiddenEditorEnabled, hiddenSnapshot, hiddenLoading, hiddenLoadError;
        const hiddenDirty = () => [...(hiddenPanels?.values() || [])].some(panel => panel.dirty);
        function hiddenContext() {
            const sources = hooks.libraries();
            const source = sources.find(item => item.id === hiddenLibraryId) || sources[0];
            const key = (deployment ? 'shared:' : 'browser:') + source.id;
            if (!hiddenPanels.has(key)) hiddenPanels.set(key, {
                query: '', kind: 'all', page: 0, selected: new Set(), dirty: 0, paste: '', choices: new Map()
            });
            const panel = hiddenPanels.get(key);
            const lists = hooks.hiddenLibrary(source);
            const base = deployment ? hiddenSnapshot?.lists.get(source.id) || (hiddenSnapshot ? new Set() : lists.shared)
                : lists.browser;
            // Keep unsaved browser edits when another tab changes the saved list.
            if (!deployment && panel.draft && panel.base !== base) {
                const { add, remove } = api.hiddenEdits(panel.base, panel.draft);
                panel.base = base;
                panel.draft = new Set(base);
                panel.dirty = 0;
                for (const path of remove) if (panel.draft.delete(path)) panel.dirty++;
                for (const path of add) {
                    if (!panel.draft.has(path)) { panel.draft.add(path); panel.dirty++; }
                }
            }
            const editable = lists.canEdit && (!deployment || Boolean(hiddenSnapshot));
            return { sources, source, panel, lists, editable, paths: panel.draft || base, base };
        }

        function draftHidden(view, paths, present) {
            if (!view.editable) return;
            const { panel } = view;
            if (!panel.draft) {
                panel.base = view.base;
                panel.draft = new Set(view.base);
            }
            for (const path of paths) {
                const had = panel.draft.has(path), originally = panel.base.has(path);
                if (had === present) continue;
                if (present) panel.draft.add(path);
                else { panel.draft.delete(path); panel.selected.delete(path); }
                panel.dirty += present === originally ? -1 : 1;
            }
            view.paths = panel.draft;
            panel.orderRevision = (panel.orderRevision || 0) + 1;
            status.textContent = panel.dirty ? 'Unsaved hidden item changes' : '';
            updateActions();
        }

        async function loadHiddenEditor() {
            if (!hiddenEditorEnabled || hiddenSnapshot || hiddenLoading) return;
            const id = generation;
            hiddenLoading = true;
            hiddenLoadError = '';
            if (section === hiddenSection && deployment) render();
            try {
                const data = await hooks.hiddenEditorRequest();
                if (generation === id) hiddenSnapshot = data;
            } catch (error) {
                if (generation === id) hiddenLoadError = error.message;
            } finally {
                if (generation === id) {
                    hiddenLoading = false;
                    if (section === hiddenSection && deployment) render();
                }
            }
        }

        function renderHiddenItems() {
            const view = hiddenContext();
            const { sources, source, panel, editable, lists } = view;
            const container = element('section', null, 'hidden-panel');
            const alsoShared = path => {
                if (deployment || !lists.shared.size) return false;
                if (lists.shared.has(path)) return true;
                for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
                    if (lists.shared.has(path.slice(0, slash + 1))) return true;
                }
                return false;
            };
            const nameFor = path => {
                const bare = path.endsWith('/') ? path.slice(0, -1) : path;
                return bare.slice(bare.lastIndexOf('/') + 1);
            };
            const control = (label, input) => {
                const group = element('label', label);
                input.setAttribute('aria-label', label);
                group.append(input);
                return group;
            };
            const button = (label, handler) => {
                const result = element('button', label, 'btn btn-secondary');
                result.type = 'button';
                result.onclick = handler;
                return result;
            };
            const library = element('select');
            for (const item of sources) library.add(new Option(item.label, item.id));
            library.value = source.id;
            library.onchange = () => {
                hiddenLibraryId = library.value;
                render();
                byId('fields').querySelector('select')?.focus();
            };
            const search = element('input');
            search.type = 'search';
            search.value = panel.query;
            search.placeholder = 'Filename or folder path';
            const kind = element('select');
            for (const [value, label] of [['all', 'All'], ['files', 'Files'], ['folders', 'Folders']]) {
                kind.add(new Option(label, value));
            }
            kind.value = panel.kind;
            const toolbar = element('div', null, 'hidden-toolbar');
            toolbar.append(control('Library', library), control('Search hidden items', search), control('Item type', kind));
            container.append(toolbar);
            const count = element('p', null, 'hidden-count');
            count.setAttribute('role', 'status');
            const rows = element('div', null, 'hidden-list');
            const pager = element('div', null, 'hidden-actions hidden-pager');
            const selectAll = element('input');
            selectAll.type = 'checkbox';
            const selection = element('label', 'Select all results', 'hidden-select-all');
            selection.prepend(selectAll);
            const note = element('p');
            note.setAttribute('role', 'status');
            note.textContent = !source.allowHide ? 'Hiding is disabled for this library. The list still applies.'
                : !lists.canEdit ? 'Hidden items are read-only in this mode. The list still applies.'
                : deployment ? (hiddenLoading ? 'Loading shared hidden items…' :
                    hiddenLoadError || (!editable ? 'Shared items are read-only here.' : 'Shared exclusions apply on all devices.'))
                    : lists.warning || (lists.sessionOnly || panel.forceSession ? 'Browser changes apply for this session.'
                        : lists.shared.size ? (hiddenEditorEnabled ? 'Manage shared hidden items in Deployment defaults.'
                            : 'Shared exclusions also apply to this browser.') : '');
            container.append(note, count, selection, rows, pager);

            const copyText = element('textarea');
            copyText.readOnly = true;
            copyText.hidden = true;
            copyText.setAttribute('aria-label', 'Copy hidden items as text');
            const copy = async lines => {
                const output = lines.join('\n');
                try {
                    if (!navigator.clipboard?.writeText) throw new Error();
                    await navigator.clipboard.writeText(output);
                    copyText.hidden = true;
                    status.textContent = 'Copied ' + lines.length + ' items.';
                } catch {
                    copyText.value = output;
                    copyText.hidden = false;
                    copyText.focus();
                    copyText.select();
                    status.textContent = 'Copy the selected text using your browser or keyboard.';
                }
            };
            const menu = element('details', null, 'hidden-action-menu');
            menu.append(element('summary', 'Actions'));
            const actionList = element('div', null, 'hidden-actions');
            menu.append(actionList);
            const unhideSelected = button('Unhide selected', () => {
                draftHidden(view, panel.selected, false);
                draw();
            });
            const unhideAll = button('Unhide all', () => {
                if (!window.confirm('Remove all hidden items for this library in this scope?')) return;
                draftHidden(view, [...view.paths], false);
                draw();
            });
            const copyFiles = button('Copy selected names', () =>
                copy([...panel.selected].map(path => nameFor(path) + (path.endsWith('/') ? '/' : ''))));
            const copyPaths = button('Copy selected relative paths', () => copy([...panel.selected]));
            const copyAll = button('Copy entire list', () => copy([...view.paths].sort()));
            const importBox = element('div', null, 'hidden-import');
            importBox.hidden = !panel.importOpen;
            const paste = element('textarea');
            paste.value = panel.paste;
            paste.placeholder = 'Vacation/IMG_1234.JPG\nScreenshots/';
            paste.setAttribute('aria-label', 'Paste hidden item paths, one per line');
            paste.oninput = () => {
                panel.paste = paste.value;
                panel.review = null;
                review.replaceChildren();
            };
            const review = element('div');
            const openImport = button('Paste list', () => {
                menu.open = false;
                panel.importOpen = true;
                importBox.hidden = false;
                paste.focus();
            });
            openImport.disabled = !editable;
            const drawReview = () => {
                review.replaceChildren();
                const result = panel.review;
                if (!result) return;
                review.append(element('p', result.paths.size + ' ready, ' + result.ambiguous.length + ' ambiguous, ' +
                    result.unresolved.length + ' unresolved, ' + result.invalid.length + ' invalid.'));
                for (const [label, entries] of [['Invalid', result.invalid], ['Unresolved', result.unresolved]]) {
                    if (entries.length) review.append(element('p', label + ' · ' + entries.slice(0, 8).join(', ')));
                }
                const start = panel.reviewPage * 20;
                for (const { name, paths } of result.ambiguous.slice(start, start + 20)) {
                    const pick = element('select');
                    pick.add(new Option('Skip this name', ''));
                    for (const path of paths) pick.add(new Option(path, path));
                    pick.value = panel.choices.get(name) || '';
                    pick.onchange = () => {
                        if (pick.value) panel.choices.set(name, pick.value);
                        else panel.choices.delete(name);
                        add.disabled = !result.paths.size && !panel.choices.size;
                    };
                    review.append(control('Choose a folder for ' + name, pick));
                }
                if (start) review.append(button('Previous ambiguous items', () => { panel.reviewPage--; drawReview(); }));
                if (start + 20 < result.ambiguous.length) review.append(button('More ambiguous items', () => { panel.reviewPage++; drawReview(); }));
                const add = button('Add reviewed items', () => {
                    const additions = new Set([...result.paths, ...panel.choices.values()]);
                    draftHidden(view, additions, true);
                    panel.review = null;
                    panel.paste = paste.value = '';
                    panel.importOpen = false;
                    importBox.hidden = true;
                    review.replaceChildren();
                    status.textContent = additions.size + ' reviewed items ready to save.';
                    draw();
                    search.focus();
                });
                add.disabled = !editable || (!result.paths.size && !panel.choices.size);
                review.append(add);
            };
            const reviewButton = button('Review pasted list', async () => {
                reviewButton.disabled = true;
                try {
                    const input = paste.value;
                    if (input.length > api.HIDDEN_BYTE_LIMIT) throw new Error('The pasted list is too large.');
                    const hasBareNames = input.split(/\r\n|\n|\r/).some(line => line.trim() && !/[\\/]/.test(line));
                    const known = hasBareNames ? await hooks.knownHiddenPaths(source) : [];
                    if (paste.value !== input) return;
                    panel.review = api.reviewHiddenPaste(input, new Set([...known, ...view.paths]));
                    panel.choices.clear();
                    panel.reviewPage = 0;
                    drawReview();
                } catch (error) { status.textContent = error.message; }
                finally { reviewButton.disabled = !editable; }
            });
            reviewButton.disabled = !editable;
            importBox.append(control('One file path per line. End folder paths with /.', paste), reviewButton, review);
            actionList.append(copyFiles, copyPaths, copyAll, openImport, unhideSelected, unhideAll);
            container.append(menu, copyText, importBox);
            let results = [], orderedPaths, ordered, orderedRevision;
            const updateSelection = () => {
                const selectedMatches = results.reduce((n, path) => n + Number(panel.selected.has(path)), 0);
                selectAll.checked = results.length > 0 && selectedMatches === results.length;
                selectAll.indeterminate = selectedMatches > 0 && !selectAll.checked;
                selectAll.disabled = !results.length;
                copyFiles.disabled = copyPaths.disabled = !panel.selected.size;
                copyAll.disabled = !view.paths.size;
                unhideSelected.disabled = !editable || !panel.selected.size;
                unhideAll.disabled = !editable || !view.paths.size;
            };
            function draw() {
                if (orderedPaths !== view.paths || orderedRevision !== panel.orderRevision) {
                    orderedPaths = view.paths;
                    orderedRevision = panel.orderRevision;
                    ordered = [...view.paths].sort();
                    for (const path of panel.selected) {
                        if (!view.paths.has(path)) panel.selected.delete(path);
                    }
                }
                const query = panel.query.toLowerCase();
                results = ordered.filter(path => (panel.kind === 'all' || (panel.kind === 'folders') === path.endsWith('/')) &&
                    path.toLowerCase().includes(query));
                panel.page = Math.min(panel.page, Math.max(0, Math.ceil(results.length / 100) - 1));
                count.textContent = ordered.length + (ordered.length === 1 ? ' hidden item' : ' hidden items') +
                    (results.length !== ordered.length ? ' · ' + results.length + ' matches' : '');
                const page = results.slice(panel.page * 100, (panel.page + 1) * 100);
                rows.replaceChildren();
                pager.replaceChildren();
                if (!results.length) {
                    rows.append(element('p', ordered.length ? 'No matching hidden items.' :
                        deployment ? 'No shared hidden items in this library.' : 'No hidden items for this browser.'));
                }
                for (const path of page) {
                    const row = element('div', null, 'hidden-item-row');
                    const selected = element('input');
                    selected.type = 'checkbox';
                    selected.checked = panel.selected.has(path);
                    selected.setAttribute('aria-label', 'Select ' + path);
                    selected.onchange = () => {
                        if (selected.checked) panel.selected.add(path);
                        else panel.selected.delete(path);
                        updateSelection();
                    };
                    const caption = element('div', null, 'hidden-item-caption');
                    const title = element('strong');
                    if (path.endsWith('/')) {
                        const icon = element('span', null, 'hidden-folder-icon');
                        icon.setAttribute('aria-hidden', 'true');
                        icon.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M10 4H2c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h20c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-10l-2-2z"/></svg>';
                        title.append(icon);
                    }
                    title.append(element('span', nameFor(path)));
                    const bare = path.endsWith('/') ? path.slice(0, -1) : path;
                    const parent = bare.slice(0, bare.lastIndexOf('/') + 1);
                    const scopeNote = alsoShared(path) ? ' · Also hidden on all devices' : '';
                    caption.append(title, element('small', (parent || 'Library root') + scopeNote));
                    row.append(selected, caption);
                    if (editable) {
                        const unhide = button('Unhide', () => {
                            draftHidden(view, [path], false);
                            draw();
                            search.focus();
                        });
                        unhide.setAttribute('aria-label', 'Unhide ' + path);
                        row.append(unhide);
                    }
                    rows.append(row);
                }
                if (panel.page) pager.append(button('Previous page', () => { panel.page--; draw(); search.focus(); }));
                if ((panel.page + 1) * 100 < results.length) pager.append(button('Next page', () => { panel.page++; draw(); search.focus(); }));
                updateSelection();
            }
            selectAll.onchange = () => {
                for (const path of results) {
                    if (selectAll.checked) panel.selected.add(path);
                    else panel.selected.delete(path);
                }
                draw();
                selectAll.focus();
            };
            search.oninput = () => { panel.query = search.value; panel.page = 0; draw(); };
            kind.onchange = () => { panel.kind = kind.value; panel.page = 0; draw(); };
            byId('fields').replaceChildren(container);
            draw();
            drawReview();
        }

        async function submitHiddenItems() {
            const { source, panel, editable, lists } = hiddenContext();
            if (!editable || !panel.dirty) return;
            const edits = api.hiddenEdits(panel.base, panel.draft);
            busy = true;
            dialog.querySelector('.options-shell').inert = true;
            byId('scope').inert = true;
            status.textContent = 'Saving hidden items…';
            updateActions();
            try {
                if (deployment) hiddenSnapshot = await hooks.saveSharedHidden(hiddenSnapshot.revision, { [source.id]: edits });
                else await hooks.saveBrowserHidden(source, edits, lists.sessionOnly || panel.forceSession);
                panel.base = panel.draft = null;
                panel.dirty = 0;
                panel.selected.clear();
                status.textContent = !deployment && (lists.sessionOnly || panel.forceSession)
                    ? 'Hidden items applied for this session.' : 'Hidden items saved.';
            } catch (error) {
                if (error.sessionAvailable) panel.forceSession = true;
                status.textContent = error.message;
                if (error.status === 409) reload.hidden = false;
            } finally {
                busy = false;
                dialog.querySelector('.options-shell').inert = false;
                byId('scope').inert = false;
                render();
                save.focus?.();
            }
        }

        let context, local, remote, edits, libraryId, section, deployment, busy, returnFocus;
        let generation = 0;
        const changedBrowserKeys = () => Object.keys({ ...local, ...context.preferences })
            .filter(key => local[key] !== context.preferences[key]);
        const localDirty = () => changedBrowserKeys().length > 0;
        const remoteDirty = () => Object.keys(edits).length > 0;
        const dirty = () => localDirty() || remoteDirty() || hiddenDirty();
        const invalidRange = () => {
            if (!deployment) return !api.validDurationRange({ ...context.source, ...local });
            return remote.runtime.sources.some(source => {
                const changes = edits['sources.' + source.id] || {};
                const range = { ...source };
                for (const key of api.DURATION_KEYS) {
                    if (Object.hasOwn(changes, key)) range[key] = changes[key] ?? 0;
                }
                return !api.validDurationRange(range);
            });
        };
        const valid = () => !dialog.querySelector('[aria-invalid=true]') && !invalidRange();
        function focusInvalid() {
            const group = deployment ? 'sources.' + libraryId : 'browser';
            const [minimum, maximum] = api.DURATION_KEYS;
            const key = !deployment && Object.hasOwn(local, minimum) && !Object.hasOwn(local, maximum)
                ? minimum : maximum;
            (dialog.querySelector('[aria-invalid=true]') ||
                document.getElementById('option-' + group + '-' + key))?.focus();
        }
        function change(group, key, value) {
            if (!deployment) {
                if (value === undefined) delete local[key];
                else local[key] = value;
            } else {
                setChange(remote, edits, group, key, value);
            }
            status.textContent = dirty() ? 'Unsaved changes' : '';
            updateActions();
        }

        function updateActions() {
            save.textContent = deployment ? 'Save as deployment defaults' :
                context.sessionOnly ? 'Apply for this session' : 'Save to this browser';
            save.disabled = busy || !valid() || !(deployment ? remoteDirty() : localDirty());
            if (invalidRange()) status.textContent = api.DURATION_RANGE_ERROR;
            byId('restore').hidden = deployment;
            byId('restore').disabled = !Object.keys(local).length;
            byId('browser').setAttribute('aria-pressed', String(!deployment));
            byId('deployment').setAttribute('aria-pressed', String(deployment));
            if (section === hiddenSection) {
                const { editable, panel, lists } = hiddenContext();
                byId('restore').hidden = true;
                save.disabled = busy || !editable || !panel.dirty;
                save.textContent = deployment ? 'Save shared hidden items' :
                    lists.sessionOnly || panel.forceSession ? 'Apply for this session' : 'Save to this browser';
            }
        }

        function field(row, group, definition, model, source) {
            const [key, name, type] = definition;
            const library = group.startsWith('sources.');
            const managed = deployment && remote.managed[group + '.' + key];
            const current = !deployment ? local[key] : Object.hasOwn(edits[group] || {}, key)
                ? edits[group][key] ?? undefined : original(remote, group)[key];
            const effective = library || api.FILTER_KEYS.includes(key) ? source[key] : model[group][key];
            const inherited = current === undefined;
            const label = labels[group] || source.label;
            const container = element('div', null, 'options-field');
            if (deployment && !library) container.append(element('span', label));
            const choices = type === 'sources' ? model.config.sources.map(item => [item.id, item.label]) : type;
            const input = element(Array.isArray(choices) ? 'select' : 'input');
            input.id = 'option-' + group + '-' + key;
            input.setAttribute('aria-label', name + ' · ' + label);
            input.disabled = Boolean(managed);
            const hint = element('small');
            hint.id = input.id + '-help';
            input.setAttribute('aria-describedby', hint.id + (key === 'blurredBackground' ? ' blurred-background-help' : ''));
            const reset = element('button', 'Use default', 'options-reset');
            reset.setAttribute('aria-label', 'Use default for ' + name + ' · ' + label);
            const refresh = () => {
                if (!valid()) {
                    focusInvalid();
                    return;
                }
                render();
                document.getElementById(input.id)?.focus({ preventScroll: true });
            };
            const format = value => key === 'interval' || key === 'refreshInterval' ? value + 's' :
                Array.isArray(choices) ? choices.find(([v]) => v === value)?.[1] : value || (key === 'album' ? 'Root' : '0');
            const fallback = group === 'defaults' || library ? 'Built-in' : 'Default';
            if (Array.isArray(choices)) {
                const base = inherited ? fallback + ' · ' + format(effective) : 'Use default';
                input.add(new Option(base, ''));
                for (const [value, text] of choices) {
                    const option = new Option(text, String(value));
                    if (key === 'discoveryMode' && value === 'manifest' && !source.manifestUrl) option.disabled = true;
                    input.add(option);
                }
                input.value = managed ? String(effective) : inherited ? '' : String(current);
                input.onchange = () => {
                    change(group, key, choices.find(([v]) => String(v) === input.value)?.[0]);
                    refresh();
                };
            } else {
                input.type = type;
                if (type === 'number') {
                    input.min = '0';
                    input.step = 'any';
                    if (key === 'refreshInterval') Object.assign(input, { min: '1', max: '86400', step: '1' });
                }
                input.value = managed ? effective : current ?? '';
                input.placeholder = fallback + ' · ' + format(effective);
                reset.hidden = inherited || managed || key === 'label';
                reset.onclick = () => {
                    input.removeAttribute('aria-invalid');
                    if (api.DURATION_KEYS.includes(key)) {
                        input.value = '';
                        hint.className = '';
                        hint.textContent = '';
                        reset.hidden = true;
                        if (deployment) input.placeholder = 'Built-in · 0';
                    }
                    change(group, key, undefined);
                    refresh();
                };
                input.oninput = () => {
                    const value = type === 'number' ? input.valueAsNumber : input.value;
                    try {
                        if (key === 'label') {
                            if (!value.trim() || /[\x00-\x1f]/.test(value)) throw new Error('Enter a display name.');
                        } else if (api.DURATION_KEYS.includes(key)) {
                            if (!Number.isFinite(value) || value < 0) throw new Error('Enter zero or more seconds.');
                        } else api.validateSettings({ [key]: value }, model.config.sources);
                        input.removeAttribute('aria-invalid');
                        hint.className = '';
                        hint.textContent = '';
                        reset.hidden = key === 'label';
                        change(group, key, value);
                    } catch (error) {
                        input.setAttribute('aria-invalid', 'true');
                        hint.className = 'error';
                        hint.textContent = error.message;
                        reset.hidden = key === 'label';
                        updateActions();
                    }
                };
                // Update inherited placeholders without replacing the focused input.
                input.onchange = () => {
                    if (!deployment || library || !valid()) return;
                    const values = preview(remote, edits);
                    for (const profile of ['index', 'embed']) {
                        const other = document.getElementById('option-' + profile + '-' + key);
                        if (other) other.placeholder = 'Default · ' + format(values[profile][key]);
                    }
                };
            }
            if (managed) hint.textContent = 'Managed by deployment · ' + managed +
                (inherited ? '' : ' · Saved ' + format(current));
            if (!deployment && Object.hasOwn(context.overrides, key)) hint.textContent = 'URL override · ' + format(context.overrides[key]);
            container.append(input);
            if (!Array.isArray(choices)) container.append(reset);
            container.append(hint);
            row.append(container);
        }

        function render() {
            if (section === hiddenSection) {
                byId('heading').textContent = section;
                picker.value = section;
                for (const button of rail.children) button.setAttribute('aria-current', String(button.textContent === section));
                byId('summary').textContent = deployment ? 'Manage items hidden on all devices.' : 'Manage items hidden in this browser.';
                renderHiddenItems();
                updateActions();
                return;
            }
            const libraries = section === 'Libraries';
            const model = deployment ? preview(remote, edits) : { browser: context.defaults, config: { sources: [context.source] } };
            const sources = model.config.sources;
            const source = sources.find(item => item.id === libraryId) || sources[0];
            byId('heading').textContent = section;
            picker.value = section;
            for (const button of rail.children) button.setAttribute('aria-current', String(button.textContent === section));
            const summary = deployment ? [
                'Changes affect everyone using these defaults. Browser and URL overrides still take priority.',
                libraries ? 'Choose an existing library.' : 'Use default removes an override.',
                section === 'Controls' ? 'To recover hidden controls, add ?controls=1&tv=0&autoplay=0 to the gallery URL.' : ''
            ] : [source.label + ' · ' + labels[context.profile] + '.',
                context.sessionOnly ? 'Preferences are disabled or unavailable. Changes last until reload.' :
                    'Changes apply to this library and profile in this browser.'];
            if (libraries && (source.discoveryMode === 'directory' || !source.manifestUrl ||
                (!deployment && context.discovery === 'directory'))) {
                summary.push('Directory listings have no durations. The length filters need a manifest with video durations.');
            }
            byId('summary').textContent = summary.join(' ');
            const matrix = element('div', null, 'options-matrix');
            const pair = (text, value) => {
                const row = element('div', null, 'options-row pair');
                row.append(element('strong', text), value);
                matrix.append(row);
            };
            if (libraries && deployment) {
                const select = element('select');
                select.setAttribute('aria-label', 'Library');
                for (const item of sources) select.add(new Option(item.label + ' · ' + item.id, item.id));
                select.value = source.id;
                select.onchange = () => {
                    if (!valid()) { select.value = source.id; return; }
                    libraryId = select.value;
                    render();
                    byId('fields').querySelector('select').focus();
                };
                pair('Library', select);
            }
            if (deployment && !libraries) {
                const header = element('div', null, 'options-row options-labels');
                for (const text of ['Setting', labels.defaults, labels.index, labels.embed]) header.append(element('span', text));
                matrix.append(header);
            }
            for (const definition of sections[section]) {
                const [key, name, , help] = definition;
                if (!deployment && !api.SAVED_KEYS.includes(key) && !api.FILTER_KEYS.includes(key)) continue;
                const row = element('div', null, 'options-row' + (deployment && !libraries ? '' : ' pair'));
                const caption = element('strong', name);
                if (key === 'album' && !deployment && context.sessionOnly) {
                    caption.append(element('small', Object.hasOwn(context.overrides, 'album')
                        ? 'The album in this link takes priority for this session.'
                        : 'Apply opens this folder now. Leave blank for the root. Reload restores the starting album.'));
                } else if (help && key !== 'blurredBackground') caption.append(element('small', help));
                if (deployment && (!libraries || source.id === context.source.id)) {
                    if (Object.hasOwn(context.preferences, key)) caption.append(element('small', 'Overridden in this browser'));
                    if (Object.hasOwn(context.overrides, key)) caption.append(element('small', 'Overridden by URL'));
                }
                row.append(caption);
                const groups = !deployment ? ['browser'] : libraries ? ['sources.' + source.id] : ['defaults', 'index', 'embed'];
                for (const group of groups) field(row, group, definition, model, source);
                if (key === 'blurredBackground') {
                    const note = element('small', help, 'options-field-note');
                    note.id = 'blurred-background-help';
                    row.append(note);
                }
                matrix.append(row);
            }
            if (libraries && deployment) {
                for (const [key, text] of Object.entries({ id: 'Library ID', url: 'Media URL', thumbnailPath: 'Thumbnails',
                    manifestPath: 'Manifest', workerStatusPath: 'Worker status', refreshPath: 'Refresh endpoint' })) {
                    const value = element('div', source[key] || 'None');
                    const variable = remote.managed['sources.' + source.id + '.' + key];
                    if (variable) value.append(element('small', 'Managed by deployment · ' + variable));
                    pair(text, value);
                }
            }
            byId('fields').replaceChildren(matrix);
            updateActions();
        }

        function navigate(next, global) {
            if (!valid()) {
                // A range can become invalid while another scope is open.
                // Keep the draft and make the fields reachable.
                if (!deployment && section !== 'Libraries' && invalidRange() &&
                    !dialog.querySelector('[aria-invalid=true]')) {
                    section = 'Libraries';
                    render();
                    content.scrollTop = 0;
                }
                picker.value = section;
                focusInvalid();
                return;
            }
            deployment = global;
            section = !deployment && invalidRange() ? 'Libraries' : next;
            render();
            content.scrollTop = 0;
            if (!valid()) focusInvalid();
            if (section === hiddenSection && deployment) void loadHiddenEditor();
        }

        async function checkManifest() {
            for (const source of preview(remote, edits).config.sources) {
                if (edits['sources.' + source.id]?.discoveryMode !== 'manifest') continue;
                try {
                    if (hooks.validManifest(await request(source.manifestUrl), source.manifestUrl)) continue;
                } catch { /* report the affected library below */ }
                libraryId = source.id;
                navigate('Libraries', true);
                throw new Error('Check the manifest for ' + source.label + ' or choose Automatic.');
            }
        }

        async function submit() {
            if (busy || save.disabled) return;
            if (section === hiddenSection) return submitHiddenItems();
            if (!deployment) {
                if (!hooks.applyBrowserPreferences(local, !context.sessionOnly)) {
                    context.sessionOnly = true;
                    status.textContent = 'Storage unavailable. Apply for this session instead.';
                    updateActions();
                    return;
                }
                context = hooks.browserContext();
                if (!remoteDirty() && !hiddenDirty()) { dialog.close(); return; }
                status.textContent = 'Applied here. Other edits are still unsaved.';
                render();
                return;
            }
            busy = true;
            dialog.querySelector('.options-shell').inert = true;
            byId('scope').inert = true;
            status.textContent = 'Saving…';
            reload.hidden = true;
            updateActions();
            try {
                await checkManifest();
                const saved = await request(endpoint, { revision: remote.revision, changes: edits });
                api.normalizeConfig(saved.runtime, location.href);
                const backdropOnly = Object.values(edits).every(group => Object.keys(group).every(key => key === 'blurredBackground'));
                remote = saved;
                edits = {};
                // Rebase only explicit draft edits onto the new preference record.
                // Saved overrides may have been cleared by the new defaults.
                const browserEdits = changedBrowserKeys().map(key => [key, local[key]]);
                hooks.applyDeploymentDefaults(saved.runtime);
                context = hooks.browserContext();
                local = { ...context.preferences };
                for (const [key, value] of browserEdits) {
                    if (value === undefined) delete local[key];
                    else local[key] = value;
                }
                render();
                status.textContent = (backdropOnly ? 'Defaults saved.' : 'Defaults saved. Reload for startup changes.') +
                    (localDirty() ? ' Browser edits are unsaved.' : '');
                reload.hidden = false;
            } catch (error) {
                const messages = {
                    409: 'Defaults changed elsewhere. Reload before saving.',
                    403: 'Editing unavailable or managed by deployment. Reload to check access.',
                    400: 'Check your values and manifest availability.',
                    413: 'Changes are too large. Save fewer fields at once.'
                };
                status.textContent = messages[error.status] || (error.message.startsWith('Check the manifest')
                    ? error.message : 'Save could not be confirmed. Check the server and reload.');
                reload.hidden = false;
            } finally {
                busy = false;
                dialog.querySelector('.options-shell').inert = false;
                byId('scope').inert = false;
                updateActions();
            }
        }

        async function open(event) {
            const fromHiddenWarning = event.currentTarget.id === 'btn-warning-hidden';
            returnFocus = fromHiddenWarning || event.currentTarget.id === 'btn-warning-options'
                ? event.currentTarget : document.getElementById('btn-grid-options');
            const id = ++generation;
            hooks.onOpen();
            context = hooks.browserContext();
            local = { ...context.preferences };
            libraryId = hiddenLibraryId = context.source.id;
            hiddenPanels = new Map();
            hiddenSnapshot = null;
            hiddenEditorEnabled = hiddenLoading = false;
            hiddenLoadError = '';
            remote = null;
            edits = {};
            busy = deployment = false;
            byId('scope').hidden = reload.hidden = true;
            status.textContent = '';
            section = fromHiddenWarning ? hiddenSection : 'Libraries';
            render();
            content.scrollTop = 0;
            dialog.showModal();
            try {
                const capabilities = await request('./folderframe-api/capabilities');
                if (capabilities?.configEditor !== true || id !== generation || !dialog.open) return;
                const data = await request(endpoint);
                if (!dialog.open || generation !== id || !data?.revision || !data.saved?.sources || !data.managed) return;
                api.normalizeConfig(data.runtime, location.href);
                remote = data;
                hiddenEditorEnabled = capabilities.hiddenFiles === true;
                byId('scope').hidden = false;
            } catch { /* Static and older hosts offer browser settings only. */ }
        }

        for (const name of [...Object.keys(sections), ...(hooks.hiddenLibrary ? [hiddenSection] : [])]) {
            const button = element('button', name);
            button.onclick = () => navigate(name, deployment);
            rail.append(button);
            picker.add(new Option(name, name));
        }
        picker.onchange = () => navigate(picker.value, deployment);
        byId('browser').onclick = () => navigate(section, false);
        byId('deployment').onclick = () => navigate(section, true);
        byId('restore').onclick = () => {
            local = {};
            status.textContent = context.sessionOnly ? 'Apply to reset this session.' :
                'Save to clear all preferences for this library and profile.';
            render();
        };
        save.onclick = submit;
        const discard = () => !busy && ((!dirty() && valid()) || window.confirm('Discard unsaved changes?'));
        byId('close').onclick = byId('cancel').onclick = () => { if (discard()) dialog.close(); };
        reload.onclick = () => { if (discard()) location.reload(); };
        dialog.oncancel = event => { if (!discard()) event.preventDefault(); };
        dialog.onclose = () => {
            generation++;
            if (!returnFocus.getClientRects().length) returnFocus = document.getElementById('btn-grid-options');
            returnFocus.focus({ preventScroll: true });
        };
        document.getElementById('btn-edit-config').onclick = open;
        document.getElementById('btn-warning-options').onclick = open;
        const hiddenWarning = document.getElementById('btn-warning-hidden');
        if (hiddenWarning) hiddenWarning.onclick = open;
        return {
            browserHiddenChanged(sourceId) {
                if (dialog.open && !busy && section === hiddenSection && !deployment &&
                    (hiddenLibraryId || hooks.libraries()[0].id) === sourceId) render();
            }
        };
    }

    window.FolderFrameOptions = { init, preview, setChange };
})(window.FolderFrameSettings);
