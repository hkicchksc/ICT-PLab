/* MapRenderer — WebGL output for the mapped projector (adapted projection-mapping editor).
   The caller may load /map/vendor/three.min.js first. If window.THREE is missing,
   this file injects vendor/three.min.js next to itself (or /map/vendor/three.min.js).

   window.MapRenderer.create(container: HTMLElement) returns {
     applySlice(slice): void,  // layers, cropOffset, edgeBlend, correction, overlapMap, transition
     clear(): void,
     identify(label: string): void,
     destroy(): void
   }
   slice.type === 'IDENTIFY' calls identify(). 'UPDATE' and 'TEST_GRID' both draw slice.layers.
   transition.type 'fade' fades out, swaps layers, and fades in. Anything else cuts.
*/
(function () {
    const STYLE_ID = 'plab-map-renderer-style';
    const CLEAR = { type: '__CLEAR__' };
    let seq = 0;
    let threePromise = null;

    const UberShader = {
        vertex: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
        fragment: 'uniform sampler2D tDiffuse; uniform sampler2D tMask; uniform mat3 uHomography; uniform vec4 uCropRect; uniform float uOpacity; uniform float uBrightness; uniform float uContrast; uniform float uSaturation; uniform int uMaskType; uniform float uEdgeSoftness; varying vec2 vUv; vec3 adjustSaturation(vec3 color, float saturation) { float gray = dot(color, vec3(0.299, 0.587, 0.114)); return mix(vec3(gray), color, saturation); } void main() { vec3 warping = uHomography * vec3(vUv, 1.0); vec2 uv = warping.xy / warping.z; if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) discard; vec2 texUv = uCropRect.xy + uv * uCropRect.zw; vec4 texColor = texture2D(tDiffuse, texUv); vec3 color = texColor.rgb; color = (color - 0.5) * uContrast + 0.5; color = color + uBrightness; color = adjustSaturation(color, uSaturation); float alpha = texColor.a * uOpacity; if (uMaskType == 1) { float len = length(uv - 0.5); alpha *= (1.0 - smoothstep(0.5 - uEdgeSoftness, 0.5, len)); } else if (uMaskType == 2) { vec4 maskColor = texture2D(tMask, uv); alpha *= maskColor.r; } gl_FragColor = vec4(color, alpha); }'
    };

    function injectStyle() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = [
            '.pmr-root{position:absolute;inset:0;overflow:hidden;background:#000;font-family:sans-serif;}',
            '.pmr-stage{position:absolute;inset:0;opacity:1;}',
            '.pmr-html{position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:10;}',
            '.pmr-blend{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:6;}',
            '.pmr-stage-mask{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:7;}',
            '.pmr-identify{position:absolute;inset:0;background:rgba(0,100,200,0.8);z-index:10000;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fff;font-weight:bold;opacity:0;pointer-events:none;transition:opacity 0.5s ease;}',
            '.pmr-id-text{font-size:15vw;text-shadow:0 0 20px rgba(0,0,0,0.5);margin:0;line-height:1;}',
            '.pmr-res-text{font-size:3vw;background:rgba(0,0,0,0.5);padding:10px 20px;border-radius:10px;margin-top:20px;}',
            '.pmr-edge-text{display:none;font-size:2.2vw;background:rgba(0,0,0,0.6);padding:10px 22px;border-radius:10px;margin-top:14px;font-family:monospace;}',
            '.pmr-vp{position:absolute;inset:0;z-index:10001;pointer-events:none;opacity:0;transition:opacity 0.3s ease;}',
            '.pmr-vp.is-on{opacity:1;}',
            '.pmr-vp-frame{position:absolute;top:6px;left:6px;right:6px;bottom:6px;border:4px solid #00bcd4;border-radius:4px;box-shadow:0 0 0 6px rgba(0,0,0,0.6), inset 0 0 40px rgba(0,188,212,0.15), 0 0 40px rgba(0,188,212,0.4);animation:pmr-vp-pulse 2s ease-in-out infinite;}',
            '@keyframes pmr-vp-pulse{0%,100%{border-color:#00bcd4;}50%{border-color:#4dd9ec;}}',
            '.pmr-corner{position:absolute;width:28px;height:28px;border-color:#00bcd4;border-style:solid;}',
            '.pmr-c-tl{top:6px;left:6px;border-width:4px 0 0 4px;}',
            '.pmr-c-tr{top:6px;right:6px;border-width:4px 4px 0 0;}',
            '.pmr-c-bl{bottom:6px;left:6px;border-width:0 0 4px 4px;}',
            '.pmr-c-br{bottom:6px;right:6px;border-width:0 4px 4px 0;}',
            '.pmr-vel{position:absolute;background:rgba(0,0,0,0.75);color:#00bcd4;font-family:monospace;font-weight:bold;font-size:1.4vw;padding:3px 8px;border-radius:4px;border:1px solid rgba(0,188,212,0.4);white-space:nowrap;}',
            '.pmr-vel-top{top:14px;left:50%;transform:translateX(-50%);}',
            '.pmr-vel-bottom{bottom:14px;left:50%;transform:translateX(-50%);}',
            '.pmr-vel-left{left:14px;top:50%;transform:translateY(-50%) rotate(-90deg);}',
            '.pmr-vel-right{right:14px;top:50%;transform:translateY(-50%) rotate(90deg);}',
            '.pmr-badge{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);background:rgba(0,0,0,0.82);border:2px solid #00bcd4;border-radius:10px;padding:14px 28px;text-align:center;color:#fff;}',
            '.pmr-vp-id{font-size:8vw;font-weight:bold;color:#00bcd4;line-height:1;text-shadow:0 0 20px rgba(0,188,212,0.8);}',
            '.pmr-vp-res{font-size:2vw;color:#aaa;margin-top:4px;}',
            '.pmr-vp-edges{font-size:1.5vw;color:#888;font-family:monospace;margin-top:6px;line-height:1.6;white-space:pre;}',
            '.pmr-perm{display:none;position:absolute;inset:0;background:rgba(0,0,0,0.8);z-index:9999;align-items:center;justify-content:center;flex-direction:column;}',
            '.pmr-perm.show{display:flex;}',
            '.pmr-perm-text{color:#fff;margin-bottom:20px;font-size:18px;}',
            '.pmr-perm-btn{padding:20px 40px;font-size:24px;background:#00bcd4;color:#000;border:none;border-radius:8px;cursor:pointer;font-weight:bold;}'
        ].join('');
        document.head.appendChild(style);
    }

    function threeScriptUrl() {
        const scripts = document.getElementsByTagName('script');
        for (let i = scripts.length - 1; i >= 0; i--) {
            const src = scripts[i].getAttribute('src') || '';
            if (/(^|\/)renderer\.js(\?|#|$)/.test(src)) return new URL('vendor/three.min.js', scripts[i].src).href;
        }
        return new URL('/map/vendor/three.min.js', window.location.origin).href;
    }

    function ensureThree() {
        if (window.THREE) return Promise.resolve(window.THREE);
        if (!threePromise) {
            threePromise = new Promise(function (resolve, reject) {
                const script = document.createElement('script');
                script.src = threeScriptUrl();
                script.async = true;
                script.onload = function () {
                    if (window.THREE) resolve(window.THREE);
                    else reject(new Error('THREE missing after load'));
                };
                script.onerror = function () { reject(new Error('Failed to load three.min.js')); };
                document.head.appendChild(script);
            });
        }
        return threePromise;
    }

    function multiplyMat3(a, b) {
        return [
            a[0] * b[0] + a[1] * b[3] + a[2] * b[6], a[0] * b[1] + a[1] * b[4] + a[2] * b[7], a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
            a[3] * b[0] + a[4] * b[3] + a[5] * b[6], a[3] * b[1] + a[4] * b[4] + a[5] * b[7], a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
            a[6] * b[0] + a[7] * b[3] + a[8] * b[6], a[6] * b[1] + a[7] * b[4] + a[8] * b[7], a[6] * b[2] + a[7] * b[5] + a[8] * b[8]
        ];
    }

    function invertMat3(m) {
        const a = m[0], b = m[1], c = m[2];
        const d = m[3], e = m[4], f = m[5];
        const g = m[6], h = m[7], i = m[8];
        const A = (e * i - f * h), B = -(d * i - f * g), C = (d * h - e * g);
        const D = -(b * i - c * h), E = (a * i - c * g), F = -(a * h - b * g);
        const G = (b * f - c * e), H = -(a * f - c * d), I = (a * e - b * d);
        const det = a * A + b * B + c * C;
        if (Math.abs(det) < 1e-10) return null;
        const invDet = 1 / det;
        return [A * invDet, D * invDet, G * invDet, B * invDet, E * invDet, H * invDet, C * invDet, F * invDet, I * invDet];
    }

    function normToPixelHomography(hn, w, h) {
        if (!hn || hn.length !== 9 || !w || !h) return null;
        const S = [w, 0, 0, 0, h, 0, 0, 0, 1];
        const Si = [1 / w, 0, 0, 0, 1 / h, 0, 0, 0, 1];
        return multiplyMat3(multiplyMat3(S, hn), Si);
    }

    function getHomographyMatrix(source, target) {
        const s = source;
        const t = target;
        const a = [];
        for (let i = 0; i < 4; i++) {
            a.push([s[i].x, s[i].y, 1, 0, 0, 0, -s[i].x * t[i].x, -s[i].y * t[i].x]);
            a.push([0, 0, 0, s[i].x, s[i].y, 1, -s[i].x * t[i].y, -s[i].y * t[i].y]);
        }
        const b = [t[0].x, t[0].y, t[1].x, t[1].y, t[2].x, t[2].y, t[3].x, t[3].y];
        const n = 8;
        for (let i = 0; i < n; i++) {
            let maxEl = Math.abs(a[i][i]);
            let maxRow = i;
            for (let k = i + 1; k < n; k++) {
                if (Math.abs(a[k][i]) > maxEl) { maxEl = Math.abs(a[k][i]); maxRow = k; }
            }
            for (let k = i; k < n; k++) {
                const tmp = a[maxRow][k];
                a[maxRow][k] = a[i][k];
                a[i][k] = tmp;
            }
            const tmpB = b[maxRow];
            b[maxRow] = b[i];
            b[i] = tmpB;
            for (let k = i + 1; k < n; k++) {
                const c = -a[k][i] / a[i][i];
                for (let j = i; j < n; j++) {
                    if (i === j) a[k][j] = 0;
                    else a[k][j] += c * a[i][j];
                }
                b[k] += c * b[i];
            }
        }
        const x = new Array(n);
        for (let i = n - 1; i > -1; i--) {
            x[i] = b[i] / a[i][i];
            for (let k = i - 1; k > -1; k--) b[k] -= a[k][i] * x[i];
        }
        return [x[0], x[1], x[2], x[3], x[4], x[5], x[6], x[7], 1];
    }

    function getCSSMatrix(h) {
        const v = function (i) { return h[i].toFixed(10); };
        return 'matrix3d(' + v(0) + ',' + v(3) + ',0,' + v(6) + ',' + v(1) + ',' + v(4) + ',0,' + v(7) + ',0,0,1,0,' + v(2) + ',' + v(5) + ',0,' + v(8) + ')';
    }

    function cubicBezierPt(p0, p1, p2, p3, t) {
        const mt = 1 - t, mt2 = mt * mt, mt3 = mt2 * mt, t2 = t * t, t3 = t2 * t;
        return {
            x: mt3 * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t3 * p3.x,
            y: mt3 * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t3 * p3.y
        };
    }

    function getBezierEdgeMeta(edge) {
        if (edge === 'top') return { startCorner: 'topLeft', endCorner: 'topRight', startHandle: 'topLeft_right', endHandle: 'topRight_left', legacyIn: 'top_l', legacyOut: 'top_r' };
        if (edge === 'right') return { startCorner: 'topRight', endCorner: 'bottomRight', startHandle: 'topRight_down', endHandle: 'bottomRight_up', legacyIn: 'right_u', legacyOut: 'right_d' };
        if (edge === 'bottom') return { startCorner: 'bottomRight', endCorner: 'bottomLeft', startHandle: 'bottomRight_left', endHandle: 'bottomLeft_right', legacyIn: 'bottom_r', legacyOut: 'bottom_l' };
        return { startCorner: 'bottomLeft', endCorner: 'topLeft', startHandle: 'bottomLeft_up', endHandle: 'topLeft_down', legacyIn: 'left_d', legacyOut: 'left_u' };
    }

    function ensureBezierData(bd) {
        if (!bd.edgePoints) bd.edgePoints = { top: [], right: [], bottom: [], left: [] };
        ['top', 'right', 'bottom', 'left'].forEach(function (edge) {
            if (!Array.isArray(bd.edgePoints[edge])) bd.edgePoints[edge] = [];
        });
        if (bd.mids && bd.midHandles) {
            ['top', 'right', 'bottom', 'left'].forEach(function (edge) {
                if (bd.edgePoints[edge].length > 0) return;
                const anchor = bd.mids[edge];
                if (!anchor) return;
                const meta = getBezierEdgeMeta(edge);
                const pin = bd.midHandles[meta.legacyIn];
                const pout = bd.midHandles[meta.legacyOut];
                if (!pin || !pout) return;
                bd.edgePoints[edge].push({ id: 'legacy_' + edge, anchor: { x: anchor.x, y: anchor.y }, in: { x: pin.x, y: pin.y }, out: { x: pout.x, y: pout.y } });
            });
        }
        return bd;
    }

    function getBezierEdgeSegments(bd, edge) {
        ensureBezierData(bd);
        const meta = getBezierEdgeMeta(edge);
        const c = bd.corners;
        const h = bd.handles;
        const pts = bd.edgePoints[edge] || [];
        const segs = [];
        let prevAnchor = c[meta.startCorner];
        let prevOut = h[meta.startHandle];
        for (let i = 0; i < pts.length; i++) {
            segs.push({ p0: prevAnchor, p1: prevOut, p2: pts[i].in, p3: pts[i].anchor });
            prevAnchor = pts[i].anchor;
            prevOut = pts[i].out;
        }
        segs.push({ p0: prevAnchor, p1: prevOut, p2: h[meta.endHandle], p3: c[meta.endCorner] });
        return segs;
    }

    function evalEdgeCanonical(edge, t, bd) {
        const segs = getBezierEdgeSegments(bd, edge);
        const count = segs.length;
        const tt = Math.max(0, Math.min(1, t));
        const f = tt * count;
        const idx = Math.min(count - 1, Math.floor(f));
        const local = Math.max(0, Math.min(1, f - idx));
        const s = segs[idx];
        return cubicBezierPt(s.p0, s.p1, s.p2, s.p3, local);
    }

    function coonsPatch(u, v, bd) {
        ensureBezierData(bd);
        const c = bd.corners;
        const top = evalEdgeCanonical('top', u, bd);
        const bot = evalEdgeCanonical('bottom', 1 - u, bd);
        const lft = evalEdgeCanonical('left', 1 - v, bd);
        const rgt = evalEdgeCanonical('right', v, bd);
        const bx = (1 - u) * (1 - v) * c.topLeft.x + u * (1 - v) * c.topRight.x + (1 - u) * v * c.bottomLeft.x + u * v * c.bottomRight.x;
        const by = (1 - u) * (1 - v) * c.topLeft.y + u * (1 - v) * c.topRight.y + (1 - u) * v * c.bottomLeft.y + u * v * c.bottomRight.y;
        return {
            x: (1 - v) * top.x + v * bot.x + (1 - u) * lft.x + u * rgt.x - bx,
            y: (1 - v) * top.y + v * bot.y + (1 - u) * lft.y + u * rgt.y - by
        };
    }

    function sampleMeshParam(meshGrid, gridSize, u, v, useTriangles) {
        const gs = Math.max(2, gridSize || 3);
        const segs = gs - 1;
        const gx = Math.max(0, Math.min(1, u)) * segs;
        const gy = Math.max(0, Math.min(1, v)) * segs;
        const col = Math.min(Math.floor(gx), segs - 1);
        const row = Math.min(Math.floor(gy), segs - 1);
        const lx = gx - col;
        const ly = gy - row;
        const p00 = meshGrid[row * gs + col];
        const p10 = meshGrid[row * gs + (col + 1)];
        const p01 = meshGrid[(row + 1) * gs + col];
        const p11 = meshGrid[(row + 1) * gs + (col + 1)];
        if (!useTriangles) {
            return {
                x: p00.x * (1 - lx) * (1 - ly) + p10.x * lx * (1 - ly) + p01.x * (1 - lx) * ly + p11.x * lx * ly,
                y: p00.y * (1 - lx) * (1 - ly) + p10.y * lx * (1 - ly) + p01.y * (1 - lx) * ly + p11.y * lx * ly
            };
        }
        if ((lx + ly) <= 1) {
            const w00 = 1 - lx - ly, w10 = lx, w01 = ly;
            return { x: p00.x * w00 + p10.x * w10 + p01.x * w01, y: p00.y * w00 + p10.y * w10 + p01.y * w01 };
        }
        const w11 = lx + ly - 1, w10 = 1 - ly, w01 = 1 - lx;
        return { x: p11.x * w11 + p10.x * w10 + p01.x * w01, y: p11.y * w11 + p10.y * w10 + p01.y * w01 };
    }

    function labelOf(slice) {
        if (!slice) return 'ID';
        if (slice.label != null && slice.label !== '') return String(slice.label);
        if (slice.targetId != null && slice.targetId !== '') return String(slice.targetId);
        return 'ID';
    }

    function create(container) {
        if (!container || typeof container.appendChild !== 'function') {
            throw new Error('MapRenderer.create expects an HTMLElement');
        }
        injectStyle();
        const id = ++seq;
        const filterId = 'pmr-corr-' + id;
        const previousPosition = container.style.position;
        if (getComputedStyle(container).position === 'static') container.style.position = 'relative';

        const root = document.createElement('div');
        root.className = 'pmr-root';
        root.innerHTML = ''
            + '<div class="pmr-stage"><div class="pmr-html"></div></div>'
            + '<canvas class="pmr-blend"></canvas>'
            + '<canvas class="pmr-stage-mask"></canvas>'
            + '<div class="pmr-identify"><div class="pmr-id-text"></div><div class="pmr-res-text"></div><div class="pmr-edge-text"></div></div>'
            + '<div class="pmr-vp"><div class="pmr-vp-frame"></div>'
            + '<div class="pmr-corner pmr-c-tl"></div><div class="pmr-corner pmr-c-tr"></div><div class="pmr-corner pmr-c-bl"></div><div class="pmr-corner pmr-c-br"></div>'
            + '<div class="pmr-vel pmr-vel-top"></div><div class="pmr-vel pmr-vel-bottom"></div><div class="pmr-vel pmr-vel-left"></div><div class="pmr-vel pmr-vel-right"></div>'
            + '<div class="pmr-badge"><div class="pmr-vp-id"></div><div class="pmr-vp-res"></div><div class="pmr-vp-edges"></div></div></div>'
            + '<div class="pmr-perm"><div class="pmr-perm-text"></div><button type="button" class="pmr-perm-btn">點擊以啟用訊號</button></div>'
            + '<svg style="position:absolute;width:0;height:0;overflow:hidden;" xmlns="http://www.w3.org/2000/svg"><defs>'
            + '<filter id="' + filterId + '" color-interpolation-filters="sRGB" x="0" y="0" width="100%" height="100%">'
            + '<feColorMatrix type="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 1 0"/>'
            + '<feComponentTransfer><feFuncR type="gamma" amplitude="1" exponent="1" offset="0"/>'
            + '<feFuncG type="gamma" amplitude="1" exponent="1" offset="0"/>'
            + '<feFuncB type="gamma" amplitude="1" exponent="1" offset="0"/></feComponentTransfer>'
            + '</filter></defs></svg>';
        container.appendChild(root);

        const els = {
            stage: root.querySelector('.pmr-stage'),
            html: root.querySelector('.pmr-html'),
            blend: root.querySelector('.pmr-blend'),
            stageMask: root.querySelector('.pmr-stage-mask'),
            identify: root.querySelector('.pmr-identify'),
            idText: root.querySelector('.pmr-id-text'),
            resText: root.querySelector('.pmr-res-text'),
            edgeText: root.querySelector('.pmr-edge-text'),
            vp: root.querySelector('.pmr-vp'),
            vpId: root.querySelector('.pmr-vp-id'),
            vpRes: root.querySelector('.pmr-vp-res'),
            vpEdges: root.querySelector('.pmr-vp-edges'),
            velTop: root.querySelector('.pmr-vel-top'),
            velBottom: root.querySelector('.pmr-vel-bottom'),
            velLeft: root.querySelector('.pmr-vel-left'),
            velRight: root.querySelector('.pmr-vel-right'),
            perm: root.querySelector('.pmr-perm'),
            permText: root.querySelector('.pmr-perm-text'),
            fcm: root.querySelector('feColorMatrix'),
            fgR: root.querySelector('feFuncR'),
            fgG: root.querySelector('feFuncG'),
            fgB: root.querySelector('feFuncB')
        };

        let dead = false;
        let booted = false;
        let raf = 0;
        let identifyTimer = 0;
        let fadeToken = 0;
        let currentEdgeBlend = null;
        let currentCorrection = null;
        let currentOverlapMap = null;
        let currentStageMaskSrc = null;
        let currentGreyscaleMask = false;
        let stageMaskImg = null;
        let stageMaskToken = 0;
        let pendingLayerObj = null;
        let pendingStreamData = null;
        const queue = [];
        let renderer = null;
        let scene = null;
        let camera = null;
        let layerManager = null;

        function view() {
            return {
                w: Math.max(1, container.clientWidth || root.clientWidth || 1),
                h: Math.max(1, container.clientHeight || root.clientHeight || 1)
            };
        }

        function identifyNow(label) {
            const size = view();
            els.idText.textContent = label == null || label === '' ? 'ID' : String(label);
            els.resText.textContent = size.w + ' x ' + size.h;
            els.edgeText.style.display = 'none';
            els.vp.classList.remove('is-on');
            els.identify.style.opacity = '1';
            window.clearTimeout(identifyTimer);
            identifyTimer = window.setTimeout(function () {
                if (!dead) els.identify.style.opacity = '0';
            }, 4000);
        }

        function showVp(slice) {
            const members = Array.isArray(slice.members) ? slice.members : [];
            const member = members.find(function (item) { return item && slice.targetId != null && item.projId === slice.targetId; }) || null;
            if (!member) {
                els.vp.classList.remove('is-on');
                return;
            }
            const size = view();
            els.vpId.textContent = 'ID: ' + slice.targetId;
            els.vpRes.textContent = size.w + ' × ' + size.h;
            els.vpEdges.textContent = 'L:' + member.x + '  T:' + member.y + '\nR:' + member.rEdge + '  B:' + member.bEdge;
            els.velTop.textContent = 'T: ' + member.y;
            els.velBottom.textContent = 'B: ' + member.bEdge;
            els.velLeft.textContent = 'L: ' + member.x;
            els.velRight.textContent = 'R: ' + member.rEdge;
            els.identify.style.opacity = '0';
            els.vp.classList.add('is-on');
        }

        function buildOverlapTransform(overlapMap) {
            if (!overlapMap || !overlapMap.matrix || overlapMap.matrix.length !== 9) return '';
            const inv = invertMat3(overlapMap.matrix);
            if (!inv) return '';
            const size = view();
            const hpx = normToPixelHomography(inv, size.w, size.h);
            if (!hpx) return '';
            return getCSSMatrix(hpx);
        }

        function applyOutputCorrection(corr, overlapMap) {
            currentCorrection = corr;
            currentOverlapMap = overlapMap;
            if (!corr && !overlapMap) {
                els.stage.style.filter = '';
                els.stage.style.transform = '';
                els.stage.style.transformOrigin = '';
                return;
            }
            corr = corr || {};
            const br = corr.brightness != null ? corr.brightness : 1;
            const gamma = corr.gamma > 0 ? corr.gamma : 1;
            const rG = corr.rGain != null ? corr.rGain : 1;
            const gG = corr.gGain != null ? corr.gGain : 1;
            const bG = corr.bGain != null ? corr.bGain : 1;
            const bL = corr.blackLevel || 0;
            const needsColor = !(br === 1 && gamma === 1 && rG === 1 && gG === 1 && bG === 1 && bL === 0);
            if (needsColor) {
                els.fcm.setAttribute('values', (rG * br).toFixed(4) + ' 0 0 0 ' + bL.toFixed(4) + '  0 ' + (gG * br).toFixed(4) + ' 0 0 ' + bL.toFixed(4) + '  0 0 ' + (bG * br).toFixed(4) + ' 0 ' + bL.toFixed(4) + '  0 0 0 1 0');
                const exp = (1 / gamma).toFixed(4);
                els.fgR.setAttribute('exponent', exp);
                els.fgG.setAttribute('exponent', exp);
                els.fgB.setAttribute('exponent', exp);
                els.stage.style.filter = 'url(#' + filterId + ')';
            } else {
                els.stage.style.filter = '';
            }
            const transforms = [];
            const overlapTransform = buildOverlapTransform(overlapMap);
            if (overlapTransform) transforms.push(overlapTransform);
            const vK = corr.vKeystone || 0;
            const hK = corr.hKeystone || 0;
            if (vK !== 0 || hK !== 0) transforms.push('perspective(1000px) rotateX(' + (-vK) + 'deg) rotateY(' + hK + 'deg)');
            els.stage.style.transform = transforms.join(' ');
            els.stage.style.transformOrigin = overlapTransform ? '0 0' : ((vK !== 0 || hK !== 0) ? '50% 50%' : '');
        }

        function applyEdgeBlend(eb) {
            currentEdgeBlend = eb;
            const canvas = els.blend;
            const w = canvas.width;
            const h = canvas.height;
            const ctx = canvas.getContext('2d');
            ctx.clearRect(0, 0, w, h);
            if (!eb) return;
            const gamma = (typeof eb.gamma === 'number' && eb.gamma > 0) ? eb.gamma : 1;
            function drawGrad(x1, y1, x2, y2, rx, ry, rw, rh) {
                const g = ctx.createLinearGradient(x1, y1, x2, y2);
                for (let i = 0; i <= 20; i++) {
                    const t = i / 20;
                    const smooth = t * t * (3 - 2 * t);
                    const s = Math.pow(smooth, gamma);
                    g.addColorStop(t, 'rgba(0,0,0,' + (1 - s).toFixed(4) + ')');
                }
                ctx.fillStyle = g;
                ctx.fillRect(rx, ry, rw, rh);
            }
            const bL = eb.left * w, bR = eb.right * w, bT = eb.top * h, bB = eb.bottom * h;
            if (bL > 0) drawGrad(0, 0, bL, 0, 0, 0, bL, h);
            if (bR > 0) drawGrad(w, 0, w - bR, 0, w - bR, 0, bR, h);
            if (bT > 0) drawGrad(0, 0, 0, bT, 0, 0, w, bT);
            if (bB > 0) drawGrad(0, h, 0, h - bB, 0, h - bB, w, bB);
        }

        function paintStageMask() {
            const canvas = els.stageMask;
            if (!canvas) return;
            const w = canvas.width;
            const h = canvas.height;
            const ctx = canvas.getContext('2d');
            ctx.clearRect(0, 0, w, h);
            if (!currentGreyscaleMask && !currentStageMaskSrc) return;
            if (currentGreyscaleMask) {
                const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.28, w / 2, h / 2, Math.max(w, h) * 0.72);
                g.addColorStop(0, 'rgba(0,0,0,0)');
                g.addColorStop(1, 'rgba(0,0,0,1)');
                ctx.fillStyle = g;
                ctx.fillRect(0, 0, w, h);
            }
            if (currentStageMaskSrc && stageMaskImg && stageMaskImg.complete && stageMaskImg.naturalWidth) {
                const tmp = document.createElement('canvas');
                tmp.width = w;
                tmp.height = h;
                const tctx = tmp.getContext('2d');
                tctx.drawImage(stageMaskImg, 0, 0, w, h);
                const data = tctx.getImageData(0, 0, w, h);
                const px = data.data;
                for (let i = 0; i < px.length; i += 4) {
                    const lum = (px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114) / 255;
                    px[i] = 0;
                    px[i + 1] = 0;
                    px[i + 2] = 0;
                    px[i + 3] = Math.round((1 - lum) * 255);
                }
                tctx.putImageData(data, 0, 0);
                ctx.drawImage(tmp, 0, 0);
            }
        }

        function applyStageMask(src, greyscale) {
            currentGreyscaleMask = !!greyscale;
            const next = (typeof src === 'string' && src) ? src : null;
            if (next === currentStageMaskSrc && stageMaskImg) {
                paintStageMask();
                return;
            }
            currentStageMaskSrc = next;
            const token = ++stageMaskToken;
            if (!next) {
                stageMaskImg = null;
                paintStageMask();
                return;
            }
            const img = new Image();
            img.onload = function () {
                if (token !== stageMaskToken) return;
                stageMaskImg = img;
                paintStageMask();
            };
            img.onerror = function () {
                if (token !== stageMaskToken) return;
                stageMaskImg = null;
                paintStageMask();
            };
            img.src = next;
        }

        function resizeBlend() {
            const size = view();
            els.blend.width = size.w;
            els.blend.height = size.h;
            if (els.stageMask) {
                els.stageMask.width = size.w;
                els.stageMask.height = size.h;
            }
            if (currentEdgeBlend) applyEdgeBlend(currentEdgeBlend);
            paintStageMask();
        }

        function onResize() {
            if (dead || !renderer) return;
            const size = view();
            renderer.setPixelRatio(1);
            renderer.setSize(size.w, size.h);
            resizeBlend();
            applyOutputCorrection(currentCorrection, currentOverlapMap);
        }

        function showPermission(type, obj, data) {
            pendingLayerObj = obj;
            pendingStreamData = data;
            els.permText.textContent = type === 'screen' ? '控制台請求螢幕畫面' : '控制台請求攝影機畫面';
            els.perm.classList.add('show');
        }

        function boot(THREE) {
            if (dead) return;
            scene = new THREE.Scene();
            camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
            camera.position.z = 1;
            renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
            renderer.setPixelRatio(1);
            const size = view();
            renderer.setSize(size.w, size.h);
            renderer.domElement.style.position = 'absolute';
            renderer.domElement.style.left = '0';
            renderer.domElement.style.top = '0';
            renderer.domElement.style.zIndex = '1';
            els.stage.appendChild(renderer.domElement);
            layerManager = new LayerManager(THREE, scene, els.html, showPermission);
            resizeBlend();
            booted = true;
            flushQueue();
            const animate = function () {
                if (dead) return;
                raf = requestAnimationFrame(animate);
                renderer.render(scene, camera);
            };
            animate();
            onResize();
        }

        function flushQueue() {
            let last = null;
            let cleared = false;
            for (let i = 0; i < queue.length; i++) {
                const item = queue[i];
                if (item && item.type === CLEAR.type) { cleared = true; last = null; }
                else { cleared = false; last = item; }
            }
            queue.length = 0;
            if (cleared && !last) clearNow();
            else if (last) runSlice(last);
        }

        function runSlice(slice) {
            Promise.resolve(applySliceNow(slice)).catch(function (err) { console.error('MapRenderer', err); });
        }

        async function applySliceNow(slice) {
            if (dead || !slice || typeof slice !== 'object') return;
            if (slice.type === 'IDENTIFY') {
                identifyNow(labelOf(slice));
                return;
            }
            if (slice.type === 'VP_CONFIG_HIDE') {
                els.vp.classList.remove('is-on');
                return;
            }
            if (slice.type === 'VP_CONFIG_SHOW') {
                showVp(slice);
                return;
            }
            const token = ++fadeToken;
            if (slice.cropOffset) {
                camera.left = slice.cropOffset.left;
                camera.right = slice.cropOffset.right;
                camera.top = slice.cropOffset.top;
                camera.bottom = slice.cropOffset.bottom;
            } else {
                camera.left = -1;
                camera.right = 1;
                camera.top = 1;
                camera.bottom = -1;
            }
            camera.updateProjectionMatrix();
            applyEdgeBlend(slice.edgeBlend || null);
            applyOutputCorrection(slice.correction || null, slice.overlapMap || null);
            applyStageMask(slice.stageMaskSrc || null, !!slice.greyscaleMask);
            const transType = (slice.transition && slice.transition.type) || 'cut';
            const transDur = ((slice.transition && slice.transition.duration) || 0.5) * 1000;
            const layers = Array.isArray(slice.layers) ? slice.layers : [];
            if (transType === 'fade') {
                els.stage.style.transition = 'opacity ' + (transDur / 2) + 'ms ease-out';
                els.stage.style.opacity = '0';
                await new Promise(function (resolve) { setTimeout(resolve, transDur / 2); });
                if (token !== fadeToken || dead) return;
                layerManager.update(layers);
                els.stage.style.transition = 'opacity ' + (transDur / 2) + 'ms ease-in';
                els.stage.style.opacity = '1';
            } else {
                els.stage.style.transition = 'none';
                els.stage.style.opacity = '1';
                layerManager.update(layers);
            }
        }

        function clearNow() {
            fadeToken += 1;
            if (layerManager) layerManager.update([]);
            if (camera) {
                camera.left = -1;
                camera.right = 1;
                camera.top = 1;
                camera.bottom = -1;
                camera.updateProjectionMatrix();
            }
            applyEdgeBlend(null);
            applyOutputCorrection(null, null);
            applyStageMask(null, false);
            els.stage.style.transition = 'none';
            els.stage.style.opacity = '1';
            els.identify.style.opacity = '0';
            els.vp.classList.remove('is-on');
            els.perm.classList.remove('show');
        }

        function applySlice(slice) {
            if (dead) return;
            if (slice && slice.type === 'IDENTIFY') {
                identifyNow(labelOf(slice));
                return;
            }
            if (!booted) { queue.push(slice); return; }
            runSlice(slice);
        }

        function clear() {
            if (dead) return;
            window.clearTimeout(identifyTimer);
            els.identify.style.opacity = '0';
            els.vp.classList.remove('is-on');
            if (!booted) { queue.push(CLEAR); return; }
            clearNow();
        }

        function identify(label) {
            if (dead) return;
            identifyNow(label);
        }

        function destroy() {
            if (dead) return;
            dead = true;
            fadeToken += 1;
            window.clearTimeout(identifyTimer);
            cancelAnimationFrame(raf);
            if (observer) observer.disconnect();
            if (layerManager) layerManager.disposeAll();
            if (renderer) {
                renderer.dispose();
                if (typeof renderer.forceContextLoss === 'function') renderer.forceContextLoss();
                if (renderer.domElement.parentNode) renderer.domElement.parentNode.removeChild(renderer.domElement);
            }
            if (root.parentNode) root.parentNode.removeChild(root);
            container.style.position = previousPosition;
        }

        els.perm.querySelector('button').addEventListener('click', function () {
            els.perm.classList.remove('show');
            if (pendingLayerObj && pendingStreamData && layerManager) layerManager.reloadMedia(pendingLayerObj, pendingStreamData, true);
        });

        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
        if (observer) observer.observe(container);
        window.addEventListener('resize', onResize);

        ensureThree().then(function (THREE) {
            if (!dead) boot(THREE);
        }).catch(function (err) {
            console.error('MapRenderer', err);
        });

        const api = { applySlice: applySlice, clear: clear, identify: identify, destroy: destroy };
        api.destroy = function () {
            window.removeEventListener('resize', onResize);
            destroy();
        };
        return api;
    }

    function LayerManager(THREE, scene, htmlContainer, showPermission) {
        this.THREE = THREE;
        this.scene = scene;
        this.layers = new Map();
        this.loader = new THREE.TextureLoader();
        this.loader.setCrossOrigin('anonymous');
        this.htmlContainer = htmlContainer;
        this.showPermission = showPermission;
    }

    LayerManager.prototype.update = function (layerDataList) {
        const self = this;
        const activeIds = new Set();
        (layerDataList || []).forEach(function (data) {
            if (!data || data.id == null) return;
            activeIds.add(data.id);
            if (self.layers.has(data.id)) {
                const obj = self.layers.get(data.id);
                const prev = obj.currentData || {};
                const srcChanged = prev.src !== data.src;
                const typeChanged = prev.sourceType !== data.sourceType;
                const maskChanged = (prev.mask && prev.mask.src) !== (data.mask && data.mask.src);
                const isHtml = function (t) { return t === 'youtube' || t === 'gif'; };
                if (isHtml(prev.sourceType) !== isHtml(data.sourceType)) {
                    self.removeLayer(data.id);
                    self.createLayer(data);
                    return;
                }
                if (srcChanged || typeChanged) self.reloadMedia(obj, data);
                if (maskChanged) self.reloadMask(obj, data);
                if (isHtml(data.sourceType)) self.updateHtmlLayer(obj, data);
                else {
                    const geoChanged = (prev.warpMode !== data.warpMode) || (data.warpMode === 'mesh' && prev.gridSize !== data.gridSize);
                    if (geoChanged && obj.mesh) self.rebuildGeometry(obj, data);
                    self.updateWebGLLayer(obj, data);
                }
            } else {
                self.createLayer(data);
            }
        });
        Array.from(this.layers.keys()).forEach(function (id) {
            if (!activeIds.has(id)) self.removeLayer(id);
        });
    };

    LayerManager.prototype.disposeAll = function () {
        const self = this;
        Array.from(this.layers.keys()).forEach(function (id) { self.removeLayer(id); });
    };

    LayerManager.prototype.removeLayer = function (id) {
        const obj = this.layers.get(id);
        if (!obj) return;
        if (obj.mesh) {
            this.scene.remove(obj.mesh);
            this.stopVideo(obj.videoEl);
            const uniforms = obj.mesh.material && obj.mesh.material.uniforms;
            if (uniforms) {
                if (uniforms.tDiffuse && uniforms.tDiffuse.value && uniforms.tDiffuse.value.dispose) uniforms.tDiffuse.value.dispose();
                if (uniforms.tMask && uniforms.tMask.value && uniforms.tMask.value.dispose) uniforms.tMask.value.dispose();
            }
            if (obj.mesh.geometry) obj.mesh.geometry.dispose();
            if (obj.mesh.material) obj.mesh.material.dispose();
        }
        if (obj.domElement) obj.domElement.remove();
        this.layers.delete(id);
    };

    LayerManager.prototype.stopVideo = function (video) {
        if (!video) return;
        try { video.pause(); } catch (err) { /* ignore */ }
        if (video.srcObject && video.srcObject.getTracks) video.srcObject.getTracks().forEach(function (track) { track.stop(); });
        video.removeAttribute('src');
        try { video.load(); } catch (err) { /* ignore */ }
    };

    LayerManager.prototype.createLayer = function (data) {
        const THREE = this.THREE;
        if (data.sourceType === 'youtube' || data.sourceType === 'gif') {
            const div = document.createElement('div');
            div.style.position = 'absolute';
            div.style.top = '0';
            div.style.left = '0';
            div.style.transformOrigin = '0 0';
            div.style.width = '1280px';
            div.style.height = '720px';
            let el;
            if (data.sourceType === 'youtube') {
                el = document.createElement('iframe');
                el.style.border = 'none';
                el.allow = 'autoplay; encrypted-media; gyroscope; picture-in-picture';
                if (data.src) el.src = this.youtubeSrc(data.src);
            } else {
                el = document.createElement('img');
                el.crossOrigin = 'anonymous';
                if (data.src) el.src = data.src;
            }
            el.style.width = '100%';
            el.style.height = '100%';
            div.appendChild(el);
            this.htmlContainer.appendChild(div);
            const layerObj = { domElement: div, contentElement: el, currentData: data };
            this.layers.set(data.id, layerObj);
            this.updateHtmlLayer(layerObj, data);
            return;
        }
        const dims = this.getGeoDimensions(data);
        const geometry = new THREE.PlaneGeometry(2, 2, dims.w, dims.h);
        const material = new THREE.ShaderMaterial({
            vertexShader: UberShader.vertex,
            fragmentShader: UberShader.fragment,
            uniforms: {
                tDiffuse: { value: null },
                tMask: { value: null },
                uHomography: { value: new THREE.Matrix3() },
                uCropRect: { value: new THREE.Vector4(0, 0, 1, 1) },
                uOpacity: { value: 1.0 },
                uBrightness: { value: 0.0 },
                uContrast: { value: 1.0 },
                uSaturation: { value: 1.0 },
                uMaskType: { value: 0 },
                uEdgeSoftness: { value: 0.1 }
            },
            transparent: true,
            depthTest: false,
            depthWrite: false
        });
        const mesh = new THREE.Mesh(geometry, material);
        this.scene.add(mesh);
        const layerObj = { mesh: mesh, videoEl: null, currentData: data };
        this.layers.set(data.id, layerObj);
        const self = this;
        this.reloadMedia(layerObj, data).then(function () {
            if (self.layers.get(data.id) !== layerObj) return;
            if (data.mask && data.mask.src) self.reloadMask(layerObj, data);
            self.updateWebGLLayer(layerObj, data);
        });
    };

    LayerManager.prototype.youtubeSrc = function (src) {
        const origin = window.location.origin;
        return 'https://www.youtube.com/embed/' + src + '?autoplay=1&mute=1&controls=0&loop=1&playlist=' + src + '&origin=' + origin + '&enablejsapi=1';
    };

    LayerManager.prototype.getGeoDimensions = function (data) {
        if (data.warpMode === 'mesh') {
            const gridSegs = (data.gridSize || 3) - 1;
            const SUB = 8;
            return { w: gridSegs * SUB, h: gridSegs * SUB };
        }
        if (data.warpMode === 'bezier') {
            const s = (data.bezierData && data.bezierData.tessellation) || 32;
            return { w: s, h: s };
        }
        return { w: 1, h: 1 };
    };

    LayerManager.prototype.rebuildGeometry = function (obj, data) {
        const THREE = this.THREE;
        obj.mesh.geometry.dispose();
        const dims = this.getGeoDimensions(data);
        obj.mesh.geometry = new THREE.PlaneGeometry(2, 2, dims.w, dims.h);
    };

    LayerManager.prototype.updateHtmlLayer = function (obj, data) {
        obj.currentData = data;
        const div = obj.domElement;
        div.style.display = data.visible === false ? 'none' : 'block';
        if (data.visible === false) return;
        div.style.opacity = data.opacity;
        div.style.zIndex = (data.zIndex || 0) + 1000;
        const host = this.htmlContainer.parentNode || this.htmlContainer;
        const w = host.clientWidth || window.innerWidth;
        const h = host.clientHeight || window.innerHeight;
        const toPx = function (pt) { return { x: ((pt.x + 1) / 2) * w, y: ((-pt.y + 1) / 2) * h }; };
        if (!data.corners) return;
        const src = [{ x: 0, y: 0 }, { x: 1280, y: 0 }, { x: 0, y: 720 }, { x: 1280, y: 720 }];
        const dst = [toPx(data.corners.topLeft), toPx(data.corners.topRight), toPx(data.corners.bottomLeft), toPx(data.corners.bottomRight)];
        div.style.transform = getCSSMatrix(getHomographyMatrix(src, dst));
    };

    LayerManager.prototype.updateWebGLLayer = function (obj, data) {
        if (!obj.mesh) return;
        obj.currentData = data;
        obj.mesh.visible = data.visible !== false;
        if (!obj.mesh.visible) return;
        const uniforms = obj.mesh.material.uniforms;
        const color = data.color || { brightness: 0, contrast: 1, saturation: 1 };
        uniforms.uOpacity.value = data.opacity;
        uniforms.uBrightness.value = color.brightness;
        uniforms.uContrast.value = color.contrast;
        uniforms.uSaturation.value = color.saturation;
        const cr = data.crop;
        if (cr && cr.enabled) uniforms.uCropRect.value.set(cr.x, cr.y, cr.w, cr.h);
        else uniforms.uCropRect.value.set(0, 0, 1, 1);
        const mask = data.mask || { type: 'none', softness: 0.1 };
        uniforms.uMaskType.value = mask.type === 'image' ? 2 : (mask.type === 'circular' ? 1 : 0);
        uniforms.uEdgeSoftness.value = mask.softness;
        this.setBlendMode(obj.mesh.material, data.blendMode);
        obj.mesh.renderOrder = data.zIndex;
        uniforms.uHomography.value.set(1, 0, 0, 0, 1, 0, 0, 0, 1);
        const pos = obj.mesh.geometry.attributes.position;
        if (data.warpMode === 'mesh' && data.meshGrid) {
            const gridSize = data.gridSize || 3;
            const gridSegs = gridSize - 1;
            const SUB = 8;
            const totalSegs = gridSegs * SUB;
            const useTriangles = data.meshUseTriangles !== false;
            for (let iy = 0; iy <= totalSegs; iy++) {
                for (let ix = 0; ix <= totalSegs; ix++) {
                    const uu = ix / totalSegs;
                    const vv = iy / totalSegs;
                    const gx = uu * gridSegs;
                    const gy = vv * gridSegs;
                    const col = Math.min(Math.floor(gx), gridSegs - 1);
                    const row = Math.min(Math.floor(gy), gridSegs - 1);
                    const lx = gx - col;
                    const ly = gy - row;
                    const p00 = data.meshGrid[row * gridSize + col];
                    const p10 = data.meshGrid[row * gridSize + (col + 1)];
                    const p01 = data.meshGrid[(row + 1) * gridSize + col];
                    const p11 = data.meshGrid[(row + 1) * gridSize + (col + 1)];
                    let x;
                    let y;
                    if (useTriangles) {
                        if ((lx + ly) <= 1) {
                            const w00 = 1 - lx - ly, w10 = lx, w01 = ly;
                            x = p00.x * w00 + p10.x * w10 + p01.x * w01;
                            y = p00.y * w00 + p10.y * w10 + p01.y * w01;
                        } else {
                            const w11 = lx + ly - 1, w10 = 1 - ly, w01 = 1 - lx;
                            x = p11.x * w11 + p10.x * w10 + p01.x * w01;
                            y = p11.y * w11 + p10.y * w10 + p01.y * w01;
                        }
                    } else {
                        x = p00.x * (1 - lx) * (1 - ly) + p10.x * lx * (1 - ly) + p01.x * (1 - lx) * ly + p11.x * lx * ly;
                        y = p00.y * (1 - lx) * (1 - ly) + p10.y * lx * (1 - ly) + p01.y * (1 - lx) * ly + p11.y * lx * ly;
                    }
                    pos.setXYZ(iy * (totalSegs + 1) + ix, x, y, 0);
                }
            }
            pos.needsUpdate = true;
            obj.mesh.geometry.computeBoundingSphere();
        } else if (data.warpMode === 'bezier' && data.bezierData) {
            const segs = data.bezierData.tessellation || 32;
            const useTriangles = data.meshUseTriangles !== false;
            for (let iy = 0; iy <= segs; iy++) {
                for (let ix = 0; ix <= segs; ix++) {
                    let uu = ix / segs;
                    let vv = iy / segs;
                    if (data.meshGrid && data.meshGrid.length && (data.gridSize || 0) >= 2) {
                        const mp = sampleMeshParam(data.meshGrid, data.gridSize || 3, uu, vv, useTriangles);
                        uu = Math.max(0, Math.min(1, (mp.x + 1) / 2));
                        vv = Math.max(0, Math.min(1, (1 - mp.y) / 2));
                    }
                    const pt = coonsPatch(uu, vv, data.bezierData);
                    const i = iy * (segs + 1) + ix;
                    if (i < pos.count) pos.setXYZ(i, pt.x, pt.y, 0);
                }
            }
            pos.needsUpdate = true;
            obj.mesh.geometry.computeBoundingSphere();
        } else if (data.corners) {
            const toUV = function (val) { return (val + 1) / 2; };
            const srcPoints = [
                { x: toUV(data.corners.topLeft.x), y: toUV(data.corners.topLeft.y) },
                { x: toUV(data.corners.topRight.x), y: toUV(data.corners.topRight.y) },
                { x: toUV(data.corners.bottomLeft.x), y: toUV(data.corners.bottomLeft.y) },
                { x: toUV(data.corners.bottomRight.x), y: toUV(data.corners.bottomRight.y) }
            ];
            const dstPoints = [{ x: 0, y: 1 }, { x: 1, y: 1 }, { x: 0, y: 0 }, { x: 1, y: 0 }];
            const h = getHomographyMatrix(srcPoints, dstPoints);
            uniforms.uHomography.value.set(h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], h[8]);
        }
    };

    LayerManager.prototype.reloadMedia = async function (obj, data, isRetry) {
        if (data.sourceType === 'youtube' || data.sourceType === 'gif') {
            if (data.sourceType === 'youtube') {
                if (data.src && obj.contentElement.src.indexOf(data.src) === -1) obj.contentElement.src = this.youtubeSrc(data.src);
            } else if (data.src && obj.contentElement.src !== data.src) {
                obj.contentElement.src = data.src;
            }
            return;
        }
        if (obj.videoEl) {
            this.stopVideo(obj.videoEl);
            obj.videoEl = null;
        }
        if (!data.src && data.sourceType !== 'webcam' && data.sourceType !== 'screen') return;
        const THREE = this.THREE;
        let tex = null;
        if (data.sourceType === 'webcam' || data.sourceType === 'screen') {
            const video = document.createElement('video');
            video.autoplay = true;
            video.muted = true;
            video.playsInline = true;
            try {
                const stream = data.sourceType === 'webcam'
                    ? await navigator.mediaDevices.getUserMedia({ video: true })
                    : await navigator.mediaDevices.getDisplayMedia({ video: true });
                video.srcObject = stream;
                await video.play();
                tex = new THREE.VideoTexture(video);
                obj.videoEl = video;
            } catch (err) {
                console.warn(err);
                if (!isRetry && this.showPermission) this.showPermission(data.sourceType, obj, data);
            }
        } else if (data.sourceType === 'video-file' || (data.src && String(data.src).match(/\.(mp4|webm|mov|mkv|m4v)(\?|$)/i))) {
            const video = document.createElement('video');
            video.loop = true;
            video.muted = true;
            video.autoplay = true;
            video.playsInline = true;
            video.crossOrigin = 'anonymous';
            video.src = data.src;
            await video.play().catch(function () { console.log('Wait interaction'); });
            tex = new THREE.VideoTexture(video);
            obj.videoEl = video;
        } else {
            tex = this.loader.load(data.src);
        }
        if (tex) {
            tex.minFilter = THREE.LinearFilter;
            if (obj.mesh && obj.mesh.material.uniforms.tDiffuse) {
                const previous = obj.mesh.material.uniforms.tDiffuse.value;
                if (previous && previous !== tex && previous.dispose) previous.dispose();
                obj.mesh.material.uniforms.tDiffuse.value = tex;
                obj.mesh.material.needsUpdate = true;
            }
        }
        obj.currentData = data;
    };

    LayerManager.prototype.reloadMask = function (obj, data) {
        if (!obj.mesh) return;
        if (!data.mask || !data.mask.src) {
            obj.mesh.material.uniforms.tMask.value = null;
            return;
        }
        const tex = this.loader.load(data.mask.src);
        const previous = obj.mesh.material.uniforms.tMask.value;
        if (previous && previous !== tex && previous.dispose) previous.dispose();
        obj.mesh.material.uniforms.tMask.value = tex;
        obj.currentData = data;
    };

    LayerManager.prototype.setBlendMode = function (mat, mode) {
        const THREE = this.THREE;
        mat.blending = THREE.CustomBlending;
        mat.blendEquation = THREE.AddEquation;
        mat.blendSrc = THREE.SrcAlphaFactor;
        mat.blendDst = THREE.OneMinusSrcAlphaFactor;
        if (mode === 'Add') mat.blendDst = THREE.OneFactor;
        if (mode === 'Multiply') { mat.blendSrc = THREE.ZeroFactor; mat.blendDst = THREE.SrcColorFactor; }
        if (mode === 'Screen') { mat.blendSrc = THREE.OneFactor; mat.blendDst = THREE.OneMinusSrcColorFactor; }
    };

    window.MapRenderer = { create: create };
})();
