// --- PROJECT LIBRARY (same MediaAsset list the controller uses) ---

function projectLibraryVisual() {
    const list = (window.PLabMapLibrary || []).filter(a => a && (a.kind === 'image' || a.kind === 'video'));
    return list;
}

function libraryAssetView(asset) {
    if (!asset) return null;
    const name = asset.fileName || asset.name || asset.id || '';
    const src = asset.src || '';
    const isGif = /\.gif$/i.test(name) || /\.gif$/i.test(src);
    const type = asset.kind === 'video' || asset.type === 'video-file'
        ? 'video-file'
        : (isGif || asset.type === 'gif' ? 'gif' : 'file');
    return { id: asset.id, name, type, src, libraryId: asset.id, kind: asset.kind || (type === 'video-file' ? 'video' : 'image') };
}

function findLibraryAsset(assetId) {
    if (!assetId) return null;
    const raw = (window.PLabMapLibrary || []).find(a => a && a.id === assetId);
    return libraryAssetView(raw);
}

function importAssets(files) {
    if (!files || files.length === 0) return;
    if (window.PLabMapBridge && typeof window.PLabMapBridge.uploadFiles === 'function') {
        void window.PLabMapBridge.uploadFiles(files);
        return;
    }
    // Offline fallback (no hub): keep local blobs until a bridge save uploads them.
    Array.from(files).forEach(file => {
        const blobUrl = URL.createObjectURL(file);
        fileRegistry[blobUrl] = file;
        const isGif = file.type === 'image/gif' || file.name.match(/\.gif$/i);
        const type = isGif ? 'gif' : (file.type.startsWith('video') ? 'video-file' : 'file');
        if (!appState.assets) appState.assets = [];
        appState.assets.push({ id: 'A' + Date.now() + Math.random().toString(16).slice(2), name: file.name, type, src: blobUrl });
    });
    refreshAllUI();
}

async function deleteAsset(assetId, event) {
    if (event) event.stopPropagation();
    const asset = findLibraryAsset(assetId);
    const label = asset ? asset.name : assetId;
    if (!confirm((currentLang === 'en' ? 'Remove "' : '從媒體庫移除「') + label + (currentLang === 'en' ? '" from the library?' : '」？'))) return;
    if (window.PLabMapBridge && typeof window.PLabMapBridge.deleteLibraryAsset === 'function') {
        const result = await window.PLabMapBridge.deleteLibraryAsset(assetId);
        if (!result.ok) {
            alert(result.error || 'Could not remove that file');
            return;
        }
        // Layers keep their existing /media src until edited — same as cue behavior.
        return;
    }
    if (appState.assets) appState.assets = appState.assets.filter(a => a.id !== assetId);
    refreshAllUI();
}

let _assetPickerCallback = null;

function selectAssetForLayer(assetId) {
    if (_assetPickerCallback) { _assetPickerCallback(assetId); _assetPickerCallback = null; return; }
    saveState();
    const l = getLayer();
    if (!l) return;

    const asset = findLibraryAsset(assetId);
    if (asset) {
        l.sourceType = asset.type === 'file' ? 'file' : 'video-file';
        if (asset.type === 'gif') {
            l.sourceType = 'gif';
            l.warpMode = 'corner';
        }

        l.src = asset.src;
        l.assetId = asset.id;
        l.libraryId = asset.id;

        document.getElementById('asset-picker-modal').classList.add('hidden');
        document.getElementById('inp-source-type').value = 'asset';

        updateSourceUI();
        broadcast();
    }
}

// --- SURFACE GEO (durable house warp) ---
const SURFACE_GEO_KEYS = ['corners', 'meshGrid', 'warpMode', 'gridSize', 'meshUseTriangles', 'meshFixEdges', 'bezierData'];

function cloneSurfaceGeoFromLayer(l) {
    if (!l) return null;
    const geo = {};
    SURFACE_GEO_KEYS.forEach(k => {
        if (l[k] === undefined) return;
        geo[k] = (k === 'corners' || k === 'meshGrid' || k === 'bezierData') ? JSON.parse(JSON.stringify(l[k])) : l[k];
    });
    return geo;
}

function applySurfaceGeoToLayers(layers, surfaceGeo) {
    if (!surfaceGeo || !layers) return layers;
    layers.forEach(l => {
        if (!l || l.inset === true) return;
        SURFACE_GEO_KEYS.forEach(k => {
            if (surfaceGeo[k] === undefined) return;
            l[k] = (k === 'corners' || k === 'meshGrid' || k === 'bezierData') ? JSON.parse(JSON.stringify(surfaceGeo[k])) : surfaceGeo[k];
        });
    });
    return layers;
}

/** Keep house warp on the projector / VP when editing a non-inset layer. */
function syncSurfaceGeoFromLayer(l) {
    if (!l || l.inset === true) return;
    const surface = getActiveSurface();
    if (!surface) return;
    surface.surfaceGeo = cloneSurfaceGeoFromLayer(l);
}

function getActiveSurface() {
    if (activeProjId && appState.virtualProjectors && appState.virtualProjectors[activeProjId]) {
        return appState.virtualProjectors[activeProjId];
    }
    if (activeProjId && appState.projectors[activeProjId]) return appState.projectors[activeProjId];
    return null;
}

function edgeBlendFromMember(member, proj) {
    const bl = member.blend || { left: 0, right: 0, top: 0, bottom: 0, gamma: 1 };
    const pw = proj.resolution.w, ph = proj.resolution.h;
    const gamma = (typeof bl.gamma === 'number' && bl.gamma > 0) ? bl.gamma : 1;
    return {
        left: bl.left / pw, right: bl.right / pw, top: bl.top / ph, bottom: bl.bottom / ph,
        gamma
    };
}

// --- STANDARD LOGIC ---
function broadcast() {
    const editing = typeof getLayer === 'function' ? getLayer() : null;
    if (editing && !editing.inset) syncSurfaceGeoFromLayer(editing);
    // Collect projector IDs claimed by virtual projectors
    const vpMembers = new Set();
    if (appState.virtualProjectors) {
        Object.values(appState.virtualProjectors).forEach(vp => {
            (vp.members || []).forEach(m => vpMembers.add(m.projId));
        });
    }

    // Broadcast regular projectors (skip those owned by a VP)
    Object.keys(appState.projectors).forEach(pid => {
        if (vpMembers.has(pid)) return;
        const p = appState.projectors[pid];
        const sourceId = p.contentSourceId || pid;
        const sourceProj = appState.projectors[sourceId];
        const activeScene = sourceProj.groups.find(g => g.id === sourceProj.activeGroupId);
        if(!activeScene) return;
        let layersToSend = isTestGrid ? [getTestGridLayer()] : JSON.parse(JSON.stringify(activeScene.layers));
        if (p.contentSourceId || isTestGrid) {
            layersToSend.forEach(l => {
                if (!p.geoMap) p.geoMap = {};
                if (p.geoMap[l.id]) { l.corners = p.geoMap[l.id].corners; l.meshGrid = p.geoMap[l.id].meshGrid; l.warpMode = p.geoMap[l.id].warpMode; l.gridSize = p.geoMap[l.id].gridSize; l.meshUseTriangles = p.geoMap[l.id].meshUseTriangles; l.meshFixEdges = p.geoMap[l.id].meshFixEdges; if(p.geoMap[l.id].bezierData) l.bezierData = p.geoMap[l.id].bezierData; }
                else { p.geoMap[l.id] = { corners: l.corners, meshGrid: l.meshGrid, warpMode: l.warpMode, gridSize: l.gridSize, meshUseTriangles: l.meshUseTriangles, meshFixEdges: l.meshFixEdges, bezierData: l.bezierData }; }
            });
        }
        applySurfaceGeoToLayers(layersToSend, p.surfaceGeo || null);
        if (isTestGrid) { layersToSend[0].sourceType='url'; layersToSend[0].src='https://threejs.org/examples/textures/uv_grid_opengl.jpg'; }
        channel.postMessage({
            targetId: pid,
            layers: layersToSend,
            correction: p.correction || null,
            overlapMap: p.overlapMap || null,
            greyscaleMask: !!p.greyscaleMask,
            stageMaskSrc: p.stageMaskSrc || null,
            transition: { type: activeScene.transition, duration: activeScene.transDuration },
            type: isTestGrid ? 'TEST_GRID' : 'UPDATE'
        });
    });

    // Broadcast virtual projectors to their member projectors with crop offsets
    if (appState.virtualProjectors) {
        Object.keys(appState.virtualProjectors).forEach(vpId => broadcastVP(vpId));
    }
}

function getVPResolution(vp) {
    if (!vp.members || vp.members.length === 0) return { w: 0, h: 0 };
    let maxX = 0, maxY = 0;
    vp.members.forEach(m => {
        const proj = appState.projectors[m.projId];
        if (!proj) return;
        maxX = Math.max(maxX, m.x + proj.resolution.w);
        maxY = Math.max(maxY, m.y + proj.resolution.h);
    });
    return { w: maxX, h: maxY };
}

function broadcastVP(vpId) {
    const vp = appState.virtualProjectors[vpId];
    if (!vp || !vp.members || vp.members.length === 0) return;
    const activeScene = vp.groups.find(g => g.id === vp.activeGroupId);
    if (!activeScene) return;
    const totalRes = getVPResolution(vp);
    if (totalRes.w === 0 || totalRes.h === 0) return;

    vp.members.forEach(member => {
        const proj = appState.projectors[member.projId];
        if (!proj) return;
        const layers = applySurfaceGeoToLayers(JSON.parse(JSON.stringify(activeScene.layers)), vp.surfaceGeo || null);
        const cropOffset = {
            left:   (member.x / totalRes.w) * 2 - 1,
            right:  ((member.x + proj.resolution.w) / totalRes.w) * 2 - 1,
            top:    1 - (member.y / totalRes.h) * 2,
            bottom: 1 - ((member.y + proj.resolution.h) / totalRes.h) * 2
        };
        channel.postMessage({
            targetId: member.projId,
            layers,
            cropOffset,
            edgeBlend: edgeBlendFromMember(member, proj),
            correction: proj.correction || null,
            overlapMap: proj.overlapMap || null,
            greyscaleMask: !!(vp.greyscaleMask || proj.greyscaleMask),
            stageMaskSrc: vp.stageMaskSrc || proj.stageMaskSrc || null,
            transition: { type: activeScene.transition, duration: activeScene.transDuration },
            type: 'UPDATE'
        });
    });
}
// --- PROJECTOR CORRECTION ---
function _defaultCorrection() { return { vKeystone:0, hKeystone:0, brightness:1, gamma:1, rGain:1, gGain:1, bGain:1, blackLevel:0 }; }
function _ensureCorrection(p) { if (!p.correction) p.correction = _defaultCorrection(); return p.correction; }
let overlapMapEditor = null;

function _clone(obj) { return JSON.parse(JSON.stringify(obj)); }
function _clamp01(v) { return Math.max(0, Math.min(1, v)); }

function _solveLinearSystem(A, b) {
    const n = A.length;
    const M = A.map((row, i) => row.concat([b[i]]));
    for (let i = 0; i < n; i++) {
        let maxRow = i;
        let maxVal = Math.abs(M[i][i]);
        for (let r = i + 1; r < n; r++) {
            const v = Math.abs(M[r][i]);
            if (v > maxVal) { maxVal = v; maxRow = r; }
        }
        if (maxVal < 1e-10) return null;
        if (maxRow !== i) {
            const tmp = M[i];
            M[i] = M[maxRow];
            M[maxRow] = tmp;
        }
        for (let r = i + 1; r < n; r++) {
            const f = M[r][i] / M[i][i];
            for (let c = i; c <= n; c++) M[r][c] -= f * M[i][c];
        }
    }
    const x = new Array(n).fill(0);
    for (let i = n - 1; i >= 0; i--) {
        let sum = M[i][n];
        for (let c = i + 1; c < n; c++) sum -= M[i][c] * x[c];
        x[i] = sum / M[i][i];
    }
    return x;
}

function _computeHomographyLS(srcPts, dstPts) {
    const n = Math.min(srcPts.length, dstPts.length);
    if (n < 4) return null;
    const rows = [];
    const rhs = [];
    for (let i = 0; i < n; i++) {
        const x = srcPts[i].x, y = srcPts[i].y;
        const u = dstPts[i].x, v = dstPts[i].y;
        rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); rhs.push(u);
        rows.push([0, 0, 0, x, y, 1, -v * x, -v * y]); rhs.push(v);
    }

    const m = 8;
    const AtA = Array.from({ length: m }, () => Array(m).fill(0));
    const Atb = Array(m).fill(0);
    for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        for (let i = 0; i < m; i++) {
            Atb[i] += row[i] * rhs[r];
            for (let j = 0; j < m; j++) AtA[i][j] += row[i] * row[j];
        }
    }
    const x = _solveLinearSystem(AtA, Atb);
    if (!x) return null;
    return [x[0], x[1], x[2], x[3], x[4], x[5], x[6], x[7], 1];
}

function _applyHomographyNorm(h, p) {
    const w = h[6] * p.x + h[7] * p.y + h[8];
    if (Math.abs(w) < 1e-10) return null;
    return {
        x: (h[0] * p.x + h[1] * p.y + h[2]) / w,
        y: (h[3] * p.x + h[4] * p.y + h[5]) / w
    };
}

function _pickUniqueIndices(n, k) {
    const chosen = new Set();
    while (chosen.size < k) chosen.add(Math.floor(Math.random() * n));
    return Array.from(chosen);
}

