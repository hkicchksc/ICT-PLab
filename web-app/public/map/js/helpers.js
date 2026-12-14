if (!window.PLabMapChannel) {
    window.PLabMapChannel = {
        postMessage(data) {
            const bridge = window.PLabMapBridge;
            if (bridge && typeof bridge.onBroadcast === 'function') bridge.onBroadcast(data);
        }
    };
}
const channel = window.PLabMapChannel;

// --- LOCALIZATION (I18N) ---
let currentLang = "zh-TW"; // Default Language

const TEXTS = {
    "zh-TW": {
        app_title: "PLab 螢幕映射",
        proj_settings: "投影機設定",
        add_proj: "新增投影機",
        remove_proj: "移除投影機",
        identify: "🆔 識別",
        play: "▶ 播放",
        stop: "⏹ 停止",
        grid: "# 網格",
        undo: "復原",
        redo: "重做",
        width: "寬",
        height: "高",
        open_window: "📺 輸出",
        msg_no_output: "請先儲存螢幕映射。伺服器指定輸出後，控制器的輸出卡片會顯示網址。",
        save: "💾 儲存",
        load: "📂 載入",
        scene_list: "場景列表",
        layer_list: "圖層列表",
        add: "+ 新增",
        preview: "預覽解析度",
        proj_stack_config: "投影機堆疊設定",
        source: "訊號來源",
        source_hint: "*跟隨另一台投影機，但保持獨立變形。",
        scene_settings: "場景設定",
        delete: "刪除",
        clone_to: "複製到...",
        clone_local: "複製",
        name: "名稱",
        hold_time: "停留(秒)",
        transition: "轉場效果",
        trans_time: "轉場時間",
        layer_settings: "圖層屬性",
        label_color: "標籤顏色",
        warp_mode: "變形模式",
        grid_size: "網格尺寸",
        soft_drag: "軟拖曳",
        influence: "影響範圍",
        reset_mesh: "重置網格",
        opt_bezier: "貝塞爾曲線",
        reset_bezier: "重置貝塞爾",
        rotate: "旋轉",
        mask_type: "遮罩類型",
        open_mask: "🖌️ 遮罩編輯",
        upload_hint: "或上傳",
        softness: "羽化",
        opacity: "不透明度",
        blend: "混合模式",
        select_hint: "請選擇 場景 或 圖層",
        opt_self: "獨立 (Self)",
        opt_stack: "疊加於",
        opt_cut: "直接切換 (Cut)",
        opt_fade: "淡入淡出 (Fade)",
        opt_corner: "四角 (Corner)",
        opt_mesh: "網格 (Mesh)",
        opt_std: "(標準)",
        opt_fine: "(精細)",
        opt_ultra: "(超精細)",
        opt_url: "網頁 / 圖片",
        opt_video: "影片 / 圖片",
        opt_gif: "GIF 動畫",
        opt_yt: "YouTube",
        opt_cam: "USB 攝影機",
        opt_scr: "螢幕擷取",
        opt_none: "無",
        opt_circle: "圓形",
        opt_custom: "自訂",
        opt_normal: "正常",
        opt_add: "相加",
        opt_screen: "濾色",
        opt_mult: "色彩增值",
        btn_up: "上移",
        btn_down: "下移",
        btn_add: "新增",
        msg_load_ok: "載入成功！請重新連結本地檔案。",
        msg_zip_err: "ZIP 錯誤",
        msg_clone_ok: "複製成功！",
    },
    "en": {
        app_title: "PLab Screen Mapping",
        proj_settings: "Projector Settings",
        add_proj: "Add Projector",
        remove_proj: "Remove Projector",
        identify: "🆔 Identify",
        play: "▶ Play",
        stop: "⏹ Stop",
        grid: "# Grid",
        undo: "Undo",
        redo: "Redo",
        width: "W",
        height: "H",
        open_window: "📺 Output",
        msg_no_output: "Save Screen Mapping first. The controller output card shows the URL once the server assigns it.",
        save: "💾 Save",
        load: "📂 Load",
        scene_list: "Scenes",
        layer_list: "Layers",
        add: "+ Add",
        preview: "Preview Res",
        proj_stack_config: "Stacking Config",
        source: "Source",
        source_hint: "*Follows another projector with indep. warp.",
        scene_settings: "Scene Props",
        delete: "Delete",
        clone_to: "Clone To...",
        clone_local: "Clone",
        name: "Name",
        hold_time: "Hold(s)",
        transition: "Transition",
        trans_time: "Trans Time",
        layer_settings: "Layer Props",
        label_color: "Color Tag",
        warp_mode: "Warp Mode",
        grid_size: "Grid Size",
        soft_drag: "Soft Drag",
        influence: "Influence",
        reset_mesh: "Reset Mesh",
        opt_bezier: "Bezier Warp",
        reset_bezier: "Reset Bezier",
        rotate: "Rotate",
        mask_type: "Mask Type",
        open_mask: "🖌️ Edit Mask",
        upload_hint: "Or Upload",
        softness: "Softness",
        opacity: "Opacity",
        blend: "Blend Mode",
        select_hint: "Select a Scene or Layer",
        opt_self: "Independent",
        opt_stack: "Stack on",
        opt_cut: "Cut",
        opt_fade: "Fade",
        opt_corner: "Corner Pin",
        opt_mesh: "Mesh Warp",
        opt_std: "(Std)",
        opt_fine: "(Fine)",
        opt_ultra: "(Ultra)",
        opt_url: "Web URL",
        opt_video: "Video / Image",
        opt_gif: "GIF",
        opt_yt: "YouTube",
        opt_cam: "Webcam",
        opt_scr: "Screen Capture",
        opt_none: "None",
        opt_circle: "Circular",
        opt_custom: "Custom",
        opt_normal: "Normal",
        opt_add: "Add",
        opt_screen: "Screen",
        opt_mult: "Multiply",
        btn_up: "Up",
        btn_down: "Down",
        btn_add: "Add",
        msg_load_ok: "Project Loaded! Please re-link local files.",
        msg_zip_err: "ZIP Error",
        msg_clone_ok: "Cloned Successfully!",
    }
};

