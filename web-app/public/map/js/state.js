let appState = {
    assets: [],
    projectors: { "1": { resolution: {w:1024, h:768}, groups: [ createScene("Scene 1") ], activeGroupId: null, contentSourceId: null, geoMap: {} } },
    virtualProjectors: {}
};
appState.projectors["1"].activeGroupId = appState.projectors["1"].groups[0].id;

function isVP(id) { return id && id.toString().startsWith('VP'); }
function getActiveProj() {
    if (isVP(activeProjId)) return appState.virtualProjectors?.[activeProjId] || null;
    return appState.projectors[activeProjId] || null;
}

let activeProjId = "1";
let activeLayerId = null; 
let projectorWindows = {}; 
let isPlaying = false, playTimer = null, isTestGrid = false;
let historyStack = [], redoStack = [], isUndoRedoAction = false;

// Visuals
let stage = null;
let svg = null;
let viewportContainer = null;
let draggingIdx = null, draggingLayerId = null;

// Mask Paint
let maskCanvas = null;
let maskCtx = null;
let isPainting = false, currentTool = 'brush';

// Files
let fileRegistry = {}; 

function getActiveScene() {
    if (isVP(activeProjId)) {
        const vp = getActiveProj();
        return vp ? vp.groups.find(g => g.id === vp.activeGroupId) : null;
    }
    const p = appState.projectors[activeProjId];
    if (!p) return null;
    const sourceId = p.contentSourceId || activeProjId;
    const sourceP = appState.projectors[sourceId];
    return sourceP ? sourceP.groups.find(g => g.id === sourceP.activeGroupId) : null;
}

function getLayer() { 
    const g = getActiveScene(); 
    if(!g) return null; 
    return g.layers.find(l => l.id === activeLayerId); 
}

function getTestGridLayer() {
    const p = getActiveProj();
    let base = { 
        id: 'TEST_GRID', name: 'Alignment Grid', warpMode: 'mesh', gridSize:3, corners:{topLeft:{x:-0.8,y:0.8},topRight:{x:0.8,y:0.8},bottomLeft:{x:-0.8,y:-0.8},bottomRight:{x:0.8,y:-0.8}}, meshGrid:generateGrid(3), meshUseTriangles:true, meshFixEdges:false, visible:true, uiColor:'#00bcd4',
        color: { brightness: 0, contrast: 1, saturation: 0 }, mask: { type: 'none', softness: 0.1 }, opacity: 1, blendMode: 'Normal', zIndex: 999
    };
    if(p.geoMap && p.geoMap['TEST_GRID']) return {...base, ...p.geoMap['TEST_GRID']};
    return base;
}

function saveState() { if(isUndoRedoAction)return; historyStack.push(JSON.parse(JSON.stringify(appState))); redoStack=[]; if(historyStack.length>50)historyStack.shift(); }
function undo() { if(!historyStack.length)return; redoStack.push(JSON.parse(JSON.stringify(appState))); appState=historyStack.pop(); isUndoRedoAction=true; refreshAllUI(); resizePreviewStage(); broadcast(); isUndoRedoAction=false; }
function redo() { if(!redoStack.length)return; historyStack.push(JSON.parse(JSON.stringify(appState))); appState=redoStack.pop(); isUndoRedoAction=true; refreshAllUI(); resizePreviewStage(); broadcast(); isUndoRedoAction=false; }