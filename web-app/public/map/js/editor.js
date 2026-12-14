let dragOriginalMesh = null;
let dragOriginalBezier = null;
let dragStartPos = null;
let dragStartMouse = null;

let kbSelectedIdx = null;
let kbSelectedLayerId = null;
let kbNudgeActive = false;
let kbNudgeTimer = null;

// Corner → associated handle keys (move handles with corner)
const CORNER_HANDLES = {
    topLeft:     ['topLeft_right',    'topLeft_down'],
    topRight:    ['topRight_left',    'topRight_down'],
    bottomLeft:  ['bottomLeft_right', 'bottomLeft_up'],
    bottomRight: ['bottomRight_left', 'bottomRight_up']
};

function clampToStage(value) {
    return Math.max(-1, Math.min(1, value));
}

function cubicPoint(p0, p1, p2, p3, t) {
    const mt = 1 - t;
    const mt2 = mt * mt;
    const t2 = t * t;
    const a = mt2 * mt;
    const b = 3 * mt2 * t;
    const c = 3 * mt * t2;
    const d = t2 * t;
    return {
        x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
        y: a * p0.y + b * p1.y + c * p2.y + d * p3.y
    };
}

function getBezierEdgeSegments(bd, edge) {
    ensureBezierData(bd);
    const c = bd.corners;
    const h = bd.handles;
    const pts = getBezierEdgePoints(bd, edge);
    const meta = getBezierEdgeMeta(edge);
    const segments = [];
    let prevAnchor = c[meta.startCorner];
    let prevOut = h[meta.startHandle];
    for (let i = 0; i < pts.length; i++) {
        const pt = pts[i];
        segments.push({ p0: prevAnchor, p1: prevOut, p2: pt.in, p3: pt.anchor });
        prevAnchor = pt.anchor;
        prevOut = pt.out;
    }
    segments.push({ p0: prevAnchor, p1: prevOut, p2: h[meta.endHandle], p3: c[meta.endCorner] });
    return segments;
}

function evalBezierEdgeAtU(bd, edge, u) {
    const segments = getBezierEdgeSegments(bd, edge);
    if (!segments.length) return null;
    const uu = Math.max(0, Math.min(1, Number.isFinite(u) ? u : 0));
    const count = segments.length;
    const segFloat = uu * count;
    const segIdx = Math.min(count - 1, Math.floor(segFloat));
    const tLocal = Math.max(0, Math.min(1, segFloat - segIdx));
    const seg = segments[segIdx];
    return cubicPoint(seg.p0, seg.p1, seg.p2, seg.p3, tLocal);
}

function getClosestBezierEdgeT(bd, edge, x, y) {
    let bestT = 0.5;
    let bestDist = Infinity;
    const steps = 180;
    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const pt = evalBezierEdgeAtU(bd, edge, t);
        if (!pt) continue;
        const dx = pt.x - x;
        const dy = pt.y - y;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestDist) {
            bestDist = d2;
            bestT = t;
        }
    }
    return Math.max(0.08, Math.min(0.92, bestT));
}

function coonsPatchEditor(u,v,bd) {
    ensureBezierData(bd);
    const c=bd.corners;
    const top = evalBezierEdgeAtU(bd, 'top', u);
    const bot = evalBezierEdgeAtU(bd, 'bottom', 1-u);
    const lft = evalBezierEdgeAtU(bd, 'left', 1-v);
    const rgt = evalBezierEdgeAtU(bd, 'right', v);
    const bx=(1-u)*(1-v)*c.topLeft.x+u*(1-v)*c.topRight.x+(1-u)*v*c.bottomLeft.x+u*v*c.bottomRight.x;
    const by=(1-u)*(1-v)*c.topLeft.y+u*(1-v)*c.topRight.y+(1-u)*v*c.bottomLeft.y+u*v*c.bottomRight.y;
    return {x:(1-v)*top.x+v*bot.x+(1-u)*lft.x+u*rgt.x-bx, y:(1-v)*top.y+v*bot.y+(1-u)*lft.y+u*rgt.y-by};
}

function mapMeshParamToBezierPoint(meshPt, bd) {
    const u = Math.max(0, Math.min(1, (meshPt.x + 1) / 2));
    const v = Math.max(0, Math.min(1, (1 - meshPt.y) / 2));
    return coonsPatchEditor(u, v, bd);
}

function renderOverlay() {
    svg.innerHTML=''; const p=getActiveProj();
    let layersToDraw = [];
    if (isTestGrid) layersToDraw = [getTestGridLayer()];
    else { const g = getActiveScene(); if(g) layersToDraw = g.layers; }

    layersToDraw.forEach(baseL => {
        if (isTestGrid || baseL.visible) {
            let l = baseL;
            if(p.contentSourceId && p.geoMap && p.geoMap[l.id]) { l = { ...baseL, ...p.geoMap[l.id] }; }
            drawLayerOverlay(l, l.id === activeLayerId || isTestGrid);
        }
    });
    applyKbHighlight();
}

function applyKbHighlight() {
    if (!kbSelectedIdx || !kbSelectedLayerId) return;
    const handles = svg.querySelectorAll('circle[data-idx]');
    for (const h of handles) {
        if (h.dataset.idx === kbSelectedIdx && h.dataset.layer === kbSelectedLayerId) {
            h.classList.add('kb-selected');
            break;
        }
    }
}

function getActiveWarpHandles() {
    const all = [...svg.querySelectorAll('circle[data-idx]')];
    if (isTestGrid) return all;
    return all.filter(h => h.dataset.layer === activeLayerId);
}

function cycleWarpHandle(reverse) {
    const handles = getActiveWarpHandles();
    if (!handles.length) return;
    const cur = handles.findIndex(h => h.dataset.idx === kbSelectedIdx && h.dataset.layer === kbSelectedLayerId);
    let next;
    if (cur < 0) {
        next = reverse ? handles.length - 1 : 0;
    } else {
        next = reverse ? (cur - 1 + handles.length) % handles.length : (cur + 1) % handles.length;
    }
    kbSelectedIdx = handles[next].dataset.idx;
    kbSelectedLayerId = handles[next].dataset.layer;
    renderOverlay();
}