function _computeHomographyRANSAC(srcPts, dstPts, opts = {}) {
    const n = Math.min(srcPts.length, dstPts.length);
    if (n < 4) return null;

    const iterations = opts.iterations || 250;
    const inlierThreshold = opts.inlierThreshold || 0.02; // normalized 0..1 space
    const minInliers = opts.minInliers || 4;

    let best = null;

    for (let it = 0; it < iterations; it++) {
        const idx = _pickUniqueIndices(n, 4);
        const s4 = idx.map(i => srcPts[i]);
        const d4 = idx.map(i => dstPts[i]);
        const h = _computeHomographyLS(s4, d4);
        if (!h) continue;

        const inliers = [];
        let sqErrSum = 0;
        for (let i = 0; i < n; i++) {
            const pred = _applyHomographyNorm(h, srcPts[i]);
            if (!pred) continue;
            const dx = pred.x - dstPts[i].x;
            const dy = pred.y - dstPts[i].y;
            const err = Math.sqrt(dx * dx + dy * dy);
            if (err <= inlierThreshold) {
                inliers.push(i);
                sqErrSum += err * err;
            }
        }

        if (inliers.length < minInliers) continue;

        const meanSq = sqErrSum / Math.max(1, inliers.length);
        if (!best || inliers.length > best.inliers.length || (inliers.length === best.inliers.length && meanSq < best.meanSq)) {
            best = { inliers, meanSq };
        }
    }

    if (!best) {
        const fallback = _computeHomographyLS(srcPts, dstPts);
        if (!fallback) return null;
        return { matrix: fallback, inliers: Array.from({ length: n }, (_, i) => i), total: n, threshold: inlierThreshold, robust: false };
    }

    const sIn = best.inliers.map(i => srcPts[i]);
    const dIn = best.inliers.map(i => dstPts[i]);
    const refined = _computeHomographyLS(sIn, dIn) || _computeHomographyLS(srcPts, dstPts);
    if (!refined) return null;
    return { matrix: refined, inliers: best.inliers, total: n, threshold: inlierThreshold, robust: true };
}

function populateOverlapMapUI() {
    const p = isVP(activeProjId) ? null : appState.projectors[activeProjId];
    const sel = document.getElementById('corr-map-ref');
    const status = document.getElementById('corr-map-status');
    const btnOpen = document.getElementById('btn-open-overlap-map');
    const btnClear = document.getElementById('btn-clear-overlap-map');
    if (!sel || !status || !btnOpen || !btnClear) return;
    if (!p) {
        sel.innerHTML = '<option value="">N/A</option>';
        sel.disabled = true;
        btnOpen.disabled = true;
        btnClear.disabled = true;
        status.textContent = 'Only physical projectors support overlap mapping.';
        return;
    }

    const refs = Object.keys(appState.projectors).filter(pid => pid !== activeProjId);
    sel.innerHTML = '';
    refs.forEach(pid => {
        const opt = document.createElement('option');
        opt.value = pid;
        opt.textContent = 'P' + pid;
        sel.appendChild(opt);
    });

    const map = p.overlapMap || null;
    const refId = map?.refProjId && refs.includes(map.refProjId) ? map.refProjId : (refs[0] || '');
    if (refId) sel.value = refId;
    sel.disabled = refs.length === 0;
    btnOpen.disabled = refs.length === 0;
    btnClear.disabled = !map;

    if (map && map.pairs?.length) {
        status.textContent = `Mapped from P${map.refProjId}: ${map.pairs.length} point pairs.`;
    } else {
        status.textContent = refs.length ? 'No mapping. Add at least 4 pairs.' : 'Add another projector to enable mapping.';
    }
}

function updateOverlapRefProjector() {
    const p = appState.projectors[activeProjId];
    const sel = document.getElementById('corr-map-ref');
    if (!p || !sel) return;
    const refId = sel.value || null;
    if (!refId) return;
    if (p.overlapMap && p.overlapMap.refProjId !== refId) {
        saveState();
        p.overlapMap.refProjId = refId;
        p.overlapMap.matrix = null;
    }
    populateOverlapMapUI();
}

function _drawPointMarker(host, x, y, txt, color, dashed = false) {
    const d = document.createElement('div');
    d.style.position = 'absolute';
    d.style.left = (x * 100).toFixed(4) + '%';
    d.style.top = (y * 100).toFixed(4) + '%';
    d.style.width = '12px';
    d.style.height = '12px';
    d.style.transform = 'translate(-50%, -50%)';
    d.style.borderRadius = '50%';
    d.style.border = '2px solid ' + color;
    d.style.background = '#111';
    if (dashed) d.style.borderStyle = 'dashed';
    d.style.pointerEvents = 'none';
    host.appendChild(d);

    const t = document.createElement('div');
    t.textContent = txt;
    t.style.position = 'absolute';
    t.style.left = (x * 100).toFixed(4) + '%';
    t.style.top = (y * 100).toFixed(4) + '%';
    t.style.transform = 'translate(8px, -14px)';
    t.style.fontSize = '10px';
    t.style.color = color;
    t.style.fontWeight = 'bold';
    t.style.pointerEvents = 'none';
    host.appendChild(t);
}

function _renderOverlapMapEditor() {
    if (!overlapMapEditor) return;
    const a = document.getElementById('overlap-map-a');
    const b = document.getElementById('overlap-map-b');
    const hint = document.getElementById('overlap-map-hint');
    const list = document.getElementById('overlap-map-pairs');
    const titleA = document.getElementById('overlap-map-title-a');
    const titleB = document.getElementById('overlap-map-title-b');
    if (!a || !b || !hint || !list || !titleA || !titleB) return;

    titleA.textContent = `Projector A (P${overlapMapEditor.refProjId})`;
    titleB.textContent = `Projector B (P${overlapMapEditor.targetProjId})`;

    a.innerHTML = '';
    b.innerHTML = '';
    overlapMapEditor.pairs.forEach((pair, idx) => {
        _drawPointMarker(a, pair.a.x, pair.a.y, String(idx + 1), '#00bcd4');
        _drawPointMarker(b, pair.b.x, pair.b.y, String(idx + 1), '#ff9800');
    });
    if (overlapMapEditor.pendingA) {
        _drawPointMarker(a, overlapMapEditor.pendingA.x, overlapMapEditor.pendingA.y, 'A*', '#8be9ff', true);
    }

    hint.textContent = overlapMapEditor.pendingA
        ? 'A point selected. Click corresponding point on Projector B.'
        : 'Waiting for Projector A point...';

    if (!overlapMapEditor.pairs.length) {
        list.innerHTML = '<div style="color:#666; font-size:11px;">No point pairs yet.</div>';
    } else {
        list.innerHTML = overlapMapEditor.pairs.map((pair, idx) => {
            return `<div style="display:flex; justify-content:space-between; gap:10px; padding:2px 0; border-bottom:1px solid #222; color:#aaa; font-size:11px;">
                <span>#${idx + 1}</span>
                <span style="color:#00bcd4;">A(${pair.a.x.toFixed(3)}, ${pair.a.y.toFixed(3)})</span>
                <span style="color:#f90;">B(${pair.b.x.toFixed(3)}, ${pair.b.y.toFixed(3)})</span>
            </div>`;
        }).join('');
    }
}

function _getNormPointFromClick(ev, el) {
    const r = el.getBoundingClientRect();
    const x = _clamp01((ev.clientX - r.left) / r.width);
    const y = _clamp01((ev.clientY - r.top) / r.height);
    return { x, y };
}

function openOverlapMapEditor() {
    const p = appState.projectors[activeProjId];
    if (!p) return;
    const refSel = document.getElementById('corr-map-ref');
    const refId = (refSel && refSel.value) || p.overlapMap?.refProjId;
    if (!refId) return alert('Please select reference projector A first.');

    const modal = document.getElementById('overlap-map-modal');
    const a = document.getElementById('overlap-map-a');
    const b = document.getElementById('overlap-map-b');
    if (!modal || !a || !b) return;

    overlapMapEditor = {
        targetProjId: activeProjId,
        refProjId: refId,
        pairs: _clone(p.overlapMap?.pairs || []),
        pendingA: null
    };

    a.onclick = (ev) => {
        if (!overlapMapEditor) return;
        overlapMapEditor.pendingA = _getNormPointFromClick(ev, a);
        _renderOverlapMapEditor();
    };
    b.onclick = (ev) => {
        if (!overlapMapEditor) return;
        if (!overlapMapEditor.pendingA) return;
        const bp = _getNormPointFromClick(ev, b);
        overlapMapEditor.pairs.push({ a: overlapMapEditor.pendingA, b: bp });
        overlapMapEditor.pendingA = null;
        _renderOverlapMapEditor();
    };

    modal.classList.remove('hidden');
    _renderOverlapMapEditor();
}

function openOverlapMapEditorFor(targetProjId, refProjId) {
    return openOverlapMapEditorForMode(targetProjId, refProjId, 'map');
}

function openOverlapMapEditorForMode(targetProjId, refProjId, mode = 'map') {
    const p = appState.projectors[targetProjId];
    if (!p) return;
    if (!refProjId || !appState.projectors[refProjId]) return alert('Please select valid projector A and B.');
    if (targetProjId === refProjId) return alert('Projector A and B must be different.');

    const modal = document.getElementById('overlap-map-modal');
    const a = document.getElementById('overlap-map-a');
    const b = document.getElementById('overlap-map-b');
    if (!modal || !a || !b) return;

    overlapMapEditor = {
        targetProjId,
        refProjId,
        mode,
        pairs: _clone((mode === 'map' && p.overlapMap && p.overlapMap.refProjId === refProjId) ? p.overlapMap.pairs || [] : []),
        pendingA: null
    };

    a.onclick = (ev) => {
        if (!overlapMapEditor) return;
        overlapMapEditor.pendingA = _getNormPointFromClick(ev, a);
        _renderOverlapMapEditor();
    };
    b.onclick = (ev) => {
        if (!overlapMapEditor) return;
        if (!overlapMapEditor.pendingA) return;
        const bp = _getNormPointFromClick(ev, b);
        overlapMapEditor.pairs.push({ a: overlapMapEditor.pendingA, b: bp });
        overlapMapEditor.pendingA = null;
        _renderOverlapMapEditor();
    };

    modal.classList.remove('hidden');
    _renderOverlapMapEditor();
}

function closeOverlapMapEditor() {
    const modal = document.getElementById('overlap-map-modal');
    if (modal) modal.classList.add('hidden');
    overlapMapEditor = null;
}

function removeLastOverlapPair() {
    if (!overlapMapEditor || !overlapMapEditor.pairs.length) return;
    overlapMapEditor.pairs.pop();
    _renderOverlapMapEditor();
}

function resetOverlapPairs() {
    if (!overlapMapEditor) return;
    overlapMapEditor.pairs = [];
    overlapMapEditor.pendingA = null;
    _renderOverlapMapEditor();
}

function saveOverlapMapEditor() {
    if (!overlapMapEditor) return;
    if (overlapMapEditor.pairs.length < 4) return alert('Need at least 4 point pairs.');

    const src = overlapMapEditor.pairs.map(p => p.a);
    const dst = overlapMapEditor.pairs.map(p => p.b);
    const fit = _computeHomographyRANSAC(src, dst, { iterations: 300, inlierThreshold: 0.02, minInliers: 4 });
    if (!fit || !fit.matrix) return alert('Failed to compute mapping matrix. Try points with wider spread.');

    saveState();
    const p = appState.projectors[overlapMapEditor.targetProjId];
    p.overlapMap = {
        refProjId: overlapMapEditor.refProjId,
        pairs: _clone(overlapMapEditor.pairs),
        matrix: fit.matrix,
        fit: {
            robust: !!fit.robust,
            inliers: fit.inliers.length,
            total: fit.total,
            threshold: fit.threshold
        }
    };
    closeOverlapMapEditor();
    populateOverlapMapUI();
    broadcast();
}

function clearOverlapMap() {
    const p = appState.projectors[activeProjId];
    if (!p || !p.overlapMap) return;
    saveState();
    delete p.overlapMap;
    populateOverlapMapUI();
    broadcast();
}

function populateCorrectionUI() {
    const p = isVP(activeProjId) ? null : appState.projectors[activeProjId];
    const corrPanel = document.getElementById('proj-correction-panel');
    if (!corrPanel) return;
    if (!p) { corrPanel.style.display = 'none'; return; }
    corrPanel.style.display = '';
    const c = p.correction || _defaultCorrection();
    const ids = ['vKeystone','hKeystone','brightness','gamma','rGain','gGain','bGain','blackLevel'];
    ids.forEach(k => {
        const el = document.getElementById('corr-' + k);
        if (el) el.value = c[k] != null ? c[k] : (k === 'brightness' || k.endsWith('Gain') ? 1 : k === 'gamma' ? 1 : 0);
    });
    _updateCorrLabels(c);
    populateOverlapMapUI();
}

function _updateCorrLabels(c) {
    const fmt = (k, v) => {
        if (k === 'vKeystone' || k === 'hKeystone') return (v||0).toFixed(1) + '°';
        if (k === 'blackLevel') return (v||0).toFixed(3);
        return (v||0).toFixed(2);
    };
    ['vKeystone','hKeystone','brightness','gamma','rGain','gGain','bGain','blackLevel'].forEach(k => {
        const lbl = document.getElementById('corr-' + k + '-val');
        if (lbl) lbl.textContent = fmt(k, c[k]);
    });
}

function updateCorrection(cat) {
    saveState();
    const p = appState.projectors[activeProjId]; if (!p) return;
    const c = _ensureCorrection(p);
    const el = document.getElementById('corr-' + cat); if (!el) return;
    c[cat] = parseFloat(el.value);
    _updateCorrLabels(c);
    broadcast();
}

function resetCorrection() {
    saveState();
    const p = appState.projectors[activeProjId]; if (!p) return;
    p.correction = _defaultCorrection();
    populateCorrectionUI();
    broadcast();
}