function t(key) {
    return TEXTS[currentLang][key] || key;
}

function setLanguage(lang) {
    currentLang = lang;
    refreshAllUI();
}

function createScene(name) { 
    return { id: 'G'+Date.now(), name: name || (currentLang==='en'?'New Scene':'新場景'), duration: 5, transition: 'cut', transDuration: 0.5, layers: [] }; 
}

function createLayer() {
    const corners = {topLeft:{x:-0.8,y:0.8},topRight:{x:0.8,y:0.8},bottomLeft:{x:-0.8,y:-0.8},bottomRight:{x:0.8,y:-0.8}};
    return {
        id:'L'+Date.now()+Math.random().toString(16).slice(2),
        name: (currentLang==='en'?'New Layer':'新圖層'), type:'image', sourceType:'url', src:'https://threejs.org/examples/textures/uv_grid_opengl.jpg',
        warpMode:'corner', gridSize:3, meshGrid:generateGrid(3), meshUseTriangles:true, meshFixEdges:false, corners,
        bezierData: createBezierData(corners),
        mask:{type:'none',src:'',softness:0.1}, opacity:1, blendMode:'Normal', zIndex:0, color:{brightness:0,contrast:1,saturation:1},
        visible: true, locked: false, uiColor: getRandomColor(),
        crop: { enabled: false, x: 0, y: 0, w: 1, h: 1 }
    };
}