function applyWarpPointDelta(l, idx, dx, dy) {
    const proj = getActiveProj();

    if (l.warpMode === 'mesh') {
        const i = parseInt(idx);
        l.meshGrid[i].x = clampToStage(l.meshGrid[i].x + dx);
        l.meshGrid[i].y = clampToStage(l.meshGrid[i].y + dy);
        if ((proj.contentSourceId || isTestGrid) && !l.locked) {
            if (!proj.geoMap) proj.geoMap = {};
            if (!proj.geoMap[l.id]) proj.geoMap[l.id] = { corners: l.corners, meshGrid: l.meshGrid.map(pt=>({x:pt.x,y:pt.y})), warpMode: l.warpMode, gridSize: l.gridSize, meshUseTriangles: l.meshUseTriangles, meshFixEdges: l.meshFixEdges, bezierData: l.bezierData };
            proj.geoMap[l.id].meshGrid = l.meshGrid.map(pt => ({x:pt.x,y:pt.y}));
        }

    } else if (l.warpMode === 'bezier') {
        if (!l.bezierData) l.bezierData = createBezierData(l.corners);
        ensureBezierData(l.bezierData);

        const syncBezier = () => {
            if ((proj.contentSourceId || isTestGrid) && !l.locked) {
                if (!proj.geoMap) proj.geoMap = {};
                if (!proj.geoMap[l.id]) proj.geoMap[l.id] = { corners: l.corners, meshGrid: l.meshGrid, warpMode: l.warpMode, gridSize: l.gridSize, meshUseTriangles: l.meshUseTriangles, meshFixEdges: l.meshFixEdges, bezierData: JSON.parse(JSON.stringify(l.bezierData)) };
                proj.geoMap[l.id].bezierData = JSON.parse(JSON.stringify(l.bezierData));
            }
        };

        if (idx.startsWith('bm_')) {
            const mIdx = parseInt(idx.slice(3));
            if (Number.isFinite(mIdx) && l.meshGrid?.[mIdx]) {
                l.meshGrid[mIdx].x = clampToStage(l.meshGrid[mIdx].x + dx);
                l.meshGrid[mIdx].y = clampToStage(l.meshGrid[mIdx].y + dy);
                if ((proj.contentSourceId || isTestGrid) && !l.locked) {
                    if (!proj.geoMap) proj.geoMap = {};
                    if (!proj.geoMap[l.id]) proj.geoMap[l.id] = { corners: l.corners, meshGrid: l.meshGrid.map(pt=>({x:pt.x,y:pt.y})), warpMode: l.warpMode, gridSize: l.gridSize, meshUseTriangles: l.meshUseTriangles, meshFixEdges: l.meshFixEdges, bezierData: JSON.parse(JSON.stringify(l.bezierData)) };
                    proj.geoMap[l.id].meshGrid = l.meshGrid.map(pt => ({x:pt.x,y:pt.y}));
                }
            }
        } else if (idx.startsWith('m_')) {
            const parts = idx.split('_'); const edge = parts[1]; const pointId = parts.slice(2).join('_');
            const pts = getBezierEdgePoints(l.bezierData, edge);
            const i = pts.findIndex(pt => pt.id === pointId);
            if (i >= 0) { pts[i].anchor.x+=dx; pts[i].anchor.y+=dy; pts[i].in.x+=dx; pts[i].in.y+=dy; pts[i].out.x+=dx; pts[i].out.y+=dy; }
            syncBezier();
        } else if (idx.startsWith('mh_')) {
            const parts = idx.split('_'); const edge = parts[1]; const side = parts[parts.length-1]; const pointId = parts.slice(2,-1).join('_');
            const pts = getBezierEdgePoints(l.bezierData, edge);
            const i = pts.findIndex(pt => pt.id === pointId);
            if (i >= 0 && (side === 'in' || side === 'out')) { pts[i][side].x+=dx; pts[i][side].y+=dy; }
            syncBezier();
        } else if (idx.includes('_')) {
            if (l.bezierData.handles[idx]) { l.bezierData.handles[idx].x+=dx; l.bezierData.handles[idx].y+=dy; }
            syncBezier();
        } else {
            if (l.bezierData.corners[idx]) {
                l.bezierData.corners[idx].x+=dx; l.bezierData.corners[idx].y+=dy;
                (CORNER_HANDLES[idx]||[]).forEach(hKey => { l.bezierData.handles[hKey].x+=dx; l.bezierData.handles[hKey].y+=dy; });
            }
            syncBezier();
        }

    } else {
        if (l.corners[idx]) {
            const nx = clampToStage(l.corners[idx].x + dx);
            const ny = clampToStage(l.corners[idx].y + dy);
            l.corners[idx].x = nx; l.corners[idx].y = ny;
            if ((proj.contentSourceId || isTestGrid) && !l.locked) {
                if (!proj.geoMap) proj.geoMap = {};
                if (!proj.geoMap[l.id]) proj.geoMap[l.id] = { corners: l.corners, meshGrid: l.meshGrid, warpMode: l.warpMode, gridSize: l.gridSize, meshUseTriangles: l.meshUseTriangles, meshFixEdges: l.meshFixEdges, bezierData: l.bezierData };
                proj.geoMap[l.id].corners[idx].x = nx;
                proj.geoMap[l.id].corners[idx].y = ny;
            }
        }
    }
    renderOverlay();
    broadcast();
}