function applyKeystoneToLayer() {
    saveState();
    const p = appState.projectors[activeProjId]; if (!p) return;
    const c = p.correction || _defaultCorrection();
    const vK = c.vKeystone || 0, hK = c.hKeystone || 0;
    const vS = Math.max(-0.95, Math.min(0.95, Math.tan(vK * Math.PI / 180) * 0.7));
    const hS = Math.max(-0.95, Math.min(0.95, Math.tan(hK * Math.PI / 180) * 0.7));
    const newCorners = {
        topLeft:     { x: -1 + vS, y:  1 + hS },
        topRight:    { x:  1 - vS, y:  1 - hS },
        bottomLeft:  { x: -1 - vS, y: -1 - hS },
        bottomRight: { x:  1 + vS, y: -1 + hS }
    };
    if (isTestGrid) {
        if (!p.geoMap) p.geoMap = {};
        const tg = getTestGridLayer();
        if (!p.geoMap['TEST_GRID']) p.geoMap['TEST_GRID'] = { corners: JSON.parse(JSON.stringify(tg.corners)), meshGrid: tg.meshGrid.map(pt=>({...pt})), warpMode: 'corner', gridSize: tg.gridSize };
        p.geoMap['TEST_GRID'].corners = newCorners;
        p.geoMap['TEST_GRID'].warpMode = 'corner';
    } else {
        const l = getLayer(); if (!l || l.locked) return alert('Select an unlocked layer first.');
        l.corners = newCorners; l.warpMode = 'corner';
    }
    refreshAllUI(); broadcast();
}

function addScene() { saveState(); const p=getActiveProj(); const newG=createScene("場景 "+(p.groups.length+1)); newG.layers.push(createLayer()); p.groups.push(newG); p.activeGroupId=newG.id; activeLayerId=null; refreshAllUI(); broadcast(); }
function deleteScene() { saveState(); const p=getActiveProj(); if(p.groups.length<=1)return alert("請至少保留一個場景。"); const i=p.groups.findIndex(g=>g.id===p.activeGroupId); p.groups.splice(i,1); p.activeGroupId=p.groups[Math.max(0,i-1)].id; refreshAllUI(); broadcast(); }
function moveScene(d) { saveState(); const p=getActiveProj(); const i=p.groups.findIndex(g=>g.id===p.activeGroupId); if(d===-1&&i>0){[p.groups[i],p.groups[i-1]]=[p.groups[i-1],p.groups[i]];}else if(d===1&&i<p.groups.length-1){[p.groups[i],p.groups[i+1]]=[p.groups[i+1],p.groups[i]];} refreshAllUI(); }
function updateSceneData(c) { saveState(); const g=getActiveScene(); if(c==='name')g.name=document.getElementById('inp-scene-name').value; if(c==='duration')g.duration=parseFloat(document.getElementById('inp-scene-dur').value); if(c==='transition')g.transition=document.getElementById('inp-scene-trans').value; if(c==='transDuration')g.transDuration=parseFloat(document.getElementById('inp-trans-dur').value); refreshAllUI(); }
function switchScene(id) { getActiveProj().activeGroupId=id; activeLayerId=null; refreshAllUI(); broadcast(); }
function addLayer() { saveState(); const g=getActiveScene(); if(!g)return; g.layers.push(createLayer()); refreshAllUI(); broadcast(); }
function deleteLayer() { saveState(); const g=getActiveScene(); const i=g.layers.findIndex(l=>l.id===activeLayerId); if(i>-1)g.layers.splice(i,1); activeLayerId=null; refreshAllUI(); broadcast(); }
function moveLayer(layerId, direction) { saveState(); const g = getActiveScene(); if(!g) return; const index = g.layers.findIndex(l => l.id === layerId); if (index === -1) return; if (direction === 1 && index < g.layers.length - 1) { [g.layers[index], g.layers[index + 1]] = [g.layers[index + 1], g.layers[index]]; } else if (direction === -1 && index > 0) { [g.layers[index], g.layers[index - 1]] = [g.layers[index - 1], g.layers[index]]; } refreshAllUI(); broadcast(); }

function updateData(cat) {
    saveState();
    const p = getActiveProj();
    if (isTestGrid) {
        if (!p.geoMap) p.geoMap = {};
        const tg = getTestGridLayer();
        if (!p.geoMap['TEST_GRID']) p.geoMap['TEST_GRID'] = { corners: tg.corners, meshGrid: tg.meshGrid, warpMode: tg.warpMode, gridSize: tg.gridSize, meshUseTriangles: tg.meshUseTriangles, meshFixEdges: tg.meshFixEdges };
        const geo = p.geoMap['TEST_GRID'];
        if (cat === 'warpMode') { geo.warpMode = document.getElementById('inp-warp-mode').value; if (geo.warpMode === 'mesh') geo.meshGrid = generateGrid(geo.gridSize || 3); }
        if (cat === 'gridSize') { geo.gridSize = parseInt(document.getElementById('inp-grid-size').value); geo.meshGrid = generateGrid(geo.gridSize); }
        if (cat === 'meshUseTriangles') { geo.meshUseTriangles = document.getElementById('inp-mesh-tri').checked; }
        if (cat === 'meshFixEdges') { geo.meshFixEdges = document.getElementById('inp-soft-fix-edge').checked; }
        refreshAllUI(); broadcast(); return;
    }
    const l = getLayer(); if(!l) return;

    if(cat==='name') l.name=document.getElementById('inp-layer-name').value;
    if(cat==='uiColor') { l.uiColor=document.getElementById('inp-layer-color').value; refreshAllUI(); renderOverlay(); return; }
    if(cat==='src_url') {
        const v=document.getElementById('inp-src-url').value;
        l.sourceType=document.getElementById('inp-source-type').value;
        if(l.sourceType==='youtube'){ const m=v.match(/^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/); l.src=(m&&m[2].length===11)?m[2]:v; l.warpMode='corner'; }
        else { l.src=v; }
    }
    if(cat==='mask') { l.mask.type=document.getElementById('inp-mask-type').value; l.mask.softness=parseFloat(document.getElementById('inp-mask-soft').value); }
    if(cat==='opacity') l.opacity=parseFloat(document.getElementById('inp-opacity').value);
    if(cat==='blend') l.blendMode=document.getElementById('inp-blend').value;
    if(cat==='warpMode') { l.warpMode = document.getElementById('inp-warp-mode').value; if (l.warpMode === 'mesh') l.meshGrid = generateGrid(l.gridSize || 3); if (l.warpMode === 'bezier' && !l.bezierData) l.bezierData = createBezierData(l.corners); }
    if(cat==='gridSize') { l.gridSize = parseInt(document.getElementById('inp-grid-size').value); l.meshGrid = generateGrid(l.gridSize); }
    if(cat==='meshUseTriangles') { l.meshUseTriangles = document.getElementById('inp-mesh-tri').checked; }
    if(cat==='meshFixEdges') { l.meshFixEdges = document.getElementById('inp-soft-fix-edge').checked; }
    if(cat==='inset') { l.inset = document.getElementById('inp-layer-inset').checked; }
    if(cat==='crop') { if(!l.crop) l.crop = { enabled:false, x:0, y:0, w:1, h:1 }; l.crop.enabled = document.getElementById('inp-crop-enabled').checked; broadcast(); return; }
    if (['warpMode', 'gridSize', 'meshUseTriangles', 'meshFixEdges'].includes(cat) || cat === 'inset') syncSurfaceGeoFromLayer(l);
    refreshAllUI(); broadcast();
}

function updateGreyscaleMask() {
    saveState();
    const surface = getActiveSurface();
    if (!surface) return;
    const el = document.getElementById('inp-greyscale-mask');
    surface.greyscaleMask = !!(el && el.checked);
    broadcast();
}

function refreshStageMaskStatus() {
    const el = document.getElementById('stage-mask-status');
    if (!el) return;
    const surface = getActiveSurface();
    const src = surface && surface.stageMaskSrc;
    el.textContent = src
        ? ((currentLang === 'en' ? 'Mask: ' : '遮罩：') + String(src).split('/').pop())
        : (currentLang === 'en' ? 'No custom stage mask.' : '尚無自訂舞台遮罩。');
}

async function uploadStageMask(input) {
    const file = input && input.files && input.files[0];
    if (!file) return;
    saveState();
    const surface = getActiveSurface();
    if (!surface) return;
    try {
        if (window.PLabMapBridge && typeof window.PLabMapBridge.uploadFiles === 'function') {
            const body = new FormData();
            body.append('file', file, file.name);
            const headers = {};
            try {
                const id = sessionStorage.getItem('synclab.client');
                if (id) headers['x-synclab-client'] = id;
            } catch (err) { /* ignore */ }
            const response = await fetch('/api/media', { method: 'POST', body, headers });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok || !payload.url) throw new Error(payload.error || 'Upload failed');
            const base = String(payload.url).split('?')[0].split('/').filter(Boolean).pop();
            const projectParam = new URLSearchParams(location.search).get('project');
            surface.stageMaskSrc = projectParam ? `/media/${projectParam}/${base}` : (payload.url.startsWith('/media/') ? payload.url : `/media/${base}`);
        } else {
            const blobUrl = URL.createObjectURL(file);
            fileRegistry[blobUrl] = file;
            surface.stageMaskSrc = blobUrl;
        }
        refreshStageMaskStatus();
        broadcast();
    } catch (err) {
        alert(err && err.message ? err.message : 'Stage mask upload failed');
    } finally {
        input.value = '';
    }
}

function clearStageMask() {
    saveState();
    const surface = getActiveSurface();
    if (!surface) return;
    delete surface.stageMaskSrc;
    refreshStageMaskStatus();
    broadcast();
}

function handleFile(input, type) { 
    if(input.files[0] && type==='mask'){ 
        // Masks still use direct file upload for now
        saveState(); const f=input.files[0]; const b=URL.createObjectURL(f); const l=getLayer(); 
        l.mask.type='image'; l.mask.src=b; fileRegistry[b] = f;
        input.value=''; broadcast(); refreshAllUI(); 
    } 
}

function updateSourceUI() { 
    const t=document.getElementById('inp-source-type').value; 
    const l=getLayer(); if(l){
        saveState();
        if (t === 'asset') {
            // Keep internal media type for renderer (file/video-file/gif).
            if (!['file', 'video-file', 'gif'].includes(l.sourceType)) {
                l.sourceType = 'file';
            }
        } else {
            l.sourceType = t;
        }
        if(t==='webcam'||t==='screen') l.src='';
        if(t==='asset' && !l.src) { /* Wait for selection */ }
        broadcast(); refreshAllUI();
    } 
}

function toggleLayerVis(id) { saveState(); const g=getActiveScene(); const l=g.layers.find(x=>x.id===id); if(l){l.visible=!l.visible; refreshAllUI(); broadcast();} }
function toggleLayerLock(id) { saveState(); const g=getActiveScene(); const l=g.layers.find(x=>x.id===id); if(l){l.locked=!l.locked; refreshAllUI();} }

