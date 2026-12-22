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
            ['scanCache', 'Cache directory scans', onOff], ...filters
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
        let context, local, remote, edits, libraryId, section, deployment, busy, returnFocus;
        let generation = 0;
        const changedBrowserKeys = () => Object.keys({ ...local, ...context.preferences })
            .filter(key => local[key] !== context.preferences[key]);
        const localDirty = () => changedBrowserKeys().length > 0;
        const remoteDirty = () => Object.keys(edits).length > 0;
        const dirty = () => localDirty() || remoteDirty();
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
            input.setAttribute('aria-describedby', hint.id);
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
                } else if (help) caption.append(element('small', help));
                if (deployment && (!libraries || source.id === context.source.id)) {
                    if (Object.hasOwn(context.preferences, key)) caption.append(element('small', 'Overridden in this browser'));
                    if (Object.hasOwn(context.overrides, key)) caption.append(element('small', 'Overridden by URL'));
                }
                row.append(caption);
                const groups = !deployment ? ['browser'] : libraries ? ['sources.' + source.id] : ['defaults', 'index', 'embed'];
                for (const group of groups) field(row, group, definition, model, source);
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
            if (!deployment) {
                if (!hooks.applyBrowserPreferences(local, !context.sessionOnly)) {
                    context.sessionOnly = true;
                    status.textContent = 'Storage unavailable. Apply for this session instead.';
                    updateActions();
                    return;
                }
                context = hooks.browserContext();
                if (!remoteDirty()) { dialog.close(); return; }
                status.textContent = 'Applied here. Deployment edits are still unsaved.';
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
                status.textContent = 'Defaults saved. Reload for startup changes.' + (localDirty() ? ' Browser edits are unsaved.' : '');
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
            returnFocus = event.currentTarget.id === 'btn-warning-options'
                ? event.currentTarget : document.getElementById('btn-grid-options');
            const id = ++generation;
            hooks.onOpen();
            context = hooks.browserContext();
            local = { ...context.preferences };
            libraryId = context.source.id;
            remote = null;
            edits = {};
            busy = deployment = false;
            byId('scope').hidden = reload.hidden = true;
            status.textContent = '';
            section = 'Libraries';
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
                byId('scope').hidden = false;
            } catch { /* Static and older hosts offer browser settings only. */ }
        }

        for (const name of Object.keys(sections)) {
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
    }

    window.FolderFrameOptions = { init, preview, setChange };
})(window.FolderFrameSettings);