function handleWarpKey(e) {
    const isArrow = ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key);
    const isTab = e.key === 'Tab';
    const isEsc = e.key === 'Escape';
    if (!isArrow && !isTab && !isEsc) return;

    const focusedTag = document.activeElement?.tagName;
    if (focusedTag === 'INPUT' || focusedTag === 'SELECT' || focusedTag === 'TEXTAREA') return;

    if (isEsc && kbSelectedIdx) {
        kbSelectedIdx = null; kbSelectedLayerId = null;
        renderOverlay();
        return;
    }

    if (isTab) {
        if (!getActiveWarpHandles().length) return;
        e.preventDefault();
        cycleWarpHandle(e.shiftKey);
        return;
    }

    if (!isArrow || !kbSelectedIdx) return;
    e.preventDefault();

    const layId = kbSelectedLayerId;
    const l = isTestGrid ? getTestGridLayer() : (() => { const g = getActiveScene(); return g?.layers.find(x => x.id === layId); })();
    if (!l || l.locked) return;

    if (!kbNudgeActive) { saveState(); kbNudgeActive = true; }
    clearTimeout(kbNudgeTimer);
    kbNudgeTimer = setTimeout(() => { kbNudgeActive = false; }, 600);

    const step = e.shiftKey ? 0.02 : 0.002;
    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    const dy = e.key === 'ArrowUp' ? step : e.key === 'ArrowDown' ? -step : 0;
    applyWarpPointDelta(l, kbSelectedIdx, dx, dy);
}