function createBezierData(corners) {
    const tl = corners ? corners.topLeft     : {x:-0.8, y: 0.8};
    const tr = corners ? corners.topRight    : {x: 0.8, y: 0.8};
    const bl = corners ? corners.bottomLeft  : {x:-0.8, y:-0.8};
    const br = corners ? corners.bottomRight : {x: 0.8, y:-0.8};
    const lerp = (a, b, t) => ({x: a.x+(b.x-a.x)*t, y: a.y+(b.y-a.y)*t});
    return {
        tessellation: 32,
        corners: { topLeft:{...tl}, topRight:{...tr}, bottomLeft:{...bl}, bottomRight:{...br} },
        handles: {
            topLeft_right:    lerp(tl, tr, 1/3),
            topRight_left:    lerp(tr, tl, 1/3),
            topRight_down:    lerp(tr, br, 1/3),
            bottomRight_up:   lerp(br, tr, 1/3),
            bottomLeft_right: lerp(bl, br, 1/3),
            bottomRight_left: lerp(br, bl, 1/3),
            topLeft_down:     lerp(tl, bl, 1/3),
            bottomLeft_up:    lerp(bl, tl, 1/3)
        },
        edgePoints: { top: [], right: [], bottom: [], left: [] },
        mids: { top: null, right: null, bottom: null, left: null },
        midHandles: {
            top_l: null, top_r: null,
            right_u: null, right_d: null,
            bottom_l: null, bottom_r: null,
            left_u: null, left_d: null
        }
    };
}

function getBezierEdgeMeta(edge) {
    if (edge === 'top') {
        return {
            startCorner: 'topLeft',
            endCorner: 'topRight',
            startHandle: 'topLeft_right',
            endHandle: 'topRight_left',
            legacyIn: 'top_l',
            legacyOut: 'top_r'
        };
    }
    if (edge === 'right') {
        return {
            startCorner: 'topRight',
            endCorner: 'bottomRight',
            startHandle: 'topRight_down',
            endHandle: 'bottomRight_up',
            legacyIn: 'right_u',
            legacyOut: 'right_d'
        };
    }
    if (edge === 'bottom') {
        return {
            startCorner: 'bottomRight',
            endCorner: 'bottomLeft',
            startHandle: 'bottomRight_left',
            endHandle: 'bottomLeft_right',
            legacyIn: 'bottom_r',
            legacyOut: 'bottom_l'
        };
    }
    return {
        startCorner: 'bottomLeft',
        endCorner: 'topLeft',
        startHandle: 'bottomLeft_up',
        endHandle: 'topLeft_down',
        legacyIn: 'left_d',
        legacyOut: 'left_u'
    };
}

function ensureBezierData(bd) {
    if (!bd.edgePoints) bd.edgePoints = { top: [], right: [], bottom: [], left: [] };
    ['top', 'right', 'bottom', 'left'].forEach(edge => {
        if (!Array.isArray(bd.edgePoints[edge])) bd.edgePoints[edge] = [];
    });

    // Migrate legacy single-point schema to multi-point schema.
    if (bd.mids && bd.midHandles) {
        ['top', 'right', 'bottom', 'left'].forEach(edge => {
            if (bd.edgePoints[edge].length > 0) return;
            const legacyAnchor = bd.mids[edge];
            if (!legacyAnchor) return;
            const meta = getBezierEdgeMeta(edge);
            const legacyIn = bd.midHandles[meta.legacyIn];
            const legacyOut = bd.midHandles[meta.legacyOut];
            if (!legacyIn || !legacyOut) return;
            bd.edgePoints[edge].push({
                id: 'pt_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
                anchor: { x: legacyAnchor.x, y: legacyAnchor.y },
                in: { x: legacyIn.x, y: legacyIn.y },
                out: { x: legacyOut.x, y: legacyOut.y }
            });
        });
    }

    return bd;
}

function getBezierEdgePoints(bd, edge) {
    ensureBezierData(bd);
    return bd.edgePoints[edge] || [];
}

