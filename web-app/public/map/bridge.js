/* PLab map editor bridge.
   WebSocket URL matches web/socket.ts: ws(s)://<page host>/ws.
   Vite on port 5178 proxies /ws and /api to the API server.
   Production is the same origin, path /ws.
*/
(function () {
    window.PLabMapAwaitingMap = true;
    window.PLabMapLibrary = [];
    const projectParam = new URLSearchParams(location.search).get('project');
    const projectId = projectParam && projectParam.trim() ? projectParam.trim() : '';
    const MEDIA_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.mp4', '.webm', '.mov', '.m4v', '.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac']);
    const EXT_BY_MIME = {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/gif': 'gif',
        'image/webp': 'webp',
        'image/svg+xml': 'svg',
        'image/bmp': 'bmp',
        'video/mp4': 'mp4',
        'video/webm': 'webm',
        'video/quicktime': 'mov',
        'video/x-m4v': 'm4v',
        'audio/mpeg': 'mp3',
        'audio/wav': 'wav',
        'audio/wave': 'wav',
        'audio/ogg': 'ogg',
        'audio/mp4': 'm4a',
        'audio/aac': 'aac',
        'audio/flac': 'flac'
    };

    let preview = false;
    let installed = false;
    let allowSave = false;
    let sawMap = false;
    let initialMapSeen = false;
    let applying = false;
    let needsSave = false;
    let dirty = false;
    let saveGen = 0;
    let saveTimer = 0;
    let lastDoc = null;
    let lastSentKey = null;
    let lastSentPreview = false;
    let pendingMap = null;
    const pendingZips = [];

    let stopped = false;
    let socket = null;
    let retry = 0;
    let retryTimer = 0;

    function walk(node, visit) {
        if (!node || typeof node !== 'object') return;
        visit(node);
        if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) walk(node[i], visit);
            return;
        }
        const values = Object.values(node);
        for (let i = 0; i < values.length; i++) walk(values[i], visit);
    }

    function documentSnapshot() {
        return {
            assets: [],
            projectors: appState.projectors || {},
            virtualProjectors: appState.virtualProjectors || {}
        };
    }

    function eachField(node, visit) {
        walk(node, function (item) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return;
            Object.keys(item).forEach(function (key) { visit(item, key); });
        });
    }

    function hasBlobs(node) {
        let found = false;
        eachField(node, function (item, key) {
            if (typeof item[key] === 'string' && item[key].indexOf('blob:') === 0) found = true;
        });
        return found;
    }

    function outgoingMap() {
        const clone = JSON.parse(JSON.stringify(documentSnapshot()));
        eachField(clone, function (item, key) {
            if (typeof item[key] === 'string' && item[key].indexOf('blob:') === 0) item[key] = '';
        });
        return clone;
    }

    function showStatus(text, kind) {
        const el = document.getElementById('plab-map-status');
        if (!el) return;
        el.dataset.kind = kind || '';
        el.textContent = text;
        el.title = text;
    }

    function clearStatus(kind) {
        const el = document.getElementById('plab-map-status');
        if (!el) return;
        if (kind && el.dataset.kind !== kind) return;
        el.textContent = '';
        el.title = '';
        el.dataset.kind = '';
    }

    let unlockForProject = projectId || '';

    function clientId() {
        try {
            const id = sessionStorage.getItem('synclab.client');
            if (id && /^[A-Za-z0-9_-]{1,80}$/.test(id)) return id;
        } catch (err) { /* sessionStorage can throw */ }
        return '';
    }

    function unlockKey(id) {
        return 'synclab.unlock.' + id;
    }

    function readUnlockToken(id) {
        if (!id) return '';
        try {
            const token = sessionStorage.getItem(unlockKey(id));
            if (token && /^[A-Za-z0-9_-]{1,200}$/.test(token)) return token;
        } catch (err) { /* sessionStorage can throw */ }
        return '';
    }

    function writeUnlockToken(id, token) {
        if (!id || !token) return;
        try { sessionStorage.setItem(unlockKey(id), token); } catch (err) { /* ignore */ }
    }

    function clientHeaders() {
        const headers = {};
        const id = clientId();
        if (id) headers['x-synclab-client'] = id;
        const unlockId = unlockForProject || projectId;
        const token = readUnlockToken(unlockId);
        if (token) headers['x-synclab-unlock'] = token;
        return headers;
    }

    function ensureUnlockOverlay() {
        let el = document.getElementById('plab-unlock-overlay');
        if (el) return el;
        el = document.createElement('div');
        el.id = 'plab-unlock-overlay';
        el.style.cssText = 'display:none;position:fixed;inset:0;z-index:9999;background:rgba(10,12,16,0.92);align-items:center;justify-content:center;';
        el.innerHTML = [
            '<form id="plab-unlock-form" style="background:#1b2130;border:1px solid #333;border-radius:10px;padding:20px;min-width:280px;max-width:90vw;color:#eee;font:14px/1.4 system-ui,sans-serif;">',
            '<h2 style="margin:0 0 8px;font-size:18px;">Password required</h2>',
            '<p style="margin:0 0 12px;color:#9aa3b5;">This project is password-protected. Enter the password to continue.</p>',
            '<label style="display:flex;flex-direction:column;gap:6px;margin-bottom:12px;">Project password',
            '<input id="plab-unlock-input" type="password" autocomplete="current-password" style="padding:8px;border-radius:6px;border:1px solid #444;background:#0f141f;color:#fff;"></label>',
            '<p id="plab-unlock-error" style="display:none;color:#ff8a80;margin:0 0 10px;"></p>',
            '<button type="submit" style="padding:8px 12px;border-radius:6px;border:0;background:#00bcd4;color:#000;font-weight:600;cursor:pointer;">Unlock</button>',
            '</form>'
        ].join('');
        document.body.appendChild(el);
        el.querySelector('#plab-unlock-form').addEventListener('submit', function (event) {
            event.preventDefault();
            const input = document.getElementById('plab-unlock-input');
            const err = document.getElementById('plab-unlock-error');
            const password = (input && input.value) || '';
            if (!password || !unlockForProject) return;
            err.style.display = 'none';
            fetch('/api/projects/' + encodeURIComponent(unlockForProject) + '/unlock', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: password })
            }).then(function (response) {
                return response.json().then(function (payload) {
                    return { ok: response.ok, payload: payload || {} };
                });
            }).then(function (result) {
                if (!result.ok || !result.payload.token) {
                    err.textContent = result.payload.error || 'Wrong password';
                    err.style.display = 'block';
                    return;
                }
                writeUnlockToken(unlockForProject, result.payload.token);
                hideUnlockOverlay();
                if (input) input.value = '';
                sendHello(result.payload.token);
            }).catch(function () {
                err.textContent = 'Wrong password';
                err.style.display = 'block';
            });
        });
        return el;
    }

    function showUnlockOverlay(id) {
        unlockForProject = id;
        const el = ensureUnlockOverlay();
        el.style.display = 'flex';
        const input = document.getElementById('plab-unlock-input');
        if (input) setTimeout(function () { input.focus(); }, 50);
    }

    function hideUnlockOverlay() {
        const el = document.getElementById('plab-unlock-overlay');
        if (el) el.style.display = 'none';
    }

    function sendHello(unlockToken) {
        const hello = { type: 'hello', role: 'mapper' };
        if (projectId) hello.projectId = projectId;
        else if (unlockForProject) hello.projectId = unlockForProject;
        const id = clientId();
        if (id) hello.clientId = id;
        const token = unlockToken || readUnlockToken(hello.projectId || projectId || unlockForProject);
        if (token) hello.unlockToken = token;
        return send(hello);
    }

    function mediaBase(url) {
        return String(url || '').split('?')[0].split('/').filter(Boolean).pop() || '';
    }

    function scopeMedia(url) {
        const base = mediaBase(url);
        if (!base) return url;
        if (projectId) return '/media/' + projectId + '/' + base;
        if (String(url).indexOf('/media/') === 0) return url;
        return '/media/' + base;
    }

    function safeMediaFile(file) {
        const name = (file && file.name) || '';
        const match = name.match(/\.([A-Za-z0-9]{1,8})$/);
        const ext = match ? '.' + match[1].toLowerCase() : '';
        if (ext && MEDIA_EXT.has(ext)) return file;
        const mapped = EXT_BY_MIME[(file && file.type) || ''] || '';
        if (!mapped || !MEDIA_EXT.has('.' + mapped)) {
            throw new Error('Use an image, video, or audio file');
        }
        const stem = (name.replace(/\.[^.]+$/, '') || 'asset').replace(/[^\w.-]+/g, '_').slice(0, 60) || 'asset';
        return new File([file], stem + '.' + mapped, { type: file.type || 'application/octet-stream' });
    }

    async function uploadFile(file) {
        file = safeMediaFile(file);
        const body = new FormData();
        body.append('file', file, file.name);
        const response = await fetch('/api/media', { method: 'POST', body: body, headers: clientHeaders() });
        let payload = {};
        try { payload = await response.json(); } catch (err) { payload = {}; }
        if (!response.ok || !payload.url) throw new Error(payload.error || ('Upload failed (' + response.status + ')'));
        return payload;
    }

    async function uploadBlob(blobUrl) {
        let file = (typeof fileRegistry !== 'undefined' && fileRegistry[blobUrl]) ? fileRegistry[blobUrl] : null;
        if (!file) {
            const response = await fetch(blobUrl);
            if (!response.ok) throw new Error('Could not read local file');
            const blob = await response.blob();
            const mapped = EXT_BY_MIME[blob.type] || 'png';
            file = new File([blob], 'asset.' + mapped, { type: blob.type || 'application/octet-stream' });
        }
        return uploadFile(file);
    }

    async function uploadFiles(fileList) {
        const files = Array.from(fileList || []);
        for (let i = 0; i < files.length; i++) {
            try {
                await uploadFile(files[i]);
            } catch (err) {
                console.error('PLab map library upload failed', err);
                showStatus(err && err.message ? err.message : 'Upload failed', 'rejected');
            }
        }
    }

    async function deleteLibraryAsset(id) {
        if (!id) return { ok: false, error: 'Missing id' };
        const response = await fetch('/api/media/' + encodeURIComponent(id), {
            method: 'DELETE',
            headers: clientHeaders()
        });
        let payload = {};
        try { payload = await response.json(); } catch (err) { payload = {}; }
        if (!response.ok) return { ok: false, error: payload.error || ('Remove failed (' + response.status + ')') };
        return { ok: true };
    }

    function applyLibrary(list) {
        window.PLabMapLibrary = Array.isArray(list) ? list.slice() : [];
        if (typeof appState !== 'undefined' && appState) appState.assets = [];
        if (typeof refreshAllUI === 'function') {
            try { refreshAllUI(); } catch (err) { console.error('PLab map library refresh failed', err); }
        }
    }

    function migrateLayerLibraryRefs(mapAssets) {
        const library = window.PLabMapLibrary || [];
        const byOldId = {};
        (mapAssets || []).forEach(function (asset) {
            if (asset && asset.id) byOldId[asset.id] = asset;
        });
        walk(appState, function (item) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return;
            if (!item.assetId && !item.libraryId && !(typeof item.src === 'string' && item.src.indexOf('/media/') === 0)) return;
            const wantId = item.libraryId || item.assetId;
            let match = wantId ? library.find(function (asset) { return asset.id === wantId; }) : null;
            if (!match && typeof item.src === 'string' && item.src.indexOf('/media/') === 0) {
                const base = mediaBase(item.src);
                match = library.find(function (asset) { return mediaBase(asset.src) === base; });
            }
            if (!match && wantId && byOldId[wantId]) {
                const old = byOldId[wantId];
                const base = mediaBase(old.src);
                match = library.find(function (asset) { return mediaBase(asset.src) === base; });
                if (!match && typeof old.src === 'string' && old.src.indexOf('/media/') === 0) {
                    item.src = scopeMedia(old.src);
                }
            }
            if (match) {
                item.src = match.src;
                item.assetId = match.id;
                item.libraryId = match.id;
            }
        });
    }

    function plainObject(value) {
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    }

    function ensureActiveProj() {
        if (typeof activeProjId === 'undefined') return;
        const proj = appState.projectors || {};
        const vps = appState.virtualProjectors || {};
        if (proj[activeProjId] || vps[activeProjId]) return;
        const ids = Object.keys(proj);
        if (ids.length) activeProjId = ids[0];
        else {
            const vpIds = Object.keys(vps);
            if (vpIds.length) activeProjId = vpIds[0];
        }
    }

    function refreshEditor() {
        ensureActiveProj();
        if (typeof populateProj === 'function') populateProj();
        if (typeof refreshAllUI === 'function') refreshAllUI();
        if (typeof resizePreviewStage === 'function') resizePreviewStage();
    }

    function rememberDoc() {
        try { lastDoc = JSON.stringify(documentSnapshot()); } catch (err) { lastDoc = null; }
        try { lastSentKey = JSON.stringify(outgoingMap()); } catch (err) { lastSentKey = null; }
    }

    function applyDocument(map) {
        applying = true;
        saveGen += 1;
        window.clearTimeout(saveTimer);
        const previewPending = preview !== lastSentPreview;
        needsSave = previewPending;
        dirty = false;
        try {
            const legacyAssets = Array.isArray(map.assets) ? map.assets : [];
            appState = {
                assets: [],
                projectors: plainObject(map.projectors),
                virtualProjectors: plainObject(map.virtualProjectors)
            };
            migrateLayerLibraryRefs(legacyAssets);
            try { refreshEditor(); } catch (err) { console.error('PLab map refresh failed', err); }
            rememberDoc();
        } finally {
            applying = false;
        }
        if (previewPending) scheduleSave();
    }

    function mergeOutputIds(map) {
        const remote = map && map.projectors;
        if (!remote || !appState || !appState.projectors) return;
        Object.keys(remote).forEach(function (id) {
            const incoming = remote[id];
            const local = appState.projectors[id];
            if (local && incoming && incoming.outputId && local.outputId !== incoming.outputId) {
                local.outputId = incoming.outputId;
            }
        });
    }

    function mapProjectorCount(map) {
        const projectors = map && map.projectors;
        if (!projectors || typeof projectors !== 'object' || Array.isArray(projectors)) return 0;
        return Object.keys(projectors).length;
    }

    function seedInitialProjector(map) {
        const scene = createScene('Scene 1');
        scene.layers.push(createLayer());
        appState = {
            assets: [],
            projectors: {
                '1': {
                    resolution: { w: 1024, h: 768 },
                    groups: [scene],
                    activeGroupId: scene.id,
                    contentSourceId: null,
                    geoMap: {}
                }
            },
            virtualProjectors: plainObject(map.virtualProjectors)
        };
        activeProjId = '1';
        activeLayerId = scene.layers[0].id;
    }

    function handleMap(msg) {
        if (!installed || typeof appState === 'undefined') {
            pendingMap = msg;
            return;
        }
        if (Array.isArray(msg.library)) applyLibrary(msg.library);
        const first = !initialMapSeen;
        initialMapSeen = true;
        window.PLabMapAwaitingMap = false;
        sawMap = true;
        allowSave = true;
        const map = msg.map || {};
        let current = '';
        let localBlobs = false;
        try {
            current = JSON.stringify(outgoingMap());
            localBlobs = hasBlobs(appState);
        } catch (err) {
            console.error('PLab map serialize failed', err);
            return;
        }
        const pendingLocal = dirty || (lastSentKey !== null && current !== lastSentKey);
        if (first && mapProjectorCount(map) === 0 && !pendingLocal && !localBlobs) {
            seedInitialProjector(map);
            try { refreshEditor(); } catch (err) { console.error('PLab map refresh failed', err); }
            lastDoc = null;
            if (typeof broadcast === 'function') broadcast();
            clearStatus('rejected');
            return;
        }
        if (pendingLocal || localBlobs) {
            mergeOutputIds(map);
            try { lastDoc = JSON.stringify(documentSnapshot()); } catch (err) { /* keep previous */ }
            if (first) {
                try { refreshEditor(); } catch (err) { console.error('PLab map refresh failed', err); }
            }
            if (pendingLocal) scheduleSave();
        } else {
            applyDocument(map);
        }
        clearStatus('rejected');
    }

    function send(msg) {
        if (socket && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify(msg));
            return true;
        }
        return false;
    }

    function scheduleSave() {
        needsSave = true;
        const gen = ++saveGen;
        window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(function () { flushSave(gen); }, 400);
    }

    async function rewriteBlobs() {
        if (typeof appState === 'undefined' || !appState) return;
        const urls = [];
        walk(appState, function (item) {
            if (typeof item.src === 'string' && item.src.indexOf('blob:') === 0 && urls.indexOf(item.src) === -1) urls.push(item.src);
            if (item.mask && typeof item.mask.src === 'string' && item.mask.src.indexOf('blob:') === 0 && urls.indexOf(item.mask.src) === -1) {
                urls.push(item.mask.src);
            }
        });
        for (let i = 0; i < urls.length; i++) {
            const blobUrl = urls[i];
            try {
                const payload = await uploadBlob(blobUrl);
                const next = scopeMedia(payload.url);
                walk(appState, function (item) {
                    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
                    if (item.src === blobUrl) {
                        item.src = next;
                        if (payload.id) {
                            item.assetId = payload.id;
                            item.libraryId = payload.id;
                        }
                    }
                    if (item.mask && item.mask.src === blobUrl) item.mask.src = next;
                });
            } catch (err) {
                console.error('PLab map upload failed', err);
            }
        }
    }

    async function flushSave(gen) {
        if (gen !== saveGen) return;
        if (!installed || !allowSave || applying) return;
        try {
            await rewriteBlobs();
        } catch (err) {
            console.error('PLab map upload failed', err);
        }
        if (gen !== saveGen || applying) return;
        let map;
        try { map = outgoingMap(); } catch (err) {
            console.error('PLab map serialize failed', err);
            return;
        }
        const key = JSON.stringify(map);
        if (key === lastSentKey && preview === lastSentPreview) {
            needsSave = false;
            try { lastDoc = JSON.stringify(documentSnapshot()); } catch (err) { /* ignore */ }
            return;
        }
        if (!send({ type: 'saveMap', map: map, preview: preview })) {
            needsSave = true;
            return;
        }
        lastSentKey = key;
        lastSentPreview = preview;
        needsSave = false;
        if (gen === saveGen) dirty = false;
        try { lastDoc = JSON.stringify(documentSnapshot()); } catch (err) { /* ignore */ }
    }

    function handleBroadcast() {
        if (!installed || applying || typeof appState === 'undefined') return;
        let snap;
        try { snap = JSON.stringify(documentSnapshot()); } catch (err) { return; }
        if (snap === lastDoc) return;
        lastDoc = snap;
        dirty = true;
        scheduleSave();
    }

    function bindPreview() {
        const btn = document.getElementById('btn-live-preview');
        if (!btn || btn.dataset.bound === '1') return;
        btn.dataset.bound = '1';
        // Safe default: off. Audition paints outputs without house GO / standby / looks.
        preview = false;
        btn.setAttribute('aria-pressed', 'false');
        btn.textContent = 'Audition';
        btn.title = 'Audition on projectors (does not GO or change standby). Off restores the house look.';
        btn.addEventListener('click', function () {
            preview = !preview;
            btn.setAttribute('aria-pressed', preview ? 'true' : 'false');
            btn.classList.toggle('active-tool', preview);
            scheduleSave();
        });
    }

    function wrapFns() {
        if (typeof loadProject === 'function' && !loadProject.__plab) {
            const original = loadProject;
            const wrapped = async function (input) {
                let before = '';
                try { before = JSON.stringify(documentSnapshot()); } catch (err) { before = ''; }
                await original(input);
                if (typeof appState !== 'undefined' && appState) appState.assets = [];
                let after = '';
                try { after = JSON.stringify(documentSnapshot()); } catch (err) { after = ''; }
                if (before !== after) {
                    lastDoc = after;
                    dirty = true;
                    scheduleSave();
                }
            };
            wrapped.__plab = true;
            loadProject = wrapped;
        }
        if (typeof importAssets === 'function' && !importAssets.__plab) {
            const original = importAssets;
            const wrapped = function (files) {
                void uploadFiles(files);
            };
            wrapped.__plab = true;
            wrapped._original = original;
            importAssets = wrapped;
        }
    }

    function importZip(file) {
        if (!file) return Promise.resolve();
        if (!installed || typeof loadProject !== 'function') {
            pendingZips.push(file);
            return Promise.resolve();
        }
        return loadProject({ files: [file], value: '' });
    }

    function connect() {
        if (stopped) return;
        const proto = location.protocol === 'https:' ? 'wss' : 'ws';
        const next = new WebSocket(proto + '://' + location.host + '/ws');
        socket = next;
        next.onopen = function () {
            if (stopped) {
                next.close();
                return;
            }
            retry = 0;
            sendHello();
            clearStatus('offline');
            if (needsSave) scheduleSave();
        };
        next.onmessage = function (event) {
            let msg;
            try { msg = JSON.parse(String(event.data)); } catch (err) { return; }
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'authRequired') {
                if (typeof msg.projectId === 'string' && msg.projectId) {
                    const existing = readUnlockToken(msg.projectId);
                    if (existing) {
                        unlockForProject = msg.projectId;
                        sendHello(existing);
                        return;
                    }
                    showUnlockOverlay(msg.projectId);
                } else showStatus('Password required', 'rejected');
                return;
            }
            if (msg.type === 'rejected') {
                const reason = typeof msg.reason === 'string' && msg.reason ? msg.reason : 'Rejected';
                showStatus(reason, 'rejected');
                return;
            }
            if (msg.type === 'mapUpdated') return;
            if (msg.type === 'map') {
                hideUnlockOverlay();
                handleMap(msg);
            }
        };
        next.onclose = function () {
            if (stopped) return;
            if (socket === next) showStatus('Disconnected — reconnecting', 'offline');
            const delay = Math.min(1000 * Math.pow(2, retry), 5000);
            retry += 1;
            retryTimer = window.setTimeout(connect, delay);
        };
        next.onerror = function () { next.close(); };
    }

    function install() {
        if (installed) return;
        installed = true;
        bindPreview();
        wrapFns();
        if (pendingMap) {
            const msg = pendingMap;
            pendingMap = null;
            handleMap(msg);
        }
        if (!projectId || sawMap) allowSave = true;
        if (lastDoc === null && typeof appState !== 'undefined') {
            try { lastDoc = JSON.stringify(documentSnapshot()); } catch (err) { lastDoc = null; }
        }
        window.setTimeout(function () {
            if (!allowSave) allowSave = true;
            if (needsSave) scheduleSave();
        }, 2500);
        if (allowSave && needsSave) scheduleSave();
        while (pendingZips.length) {
            const file = pendingZips.shift();
            importZip(file);
        }
    }

    window.PLabMapBridge = {
        onBroadcast: handleBroadcast,
        importZip: importZip,
        uploadFiles: uploadFiles,
        deleteLibraryAsset: deleteLibraryAsset,
        getLibrary: function () { return window.PLabMapLibrary || []; }
    };
    window.PLabMapChannel = {
        postMessage: function (data) {
            if (window.PLabMapBridge && typeof window.PLabMapBridge.onBroadcast === 'function') {
                window.PLabMapBridge.onBroadcast(data);
            }
        }
    };

    bindPreview();
    connect();
    window.addEventListener('load', function () { window.setTimeout(install, 0); });
    window.addEventListener('pagehide', function () {
        stopped = true;
        window.clearTimeout(retryTimer);
        if (socket) socket.close();
    });
})();