function drawLayerOverlay(l, isActive) {
    const w = stage.clientWidth, h = stage.clientHeight;
    const stageRect = stage.getBoundingClientRect();
    const viewportRect = viewportContainer.getBoundingClientRect();
    const ox = stageRect.left - viewportRect.left;
    const oy = stageRect.top - viewportRect.top;
    const toPx=(x,y)=>({px:ox+((x+1)/2)*w, py:oy+((-y+1)/2)*h});
    const toPt=pt=>toPx(pt.x, pt.y);
    const color = l.uiColor || '#00bcd4'; const opacity = isActive ? 1 : 0.2;

    if(l.warpMode==='mesh') {
        const sz=l.gridSize||3;
        for(let r=0;r<sz;r++) for(let c=0;c<sz-1;c++) { const i=r*sz+c; const p1=toPx(l.meshGrid[i].x,l.meshGrid[i].y); const p2=toPx(l.meshGrid[i+1].x,l.meshGrid[i+1].y); createLine(p1,p2,color,opacity); }
        for(let c=0;c<sz;c++) for(let r=0;r<sz-1;r++) { const i=r*sz+c; const n=(r+1)*sz+c; const p1=toPx(l.meshGrid[i].x,l.meshGrid[i].y); const p2=toPx(l.meshGrid[n].x,l.meshGrid[n].y); createLine(p1,p2,color,opacity); }
        if (l.meshUseTriangles !== false) {
            // Match renderer split: each cell uses triangles sharing the TR->BL diagonal.
            for (let r = 0; r < sz - 1; r++) {
                for (let c = 0; c < sz - 1; c++) {
                    const tr = r * sz + (c + 1);
                    const bl = (r + 1) * sz + c;
                    const p1 = toPx(l.meshGrid[tr].x, l.meshGrid[tr].y);
                    const p2 = toPx(l.meshGrid[bl].x, l.meshGrid[bl].y);
                    createTriangleLine(p1, p2, color, opacity);
                }
            }
        }
        l.meshGrid.forEach((pt,i)=>{const p=toPx(pt.x,pt.y); createHandle(p.px,p.py,i,l.id,color,isActive,l.locked);});

    } else if (l.warpMode==='bezier') {
        if (!l.bezierData) l.bezierData = createBezierData(l.corners);
        ensureBezierData(l.bezierData);
        const bd = l.bezierData;
        const c = bd.corners;
        const hd = bd.handles;
        const edges = ['top', 'right', 'bottom', 'left'];

        // Build boundary path from all edge segments.
        let d = '';
        edges.forEach((edge, edgeIdx) => {
            const segs = getBezierEdgeSegments(bd, edge);
            segs.forEach((seg, segIdx) => {
                const p0 = toPt(seg.p0), p1 = toPt(seg.p1), p2 = toPt(seg.p2), p3 = toPt(seg.p3);
                if (edgeIdx === 0 && segIdx === 0) d = `M ${p0.px},${p0.py}`;
                d += ` C ${p1.px},${p1.py} ${p2.px},${p2.py} ${p3.px},${p3.py}`;
            });
        });
        d += ' Z';

        const path = document.createElementNS("http://www.w3.org/2000/svg",'path');
        path.setAttribute('d', d);
        path.setAttribute('stroke', color);
        path.setAttribute('stroke-width', 1.5);
        path.setAttribute('fill', 'none');
        path.setAttribute('opacity', opacity);
        svg.appendChild(path);

        // Internal mesh warp handles in bezier mode.
        if (isActive && l.meshGrid && l.meshGrid.length) {
            const sz = l.gridSize || 3;
            for (let r = 0; r < sz; r++) {
                for (let cIdx = 0; cIdx < sz - 1; cIdx++) {
                    const i = r * sz + cIdx;
                    const a = toPt(mapMeshParamToBezierPoint(l.meshGrid[i], bd));
                    const b = toPt(mapMeshParamToBezierPoint(l.meshGrid[i + 1], bd));
                    createLine(a, b, color, opacity * 0.5);
                }
            }
            for (let cIdx = 0; cIdx < sz; cIdx++) {
                for (let r = 0; r < sz - 1; r++) {
                    const i = r * sz + cIdx;
                    const n = (r + 1) * sz + cIdx;
                    const a = toPt(mapMeshParamToBezierPoint(l.meshGrid[i], bd));
                    const b = toPt(mapMeshParamToBezierPoint(l.meshGrid[n], bd));
                    createLine(a, b, color, opacity * 0.5);
                }
            }
            if (l.meshUseTriangles !== false) {
                for (let r = 0; r < sz - 1; r++) {
                    for (let cIdx = 0; cIdx < sz - 1; cIdx++) {
                        const tr = r * sz + (cIdx + 1);
                        const bl = (r + 1) * sz + cIdx;
                        const p1 = toPt(mapMeshParamToBezierPoint(l.meshGrid[tr], bd));
                        const p2 = toPt(mapMeshParamToBezierPoint(l.meshGrid[bl], bd));
                        createTriangleLine(p1, p2, color, opacity * 0.9);
                    }
                }
            }
            l.meshGrid.forEach((pt, i) => {
                const mapped = toPt(mapMeshParamToBezierPoint(pt, bd));
                createHandle(mapped.px, mapped.py, `bm_${i}`, l.id, color, isActive, l.locked);
            });
        }

        if (isActive) {
            // Invisible wide-stroke hit path on every edge to add points by double-click.
            edges.forEach(edge => {
                const segs = getBezierEdgeSegments(bd, edge);
                let edgeD = '';
                segs.forEach((seg, i) => {
                    const p0 = toPt(seg.p0), p1 = toPt(seg.p1), p2 = toPt(seg.p2), p3 = toPt(seg.p3);
                    if (i === 0) edgeD = `M ${p0.px},${p0.py}`;
                    edgeD += ` C ${p1.px},${p1.py} ${p2.px},${p2.py} ${p3.px},${p3.py}`;
                });
                const hp = document.createElementNS("http://www.w3.org/2000/svg", 'path');
                hp.setAttribute('d', edgeD);
                hp.setAttribute('stroke', 'rgba(0,0,0,0)');
                hp.setAttribute('stroke-width', 14);
                hp.setAttribute('fill', 'none');
                hp.setAttribute('pointer-events', 'stroke');
                hp.style.cursor = 'cell';
                hp.dataset.bezierEdge = edge;
                hp.dataset.layer = l.id;
                svg.appendChild(hp);
            });

            // Corner tangent lines.
            [[c.topLeft, hd.topLeft_right], [c.topLeft, hd.topLeft_down],
             [c.topRight, hd.topRight_left], [c.topRight, hd.topRight_down],
             [c.bottomLeft, hd.bottomLeft_right], [c.bottomLeft, hd.bottomLeft_up],
             [c.bottomRight, hd.bottomRight_left], [c.bottomRight, hd.bottomRight_up]
            ].forEach(([anchor, ctrl]) => {
                const a = toPt(anchor), ct = toPt(ctrl);
                const line = document.createElementNS("http://www.w3.org/2000/svg",'line');
                line.setAttribute('x1',a.px); line.setAttribute('y1',a.py);
                line.setAttribute('x2',ct.px); line.setAttribute('y2',ct.py);
                line.setAttribute('stroke','#ffffff'); line.setAttribute('stroke-width',0.5);
                line.setAttribute('opacity',0.35); line.setAttribute('stroke-dasharray','3,3');
                svg.appendChild(line);
            });

            // Corner control handles.
            Object.entries(hd).forEach(([key, pt]) => {
                const p = toPt(pt);
                createBezierCtrlHandle(p.px,p.py,key,l.id,color,l.locked);
            });

            // Extra edge points and handles.
            edges.forEach(edge => {
                const pts = getBezierEdgePoints(bd, edge);
                pts.forEach(pt => {
                    const a = toPt(pt.anchor), pin = toPt(pt.in), pout = toPt(pt.out);
                    [pin, pout].forEach(hl => {
                        const line = document.createElementNS("http://www.w3.org/2000/svg",'line');
                        line.setAttribute('x1',a.px); line.setAttribute('y1',a.py);
                        line.setAttribute('x2',hl.px); line.setAttribute('y2',hl.py);
                        line.setAttribute('stroke','#ff9800'); line.setAttribute('stroke-width',0.5);
                        line.setAttribute('opacity',0.5); line.setAttribute('stroke-dasharray','3,3');
                        svg.appendChild(line);
                    });
                    createBezierMidCtrlHandle(pin.px,pin.py,`mh_${edge}_${pt.id}_in`,l.id,l.locked);
                    createBezierMidCtrlHandle(pout.px,pout.py,`mh_${edge}_${pt.id}_out`,l.id,l.locked);
                    createBezierMidAnchor(a.px,a.py,`m_${edge}_${pt.id}`,l.id,l.locked);
                });
            });
        }

        const tl = toPt(c.topLeft), tr = toPt(c.topRight), bl = toPt(c.bottomLeft), br = toPt(c.bottomRight);
        createHandle(tl.px,tl.py,'topLeft',l.id,color,isActive,l.locked);
        createHandle(tr.px,tr.py,'topRight',l.id,color,isActive,l.locked);
        createHandle(bl.px,bl.py,'bottomLeft',l.id,color,isActive,l.locked);
        createHandle(br.px,br.py,'bottomRight',l.id,color,isActive,l.locked);

    } else {
        const m=[l.corners.topLeft,l.corners.topRight,l.corners.bottomRight,l.corners.bottomLeft].map(p=>toPx(p.x,p.y));
        let d=`M ${m[0].px},${m[0].py}`; for(let i=1;i<4;i++) d+=` L ${m[i].px},${m[i].py}`; d+=" Z";
        const path=document.createElementNS("http://www.w3.org/2000/svg",'path'); path.setAttribute('d',d); path.setAttribute('stroke', color); path.setAttribute('stroke-width', 1.5); path.setAttribute('fill', 'none'); path.setAttribute('opacity', opacity); svg.appendChild(path);
        createHandle(m[0].px,m[0].py,'topLeft',l.id,color,isActive,l.locked); createHandle(m[1].px,m[1].py,'topRight',l.id,color,isActive,l.locked);
        createHandle(m[2].px,m[2].py,'bottomRight',l.id,color,isActive,l.locked); createHandle(m[3].px,m[3].py,'bottomLeft',l.id,color,isActive,l.locked);
    }
}

function createLine(p1,p2,color,opacity) { const l=document.createElementNS("http://www.w3.org/2000/svg",'line'); l.setAttribute('x1',p1.px); l.setAttribute('y1',p1.py); l.setAttribute('x2',p2.px); l.setAttribute('y2',p2.py); l.setAttribute('stroke', color); l.setAttribute('opacity', opacity); l.setAttribute('stroke-width', 1); svg.appendChild(l); }

function createTriangleLine(p1,p2,color,opacity) {
    const l=document.createElementNS("http://www.w3.org/2000/svg",'line');
    l.setAttribute('x1',p1.px); l.setAttribute('y1',p1.py);
    l.setAttribute('x2',p2.px); l.setAttribute('y2',p2.py);
    l.setAttribute('stroke', color);
    l.setAttribute('opacity', Math.min(1, opacity * 0.95));
    l.setAttribute('stroke-width', 1.4);
    l.setAttribute('stroke-dasharray', '4,3');
    svg.appendChild(l);
}

