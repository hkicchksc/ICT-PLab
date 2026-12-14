function refreshAllUI() { 
    updateStaticText();
    renderSceneList(); 
    renderLayerList(); 
    renderAssetLibrary(); // New: Render Sidebar Library
    renderProps(); 
    renderOverlay(); 
}

function updateStaticText() {
    // FIX: Only update browser tab title, do NOT overwrite the <h1> image
    document.title = t('app_title');
    
    // Header Buttons
    document.getElementById('btn-settings').title = t('proj_settings');
    // ... (Rest of the function remains exactly the same as before) ...
    document.getElementById('btn-add-proj').title = t('add_proj');
    document.getElementById('btn-remove-proj').title = t('remove_proj');
    document.getElementById('btn-identify').innerText = t('identify');
    document.getElementById('btn-play').innerText = isPlaying ? t('stop') : t('play');
    document.getElementById('btn-grid').innerText = t('grid');
    document.getElementById('btn-undo').title = t('undo');
    document.getElementById('btn-redo').title = t('redo');
    
    const resInputs = document.querySelectorAll('.res-input span');
    if(resInputs.length >= 2) {
        resInputs[0].innerText = t('width') + ":";
        resInputs[1].innerText = t('height') + ":";
    }
    
    document.getElementById('btn-open-window').innerText = t('open_window');
    const saveBtn = document.getElementById('btn-save');
    if (saveBtn) saveBtn.title = t('save');
    const loadBtn = document.querySelector('button[onclick*="loadInput"]');
    if (loadBtn) loadBtn.title = t('load');
    
    const sbHeaders = document.querySelectorAll('.sidebar-header span');
    if(sbHeaders.length >= 3) {
        sbHeaders[0].innerText = t('scene_list');
        sbHeaders[1].innerText = t('layer_list');
        sbHeaders[2].innerText = (currentLang === 'en' ? 'Library' : '素材庫');
    }
    
    const pEl = document.getElementById('preview-res-label');
    if(pEl) {
        const p = getActiveProj();
        if(p) {
            const res = isVP(activeProjId) ? getVPResolution(p) : p.resolution;
            pEl.innerText = `${t('preview')} ${res.w}x${res.h}`;
        }
    }
}

function renderSceneList() {
    const c = document.getElementById('group-list-container'); 
    c.innerHTML = ''; 
    const p = getActiveProj();
    if (!p) return;

    // Inject Dynamic Buttons into Header
    const headerDiv = document.querySelector('#sidebar-left .sidebar-section:nth-child(1) .sidebar-header div');
    if(headerDiv) {
        headerDiv.innerHTML = `
            <button class="scene-btn" onclick="moveScene(-1)">${t('btn_up')}</button>
            <button class="scene-btn" onclick="moveScene(1)">${t('btn_down')}</button>
            <button class="scene-btn" onclick="addScene()">${t('btn_add')}</button>
        `;
    }

    p.groups.forEach(g => {
        const d = document.createElement('div'); 
        d.className = `layer-item ${g.id === p.activeGroupId ? 'active' : ''}`; 
        d.style.gridTemplateColumns = "4px 1fr";
        d.innerHTML = `<div class="layer-color" style="background:#444"></div><div class="layer-info">${g.name} <span class="layer-meta">(${g.layers.length})</span></div>`;
        d.onclick = () => switchScene(g.id); 
        c.appendChild(d);
    });
}