// --- SYSTEM ---
function addProjector() { saveState(); const id=(Object.keys(appState.projectors).length+1).toString(); appState.projectors[id]={resolution:{w:1024,h:768},groups:[createScene("場景 1")]}; appState.projectors[id].groups[0].layers.push(createLayer()); appState.projectors[id].activeGroupId=appState.projectors[id].groups[0].id; populateProj(); broadcast(); }
function removeProjector() {
    if (isVP(activeProjId)) {
        alert(currentLang === 'en' ? 'Select a physical projector first.' : '請先選擇實體投影機。');
        return;
    }
    const ids = Object.keys(appState.projectors);
    if (ids.length <= 1) {
        alert(currentLang === 'en' ? 'At least one projector must remain.' : '請至少保留一台投影機。');
        return;
    }
    const targetId = activeProjId;
    const ask = currentLang === 'en'
        ? `Remove Projector ${targetId}? This also removes it from virtual projectors and clears related source links.`
        : `確定移除投影機 ${targetId}？這會同時從虛擬投影機移除，並清除相關訊號來源連結。`;
    if (!confirm(ask)) return;

    saveState();

    // Clear source links pointing to the removed projector.
    Object.values(appState.projectors).forEach(p => {
        if (p.contentSourceId === targetId) p.contentSourceId = null;
    });

    // Remove projector from VP memberships. Remove empty VPs.
    if (appState.virtualProjectors) {
        Object.keys(appState.virtualProjectors).forEach(vpId => {
            const vp = appState.virtualProjectors[vpId];
            vp.members = (vp.members || []).filter(m => m.projId !== targetId);
            if (!vp.members.length) delete appState.virtualProjectors[vpId];
        });
    }

    delete appState.projectors[targetId];

    const nextIds = Object.keys(appState.projectors).sort((a, b) => parseInt(a) - parseInt(b));
    activeProjId = nextIds[0] || activeProjId;
    activeLayerId = null;

    const panel = document.getElementById('proj-settings');
    if (panel && !panel.classList.contains('hidden')) panel.classList.add('hidden');

    populateProj();
    refreshAllUI();
    resizePreviewStage();
    broadcast();
}
function populateProj() {
    const s = document.getElementById('proj-selector');
    s.innerHTML = '';
    const grpProj = document.createElement('optgroup');
    grpProj.label = currentLang === 'en' ? 'Projectors' : '投影機';
    Object.keys(appState.projectors).forEach(k => {
        const o = document.createElement('option');
        o.value = k;
        o.text = (currentLang === 'en' ? 'Projector ' : '投影機 ') + k;
        grpProj.appendChild(o);
    });
    s.appendChild(grpProj);
    if (appState.virtualProjectors && Object.keys(appState.virtualProjectors).length > 0) {
        const grpVP = document.createElement('optgroup');
        grpVP.label = currentLang === 'en' ? 'Virtual Projectors' : '虛擬投影機';
        Object.values(appState.virtualProjectors).forEach(vp => {
            const o = document.createElement('option');
            o.value = vp.id;
            o.text = '🖥️ ' + vp.name;
            grpVP.appendChild(o);
        });
        s.appendChild(grpVP);
    }
    s.value = activeProjId;
    const p = getActiveProj();
    if (p) {
        const res = isVP(activeProjId) ? getVPResolution(p) : p.resolution;
        document.getElementById('proj-w').value = res.w || 0;
        document.getElementById('proj-h').value = res.h || 0;
        document.getElementById('proj-w').disabled = isVP(activeProjId);
        document.getElementById('proj-h').disabled = isVP(activeProjId);
    }
    const btnSettings = document.getElementById('btn-settings');
    const btnAddVP = document.getElementById('btn-add-vp');
    if (btnSettings) btnSettings.title = isVP(activeProjId) ? (currentLang === 'en' ? 'Configure VP' : '設定虛擬投影機') : (currentLang === 'en' ? 'Projector Settings' : '投影機設定');
}
function switchProjector() { activeProjId=document.getElementById('proj-selector').value; activeLayerId=null; refreshAllUI(); resizePreviewStage(); populateProj(); }
function projectorOutputId(proj) {
    if (!proj || proj.outputId == null) return '';
    return String(proj.outputId).trim();
}
function openPlabOutput(outputId) {
    const url = new URL('/out/' + encodeURIComponent(outputId), location.origin);
    const name = 'plab-out-' + outputId.replace(/[^A-Za-z0-9_-]/g, '_');
    window.open(url.href, name);
}
function noteNoOutputYet() {
    const el = document.getElementById('plab-map-status');
    if (!el) return;
    const text = t('msg_no_output');
    el.dataset.kind = 'output';
    el.textContent = text;
    el.title = text;
}
function clearOutputNote() {
    const el = document.getElementById('plab-map-status');
    if (!el || el.dataset.kind !== 'output') return;
    el.textContent = '';
    el.title = '';
    el.dataset.kind = '';
}
function openProjectorWindow() {
    if (isVP(activeProjId)) { openVPWindows(activeProjId); return; }
    const outputId = projectorOutputId(appState.projectors[activeProjId]);
    if (!outputId) { noteNoOutputYet(); return; }
    openPlabOutput(outputId);
    clearOutputNote();
}
function openVPWindows(vpId) {
    const vp = appState.virtualProjectors[vpId];
    const members = (vp && vp.members) || [];
    let opened = 0;
    members.forEach(member => {
        const outputId = projectorOutputId(appState.projectors[member.projId]);
        if (!outputId) return;
        openPlabOutput(outputId);
        opened += 1;
    });
    if (!opened) noteNoOutputYet();
    else clearOutputNote();
}
function toggleProjSettings() {
    if (isVP(activeProjId)) { openVPModal(); return; }
    const p=document.getElementById('proj-settings'); p.classList.toggle('hidden'); if(!p.classList.contains('hidden')){const s=document.getElementById('inp-proj-source'); s.innerHTML='<option value="">獨立 (Self)</option>'; Object.keys(appState.projectors).forEach(pid=>{if(pid!==activeProjId){const o=document.createElement('option'); o.value=pid; o.text=`疊加於 P${pid}`; s.appendChild(o);}}); s.value=appState.projectors[activeProjId].contentSourceId||""; const g=document.getElementById('inp-greyscale-mask'); if(g) g.checked=!!appState.projectors[activeProjId].greyscaleMask; refreshStageMaskStatus(); populateCorrectionUI(); }
}
function updateProjSource() { saveState(); appState.projectors[activeProjId].contentSourceId=document.getElementById('inp-proj-source').value||null; refreshAllUI(); broadcast(); }
function toggleTestGrid() { isTestGrid=!isTestGrid; document.getElementById('btn-grid').classList.toggle('active-tool',isTestGrid); broadcast(); renderOverlay(); refreshAllUI(); }
function triggerIdentify() { channel.postMessage({ type: 'IDENTIFY' }); }
function updateResolution() {
    if (isVP(activeProjId)) return;
    saveState(); const p=appState.projectors[activeProjId]; p.resolution.w=parseInt(document.getElementById('proj-w').value); p.resolution.h=parseInt(document.getElementById('proj-h').value); resizePreviewStage(); if(projectorWindows[activeProjId]) projectorWindows[activeProjId].resizeTo(p.resolution.w,p.resolution.h);
}

// --- ZIP SAVE/LOAD (Updated for Assets) ---
async function saveProject() {
    const zip = new JSZip();
    const stateToSave = JSON.parse(JSON.stringify(appState));
    const assetsFolder = zip.folder("assets");
    let assetCounter = 0;

    // 1. Save Library Assets
    if(stateToSave.assets) {
        stateToSave.assets.forEach(asset => {
            if (asset.src && asset.src.startsWith('blob:')) {
                const file = fileRegistry[asset.src];
                if (file) {
                    const ext = file.name.split('.').pop() || 'bin';
                    const filename = `lib_${assetCounter++}.${ext}`;
                    assetsFolder.file(filename, file);
                    asset.src = `assets/${filename}`; // Update path in JSON
                }
            }
        });
    }

    // 2. Save Mask blobs (still direct)
    Object.values(stateToSave.projectors).forEach(p => {
        p.groups.forEach(g => {
            g.layers.forEach(l => {
                if (l.mask && l.mask.type === 'image' && l.mask.src && l.mask.src.startsWith('blob:')) {
                    const file = fileRegistry[l.mask.src];
                    if (file) {
                        const filename = `mask_${assetCounter++}.png`;
                        assetsFolder.file(filename, file);
                        l.mask.src = `assets/${filename}`;
                    }
                }
            });
        });
    });

    // 3. Save legacy/direct layer blob sources not linked through assetId.
    Object.values(stateToSave.projectors).forEach(p => {
        p.groups.forEach(g => {
            g.layers.forEach(l => {
                if (!l || l.assetId || !l.src || !l.src.startsWith('blob:')) return;
                const file = fileRegistry[l.src];
                if (!file) return;
                const ext = file.name.split('.').pop() || 'bin';
                const filename = `layer_${assetCounter++}.${ext}`;
                assetsFolder.file(filename, file);
                l.src = `assets/${filename}`;
            });
        });
    });

    zip.file("project.json", JSON.stringify(stateToSave));
    const content = await zip.generateAsync({ type: "blob" });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(content);
    a.download = "mapping_project.zip";
    a.click();
}

async function loadProject(input) {
    const file = input.files[0]; if (!file) return;
    try {
        const zip = await JSZip.loadAsync(file);
        const jsonStr = await zip.file("project.json").async("string");
        const loadedState = JSON.parse(jsonStr);
        
        // Restore Assets into layer blob srcs (bridge uploads them into project Library on save).
        const zipAssets = loadedState.assets || [];
        for (const asset of zipAssets) {
            if (asset.src && asset.src.startsWith('assets/')) {
                const assetFile = zip.file(asset.src);
                if (assetFile) {
                    const blob = await assetFile.async("blob");
                    const newUrl = URL.createObjectURL(blob);
                    asset.src = newUrl;
                    fileRegistry[newUrl] = new File([blob], asset.name || 'asset', { type: blob.type });
                }
            }
        }

        // Restore Layers (Relink Assets)
        for (const pid in loadedState.projectors) {
            for (const g of loadedState.projectors[pid].groups) {
                for (const l of g.layers) {
                    if (l.assetId) {
                        const asset = zipAssets.find(a => a.id === l.assetId);
                        if (asset) l.src = asset.src;
                    }
                    if (l.src && l.src.startsWith('assets/')) {
                        const layerFile = zip.file(l.src);
                        if (layerFile) {
                            const blob = await layerFile.async("blob");
                            const newUrl = URL.createObjectURL(blob);
                            l.src = newUrl;
                            fileRegistry[newUrl] = new File([blob], `layer_${Date.now()}`, { type: blob.type });
                        }
                    }
                    if (l.mask && l.mask.src && l.mask.src.startsWith('assets/')) {
                        const assetFile = zip.file(l.mask.src);
                        if (assetFile) {
                            const blob = await assetFile.async("blob");
                            const newUrl = URL.createObjectURL(blob);
                            l.mask.src = newUrl;
                            fileRegistry[newUrl] = new File([blob], `mask_${Date.now()}.png`, { type: blob.type || 'image/png' });
                        }
                    }
                }
            }
        }

        if (!loadedState.virtualProjectors) loadedState.virtualProjectors = {};
        loadedState.assets = [];
        appState = loadedState;
        activeProjId = Object.keys(appState.projectors)[0];
        populateProj(); refreshAllUI(); resizePreviewStage(); broadcast();
        alert("專案載入成功！");
    } catch (e) { alert("讀取錯誤: " + e); console.error(e); }
    input.value = '';
}

function togglePlay() { isPlaying=!isPlaying; const b=document.getElementById('btn-play'); if(isPlaying){b.classList.add('playing');b.innerText="⏹ 停止播放";playNext();}else{b.classList.remove('playing');b.innerText="▶ 播放場景";clearTimeout(playTimer);} }
function playNext() { if(!isPlaying)return; const p=getActiveProj(); const gs=p.groups; const idx=gs.findIndex(g=>g.id===p.activeGroupId); const g=gs[idx]; playTimer=setTimeout(()=>{ if(!isPlaying)return; const n=(idx+1)%gs.length; p.activeGroupId=gs[n].id; refreshAllUI(); broadcast(); playNext(); }, (g.duration||5)*1000); }
function deepCloneAndRegen(obj, type) { const copy = JSON.parse(JSON.stringify(obj)); copy.id = (type === 'scene' ? 'G' : 'L') + Date.now() + Math.random().toString(16).slice(2); copy.name = copy.name + " (複製)"; if (type === 'scene' && copy.layers) { copy.layers.forEach(l => { l.id = 'L' + Date.now() + Math.random().toString(16).slice(2); }); } if (type === 'layer') { if (copy.warpMode === 'mesh') { copy.meshGrid.forEach(pt => { pt.x += 0.05; pt.y -= 0.05; }); } else { Object.values(copy.corners).forEach(pt => { pt.x += 0.05; pt.y -= 0.05; }); } } return copy; }
function cloneLayerLocal() { saveState(); const g = getActiveScene(); const l = getLayer(); if (!g || !l) return; const newLayer = deepCloneAndRegen(l, 'layer'); g.layers.push(newLayer); activeLayerId = newLayer.id; refreshAllUI(); broadcast(); }
function openCloneDialog(type) { currentCloneType = type; const modal = document.getElementById('clone-modal'); const projSel = document.getElementById('clone-target-proj'); const sceneRow = document.getElementById('clone-target-scene-row'); modal.classList.remove('hidden'); projSel.innerHTML = ''; Object.keys(appState.projectors).forEach(pid => { const opt = document.createElement('option'); opt.value = pid; opt.text = `投影機 ${pid}`; projSel.appendChild(opt); }); projSel.value = activeProjId; if (type === 'scene') { sceneRow.classList.add('hidden'); } else { sceneRow.classList.remove('hidden'); updateCloneTargetUI(); } }
function closeCloneDialog() { document.getElementById('clone-modal').classList.add('hidden'); }
function updateCloneTargetUI() { if (currentCloneType === 'scene') return; const targetPid = document.getElementById('clone-target-proj').value; const sceneSel = document.getElementById('clone-target-scene'); sceneSel.innerHTML = ''; const p = appState.projectors[targetPid]; p.groups.forEach(g => { const opt = document.createElement('option'); opt.value = g.id; opt.text = g.name; sceneSel.appendChild(opt); }); if (targetPid === activeProjId) { sceneSel.value = appState.projectors[activeProjId].activeGroupId; } }
function executeClone() { saveState(); const targetPid = document.getElementById('clone-target-proj').value; const targetProj = appState.projectors[targetPid]; if (currentCloneType === 'scene') { const sourceScene = getActiveScene(); if (!sourceScene) return; const newScene = deepCloneAndRegen(sourceScene, 'scene'); targetProj.groups.push(newScene); if (targetPid === activeProjId) targetProj.activeGroupId = newScene.id; } else { const sourceLayer = getLayer(); if (!sourceLayer) return; const targetSceneId = document.getElementById('clone-target-scene').value; const targetScene = targetProj.groups.find(g => g.id === targetSceneId); if (targetScene) { const newLayer = deepCloneAndRegen(sourceLayer, 'layer'); targetScene.layers.push(newLayer); if (targetPid === activeProjId && targetSceneId === targetProj.activeGroupId) { activeLayerId = newLayer.id; } } } closeCloneDialog(); refreshAllUI(); broadcast(); }
function resetMesh() { saveState(); const l=getLayer(); l.meshGrid=generateGrid(l.gridSize||3,l.corners); renderOverlay(); broadcast(); }
function resetBezier() { saveState(); const l=getLayer(); if(!l) return; l.bezierData=createBezierData(l.corners); refreshAllUI(); broadcast(); }