function createHandle(x,y,idx,layerId,color,isActive,isLocked) { const c=document.createElementNS("http://www.w3.org/2000/svg",'circle'); c.setAttribute('cx',x); c.setAttribute('cy',y); c.setAttribute('r', isLocked ? 3 : 5); c.setAttribute('fill', '#1a1a1a'); c.setAttribute('stroke', isLocked ? '#666' : color); c.setAttribute('stroke-width', 2); c.dataset.idx = idx; c.dataset.layer = layerId; if (isActive && !isLocked) c.classList.add('handle-point'); else { c.style.pointerEvents = 'all'; if(isLocked) c.classList.add('locked'); } svg.appendChild(c); }

function createBezierCtrlHandle(x,y,idx,layerId,color,isLocked) {
    const c=document.createElementNS("http://www.w3.org/2000/svg",'circle');
    c.setAttribute('cx',x); c.setAttribute('cy',y); c.setAttribute('r', isLocked ? 2 : 4);
    c.setAttribute('fill', '#333'); c.setAttribute('stroke', '#ffffff');
    c.setAttribute('stroke-width', 1.5); c.setAttribute('stroke-dasharray', '2,1');
    c.dataset.idx = idx; c.dataset.layer = layerId;
    if (!isLocked) c.classList.add('handle-point', 'bezier-ctrl');
    svg.appendChild(c);
}

function createBezierMidAnchor(x,y,idx,layerId,isLocked) {
    const c=document.createElementNS("http://www.w3.org/2000/svg",'circle');
    c.setAttribute('cx',x); c.setAttribute('cy',y); c.setAttribute('r', isLocked ? 4 : 6);
    c.setAttribute('fill', '#2a1500'); c.setAttribute('stroke', '#ff9800');
    c.setAttribute('stroke-width', 2);
    c.dataset.idx = idx; c.dataset.layer = layerId;
    if (!isLocked) c.classList.add('handle-point');
    svg.appendChild(c);
}

function createBezierMidCtrlHandle(x,y,idx,layerId,isLocked) {
    const c=document.createElementNS("http://www.w3.org/2000/svg",'circle');
    c.setAttribute('cx',x); c.setAttribute('cy',y); c.setAttribute('r', isLocked ? 2 : 4);
    c.setAttribute('fill', '#2a1500'); c.setAttribute('stroke', '#ff9800');
    c.setAttribute('stroke-width', 1.5); c.setAttribute('stroke-dasharray', '2,1');
    c.dataset.idx = idx; c.dataset.layer = layerId;
    if (!isLocked) c.classList.add('handle-point', 'bezier-ctrl');
    svg.appendChild(c);
}

function onMouseDown(e) {
    if(e.target.tagName === 'circle') {
        const r = stage.getBoundingClientRect();
        dragStartMouse = {
            x: clampToStage(((e.clientX-r.left)/r.width*2)-1),
            y: clampToStage(-(((e.clientY-r.top)/r.height*2)-1))
        };
        const layId = e.target.dataset.layer;
        const g = getActiveScene();
        const l = isTestGrid ? getTestGridLayer() : g.layers.find(x => x.id === layId);
        if (activeLayerId !== layId && !isTestGrid) { activeLayerId = layId; refreshAllUI(); }
        if (l && !l.locked) {
            saveState();
            draggingIdx = e.target.dataset.idx;
            draggingLayerId = layId;
            e.target.classList.add('dragging');

            // Capture start state for each warp mode
            if (l.warpMode === 'mesh') {
                dragOriginalMesh = l.meshGrid.map(p => ({x: p.x, y: p.y}));
                dragOriginalBezier = null;
                const idx = parseInt(draggingIdx);
                dragStartPos = {x: l.meshGrid[idx].x, y: l.meshGrid[idx].y};
            } else if (l.warpMode === 'bezier') {
                if (!l.bezierData) l.bezierData = createBezierData(l.corners);
                ensureBezierData(l.bezierData);
                dragOriginalBezier = JSON.parse(JSON.stringify(l.bezierData));
                dragOriginalMesh = l.meshGrid ? l.meshGrid.map(p => ({x: p.x, y: p.y})) : null;
                let src;
                if (draggingIdx.startsWith('bm_')) {
                    const mIdx = parseInt(draggingIdx.slice(3), 10);
                    src = dragOriginalMesh && dragOriginalMesh[mIdx] ? dragOriginalMesh[mIdx] : null;
                } else if (draggingIdx.startsWith('m_')) {
                    const parts = draggingIdx.split('_');
                    const edge = parts[1];
                    const pointId = parts.slice(2).join('_');
                    const point = getBezierEdgePoints(l.bezierData, edge).find(pt => pt.id === pointId);
                    src = point ? point.anchor : null;
                } else if (draggingIdx.startsWith('mh_')) {
                    const parts = draggingIdx.split('_');
                    const edge = parts[1];
                    const side = parts[parts.length - 1];
                    const pointId = parts.slice(2, -1).join('_');
                    const point = getBezierEdgePoints(l.bezierData, edge).find(pt => pt.id === pointId);
                    src = point ? point[side] : null;
                } else {
                    const isHandle = draggingIdx.includes('_');
                    src = isHandle ? l.bezierData.handles[draggingIdx] : l.bezierData.corners[draggingIdx];
                }
                dragStartPos = src ? {x: src.x, y: src.y} : null;
            } else {
                dragOriginalMesh = null; dragOriginalBezier = null;
                const src = l.corners[draggingIdx];
                dragStartPos = src ? {x: src.x, y: src.y} : null;
            }
        }
    }
}