// Split a bezier edge at parameter u (0..1 over the whole edge) and insert a point.
function addBezierMidPoint(bd, edge, u = 0.5) {
    ensureBezierData(bd);
    const points = bd.edgePoints[edge];
    const meta = getBezierEdgeMeta(edge);
    const c = bd.corners;
    const h = bd.handles;

    const anchors = [c[meta.startCorner], ...points.map(pt => pt.anchor), c[meta.endCorner]];
    const outs = [h[meta.startHandle], ...points.map(pt => pt.out)];
    const ins = [...points.map(pt => pt.in), h[meta.endHandle]];
    const segCount = anchors.length - 1;

    let uu = Number.isFinite(u) ? u : 0.5;
    uu = Math.max(0, Math.min(1, uu));
    let segFloat = uu * segCount;
    let segIdx = Math.floor(segFloat);
    if (segIdx >= segCount) segIdx = segCount - 1;
    let t = segFloat - segIdx;
    t = Math.max(0.05, Math.min(0.95, t));

    const lerp = (a, b, tt) => ({x: a.x+(b.x-a.x)*tt, y: a.y+(b.y-a.y)*tt});
    const split = (p0, p1, p2, p3, splitT) => {
        const m01=lerp(p0,p1,splitT), m12=lerp(p1,p2,splitT), m23=lerp(p2,p3,splitT);
        const m012=lerp(m01,m12,splitT), m123=lerp(m12,m23,splitT);
        return { newC0:m01, ctrlA:m012, mid:lerp(m012,m123,splitT), ctrlB:m123, newC1:m23 };
    };

    const p0 = anchors[segIdx];
    const p1 = outs[segIdx];
    const p2 = ins[segIdx];
    const p3 = anchors[segIdx + 1];
    const r = split(p0, p1, p2, p3, t);

    if (segIdx === 0) h[meta.startHandle] = r.newC0;
    else points[segIdx - 1].out = r.newC0;

    if (segIdx === points.length) h[meta.endHandle] = r.newC1;
    else points[segIdx].in = r.newC1;

    const newPt = {
        id: 'pt_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        anchor: r.mid,
        in: r.ctrlA,
        out: r.ctrlB
    };
    points.splice(segIdx, 0, newPt);
    return newPt.id;
}

function removeBezierMidPoint(bd, edge, pointId) {
    ensureBezierData(bd);
    const points = bd.edgePoints[edge];
    const idx = points.findIndex(pt => pt.id === pointId);
    if (idx === -1) return;
    const meta = getBezierEdgeMeta(edge);
    const c = bd.corners;
    const h = bd.handles;
    const lerp = (a, b, t) => ({x: a.x+(b.x-a.x)*t, y: a.y+(b.y-a.y)*t});

    const prevAnchor = (idx === 0) ? c[meta.startCorner] : points[idx - 1].anchor;
    const nextAnchor = (idx === points.length - 1) ? c[meta.endCorner] : points[idx + 1].anchor;
    const newOut = lerp(prevAnchor, nextAnchor, 1/3);
    const newIn = lerp(nextAnchor, prevAnchor, 1/3);

    if (idx === 0) h[meta.startHandle] = newOut;
    else points[idx - 1].out = newOut;

    if (idx === points.length - 1) h[meta.endHandle] = newIn;
    else points[idx + 1].in = newIn;

    points.splice(idx, 1);
}

function getRandomColor() {
    const letters = '0123456789ABCDEF';
    let color = '#';
    for (let i = 0; i < 6; i++) { color += letters[Math.floor(Math.random() * 16)]; }
    return color;
}

function generateGrid(size, corners=null) { 
    const pts=[]; 
    for(let r=0;r<size;r++) for(let c=0;c<size;c++){
        const u=c/(size-1); const v=1-(r/(size-1));
        let x,y;
        if(corners){
            const tx=corners.topLeft.x*(1-u)+corners.topRight.x*u;
            const ty=corners.topLeft.y*(1-u)+corners.topRight.y*u;
            const bx=corners.bottomLeft.x*(1-u)+corners.bottomRight.x*u;
            const by=corners.bottomLeft.y*(1-u)+corners.bottomRight.y*u;
            x=bx*(1-v)+tx*v; y=by*(1-v)+ty*v;
        } else { x=(c/(size-1))*2-1; y=((size-1-r)/(size-1))*2-1; }
        pts.push({x,y});
    } 
    return pts; 
}