function rotateLayer(deg) {
    saveState();
    const p = getActiveProj();
    const rad = deg * Math.PI / 180;
    const cos = Math.cos(rad), sin = Math.sin(rad);

    const rotateGeometry = (corners, meshGrid, bezierData) => {
        const cx = (corners.topLeft.x + corners.topRight.x + corners.bottomLeft.x + corners.bottomRight.x) / 4;
        const cy = (corners.topLeft.y + corners.topRight.y + corners.bottomLeft.y + corners.bottomRight.y) / 4;
        const r = pt => ({ x: cx + (pt.x-cx)*cos - (pt.y-cy)*sin, y: cy + (pt.x-cx)*sin + (pt.y-cy)*cos });
        Object.keys(corners).forEach(k => corners[k] = r(corners[k]));
        if (meshGrid) meshGrid.forEach((pt, i) => { meshGrid[i] = r(pt); });
        if (bezierData) {
            ensureBezierData(bezierData);
            Object.keys(bezierData.corners).forEach(k => bezierData.corners[k] = r(bezierData.corners[k]));
            Object.keys(bezierData.handles).forEach(k => bezierData.handles[k] = r(bezierData.handles[k]));
            if (bezierData.edgePoints) {
                Object.keys(bezierData.edgePoints).forEach(edge => {
                    bezierData.edgePoints[edge] = (bezierData.edgePoints[edge] || []).map(pt => ({
                        ...pt,
                        anchor: r(pt.anchor),
                        in: r(pt.in),
                        out: r(pt.out)
                    }));
                });
            }
            if (bezierData.mids) Object.keys(bezierData.mids).forEach(k => { if(bezierData.mids[k]) bezierData.mids[k] = r(bezierData.mids[k]); });
            if (bezierData.midHandles) Object.keys(bezierData.midHandles).forEach(k => { if(bezierData.midHandles[k]) bezierData.midHandles[k] = r(bezierData.midHandles[k]); });
        }
    };

    if (isTestGrid) {
        if (!p.geoMap) p.geoMap = {};
        const tg = getTestGridLayer();
        if (!p.geoMap['TEST_GRID']) p.geoMap['TEST_GRID'] = { corners: JSON.parse(JSON.stringify(tg.corners)), meshGrid: tg.meshGrid.map(pt=>({...pt})), warpMode: tg.warpMode, gridSize: tg.gridSize };
        const geo = p.geoMap['TEST_GRID'];
        rotateGeometry(geo.corners, geo.meshGrid, geo.bezierData);
    } else {
        const l = getLayer();
        if (!l || l.locked) return;
        rotateGeometry(l.corners, l.meshGrid, l.bezierData);
        if (p.contentSourceId && p.geoMap?.[l.id]) {
            p.geoMap[l.id].corners = l.corners;
            if (l.meshGrid) p.geoMap[l.id].meshGrid = l.meshGrid.map(pt => ({...pt}));
            if (l.bezierData) p.geoMap[l.id].bezierData = JSON.parse(JSON.stringify(l.bezierData));
        }
    }
    renderOverlay(); broadcast();
}

// --- VIRTUAL PROJECTOR MANAGEMENT ---

let vpEditId = null;
let vpEditMembers = [];
let vpDragProjId = null;
let vpDragStartMouse = null;
let vpDragStartPos = null;
let vpSelectedMemberIdx = 0;

function addVirtualProjector() {
    vpEditId = null;
    vpEditMembers = [];
    const vpCount = Object.keys(appState.virtualProjectors || {}).length + 1;
    document.getElementById('vp-name-input').value = currentLang === 'en' ? 'Virtual Projector ' + vpCount : '虛擬投影機 ' + vpCount;
    const gNew = document.getElementById('vp-greyscale-mask');
    if (gNew) gNew.checked = false;
    const softNew = document.getElementById('vp-soft-bind');
    if (softNew) softNew.checked = false;
    document.getElementById('btn-delete-vp').style.display = 'none';
    document.getElementById('vp-modal').classList.remove('hidden');
    renderVPModal();
}

function openVPModal() {
    if (!isVP(activeProjId)) return;
    vpEditId = activeProjId;
    const vp = appState.virtualProjectors[activeProjId];
    vpEditMembers = JSON.parse(JSON.stringify(vp.members || []));
    vpEditMembers.forEach(m => { if (!m.blend) m.blend = { left: 0, right: 0, top: 0, bottom: 0, gamma: 1 }; else if (m.blend.gamma == null) m.blend.gamma = 1; });
    document.getElementById('vp-name-input').value = vp.name;
    const gEl = document.getElementById('vp-greyscale-mask');
    if (gEl) gEl.checked = !!vp.greyscaleMask;
    const softEl = document.getElementById('vp-soft-bind');
    if (softEl) softEl.checked = !!vp.softBindEdges;
    document.getElementById('btn-delete-vp').style.display = '';
    document.getElementById('vp-modal').classList.remove('hidden');
    renderVPModal();
}

function closeVPModal() {
    document.getElementById('vp-modal').classList.add('hidden');
    vpEditId = null;
    vpEditMembers = [];
    channel.postMessage({ type: 'VP_CONFIG_HIDE' });
}

function renderVPModal() {
    renderVPLayoutCanvas();
    renderVPMemberTable();
    updateVPAddSelector();
    updateVPTotalRes();
    broadcastVPConfigShow();
    broadcastVPLive();
}

function broadcastVPConfigShow() {
    let maxX = 0, maxY = 0;
    vpEditMembers.forEach(m => { const proj = appState.projectors[m.projId]; if (!proj) return; maxX = Math.max(maxX, m.x + proj.resolution.w); maxY = Math.max(maxY, m.y + proj.resolution.h); });
    const members = vpEditMembers.map(m => { const proj = appState.projectors[m.projId]; if (!proj) return null; return { projId: m.projId, x: m.x, y: m.y, rEdge: m.x + proj.resolution.w, bEdge: m.y + proj.resolution.h }; }).filter(Boolean);
    channel.postMessage({ type: 'VP_CONFIG_SHOW', members, totalW: maxX, totalH: maxY });
}

function broadcastVPLive() {
    if (!vpEditId || !vpEditMembers.length) return;
    const vp = appState.virtualProjectors[vpEditId];
    if (!vp) return;
    const activeScene = vp.groups.find(g => g.id === vp.activeGroupId);
    if (!activeScene) return;
    let maxX = 0, maxY = 0;
    vpEditMembers.forEach(m => { const proj = appState.projectors[m.projId]; if (!proj) return; maxX = Math.max(maxX, m.x + proj.resolution.w); maxY = Math.max(maxY, m.y + proj.resolution.h); });
    if (maxX === 0 || maxY === 0) return;
    vpEditMembers.forEach(member => {
        const proj = appState.projectors[member.projId];
        if (!proj) return;
        const layers = JSON.parse(JSON.stringify(activeScene.layers));
        const cropOffset = {
            left:   (member.x / maxX) * 2 - 1,
            right:  ((member.x + proj.resolution.w) / maxX) * 2 - 1,
            top:    1 - (member.y / maxY) * 2,
            bottom: 1 - ((member.y + proj.resolution.h) / maxY) * 2
        };
        channel.postMessage({
            targetId: member.projId,
            layers: applySurfaceGeoToLayers(layers, (appState.virtualProjectors[vpEditId] || {}).surfaceGeo || null),
            cropOffset,
            edgeBlend: edgeBlendFromMember(member, proj),
            correction: proj.correction || null,
            overlapMap: proj.overlapMap || null,
            greyscaleMask: !!((appState.virtualProjectors[vpEditId] || {}).greyscaleMask || proj.greyscaleMask),
            stageMaskSrc: (appState.virtualProjectors[vpEditId] || {}).stageMaskSrc || proj.stageMaskSrc || null,
            transition: { type: 'cut', duration: 0 },
            type: 'UPDATE'
        });
    });
}

function vpSoftBindOn() {
    const el = document.getElementById('vp-soft-bind');
    return !!(el && el.checked);
}

function maybeSoftBindEdges() {
    if (!vpSoftBindOn()) return;
    autoBlendAll();
}

function renderVPMemberTable() {
    const container = document.getElementById('vp-member-table');
    container.innerHTML = '';
    if (vpEditMembers.length === 0) {
        container.innerHTML = '<div style="color:#555; font-size:12px; text-align:center; padding:10px;">' + (currentLang === 'en' ? 'No projectors added yet' : '尚未加入投影機') + '</div>';
        return;
    }
    if (vpSelectedMemberIdx >= vpEditMembers.length) vpSelectedMemberIdx = 0;
    vpEditMembers.forEach((m, idx) => {
        const proj = appState.projectors[m.projId];
        if (!proj) return;
        const isSelected = idx === vpSelectedMemberIdx;
        const row = document.createElement('div');
        row.style.cssText = `display:flex; gap:8px; align-items:center; margin-bottom:6px; padding:6px 8px; background:${isSelected ? '#0d2a30' : '#1a1a1a'}; border-radius:4px; border:1px solid ${isSelected ? '#00bcd4' : '#333'}; cursor:pointer;`;
        const rEdge = m.x + proj.resolution.w;
        const bEdge = m.y + proj.resolution.h;
        const bl = m.blend || { left: 0, right: 0, top: 0, bottom: 0, gamma: 1 };
        const gamma = (typeof bl.gamma === 'number' && bl.gamma > 0) ? bl.gamma : 1;
        row.innerHTML = `
            <div style="flex:1; min-width:0;">
              <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
                <div style="color:#00bcd4; font-weight:bold; min-width:70px; font-size:12px;">ID:${m.projId} <span style="color:#555; font-size:10px;">${proj.resolution.w}×${proj.resolution.h}</span></div>
                <label style="color:#666; font-size:11px;">X</label>
                <input type="number" value="${m.x}" style="width:55px;" onchange="updateVPMemberPos(${idx},'x',this.value)" onclick="event.stopPropagation()">
                <label style="color:#666; font-size:11px;">Y</label>
                <input type="number" value="${m.y}" style="width:55px;" onchange="updateVPMemberPos(${idx},'y',this.value)" onclick="event.stopPropagation()">
                <span style="color:#555; font-size:10px; white-space:nowrap;">R:${rEdge} B:${bEdge}</span>
                <button class="btn-small" style="background:#400;color:#faa;border-color:#600;margin-left:auto;" onclick="event.stopPropagation();removeVPMember(${idx})">✕</button>
              </div>
              <div style="display:flex; gap:4px; align-items:center; margin-top:5px; padding-top:5px; border-top:1px solid #2a2a2a; flex-wrap:wrap;">
                <span style="color:#f90; font-size:10px; min-width:62px;">⬡ Blend(px)</span>
                <span style="color:#555;font-size:9px;">L</span><input type="number" value="${bl.left}" min="0" style="width:42px;" onchange="updateVPBlend(${idx},'left',this.value)" onclick="event.stopPropagation()">
                <span style="color:#555;font-size:9px;">R</span><input type="number" value="${bl.right}" min="0" style="width:42px;" onchange="updateVPBlend(${idx},'right',this.value)" onclick="event.stopPropagation()">
                <span style="color:#555;font-size:9px;">T</span><input type="number" value="${bl.top}" min="0" style="width:42px;" onchange="updateVPBlend(${idx},'top',this.value)" onclick="event.stopPropagation()">
                <span style="color:#555;font-size:9px;">B</span><input type="number" value="${bl.bottom}" min="0" style="width:42px;" onchange="updateVPBlend(${idx},'bottom',this.value)" onclick="event.stopPropagation()">
                <span style="color:#555;font-size:9px;" title="Soft-edge gamma">γ</span><input type="number" value="${gamma}" min="0.2" max="4" step="0.1" style="width:48px;" onchange="updateVPBlend(${idx},'gamma',this.value)" onclick="event.stopPropagation()" title="Blend gamma on overlap">
                <button class="btn-small" style="background:#2a1800;color:#f90;border-color:#f90;margin-left:auto;" onclick="event.stopPropagation();autoBlend(${idx})" title="Auto-detect overlap and set blend">Auto</button>
              </div>
            </div>
        `;
        row.addEventListener('mousedown', e => { if (e.target.tagName === 'INPUT' || e.target.tagName === 'BUTTON') return; vpSelectedMemberIdx = idx; renderVPMemberTable(); });
        container.appendChild(row);
    });
    const hint = document.createElement('div');
    hint.style.cssText = 'color:#444; font-size:10px; text-align:right; margin-top:4px; padding-right:4px;';
    hint.innerText = currentLang === 'en' ? '← → ↑ ↓ nudge selected  |  Shift = ×10' : '← → ↑ ↓ 微調選取投影機  |  Shift = ×10';
    container.appendChild(hint);
}

function updateVPBlend(idx, side, val) {
    if (!vpEditMembers[idx].blend) vpEditMembers[idx].blend = { left: 0, right: 0, top: 0, bottom: 0, gamma: 1 };
    if (side === 'gamma') {
        const g = parseFloat(val);
        vpEditMembers[idx].blend.gamma = (Number.isFinite(g) && g > 0) ? g : 1;
    } else {
        vpEditMembers[idx].blend[side] = Math.max(0, parseInt(val) || 0);
    }
    broadcastVPLive();
}

function autoBlend(idx) {
    const m = vpEditMembers[idx];
    const p = appState.projectors[m.projId];
    if (!p) return;
    if (!m.blend) m.blend = { left: 0, right: 0, top: 0, bottom: 0, gamma: 1 };
    const prevGamma = (typeof m.blend.gamma === 'number' && m.blend.gamma > 0) ? m.blend.gamma : 1;
    const r1 = { l: m.x, r: m.x + p.resolution.w, t: m.y, b: m.y + p.resolution.h };
    let bL = 0, bR = 0, bT = 0, bB = 0;
    vpEditMembers.forEach((m2, j) => {
        if (j === idx) return;
        const p2 = appState.projectors[m2.projId]; if (!p2) return;
        const r2 = { l: m2.x, r: m2.x + p2.resolution.w, t: m2.y, b: m2.y + p2.resolution.h };
        const ol = Math.max(r1.l, r2.l), or2 = Math.min(r1.r, r2.r);
        const ot = Math.max(r1.t, r2.t), ob = Math.min(r1.b, r2.b);
        if (ol < or2 && ot < ob) {
            if (r2.l <= r1.l && r2.r > r1.l) bL = Math.max(bL, r2.r - r1.l);
            if (r2.r >= r1.r && r2.l < r1.r) bR = Math.max(bR, r1.r - r2.l);
            if (r2.t <= r1.t && r2.b > r1.t) bT = Math.max(bT, r2.b - r1.t);
            if (r2.b >= r1.b && r2.t < r1.b) bB = Math.max(bB, r1.b - r2.t);
        }
    });
    m.blend = { left: bL, right: bR, top: bT, bottom: bB, gamma: prevGamma };
    renderVPMemberTable();
    broadcastVPLive();
}