function onMouseMove(e) {
    if(draggingIdx === null) return;
    const r = stage.getBoundingClientRect();
    const rawPx = clampToStage(((e.clientX-r.left)/r.width*2)-1);
    const rawPy = clampToStage(-(((e.clientY-r.top)/r.height*2)-1));
    let l;
    if(isTestGrid) l = getTestGridLayer();
    else { const g = getActiveScene(); l = g.layers.find(x => x.id === draggingLayerId); }
    if(!l) return;
    const p = getActiveProj();

    if(l.warpMode === 'mesh') {
        const idx = parseInt(draggingIdx);
        const softOn = document.getElementById('inp-soft-drag')?.checked;

        if (softOn && dragOriginalMesh && dragStartPos) {
            const sigma = parseFloat(document.getElementById('inp-mesh-influence')?.value || 1.0);
            const fixEdges = document.getElementById('inp-soft-fix-edge')?.checked || l.meshFixEdges === true;
            const gridSize = l.gridSize || 3;
            const dr = Math.floor(idx / gridSize), dc = idx % gridSize;
            const totalDx = rawPx - dragStartPos.x, totalDy = rawPy - dragStartPos.y;
            for (let row = 0; row < gridSize; row++) {
                for (let col = 0; col < gridSize; col++) {
                    const i = row * gridSize + col;
                    const isEdge = row === 0 || col === 0 || row === gridSize - 1 || col === gridSize - 1;
                    if (fixEdges && isEdge && i !== idx) {
                        l.meshGrid[i].x = dragOriginalMesh[i].x;
                        l.meshGrid[i].y = dragOriginalMesh[i].y;
                        continue;
                    }
                    const dist = Math.sqrt((row-dr)**2 + (col-dc)**2);
                    const falloff = Math.exp(-(dist*dist) / (2*sigma*sigma));
                    l.meshGrid[i].x = dragOriginalMesh[i].x + totalDx * falloff;
                    l.meshGrid[i].y = dragOriginalMesh[i].y + totalDy * falloff;
                }
            }
        } else {
            let fpx = rawPx, fpy = rawPy;
            if (e.shiftKey && dragStartPos) {
                if (Math.abs(rawPx-dragStartPos.x) >= Math.abs(rawPy-dragStartPos.y)) fpy = dragStartPos.y;
                else fpx = dragStartPos.x;
            }
            l.meshGrid[idx].x = fpx; l.meshGrid[idx].y = fpy;
        }
        if ((p.contentSourceId || isTestGrid) && !l.locked) {
            if(!p.geoMap) p.geoMap = {};
            if(!p.geoMap[l.id]) p.geoMap[l.id] = { corners:l.corners, meshGrid:l.meshGrid.map(pt=>({x:pt.x,y:pt.y})), warpMode:l.warpMode, gridSize:l.gridSize, meshUseTriangles:l.meshUseTriangles, meshFixEdges:l.meshFixEdges, bezierData:l.bezierData };
            p.geoMap[l.id].meshGrid = l.meshGrid.map(pt => ({x:pt.x, y:pt.y}));
        }

    } else if (l.warpMode === 'bezier') {
        if (!l.bezierData) l.bezierData = createBezierData(l.corners);
        ensureBezierData(l.bezierData);

        if (draggingIdx.startsWith('bm_') && dragOriginalMesh) {
            const mIdx = parseInt(draggingIdx.slice(3), 10);
            if (Number.isFinite(mIdx) && l.meshGrid && l.meshGrid[mIdx]) {
                const softOn = document.getElementById('inp-soft-drag')?.checked;
                const gridSize = l.gridSize || 3;
                const dr = Math.floor(mIdx / gridSize), dc = mIdx % gridSize;
                const dx = rawPx - (dragStartMouse?.x ?? rawPx);
                const dy = rawPy - (dragStartMouse?.y ?? rawPy);

                if (softOn) {
                    const sigma = parseFloat(document.getElementById('inp-mesh-influence')?.value || 1.0);
                    const fixEdges = document.getElementById('inp-soft-fix-edge')?.checked || l.meshFixEdges === true;
                    for (let row = 0; row < gridSize; row++) {
                        for (let col = 0; col < gridSize; col++) {
                            const i = row * gridSize + col;
                            const isEdge = row === 0 || col === 0 || row === gridSize - 1 || col === gridSize - 1;
                            if (fixEdges && isEdge && i !== mIdx) {
                                l.meshGrid[i].x = dragOriginalMesh[i].x;
                                l.meshGrid[i].y = dragOriginalMesh[i].y;
                                continue;
                            }
                            const dist = Math.sqrt((row-dr)**2 + (col-dc)**2);
                            const falloff = Math.exp(-(dist*dist) / (2*sigma*sigma));
                            l.meshGrid[i].x = clampToStage(dragOriginalMesh[i].x + dx * falloff);
                            l.meshGrid[i].y = clampToStage(dragOriginalMesh[i].y + dy * falloff);
                        }
                    }
                } else {
                    let fdx = dx, fdy = dy;
                    if (e.shiftKey) {
                        if (Math.abs(dx) >= Math.abs(dy)) fdy = 0;
                        else fdx = 0;
                    }
                    l.meshGrid[mIdx].x = clampToStage(dragOriginalMesh[mIdx].x + fdx);
                    l.meshGrid[mIdx].y = clampToStage(dragOriginalMesh[mIdx].y + fdy);
                }

                if ((p.contentSourceId || isTestGrid) && !l.locked) {
                    if(!p.geoMap) p.geoMap = {};
                    if(!p.geoMap[l.id]) p.geoMap[l.id] = { corners:l.corners, meshGrid:l.meshGrid.map(pt=>({x:pt.x,y:pt.y})), warpMode:l.warpMode, gridSize:l.gridSize, meshUseTriangles:l.meshUseTriangles, meshFixEdges:l.meshFixEdges, bezierData:JSON.parse(JSON.stringify(l.bezierData)) };
                    p.geoMap[l.id].meshGrid = l.meshGrid.map(pt => ({x:pt.x, y:pt.y}));
                }
                renderOverlay(); broadcast();
                return;
            }
        }

        let fpx = rawPx, fpy = rawPy;
        if (e.shiftKey && dragStartPos) {
            if (Math.abs(rawPx-dragStartPos.x) >= Math.abs(rawPy-dragStartPos.y)) fpy = dragStartPos.y;
            else fpx = dragStartPos.x;
        }

        if (draggingIdx.startsWith('m_')) {
            const parts = draggingIdx.split('_');
            const edge = parts[1];
            const pointId = parts.slice(2).join('_');
            const pts = getBezierEdgePoints(l.bezierData, edge);
            const origPts = getBezierEdgePoints(dragOriginalBezier, edge);
            const idx = pts.findIndex(pt => pt.id === pointId);
            if (idx >= 0) {
                const origPoint = origPts[idx];
                const dx = fpx - origPoint.anchor.x;
                const dy = fpy - origPoint.anchor.y;
                pts[idx].anchor = { x: fpx, y: fpy };
                pts[idx].in = { x: origPoint.in.x + dx, y: origPoint.in.y + dy };
                pts[idx].out = { x: origPoint.out.x + dx, y: origPoint.out.y + dy };
            }
        } else if (draggingIdx.startsWith('mh_')) {
            const parts = draggingIdx.split('_');
            const edge = parts[1];
            const side = parts[parts.length - 1];
            const pointId = parts.slice(2, -1).join('_');
            const pts = getBezierEdgePoints(l.bezierData, edge);
            const idx = pts.findIndex(pt => pt.id === pointId);
            if (idx >= 0 && (side === 'in' || side === 'out')) {
                pts[idx][side] = { x: fpx, y: fpy };
            }
        } else if (draggingIdx.includes('_')) {
            // Corner control handle drag — move freely
            l.bezierData.handles[draggingIdx] = {x: fpx, y: fpy};
        } else {
            // Corner anchor drag — translate corner + its two associated handles rigidly
            const origCorner = dragOriginalBezier.corners[draggingIdx];
            const dx = fpx - origCorner.x, dy = fpy - origCorner.y;
            l.bezierData.corners[draggingIdx] = {x: fpx, y: fpy};
            (CORNER_HANDLES[draggingIdx] || []).forEach(hKey => {
                l.bezierData.handles[hKey] = {
                    x: dragOriginalBezier.handles[hKey].x + dx,
                    y: dragOriginalBezier.handles[hKey].y + dy
                };
            });
        }
        if ((p.contentSourceId || isTestGrid) && !l.locked) {
            if(!p.geoMap) p.geoMap = {};
            if(!p.geoMap[l.id]) p.geoMap[l.id] = { corners:l.corners, meshGrid:l.meshGrid, warpMode:l.warpMode, gridSize:l.gridSize, meshUseTriangles:l.meshUseTriangles, meshFixEdges:l.meshFixEdges, bezierData:JSON.parse(JSON.stringify(l.bezierData)) };
            p.geoMap[l.id].bezierData = JSON.parse(JSON.stringify(l.bezierData));
        }

    } else {
        let fpx = rawPx, fpy = rawPy;
        if (e.shiftKey && dragStartPos) {
            if (Math.abs(rawPx-dragStartPos.x) >= Math.abs(rawPy-dragStartPos.y)) fpy = dragStartPos.y;
            else fpx = dragStartPos.x;
        }
        l.corners[draggingIdx].x = fpx; l.corners[draggingIdx].y = fpy;
        if ((p.contentSourceId || isTestGrid) && !l.locked) {
            if(!p.geoMap) p.geoMap = {};
            if(!p.geoMap[l.id]) p.geoMap[l.id] = { corners:l.corners, meshGrid:l.meshGrid, warpMode:l.warpMode, gridSize:l.gridSize, meshUseTriangles:l.meshUseTriangles, meshFixEdges:l.meshFixEdges, bezierData:l.bezierData };
            p.geoMap[l.id].corners[draggingIdx].x = fpx;
            p.geoMap[l.id].corners[draggingIdx].y = fpy;
        }
    }
    renderOverlay(); broadcast();
}