function renderLayerList() { 
    const c = document.getElementById('layer-list-container'); 
    c.innerHTML = ''; 
    const g = getActiveScene(); 
    if(!g) return;
    
    // Reverse layer list for UI (Top layer at top of list)
    const layersRev = [...g.layers].reverse();

    layersRev.forEach((l) => {
        const d = document.createElement('div'); 
        d.className = `layer-item ${l.id === activeLayerId ? 'active' : ''}`;
        d.onclick = (e) => { 
            // Prevent selecting when clicking buttons
            if (e.target.tagName !== 'BUTTON' && e.target.parentElement.tagName !== 'BUTTON') { 
                activeLayerId = l.id; refreshAllUI(); 
            } 
        };
        d.innerHTML = `
            <div class="layer-color" style="background:${l.uiColor}"></div>
            <div class="layer-info">${l.name}<span class="layer-meta">${l.sourceType}</span></div>
            <button class="icon-btn ${l.visible ? 'active' : ''}" onclick="toggleLayerVis('${l.id}')" title="Toggle">${l.visible ? '👁️' : '🚫'}</button>
            <button class="icon-btn ${l.locked ? 'locked' : ''}" onclick="toggleLayerLock('${l.id}')" title="Lock">${l.locked ? '🔒' : '🔓'}</button>
            <div style="display:flex; flex-direction:column;">
                <button class="icon-btn sort-btn" onclick="moveLayer('${l.id}', 1)">▲</button>
                <button class="icon-btn sort-btn" onclick="moveLayer('${l.id}', -1)">▼</button>
            </div>`;
        c.appendChild(d);
    });
}

// --- Project Library sidebar (same list as controller Outputs → Library) ---
function renderAssetLibrary() {
    const container = document.getElementById('asset-library-container');
    if (!container) return;
    container.innerHTML = '';

    const assets = typeof projectLibraryVisual === 'function' ? projectLibraryVisual() : [];
    if (assets.length === 0) {
        container.innerHTML = '<div style="color:#666; padding:12px; text-align:center; font-size:11px;">'
            + (currentLang === 'en' ? 'No media yet. Add a file here — it joins this project Library.' : '尚無媒體。在此匯入會加入專案媒體庫。')
            + '</div>';
        return;
    }

    assets.forEach(raw => {
        const asset = typeof libraryAssetView === 'function' ? libraryAssetView(raw) : raw;
        if (!asset || !asset.src) return;
        const div = document.createElement('div');
        div.className = 'asset-item';
        const content = asset.type === 'video-file'
            ? `<video src="${asset.src}" muted onmouseover="this.play()" onmouseout="this.pause()"></video>`
            : `<img src="${asset.src}">`;
        const safeId = String(asset.id).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        div.innerHTML = `
            ${content}
            <div class="asset-type-icon" title="${asset.name}">${asset.name}</div>
            <button class="remove-asset-btn" onclick="deleteAsset('${safeId}', event)">×</button>
        `;
        div.onclick = (e) => {
            if (e.target && e.target.classList && e.target.classList.contains('remove-asset-btn')) return;
            selectAssetForLayer(asset.id);
        };
        container.appendChild(div);
    });
}

function renderAssetPicker() {
    const container = document.getElementById('picker-grid');
    if (!container) return;
    container.innerHTML = '';

    const assets = typeof projectLibraryVisual === 'function' ? projectLibraryVisual() : [];
    if (assets.length === 0) {
        container.innerHTML = '<div style="color:#666; padding:20px; text-align:center;">'
            + (currentLang === 'en' ? 'No media in this project Library yet. Import from the sidebar.' : '專案媒體庫尚無檔案，請先從側欄匯入。')
            + '</div>';
        return;
    }

    assets.forEach(raw => {
        const asset = typeof libraryAssetView === 'function' ? libraryAssetView(raw) : raw;
        if (!asset || !asset.src) return;
        const div = document.createElement('div');
        div.className = 'asset-item';
        const content = asset.type === 'video-file'
            ? `<video src="${asset.src}" muted onmouseover="this.play()" onmouseout="this.pause()"></video>`
            : `<img src="${asset.src}">`;
        div.innerHTML = `${content}<div class="asset-type-icon">${asset.name}</div>`;
        div.onclick = () => selectAssetForLayer(asset.id);
        container.appendChild(div);
    });
}