function autoBlendAll() {
    vpEditMembers.forEach((_, idx) => autoBlend(idx));
}

function updateVPMemberPos(idx, axis, val) {
    vpEditMembers[idx][axis] = parseInt(val) || 0;
    maybeSoftBindEdges();
    renderVPLayoutCanvas();
    updateVPTotalRes();
    broadcastVPConfigShow();
    broadcastVPLive();
}

function updateVPAddSelector() {
    const sel = document.getElementById('vp-add-proj-sel');
    sel.innerHTML = '';
    const usedIds = new Set(vpEditMembers.map(m => m.projId));
    Object.keys(appState.projectors).forEach(pid => {
        if (!usedIds.has(pid)) {
            const o = document.createElement('option');
            o.value = pid;
            const p = appState.projectors[pid];
            o.text = (currentLang === 'en' ? 'Projector ' : '投影機 ') + pid + ' (' + p.resolution.w + '×' + p.resolution.h + ')';
            sel.appendChild(o);
        }
    });
    if (!sel.options.length) {
        const o = document.createElement('option'); o.value = ''; o.text = currentLang === 'en' ? '-- All added --' : '-- 已全部加入 --'; sel.appendChild(o);
    }
}

function addVPMember() {
    const sel = document.getElementById('vp-add-proj-sel');
    const projId = sel.value;
    if (!projId || !appState.projectors[projId]) return;
    if (vpEditMembers.find(m => m.projId === projId)) return;
    let autoX = 0;
    vpEditMembers.forEach(m => {
        const proj = appState.projectors[m.projId];
        if (proj) autoX = Math.max(autoX, m.x + proj.resolution.w);
    });
    vpEditMembers.push({ projId, x: autoX, y: 0, blend: { left: 0, right: 0, top: 0, bottom: 0 } });
    renderVPModal();
}

function removeVPMember(idx) {
    vpEditMembers.splice(idx, 1);
    renderVPModal();
}

function updateVPTotalRes() {
    let maxX = 0, maxY = 0;
    vpEditMembers.forEach(m => {
        const proj = appState.projectors[m.projId];
        if (!proj) return;
        maxX = Math.max(maxX, m.x + proj.resolution.w);
        maxY = Math.max(maxY, m.y + proj.resolution.h);
    });
    document.getElementById('vp-total-res-display').textContent = maxX + ' × ' + maxY;
}

function renderVPLayoutCanvas() {
    const canvas = document.getElementById('vp-layout-canvas');
    if (!canvas) return;
    canvas.innerHTML = '';
    if (vpEditMembers.length === 0) {
        canvas.innerHTML = '<div style="color:#444;text-align:center;line-height:180px;font-size:12px;">' + (currentLang === 'en' ? 'Add projectors below to start' : '請先加入投影機') + '</div>';
        return;
    }
    let maxX = 0, maxY = 0;
    vpEditMembers.forEach(m => {
        const proj = appState.projectors[m.projId];
        if (!proj) return;
        maxX = Math.max(maxX, m.x + proj.resolution.w);
        maxY = Math.max(maxY, m.y + proj.resolution.h);
    });
    if (maxX === 0 || maxY === 0) return;
    const PAD = 16;
    const canW = (canvas.offsetWidth || 560) - PAD * 2;
    const canH = (canvas.offsetHeight || 192) - PAD * 2;
    const scale = Math.min(canW / maxX, canH / maxY);
    const offX = PAD + (canW - maxX * scale) / 2;
    const offY = PAD + (canH - maxY * scale) / 2;
    canvas._vpScale = scale; canvas._vpOffX = offX; canvas._vpOffY = offY;
    vpEditMembers.forEach((m, idx) => {
        const proj = appState.projectors[m.projId];
        if (!proj) return;
        const div = document.createElement('div');
        const fs = Math.max(9, Math.min(14, proj.resolution.w * scale / 8));
        div.style.cssText = `position:absolute;left:${offX + m.x * scale}px;top:${offY + m.y * scale}px;width:${proj.resolution.w * scale}px;height:${proj.resolution.h * scale}px;background:rgba(0,188,212,0.12);border:2px solid #00bcd4;border-radius:3px;display:flex;flex-direction:column;align-items:center;justify-content:center;cursor:grab;user-select:none;box-sizing:border-box;`;
        const edgeFs = Math.max(7, fs - 3);
        const rEdge = m.x + proj.resolution.w;
        const bEdge = m.y + proj.resolution.h;
        div.innerHTML = `<div style="color:#00bcd4;font-weight:bold;font-size:${fs}px;">ID: ${m.projId}</div><div style="color:#666;font-size:${Math.max(8,fs-2)}px;">${proj.resolution.w}×${proj.resolution.h}</div><div style="color:#888;font-size:${edgeFs}px;margin-top:2px;line-height:1.4;">L:${m.x} T:${m.y}<br>R:${rEdge} B:${bEdge}</div>`;
        div.addEventListener('mousedown', e => {
            e.preventDefault();
            vpDragProjId = m.projId;
            vpSelectedMemberIdx = idx;
            vpDragStartMouse = { x: e.clientX, y: e.clientY };
            vpDragStartPos = { x: m.x, y: m.y };
            div.style.borderColor = '#fff';
            div.style.cursor = 'grabbing';
        });
        canvas.appendChild(div);
    });
    // Draw overlap zones
    vpEditMembers.forEach((m1, i) => {
        const p1 = appState.projectors[m1.projId]; if (!p1) return;
        const r1 = { l: m1.x, r: m1.x + p1.resolution.w, t: m1.y, b: m1.y + p1.resolution.h };
        vpEditMembers.forEach((m2, j) => {
            if (j <= i) return;
            const p2 = appState.projectors[m2.projId]; if (!p2) return;
            const r2 = { l: m2.x, r: m2.x + p2.resolution.w, t: m2.y, b: m2.y + p2.resolution.h };
            const ol = Math.max(r1.l, r2.l), or2 = Math.min(r1.r, r2.r);
            const ot = Math.max(r1.t, r2.t), ob = Math.min(r1.b, r2.b);
            if (ol < or2 && ot < ob) {
                const zone = document.createElement('div');
                zone.style.cssText = `position:absolute;left:${offX+ol*scale}px;top:${offY+ot*scale}px;width:${(or2-ol)*scale}px;height:${(ob-ot)*scale}px;background:rgba(255,160,0,0.25);border:1px dashed rgba(255,160,0,0.9);pointer-events:none;z-index:20;display:flex;align-items:center;justify-content:center;`;
                const lbl = document.createElement('span');
                lbl.style.cssText = 'color:rgba(255,160,0,0.9);font-size:9px;font-weight:bold;text-align:center;line-height:1.2;';
                lbl.innerText = `${Math.round(or2-ol)}×${Math.round(ob-ot)}\npx`;
                zone.appendChild(lbl);
                canvas.appendChild(zone);
            }
        });
    });
}

function initVPDragListeners() {
    document.addEventListener('mousemove', e => {
        if (vpDragProjId === null) return;
        const canvas = document.getElementById('vp-layout-canvas');
        if (!canvas || !canvas._vpScale) return;
        const scale = canvas._vpScale;
        const dx = (e.clientX - vpDragStartMouse.x) / scale;
        const dy = (e.clientY - vpDragStartMouse.y) / scale;
        const idx = vpEditMembers.findIndex(m => m.projId === vpDragProjId);
        if (idx === -1) return;
        const movedProj = appState.projectors[vpDragProjId];
        if (!movedProj) return;
        let newX = Math.max(0, Math.round(vpDragStartPos.x + dx));
        let newY = Math.max(0, Math.round(vpDragStartPos.y + dy));
        const SNAP = 30;
        vpEditMembers.forEach((m, i) => {
            if (i === idx) return;
            const op = appState.projectors[m.projId];
            if (!op) return;
            if (Math.abs(newX - (m.x + op.resolution.w)) < SNAP) newX = m.x + op.resolution.w;
            if (Math.abs(newX + movedProj.resolution.w - m.x) < SNAP) newX = m.x - movedProj.resolution.w;
            if (Math.abs(newY - (m.y + op.resolution.h)) < SNAP) newY = m.y + op.resolution.h;
            if (Math.abs(newY + movedProj.resolution.h - m.y) < SNAP) newY = m.y - movedProj.resolution.h;
            if (Math.abs(newY - m.y) < SNAP / 2) newY = m.y;
            if (Math.abs(newX - m.x) < SNAP / 2) newX = m.x;
        });
        vpEditMembers[idx].x = Math.max(0, newX);
        vpEditMembers[idx].y = Math.max(0, newY);
        maybeSoftBindEdges();
        renderVPLayoutCanvas();
        renderVPMemberTable();
        updateVPTotalRes();
        broadcastVPConfigShow();
        broadcastVPLive();
    });
    document.addEventListener('mouseup', () => {
        if (vpDragProjId != null) maybeSoftBindEdges();
        vpDragProjId = null;
        vpDragStartMouse = null;
        vpDragStartPos = null;
    });
    document.addEventListener('keydown', e => {
        const modal = document.getElementById('vp-modal');
        if (!modal || modal.classList.contains('hidden')) return;
        const tag = document.activeElement ? document.activeElement.tagName : '';
        if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
        const isArrow = ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key);
        if (!isArrow) return;
        e.preventDefault();
        if (vpEditMembers.length === 0) return;
        if (vpSelectedMemberIdx >= vpEditMembers.length) vpSelectedMemberIdx = 0;
        const step = e.shiftKey ? 10 : 1;
        const m = vpEditMembers[vpSelectedMemberIdx];
        if (e.key === 'ArrowLeft')  m.x = Math.max(0, m.x - step);
        if (e.key === 'ArrowRight') m.x = m.x + step;
        if (e.key === 'ArrowUp')    m.y = Math.max(0, m.y - step);
        if (e.key === 'ArrowDown')  m.y = m.y + step;
        maybeSoftBindEdges();
        renderVPLayoutCanvas();
        renderVPMemberTable();
        updateVPTotalRes();
        broadcastVPConfigShow();
        broadcastVPLive();
    });
}

function saveVPConfig() {
    saveState();
    const name = document.getElementById('vp-name-input').value.trim() || (currentLang === 'en' ? 'Virtual Projector' : '虛擬投影機');
    const members = JSON.parse(JSON.stringify(vpEditMembers));
    const greyscaleMask = !!(document.getElementById('vp-greyscale-mask') && document.getElementById('vp-greyscale-mask').checked);
    const softBindEdges = vpSoftBindOn();
    if (!appState.virtualProjectors) appState.virtualProjectors = {};
    if (vpEditId) {
        appState.virtualProjectors[vpEditId].name = name;
        appState.virtualProjectors[vpEditId].members = members;
        appState.virtualProjectors[vpEditId].greyscaleMask = greyscaleMask;
        appState.virtualProjectors[vpEditId].softBindEdges = softBindEdges;
    } else {
        const newId = 'VP' + Date.now();
        const firstScene = createScene(currentLang === 'en' ? 'Scene 1' : '場景 1');
        firstScene.layers.push(createLayer());
        const newVP = { id: newId, name, members, groups: [firstScene], activeGroupId: firstScene.id, geoMap: {}, greyscaleMask, softBindEdges };
        appState.virtualProjectors[newId] = newVP;
        activeProjId = newId;
    }
    closeVPModal();
    populateProj();
    refreshAllUI();
    resizePreviewStage();
    broadcast();
}

function deleteVirtualProjector() {
    if (!vpEditId) { closeVPModal(); return; }
    if (!confirm(currentLang === 'en' ? 'Delete this Virtual Projector?' : '確定刪除此虛擬投影機？')) return;
    saveState();
    delete appState.virtualProjectors[vpEditId];
    activeProjId = Object.keys(appState.projectors)[0] || '1';
    closeVPModal();
    populateProj();
    refreshAllUI();
    resizePreviewStage();
    broadcast();
}