function onMouseUp() {
    if(draggingIdx !== null) {
        document.querySelectorAll('.dragging').forEach(e=>e.classList.remove('dragging'));
        draggingIdx = null; draggingLayerId = null;
        dragOriginalMesh = null; dragOriginalBezier = null; dragStartPos = null; dragStartMouse = null;
    }
}

function onDblClick(e) {
    // Double-click on a bezier edge hit path → add mid-point to that edge
    if (e.target.dataset.bezierEdge) {
        const edge = e.target.dataset.bezierEdge;
        const layId = e.target.dataset.layer;
        const g = getActiveScene();
        const l = isTestGrid ? getTestGridLayer() : g?.layers.find(x => x.id === layId);
        if (!l || l.locked || l.warpMode !== 'bezier') return;
        if (!l.bezierData) l.bezierData = createBezierData(l.corners);
        ensureBezierData(l.bezierData);
        saveState();
        const r = stage.getBoundingClientRect();
        const clickX = clampToStage(((e.clientX-r.left)/r.width*2)-1);
        const clickY = clampToStage(-(((e.clientY-r.top)/r.height*2)-1));
        const t = getClosestBezierEdgeT(l.bezierData, edge, clickX, clickY);
        addBezierMidPoint(l.bezierData, edge, t);
        const p = getActiveProj();
        if (p.contentSourceId && p.geoMap?.[l.id]) p.geoMap[l.id].bezierData = JSON.parse(JSON.stringify(l.bezierData));
        renderOverlay(); broadcast();
        return;
    }

    if(e.target.tagName !== 'circle') return;
    const layId = e.target.dataset.layer;
    const g = getActiveScene();
    const l = isTestGrid ? getTestGridLayer() : g?.layers.find(x => x.id === layId);
    if (!l || l.locked) return;
    const idx = e.target.dataset.idx;
    const p = getActiveProj();

    if (l.warpMode === 'mesh') {
        const numIdx = parseInt(idx);
        const gridSize = l.gridSize || 3;
        const row = Math.floor(numIdx / gridSize), col = numIdx % gridSize;
        saveState();
        const resetPt = {x: (col/(gridSize-1))*2-1, y: ((gridSize-1-row)/(gridSize-1))*2-1};
        if (isTestGrid) {
            if (!p.geoMap) p.geoMap = {};
            if (!p.geoMap[l.id]) p.geoMap[l.id] = { corners:l.corners, meshGrid:l.meshGrid.map(pt=>({x:pt.x,y:pt.y})), warpMode:l.warpMode, gridSize:l.gridSize, meshUseTriangles:l.meshUseTriangles, meshFixEdges:l.meshFixEdges };
            p.geoMap[l.id].meshGrid[numIdx] = {...resetPt};
        } else {
            l.meshGrid[numIdx].x = resetPt.x; l.meshGrid[numIdx].y = resetPt.y;
            if (p.contentSourceId && p.geoMap?.[l.id]) p.geoMap[l.id].meshGrid[numIdx] = {...resetPt};
        }
        renderOverlay(); broadcast();

    } else if (l.warpMode === 'bezier' && l.bezierData) {
        if (idx.startsWith('bm_')) {
            const mIdx = parseInt(idx.slice(3), 10);
            if (Number.isFinite(mIdx) && l.meshGrid && l.meshGrid[mIdx]) {
                const gridSize = l.gridSize || 3;
                const row = Math.floor(mIdx / gridSize), col = mIdx % gridSize;
                saveState();
                const resetPt = {x: (col/(gridSize-1))*2-1, y: ((gridSize-1-row)/(gridSize-1))*2-1};
                if (isTestGrid) {
                    if (!p.geoMap) p.geoMap = {};
                    if (!p.geoMap[l.id]) p.geoMap[l.id] = { corners:l.corners, meshGrid:l.meshGrid.map(pt=>({x:pt.x,y:pt.y})), warpMode:l.warpMode, gridSize:l.gridSize, meshUseTriangles:l.meshUseTriangles, meshFixEdges:l.meshFixEdges, bezierData:JSON.parse(JSON.stringify(l.bezierData)) };
                    p.geoMap[l.id].meshGrid[mIdx] = {...resetPt};
                } else {
                    l.meshGrid[mIdx].x = resetPt.x; l.meshGrid[mIdx].y = resetPt.y;
                    if (p.contentSourceId && p.geoMap?.[l.id]) p.geoMap[l.id].meshGrid[mIdx] = {...resetPt};
                }
                renderOverlay(); broadcast();
                return;
            }
        }
        ensureBezierData(l.bezierData);
        if (idx.startsWith('m_')) {
            saveState();
            const parts = idx.split('_');
            const edge = parts[1];
            const pointId = parts.slice(2).join('_');
            removeBezierMidPoint(l.bezierData, edge, pointId);
            if (p.contentSourceId && p.geoMap?.[l.id]) p.geoMap[l.id].bezierData = JSON.parse(JSON.stringify(l.bezierData));
            renderOverlay(); broadcast();
        } else if (idx.startsWith('mh_')) {
            saveState();
            const parts = idx.split('_');
            const edge = parts[1];
            const side = parts[parts.length - 1];
            const pointId = parts.slice(2, -1).join('_');
            const bd = l.bezierData;
            const lerp = (a, b, t) => ({x: a.x+(b.x-a.x)*t, y: a.y+(b.y-a.y)*t});
            const pts = getBezierEdgePoints(bd, edge);
            const i = pts.findIndex(pt => pt.id === pointId);
            if (i >= 0 && (side === 'in' || side === 'out')) {
                const meta = getBezierEdgeMeta(edge);
                const prevAnchor = (i === 0) ? bd.corners[meta.startCorner] : pts[i - 1].anchor;
                const nextAnchor = (i === pts.length - 1) ? bd.corners[meta.endCorner] : pts[i + 1].anchor;
                pts[i][side] = side === 'in'
                    ? lerp(pts[i].anchor, prevAnchor, 1/3)
                    : lerp(pts[i].anchor, nextAnchor, 1/3);
            }
            if (p.contentSourceId && p.geoMap?.[l.id]) p.geoMap[l.id].bezierData = JSON.parse(JSON.stringify(l.bezierData));
            renderOverlay(); broadcast();
        } else if (idx.includes('_')) {
            // Reset corner control handle to default 1/3 position
            saveState();
            const defaults = createBezierData(l.bezierData.corners);
            l.bezierData.handles[idx] = {...defaults.handles[idx]};
            if (p.contentSourceId && p.geoMap?.[l.id]) p.geoMap[l.id].bezierData = JSON.parse(JSON.stringify(l.bezierData));
            renderOverlay(); broadcast();
        }
    }
}

