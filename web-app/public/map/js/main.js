function init() {
    // --- 1. ASSIGN DOM ELEMENTS ---
    stage = document.getElementById('editor-stage');
    svg = document.getElementById('overlay-svg');
    viewportContainer = document.getElementById('viewport-container');
    maskCanvas = document.getElementById('mask-canvas');
    maskCtx = maskCanvas.getContext('2d');

    // --- 2. SETUP APP ---
    // Hold the first paint until the server map arrives so an empty map
    // does not flash the local default projector and then wipe the list.
    const holdPaint = window.PLabMapAwaitingMap === true;
    if (!holdPaint) populateProj(); 
    
    // Ensure Projector/Scene/Layer structure exists
    const p = getActiveProj();
    
    // A. If no scenes, create one (addScene creates a layer automatically)
    if (p.groups.length === 0) {
        addScene(); 
    } 
    
    // B. Check active scene
    let activeScene = p.groups.find(g => g.id === p.activeGroupId);
    if (!activeScene && p.groups.length > 0) {
        // Fallback if activeGroupId is broken
        activeScene = p.groups[0];
        p.activeGroupId = activeScene.id;
    }

    // C. If scene exists but has NO layers, create one
    if (activeScene && activeScene.layers.length === 0) {
        const newLayer = createLayer();
        activeScene.layers.push(newLayer);
    }

    // D. Auto-select the first layer (UX Improvement)
    if (activeScene && activeScene.layers.length > 0 && !activeLayerId) {
        activeLayerId = activeScene.layers[0].id;
    }
    
    if (!holdPaint) {
        resizePreviewStage();
        refreshAllUI();
    }
    
    // --- 3. RESIZERS ---
    const resizerL = document.getElementById('resizer-left'); 
    const sidebar = document.getElementById('sidebar-left');
    resizerL.addEventListener('mousedown', (e) => { 
        e.preventDefault(); document.body.style.cursor='col-resize'; resizerL.classList.add('resizing');
        function onMove(e){const n=e.clientX; if(n>200&&n<500)sidebar.style.width=n+'px'; resizePreviewStage();}
        function onUp(){document.body.style.cursor='default';resizerL.classList.remove('resizing');document.removeEventListener('mousemove',onMove);document.removeEventListener('mouseup',onUp);}
        document.addEventListener('mousemove',onMove); document.addEventListener('mouseup',onUp); 
    });

    const resizerR = document.getElementById('resizer-right'); 
    const props = document.getElementById('prop-panel');
    resizerR.addEventListener('mousedown', (e) => { 
        e.preventDefault(); document.body.style.cursor='col-resize'; resizerR.classList.add('resizing');
        function onMove(e){const n=document.body.clientWidth-e.clientX; if(n>200&&n<500)props.style.width=n+'px'; resizePreviewStage();}
        function onUp(){document.body.style.cursor='default';resizerR.classList.remove('resizing');document.removeEventListener('mousemove',onMove);document.removeEventListener('mouseup',onUp);}
        document.addEventListener('mousemove',onMove); document.addEventListener('mouseup',onUp); 
    });

    // --- 4. BUTTONS ---
    document.getElementById('btn-settings').onclick = toggleProjSettings;
    document.getElementById('btn-add-proj').onclick = addProjector;
    document.getElementById('btn-remove-proj').onclick = removeProjector;
    document.getElementById('btn-add-vp').onclick = addVirtualProjector;
    document.getElementById('btn-identify').onclick = triggerIdentify;
    document.getElementById('btn-play').onclick = togglePlay;
    document.getElementById('btn-grid').onclick = toggleTestGrid;
    document.getElementById('btn-undo').onclick = undo;
    document.getElementById('btn-redo').onclick = redo;
    document.getElementById('btn-open-window').onclick = openProjectorWindow;
    const saveBtn = document.getElementById('btn-save');
    if (saveBtn) saveBtn.onclick = saveProject;
    
    // Load Project Input
    document.getElementById('loadInput').onchange = (e) => loadProject(e.target);

    // Assets
    document.getElementById('inp-asset-upload').onchange = (e) => importAssets(e.target.files);
    
    // Mask
    document.getElementById('inp-mask-upload').onchange = (e) => handleFile(e.target, 'mask');
    document.getElementById('btn-open-mask').onclick = openMaskEditor;
    document.getElementById('btn-brush').onclick = () => setTool('brush');
    document.getElementById('btn-eraser').onclick = () => setTool('eraser');

    // --- 5. INPUT LISTENERS ---
    
    // Settings
    document.getElementById('sel-lang').onchange = (e) => setLanguage(e.target.value);
    document.getElementById('sel-font-size').onchange = (e) => { document.documentElement.style.setProperty('--base-font-size', e.target.value); };

    document.getElementById('proj-selector').onchange = switchProjector;
    document.getElementById('inp-proj-source').onchange = updateProjSource;
    document.getElementById('proj-w').onchange = updateResolution;
    document.getElementById('proj-h').onchange = updateResolution;
    document.getElementById('corr-map-ref').onchange = updateOverlapRefProjector;
    document.getElementById('btn-open-overlap-map').onclick = openOverlapMapEditor;
    document.getElementById('btn-clear-overlap-map').onclick = clearOverlapMap;

    // Scene
    document.getElementById('inp-scene-name').onchange = () => updateSceneData('name');
    document.getElementById('inp-scene-dur').onchange = () => updateSceneData('duration');
    document.getElementById('inp-scene-trans').onchange = () => updateSceneData('transition');
    document.getElementById('inp-trans-dur').onchange = () => updateSceneData('transDuration');

    // Layer
    document.getElementById('inp-layer-name').onchange = () => updateData('name');
    document.getElementById('inp-layer-color').onchange = () => updateData('uiColor');
    document.getElementById('inp-layer-inset').onchange = () => updateData('inset');
    document.getElementById('inp-warp-mode').onchange = () => updateData('warpMode');
    document.getElementById('inp-grid-size').onchange = () => updateData('gridSize');
    document.getElementById('inp-mesh-tri').onchange = () => updateData('meshUseTriangles');
    document.getElementById('inp-soft-fix-edge').onchange = () => updateData('meshFixEdges');
    
    document.getElementById('inp-source-type').onchange = updateSourceUI; 
    document.getElementById('inp-src-url').onchange = () => updateData('src_url');
    // Legacy file input if visible
    document.getElementById('inp-file-upload').onchange = (e) => handleFile(e.target, 'src');
    
    document.getElementById('inp-mask-type').onchange = () => updateData('mask');
    document.getElementById('inp-mask-soft').oninput = () => updateData('mask');
    
    document.getElementById('inp-opacity').oninput = () => updateData('opacity');
    document.getElementById('inp-blend').onchange = () => updateData('blend');

    // --- 6. EVENTS ---
    viewportContainer.addEventListener('mousedown', onMouseDown);
    viewportContainer.addEventListener('dblclick', onDblClick);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    
    maskCanvas.addEventListener('mousedown', startPaint);
    maskCanvas.addEventListener('mousemove', drawPaint);
    window.addEventListener('mouseup', endPaint);

    window.addEventListener('resize', resizePreviewStage);
    initVPDragListeners();

    window.addEventListener('keydown', (e) => {
        if((e.ctrlKey||e.metaKey) && e.key==='z') { e.preventDefault(); undo(); }
        if((e.ctrlKey||e.metaKey) && e.key==='y') { e.preventDefault(); redo(); }
        if(!e.ctrlKey && !e.metaKey) handleWarpKey(e);
    });
}

window.onload = init;