function flipLayer(axis) {
    saveState();
    const p = getActiveProj();

    const flipGeometry = (corners, meshGrid, bezierData) => {
        const tl = {...corners.topLeft}, tr = {...corners.topRight};
        const bl = {...corners.bottomLeft}, br = {...corners.bottomRight};
        const cx = (tl.x + tr.x + bl.x + br.x) / 4;
        const cy = (tl.y + tr.y + bl.y + br.y) / 4;

        if (axis === 'h') {
            corners.topLeft = tr; corners.topRight = tl;
            corners.bottomLeft = br; corners.bottomRight = bl;
            if (meshGrid) meshGrid.forEach((pt, i) => { meshGrid[i] = {x: 2*cx - pt.x, y: pt.y}; });
            if (bezierData) {
                ensureBezierData(bezierData);
                const oc = JSON.parse(JSON.stringify(bezierData.corners));
                const oh = JSON.parse(JSON.stringify(bezierData.handles));
                bezierData.corners.topLeft = oc.topRight; bezierData.corners.topRight = oc.topLeft;
                bezierData.corners.bottomLeft = oc.bottomRight; bezierData.corners.bottomRight = oc.bottomLeft;
                bezierData.handles.topLeft_right    = oh.topRight_left;
                bezierData.handles.topRight_left    = oh.topLeft_right;
                bezierData.handles.topLeft_down     = oh.topRight_down;
                bezierData.handles.topRight_down    = oh.topLeft_down;
                bezierData.handles.bottomLeft_right = oh.bottomRight_left;
                bezierData.handles.bottomRight_left = oh.bottomLeft_right;
                bezierData.handles.bottomLeft_up    = oh.bottomRight_up;
                bezierData.handles.bottomRight_up   = oh.bottomLeft_up;

                const fx = pt => ({ x: 2*cx - pt.x, y: pt.y });
                const revSwap = arr => (arr || []).slice().reverse().map(pt => ({
                    ...pt,
                    anchor: fx(pt.anchor),
                    in: fx(pt.out),
                    out: fx(pt.in)
                }));
                const oldEP = JSON.parse(JSON.stringify(bezierData.edgePoints || { top: [], right: [], bottom: [], left: [] }));
                bezierData.edgePoints = {
                    top: revSwap(oldEP.top),
                    right: revSwap(oldEP.left),
                    bottom: revSwap(oldEP.bottom),
                    left: revSwap(oldEP.right)
                };
            }
        } else {
            corners.topLeft = bl; corners.bottomLeft = tl;
            corners.topRight = br; corners.bottomRight = tr;
            if (meshGrid) meshGrid.forEach((pt, i) => { meshGrid[i] = {x: pt.x, y: 2*cy - pt.y}; });
            if (bezierData) {
                ensureBezierData(bezierData);
                const oc = JSON.parse(JSON.stringify(bezierData.corners));
                const oh = JSON.parse(JSON.stringify(bezierData.handles));
                bezierData.corners.topLeft = oc.bottomLeft; bezierData.corners.topRight = oc.bottomRight;
                bezierData.corners.bottomLeft = oc.topLeft; bezierData.corners.bottomRight = oc.topRight;
                bezierData.handles.topLeft_down     = oh.bottomLeft_up;
                bezierData.handles.bottomLeft_up    = oh.topLeft_down;
                bezierData.handles.topRight_down    = oh.bottomRight_up;
                bezierData.handles.bottomRight_up   = oh.topRight_down;
                bezierData.handles.topLeft_right    = oh.bottomLeft_right;
                bezierData.handles.bottomLeft_right = oh.topLeft_right;
                bezierData.handles.topRight_left    = oh.bottomRight_left;
                bezierData.handles.bottomRight_left = oh.topRight_left;

                const fy = pt => ({ x: pt.x, y: 2*cy - pt.y });
                const revSwap = arr => (arr || []).slice().reverse().map(pt => ({
                    ...pt,
                    anchor: fy(pt.anchor),
                    in: fy(pt.out),
                    out: fy(pt.in)
                }));
                const oldEP = JSON.parse(JSON.stringify(bezierData.edgePoints || { top: [], right: [], bottom: [], left: [] }));
                bezierData.edgePoints = {
                    top: revSwap(oldEP.bottom),
                    right: revSwap(oldEP.right),
                    bottom: revSwap(oldEP.top),
                    left: revSwap(oldEP.left)
                };
            }
        }
    };

    if (isTestGrid) {
        if (!p.geoMap) p.geoMap = {};
        const tg = getTestGridLayer();
        if (!p.geoMap['TEST_GRID']) p.geoMap['TEST_GRID'] = { corners: JSON.parse(JSON.stringify(tg.corners)), meshGrid: tg.meshGrid.map(pt=>({...pt})), warpMode: tg.warpMode, gridSize: tg.gridSize };
        const geo = p.geoMap['TEST_GRID'];
        flipGeometry(geo.corners, geo.meshGrid, geo.bezierData);
    } else {
        const l = getLayer();
        if (!l || l.locked) return;
        flipGeometry(l.corners, l.meshGrid, l.bezierData);
        if (p.contentSourceId && p.geoMap?.[l.id]) {
            p.geoMap[l.id].corners = l.corners;
            if (l.meshGrid) p.geoMap[l.id].meshGrid = l.meshGrid.map(pt => ({...pt}));
            if (l.bezierData) p.geoMap[l.id].bezierData = JSON.parse(JSON.stringify(l.bezierData));
        }
    }
    renderOverlay(); broadcast();
}

// ─────────────────────────────────────────────────────────────────
// CROP INPUTS (layer properties panel)
// ─────────────────────────────────────────────────────────────────
function updateCropInputs() {
    const l = getLayer();
    if (!l) return;
    saveState();
    const left   = Math.max(0, parseFloat(document.getElementById('inp-crop-l').value) || 0);
    const right  = Math.max(0, parseFloat(document.getElementById('inp-crop-r').value) || 0);
    const top    = Math.max(0, parseFloat(document.getElementById('inp-crop-t').value) || 0);
    const bottom = Math.max(0, parseFloat(document.getElementById('inp-crop-b').value) || 0);
    if (!l.crop) l.crop = {};
    l.crop.enabled = true;
    l.crop.x = left / 100;
    l.crop.y = top  / 100;
    l.crop.w = Math.max(0.01, 1 - left / 100 - right  / 100);
    l.crop.h = Math.max(0.01, 1 - top  / 100 - bottom / 100);
    document.getElementById('inp-crop-enabled').checked = true;
    broadcast();
}

// ─────────────────────────────────────────────────────────────────
// CROP EDITOR MODAL
// ─────────────────────────────────────────────────────────────────
let _cropEd = null;

function openCropEditor() {
    const l = getLayer();
    if (!l) return;
    const crop = l.crop || { enabled: false, x: 0, y: 0, w: 1, h: 1 };
    _cropEd = {
        layerId: l.id,
        left:   crop.x * 100,
        top:    crop.y * 100,
        right:  (1 - crop.x - crop.w) * 100,
        bottom: (1 - crop.y - crop.h) * 100,
        dragging: null,
        mediaEl: null
    };
    document.getElementById('crop-ed-l').value = _cropEd.left.toFixed(1);
    document.getElementById('crop-ed-r').value = _cropEd.right.toFixed(1);
    document.getElementById('crop-ed-t').value = _cropEd.top.toFixed(1);
    document.getElementById('crop-ed-b').value = _cropEd.bottom.toFixed(1);
    document.getElementById('crop-editor-modal').classList.remove('hidden');
    const canvas = document.getElementById('crop-editor-canvas');
    canvas.width = 640; canvas.height = 360;
    _cropEd.canvas = canvas;
    _cropEd.ctx = canvas.getContext('2d');
    canvas.onmousedown  = _cropEdMouseDown;
    canvas.onmousemove  = _cropEdMouseMove;
    canvas.onmouseup    = _cropEdMouseUp;
    canvas.onmouseleave = _cropEdMouseUp;
    _loadCropEdMedia(l);
}

function _loadCropEdMedia(layer) {
    const src = layer.src;
    if (!src) { _drawCropEdCanvas(); return; }
    const isVid = layer.sourceType === 'video-file' || /\.(mp4|webm|mov)/i.test(src);
    if (isVid) {
        const v = document.createElement('video');
        v.src = src; v.muted = true; v.crossOrigin = 'anonymous';
        v.onloadeddata = () => { _cropEd.mediaEl = v; _drawCropEdCanvas(); };
        v.load();
    } else {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload  = () => { _cropEd.mediaEl = img; _drawCropEdCanvas(); };
        img.onerror = () => _drawCropEdCanvas();
        img.src = src;
    }
}

function _drawCropEdCanvas() {
    if (!_cropEd) return;
    const { canvas, ctx, mediaEl, left, right, top, bottom } = _cropEd;
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    if (mediaEl) { ctx.drawImage(mediaEl, 0, 0, W, H); }
    else { ctx.fillStyle = '#1a1a1a'; ctx.fillRect(0, 0, W, H); ctx.fillStyle = '#555'; ctx.font = '14px sans-serif'; ctx.textAlign = 'center'; ctx.fillText('No Preview', W / 2, H / 2); }

    const lPx = (left  / 100) * W, rPx = W - (right  / 100) * W;
    const tPx = (top   / 100) * H, bPx = H - (bottom / 100) * H;

    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(0, 0, W, tPx);
    ctx.fillRect(0, bPx, W, H - bPx);
    ctx.fillRect(0, tPx, lPx, bPx - tPx);
    ctx.fillRect(rPx, tPx, W - rPx, bPx - tPx);

    ctx.strokeStyle = '#00bcd4'; ctx.lineWidth = 2; ctx.setLineDash([]);
    ctx.strokeRect(lPx, tPx, rPx - lPx, bPx - tPx);

    const hs = _cropEdHandles(lPx, rPx, tPx, bPx);
    ctx.fillStyle = '#00bcd4';
    hs.forEach(h => ctx.fillRect(h.cx - 5, h.cy - 5, 10, 10));

    ctx.strokeStyle = 'rgba(0,188,212,0.25)'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
    const mx = (lPx + rPx) / 2, my = (tPx + bPx) / 2;
    ctx.beginPath(); ctx.moveTo(mx, tPx); ctx.lineTo(mx, bPx); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(lPx, my); ctx.lineTo(rPx, my); ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = '#00bcd4'; ctx.font = '11px monospace'; ctx.textAlign = 'center';
    ctx.fillText(`${(100 - left - right).toFixed(1)}% × ${(100 - top - bottom).toFixed(1)}%`, (lPx + rPx) / 2, Math.max(tPx - 6, 14));
}

function _cropEdHandles(lPx, rPx, tPx, bPx) {
    const mx = (lPx + rPx) / 2, my = (tPx + bPx) / 2;
    return [
        { id:'tl', cx:lPx, cy:tPx }, { id:'t', cx:mx,  cy:tPx }, { id:'tr', cx:rPx, cy:tPx },
        { id:'r',  cx:rPx, cy:my  }, { id:'br', cx:rPx, cy:bPx },
        { id:'b',  cx:mx,  cy:bPx }, { id:'bl', cx:lPx, cy:bPx }, { id:'l',  cx:lPx, cy:my  }
    ];
}

function _cropEdHitTest(x, y, lPx, rPx, tPx, bPx) {
    for (const h of _cropEdHandles(lPx, rPx, tPx, bPx)) {
        if (Math.abs(x - h.cx) <= 8 && Math.abs(y - h.cy) <= 8) return h.id;
    }
    if (x > lPx + 8 && x < rPx - 8 && y > tPx + 8 && y < bPx - 8) return 'body';
    return null;
}

function _cropEdPos(ev) {
    const r = _cropEd.canvas.getBoundingClientRect();
    return {
        x: (ev.clientX - r.left) * (_cropEd.canvas.width  / r.width),
        y: (ev.clientY - r.top)  * (_cropEd.canvas.height / r.height)
    };
}

function _cropEdMouseDown(ev) {
    if (!_cropEd) return;
    const { left, right, top, bottom, canvas } = _cropEd;
    const W = canvas.width, H = canvas.height;
    const lPx = (left/100)*W, rPx = W-(right/100)*W, tPx = (top/100)*H, bPx = H-(bottom/100)*H;
    const pos = _cropEdPos(ev);
    const hit = _cropEdHitTest(pos.x, pos.y, lPx, rPx, tPx, bPx);
    if (hit) _cropEd.dragging = { handle: hit, sx: pos.x, sy: pos.y, sc: { left, right, top, bottom } };
}

function _cropEdMouseMove(ev) {
    if (!_cropEd || !_cropEd.dragging) return;
    const W = _cropEd.canvas.width, H = _cropEd.canvas.height;
    const pos = _cropEdPos(ev);
    const { handle, sx, sy, sc } = _cropEd.dragging;
    const dx = ((pos.x - sx) / W) * 100, dy = ((pos.y - sy) / H) * 100;
    const cl = (v, mn, mx) => Math.max(mn, Math.min(mx, v));
    let { left, right, top, bottom } = { ...sc };
    if (handle === 'body') {
        const w = 100 - left - right, h = 100 - top - bottom;
        left = cl(left + dx, 0, 100 - w); right = 100 - left - w;
        top  = cl(top  + dy, 0, 100 - h); bottom = 100 - top - h;
    }
    if (handle === 'l'  || handle === 'tl' || handle === 'bl') left   = cl(left   + dx, 0, 100 - right  - 1);
    if (handle === 'r'  || handle === 'tr' || handle === 'br') right  = cl(right  - dx, 0, 100 - left   - 1);
    if (handle === 't'  || handle === 'tl' || handle === 'tr') top    = cl(top    + dy, 0, 100 - bottom - 1);
    if (handle === 'b'  || handle === 'bl' || handle === 'br') bottom = cl(bottom - dy, 0, 100 - top    - 1);
    _cropEd.left = left; _cropEd.right = right; _cropEd.top = top; _cropEd.bottom = bottom;
    document.getElementById('crop-ed-l').value = left.toFixed(1);
    document.getElementById('crop-ed-r').value = right.toFixed(1);
    document.getElementById('crop-ed-t').value = top.toFixed(1);
    document.getElementById('crop-ed-b').value = bottom.toFixed(1);
    _drawCropEdCanvas();
}

function _cropEdMouseUp() { if (_cropEd) _cropEd.dragging = null; }

function updateCropFromEditorInputs() {
    if (!_cropEd) return;
    const cl = v => Math.max(0, Math.min(99, parseFloat(v) || 0));
    _cropEd.left   = cl(document.getElementById('crop-ed-l').value);
    _cropEd.right  = cl(document.getElementById('crop-ed-r').value);
    _cropEd.top    = cl(document.getElementById('crop-ed-t').value);
    _cropEd.bottom = cl(document.getElementById('crop-ed-b').value);
    _drawCropEdCanvas();
}