// MASK EDITOR
function openMaskEditor() { const l=getLayer(); if(!l)return; document.getElementById('mask-modal').classList.remove('hidden'); maskCtx.fillStyle="black"; maskCtx.fillRect(0,0,800,450); if(l.mask.type==='image'&&l.mask.src){const i=new Image(); i.onload=()=>maskCtx.drawImage(i,0,0,800,450); i.src=l.mask.src;} else {maskCtx.fillStyle="white"; maskCtx.fillRect(0,0,800,450);} }
function closeMaskEditor() { document.getElementById('mask-modal').classList.add('hidden'); }
function setTool(t) { currentTool=t; document.getElementById('btn-brush').classList.toggle('active',t==='brush'); document.getElementById('btn-eraser').classList.toggle('active',t==='eraser'); }
function clearMask() { maskCtx.fillStyle="black"; maskCtx.fillRect(0,0,800,450); }
function startPaint(e) { isPainting=true; drawPaint(e); }
function drawPaint(e) { if(!isPainting)return; const r=maskCanvas.getBoundingClientRect(); const x=e.clientX-r.left; const y=e.clientY-r.top; const s=document.getElementById('brush-size').value; maskCtx.beginPath(); maskCtx.arc(x,y,s/2,0,Math.PI*2); maskCtx.fillStyle=currentTool==='brush'?'white':'black'; maskCtx.fill(); }
function endPaint() { isPainting=false; }
function saveMask() { const d=maskCanvas.toDataURL('image/png'); saveState(); const l=getLayer(); l.mask.type='image'; l.mask.src=d; closeMaskEditor(); updateData('mask'); }