function renderProps() {
    const g = getActiveScene(); 
    const l = getLayer();
    const pL = document.getElementById('layer-props'); 
    const pG = document.getElementById('group-props'); 
    const e = document.getElementById('no-selection');
    
    // --- Translate Projector Settings ---
    document.querySelector('#proj-settings strong').innerText = t('proj_stack_config');
    document.querySelector('#proj-settings label').innerText = t('source');
    // Ensure translation for dropdown options
    const projSrc = document.getElementById('inp-proj-source');
    if(projSrc.options.length > 0 && projSrc.options[0].text.indexOf('Independent') === -1 && projSrc.options[0].text.indexOf('獨立') === -1) {
         // Re-populate if needed or just update text
         // (Simpler to handle in logic, but UI update here is safer for lang switch)
         projSrc.options[0].text = t('opt_self');
    }

    // --- Special Case: Test Grid ---
    if(isTestGrid) {
        pG.classList.add('hidden'); pL.classList.remove('hidden'); e.classList.add('hidden');
        document.getElementById('inp-layer-name').value = "Grid (Alignment)"; 
        document.getElementById('inp-warp-mode').value = getTestGridLayer().warpMode; 
        document.getElementById('inp-grid-size').value = getTestGridLayer().gridSize || 3;
        document.getElementById('inp-mesh-tri').checked = getTestGridLayer().meshUseTriangles !== false;
        document.getElementById('inp-soft-fix-edge').checked = getTestGridLayer().meshFixEdges === true;
        document.getElementById('ui-mesh-tools').classList.toggle('hidden', !['mesh','bezier'].includes(getTestGridLayer().warpMode)); 
        document.getElementById('inp-source-type').disabled = true; 
        document.getElementById('inp-layer-color').parentElement.classList.add('hidden');
        return;
    }

    document.getElementById('inp-source-type').disabled = false; 
    document.getElementById('inp-layer-color').parentElement.classList.remove('hidden');
    pG.classList.remove('hidden');
    
    // --- SCENE PROPERTIES ---
    if(g) { 
        const sLabels = pG.querySelectorAll('label');
        pG.querySelector('strong').innerText = t('scene_settings');
        const sBtns = pG.querySelectorAll('button');
        if(sBtns.length >= 2) {
            sBtns[0].innerText = t('clone_to'); 
            sBtns[1].innerText = t('delete');
        }
        
        sLabels[0].innerText = t('name'); sLabels[1].innerText = t('hold_time'); 
        sLabels[2].innerText = t('transition'); sLabels[3].innerText = t('trans_time');

        const transOpts = document.getElementById('inp-scene-trans').options;
        transOpts[0].text = t('opt_cut'); transOpts[1].text = t('opt_fade');

        document.getElementById('inp-scene-name').value = g.name; 
        document.getElementById('inp-scene-dur').value = g.duration; 
        document.getElementById('inp-scene-trans').value = g.transition || 'cut'; 
        document.getElementById('inp-trans-dur').value = g.transDuration || 0.5; 
    }
    
    // --- LAYER PROPERTIES ---
    if(l) {
        pL.classList.remove('hidden'); e.classList.add('hidden');
        
        // Translate Header & Buttons
        pL.querySelector('strong').innerText = t('layer_settings');
        const lBtns = pL.querySelectorAll('button');
        // lBtns[0]=Clone Local, [1]=Clone To, [2]=Delete
        if(lBtns.length >= 3) {
            lBtns[0].innerText = t('clone_local'); 
            lBtns[1].innerText = t('clone_to'); 
            lBtns[2].innerText = t('delete');
        }
        
        // Translate Labels
        const lLabels = pL.querySelectorAll('label');
        // Note: Indices depend on exact HTML structure.
        // 0:Name, 1:Color, 2:Warp, 3:Grid, 4:SoftDrag, 5:Influence, 6:Source, 7:Mask, 8:Upload(Mask), 9:Softness, 10:Opacity, 11:Blend
        if(lLabels.length > 0) {
            lLabels[0].innerText = t('name'); lLabels[1].innerText = t('label_color');
            lLabels[2].innerText = t('warp_mode'); lLabels[3].innerText = t('grid_size');
            if(lLabels[4]) lLabels[4].innerText = t('soft_drag');
            if(lLabels[5]) lLabels[5].innerText = t('influence');
            lLabels[6].innerText = t('source');
            lLabels[7].innerText = t('mask_type');
            lLabels[8].innerText = t('upload_hint'); // Mask Upload
            lLabels[9].innerText = t('softness'); lLabels[10].innerText = t('opacity'); lLabels[11].innerText = t('blend');
        }
        const meshTriLabel = document.getElementById('lbl-mesh-tri');
        if (meshTriLabel) meshTriLabel.innerText = currentLang === 'en' ? 'Triangle Mesh' : '三角網格';
        const meshFixEdgeLabel = document.getElementById('lbl-soft-fix-edge');
        if (meshFixEdgeLabel) meshFixEdgeLabel.innerText = currentLang === 'en' ? 'Pin Edges' : '固定邊緣';

        document.getElementById('btn-open-mask').innerText = t('open_mask');
        document.querySelector('button[onclick="resetMesh()"]').innerText = t('reset_mesh');
        const bezierResetBtn = document.querySelector('button[onclick="resetBezier()"]');
        if(bezierResetBtn) bezierResetBtn.innerText = t('reset_bezier');
        const lblRotate = document.getElementById('lbl-rotate');
        if(lblRotate) lblRotate.innerText = t('rotate');

        // Translate Dropdowns
        const warpOpts = document.getElementById('inp-warp-mode').options;
        warpOpts[0].text = t('opt_corner'); warpOpts[1].text = t('opt_mesh');
        if(warpOpts[2]) warpOpts[2].text = t('opt_bezier');
        
        const gridOpts = document.getElementById('inp-grid-size').options;
        gridOpts[1].text = "3x3 " + t('opt_std'); gridOpts[2].text = "5x5 " + t('opt_fine'); gridOpts[3].text = "8x8 " + t('opt_ultra');
        if(gridOpts[4]) gridOpts[4].text = "10x10"; if(gridOpts[5]) gridOpts[5].text = "16x16";

        const srcOpts = document.getElementById('inp-source-type').options;
        srcOpts[0].text = t('opt_url'); 
        srcOpts[1].text = (currentLang === 'en' ? 'Library' : '素材庫');
        srcOpts[2].text = t('opt_yt'); 
        srcOpts[3].text = t('opt_cam'); 
        srcOpts[4].text = t('opt_scr');
        // Note: We removed direct 'file/gif' options from dropdown, replaced by 'asset'

        const maskOpts = document.getElementById('inp-mask-type').options;
        maskOpts[0].text = t('opt_none'); maskOpts[1].text = t('opt_circle'); maskOpts[2].text = t('opt_custom');

        const blendOpts = document.getElementById('inp-blend').options;
        blendOpts[0].text = t('opt_normal'); blendOpts[1].text = t('opt_add'); blendOpts[2].text = t('opt_screen'); blendOpts[3].text = t('opt_mult');

        // --- POPULATE VALUES ---
        document.getElementById('inp-layer-name').value = l.name; 
        document.getElementById('inp-layer-color').value = l.uiColor || '#00bcd4'; 
        const insetEl = document.getElementById('inp-layer-inset');
        if (insetEl) insetEl.checked = l.inset === true;
        document.getElementById('inp-warp-mode').value = l.warpMode; 
        document.getElementById('inp-grid-size').value = l.gridSize || 3;
        document.getElementById('inp-mesh-tri').checked = l.meshUseTriangles !== false;
        document.getElementById('inp-soft-fix-edge').checked = l.meshFixEdges === true;
        document.getElementById('ui-mesh-tools').classList.toggle('hidden', !['mesh','bezier'].includes(l.warpMode));
        document.getElementById('ui-bezier-tools').classList.toggle('hidden', l.warpMode !== 'bezier');
        
        // --- LOGIC: SOURCE TYPE DISPLAY ---
        // If the internal type is file/video/gif, we show "Asset Library" in dropdown
        const isInternalFile = ['file', 'video-file', 'gif'].includes(l.sourceType);
        document.getElementById('inp-source-type').value = isInternalFile ? 'asset' : l.sourceType;
        
        // Determine which sub-UI to show
        const uiUrl = document.getElementById('ui-src-url');
        const uiAsset = document.getElementById('ui-src-asset');
        
        // Reset visibility
        uiUrl.classList.add('hidden');
        uiAsset.classList.add('hidden');
        
        const currentDropdownVal = document.getElementById('inp-source-type').value;

        if(currentDropdownVal === 'url' || currentDropdownVal === 'youtube') {
            uiUrl.classList.remove('hidden');
            document.getElementById('inp-src-url').value = l.src || '';
        } 
        else if (currentDropdownVal === 'asset' || isInternalFile) {
            uiAsset.classList.remove('hidden');
            // Update Asset Info Text
            let assetName = 'None';
            if (l.assetId || l.libraryId) {
                const asset = typeof findLibraryAsset === 'function' ? findLibraryAsset(l.libraryId || l.assetId) : null;
                assetName = asset ? asset.name : (l.src && String(l.src).split('/').pop()) || (l.name || 'Unknown');
            } else if (l.src && l.src.startsWith('blob:')) {
                assetName = 'Local File (Unlinked)';
            } else if (l.src && String(l.src).indexOf('/media/') === 0) {
                assetName = String(l.src).split('/').pop() || l.src;
            }
            document.getElementById('curr-asset-info').innerText = (currentLang === 'en' ? 'Current: ' : '目前素材: ') + assetName;
            
            // Bind Click to Open Modal
            document.getElementById('btn-select-asset').onclick = () => {
                document.getElementById('asset-picker-modal').classList.remove('hidden');
                renderAssetPicker();
            };
        }

        // Mask & Compositing
        document.getElementById('inp-mask-type').value = l.mask.type; 
        document.getElementById('inp-mask-soft').value = l.mask.softness; 
        document.getElementById('ui-mask-custom').classList.toggle('hidden', l.mask.type !== 'image');
        document.getElementById('inp-opacity').value = l.opacity;
        document.getElementById('inp-blend').value = l.blendMode;

        // Crop section
        const crop = l.crop || { enabled: false, x: 0, y: 0, w: 1, h: 1 };
        document.getElementById('inp-crop-enabled').checked = crop.enabled;
        document.getElementById('inp-crop-l').value = (crop.x * 100).toFixed(1);
        document.getElementById('inp-crop-t').value = (crop.y * 100).toFixed(1);
        document.getElementById('inp-crop-r').value = ((1 - crop.x - crop.w) * 100).toFixed(1);
        document.getElementById('inp-crop-b').value = ((1 - crop.y - crop.h) * 100).toFixed(1);

    } else {
        pL.classList.add('hidden'); e.classList.remove('hidden'); e.innerText = t('select_hint');
    }
}

function resizePreviewStage() {
    const p = getActiveProj();
    if(!p || !viewportContainer) return;

    let w, h;
    if (isVP(activeProjId)) {
        const res = getVPResolution(p);
        w = res.w || 1024;
        h = res.h || 768;
    } else {
        w = p.resolution?.w || 1024;
        h = p.resolution?.h || 768;
    } 
    const r = w / h; 
    
    const aw = viewportContainer.clientWidth - 40; 
    const ah = viewportContainer.clientHeight - 40; 
    
    let fw = aw; 
    let fh = fw / r; 
    
    if(fh > ah) {
        fh = ah;
        fw = fh * r;
    } 
    
    stage.style.width = fw + 'px'; 
    stage.style.height = fh + 'px'; 
    document.getElementById('preview-res-label').innerText = `${t('preview')} ${w}x${h}`; 
    
    renderOverlay(); 
}