function resetCropEditor() {
    if (!_cropEd) return;
    _cropEd.left = 0; _cropEd.right = 0; _cropEd.top = 0; _cropEd.bottom = 0;
    ['crop-ed-l','crop-ed-r','crop-ed-t','crop-ed-b'].forEach(id => document.getElementById(id).value = '0.0');
    _drawCropEdCanvas();
}

function saveCropEditor() {
    if (!_cropEd) return;
    const l = getLayer();
    if (!l) return;
    saveState();
    const { left, right, top, bottom } = _cropEd;
    if (!l.crop) l.crop = {};
    l.crop.enabled = true;
    l.crop.x = left  / 100;
    l.crop.y = top   / 100;
    l.crop.w = Math.max(0.01, 1 - left  / 100 - right  / 100);
    l.crop.h = Math.max(0.01, 1 - top   / 100 - bottom / 100);
    closeCropEditor();
    refreshAllUI(); broadcast();
}

function closeCropEditor() {
    document.getElementById('crop-editor-modal').classList.add('hidden');
    _cropEd = null;
}

// ─────────────────────────────────────────────────────────────────
// SPLIT TO PROJECTORS
// ─────────────────────────────────────────────────────────────────
const _SPLIT_COLORS = ['#ff6b6b','#ffd93d','#6bcb77','#4d96ff','#ff922b','#cc5de8','#20c997','#f783ac','#74c0fc','#a9e34b'];
let _splitEd = null;

function openSplitCropDialog() {
    const initType = document.getElementById('split-source-type')?.value || 'url';
    _splitEd = { mode: 'grid', regions: [], sourceType: initType, src: '', assetId: null, canvas: null, ctx: null, mediaEl: null, drawing: false, drawStart: null, drawCurrent: null, nextId: 1 };
    document.getElementById('split-crop-modal').classList.remove('hidden');
    const canvas = document.getElementById('split-canvas');
    canvas.width = 560; canvas.height = 315;
    _splitEd.canvas = canvas; _splitEd.ctx = canvas.getContext('2d');
    canvas.onmousedown  = _splitMouseDown;
    canvas.onmousemove  = _splitMouseMove;
    canvas.onmouseup    = _splitMouseUp;
    canvas.onmouseleave = _splitMouseUp;
    setSplitMode('grid');
    updateSplitSourceUI();
    _renderSplitRegionList();
    document.getElementById('split-status').textContent = '';
    // Pre-fill from active layer (only for non-live sources)
    const l = getLayer();
    const isLiveInit = initType === 'screen' || initType === 'webcam';
    if (!isLiveInit && l && l.src) {
        document.getElementById('split-src-url').value = l.src;
        _splitEd.src = l.src;
        if (l.assetId || l.libraryId) {
            _splitEd.assetId = l.libraryId || l.assetId;
            const asset = findLibraryAsset(_splitEd.assetId);
            if (asset) {
                document.getElementById('split-source-type').value = 'asset';
                document.getElementById('split-asset-info').textContent = asset.name;
                document.getElementById('split-asset-info').style.display = '';
                updateSplitSourceUI();
            }
        }
        _splitSrcLoadMedia();
    }
}

function closeSplitCropDialog() {
    document.getElementById('split-crop-modal').classList.add('hidden');
    _splitEd = null;
}

function setSplitMode(mode) {
    if (!_splitEd) return;
    _splitEd.mode = mode;
    document.getElementById('split-tab-grid').classList.toggle('active', mode === 'grid');
    document.getElementById('split-tab-free').classList.toggle('active', mode === 'free');
    document.getElementById('split-grid-controls').style.display = mode === 'grid' ? 'flex' : 'none';
    document.getElementById('split-free-controls').style.display = mode === 'free' ? 'block' : 'none';
    _renderSplitCanvas();
}

function applySplitGrid() {
    if (!_splitEd) return;
    const cols = Math.max(1, parseInt(document.getElementById('split-grid-cols').value) || 2);
    const rows = Math.max(1, parseInt(document.getElementById('split-grid-rows').value) || 2);
    _splitEd.regions = []; _splitEd.nextId = 1;
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            _splitEd.regions.push({ id: _splitEd.nextId++, x: c / cols, y: r / rows, w: 1 / cols, h: 1 / rows, projId: '' });
        }
    }
    _renderSplitCanvas();
    _renderSplitRegionList();
}

function clearSplitRegions() {
    if (!_splitEd) return;
    _splitEd.regions = []; _splitEd.nextId = 1;
    _renderSplitCanvas(); _renderSplitRegionList();
}

function _splitNormPos(ev) {
    const r = _splitEd.canvas.getBoundingClientRect();
    return {
        x: Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)),
        y: Math.max(0, Math.min(1, (ev.clientY - r.top)  / r.height))
    };
}

function _splitMouseDown(ev) {
    if (!_splitEd || _splitEd.mode !== 'free') return;
    const pos = _splitNormPos(ev);
    _splitEd.drawing = true; _splitEd.drawStart = pos; _splitEd.drawCurrent = pos;
}

function _splitMouseMove(ev) {
    if (!_splitEd || !_splitEd.drawing) return;
    _splitEd.drawCurrent = _splitNormPos(ev);
    _renderSplitCanvas();
}

function _splitMouseUp() {
    if (!_splitEd || !_splitEd.drawing) return;
    _splitEd.drawing = false;
    const s = _splitEd.drawStart, e = _splitEd.drawCurrent || s;
    const x = Math.min(s.x, e.x), y = Math.min(s.y, e.y);
    const w = Math.abs(e.x - s.x), h = Math.abs(e.y - s.y);
    if (w > 0.02 && h > 0.02) {
        _splitEd.regions.push({ id: _splitEd.nextId++, x, y, w, h, projId: '' });
        _renderSplitRegionList();
    }
    _splitEd.drawStart = null; _splitEd.drawCurrent = null;
    _renderSplitCanvas();
}

function _renderSplitCanvas() {
    if (!_splitEd) return;
    const { canvas, ctx, mediaEl, regions, drawing, drawStart, drawCurrent } = _splitEd;
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    if (mediaEl) { ctx.drawImage(mediaEl, 0, 0, W, H); }
    else { ctx.fillStyle = '#1a1a1a'; ctx.fillRect(0, 0, W, H); ctx.fillStyle = '#444'; ctx.font = '13px sans-serif'; ctx.textAlign = 'center'; ctx.fillText('Load a source to preview', W / 2, H / 2); }

    regions.forEach((reg, i) => {
        const col = _SPLIT_COLORS[i % _SPLIT_COLORS.length];
        ctx.fillStyle = col + '33';
        ctx.fillRect(reg.x * W, reg.y * H, reg.w * W, reg.h * H);
        ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.setLineDash([]);
        ctx.strokeRect(reg.x * W, reg.y * H, reg.w * W, reg.h * H);
        ctx.fillStyle = col; ctx.font = 'bold 12px sans-serif'; ctx.textAlign = 'center';
        const label = reg.projId ? `#${reg.id}→P${reg.projId}` : `#${reg.id}`;
        ctx.fillText(label, (reg.x + reg.w / 2) * W, (reg.y + reg.h / 2) * H + 5);
    });

    if (drawing && drawStart && drawCurrent) {
        const x = Math.min(drawStart.x, drawCurrent.x) * W, y = Math.min(drawStart.y, drawCurrent.y) * H;
        const w = Math.abs(drawCurrent.x - drawStart.x) * W, h = Math.abs(drawCurrent.y - drawStart.y) * H;
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
        ctx.strokeRect(x, y, w, h); ctx.setLineDash([]);
    }
}

function _renderSplitRegionList() {
    if (!_splitEd) return;
    const container = document.getElementById('split-region-list');
    const allProjIds = Object.keys(appState.projectors || {});
    const allVpIds   = Object.keys(appState.virtualProjectors || {});
    const allIds = [...allProjIds, ...allVpIds];
    container.innerHTML = '';
    if (!_splitEd.regions.length) {
        container.innerHTML = '<div style="color:#555; font-size:11px; text-align:center; padding:16px;">No regions yet.<br>Use Grid Split or draw on the canvas.</div>';
        return;
    }
    _splitEd.regions.forEach((reg, i) => {
        const col = _SPLIT_COLORS[i % _SPLIT_COLORS.length];
        const opts = allIds.map(id => `<option value="${id}" ${reg.projId === id ? 'selected':''}>${id}</option>`).join('');
        const row = document.createElement('div');
        row.style.cssText = `display:flex; gap:6px; align-items:center; margin-bottom:6px; padding:5px 6px; background:#1a1a1a; border-radius:4px; border-left:3px solid ${col};`;
        row.innerHTML = `<span style="color:${col}; font-size:11px; font-weight:bold; min-width:22px;">#${reg.id}</span>
            <span style="color:#666; font-size:10px; flex:1;">${(reg.w*100).toFixed(0)}×${(reg.h*100).toFixed(0)}%</span>
            <select style="min-width:60px;" onchange="_splitSetProj(${reg.id}, this.value)">
              <option value="">--</option>${opts}
            </select>
            <button class="btn-small" style="background:#400;color:#faa;border-color:#600;" onclick="_splitDeleteRegion(${reg.id})">✕</button>`;
        container.appendChild(row);
    });
}

function _splitSetProj(regionId, projId) {
    if (!_splitEd) return;
    const reg = _splitEd.regions.find(r => r.id === regionId);
    if (reg) { reg.projId = projId; _renderSplitCanvas(); }
}

function _splitDeleteRegion(regionId) {
    if (!_splitEd) return;
    _splitEd.regions = _splitEd.regions.filter(r => r.id !== regionId);
    _renderSplitCanvas(); _renderSplitRegionList();
}

function updateSplitSourceUI() {
    if (!_splitEd) return;
    const type = document.getElementById('split-source-type').value;
    _splitEd.sourceType = type;
    const isLive = type === 'screen' || type === 'webcam';
    document.getElementById('split-src-url').style.display    = type === 'url'   ? '' : 'none';
    document.getElementById('split-asset-btn').style.display  = type === 'asset' ? '' : 'none';
    document.getElementById('split-asset-info').style.display = type === 'asset' ? '' : 'none';
    document.getElementById('split-live-note').style.display  = isLive ? '' : 'none';
    document.getElementById('split-preview-btn').style.display = isLive ? 'none' : '';
    if (isLive) { _splitEd.src = ''; _splitEd.mediaEl = null; _renderSplitCanvas(); }
}

function openSplitAssetPicker() {
    _assetPickerCallback = assetId => {
        if (!_splitEd) return;
        const asset = findLibraryAsset(assetId);
        if (!asset) return;
        _splitEd.assetId = assetId; _splitEd.src = asset.src;
        document.getElementById('split-asset-info').textContent = asset.name;
        document.getElementById('split-asset-info').style.display = '';
        document.getElementById('asset-picker-modal').classList.add('hidden');
        _splitSrcLoadMedia();
    };
    document.getElementById('asset-picker-modal').classList.remove('hidden');
    renderAssetPicker();
}

function previewSplitSource() {
    if (!_splitEd) return;
    if (document.getElementById('split-source-type').value === 'url') {
        _splitEd.src = document.getElementById('split-src-url').value.trim();
        _splitEd.assetId = null;
    }
    _splitSrcLoadMedia();
}

function _splitSrcLoadMedia() {
    if (!_splitEd || !_splitEd.src) { _renderSplitCanvas(); return; }
    const src = _splitEd.src;
    const isVid = /\.(mp4|webm|mov)/i.test(src);
    if (isVid) {
        const v = document.createElement('video');
        v.src = src; v.muted = true; v.crossOrigin = 'anonymous';
        v.onloadeddata = () => { _splitEd.mediaEl = v; _renderSplitCanvas(); };
        v.load();
    } else {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload  = () => { _splitEd.mediaEl = img; _renderSplitCanvas(); };
        img.onerror = () => { _splitEd.mediaEl = null; _renderSplitCanvas(); };
        img.src = src;
    }
}

function applySplitToProjectors() {
    if (!_splitEd) return;
    const assigned = _splitEd.regions.filter(r => r.projId);
    if (!assigned.length) { document.getElementById('split-status').textContent = 'Assign at least one region to a projector.'; return; }
    const isLive = _splitEd.sourceType === 'screen' || _splitEd.sourceType === 'webcam';
    if (!isLive && !_splitEd.src) { document.getElementById('split-status').textContent = 'Load a source first (click Preview).'; return; }

    saveState();
    const src = _splitEd.src, assetId = _splitEd.assetId;
    const rawAsset = assetId ? findLibraryAsset(assetId) : null;
    const sourceType = isLive ? _splitEd.sourceType : (rawAsset ? rawAsset.type : 'url');

    assigned.forEach(reg => {
        const pid = reg.projId;
        const isVPTarget = !!(appState.virtualProjectors?.[pid]);
        const newLayer = createLayer();
        newLayer.name       = `Split #${reg.id}`;
        newLayer.sourceType = sourceType;
        newLayer.src        = src;
        newLayer.assetId    = assetId || null;
        newLayer.libraryId  = assetId || null;
        newLayer.crop       = { enabled: true, x: reg.x, y: reg.y, w: reg.w, h: reg.h };
        newLayer.corners    = { topLeft:{x:-1,y:1}, topRight:{x:1,y:1}, bottomLeft:{x:-1,y:-1}, bottomRight:{x:1,y:-1} };

        const target = isVPTarget ? appState.virtualProjectors[pid] : appState.projectors[pid];
        if (target) {
            const scene = target.groups.find(g => g.id === target.activeGroupId);
            if (scene) scene.layers.push(newLayer);
        }
    });

    closeSplitCropDialog();
    refreshAllUI(); broadcast();
}