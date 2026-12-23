import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const distDir = path.resolve(__dirname, '../node_modules/openalgo-charts/dist')

if (!fs.existsSync(distDir)) {
  console.log('[patch-openalgo-charts] openalgo-charts not installed, skipping')
  process.exit(0)
}

let patchedAny = false

// ---------------------------------------------------------------------------
// 1. Rigid body drag for data-space drawings (preserves shape/size across
//    gapless time axes and linear/log price scales).
// ---------------------------------------------------------------------------
const DRAW_FILES = [
  'openalgo-charts.draw.mjs',
  'openalgo-charts.draw.standalone.js',
]

const RIGID_DRAG_MARKER = '/* openalgo-rigid-drag-patch */'

const OLD_DRAG_RE =
  /const e=this\._pullShape\(n,t\.time-n\.from\.time,t\.price-n\.from\.price\),i=e\?\.dt\?\?t\.time-n\.from\.time,r=e\?\.dp\?\?t\.price-n\.from\.price,([so])=this\._host\._screen\.pixelDelta\(n\.from\.price,null===e\?t\.price:n\.from\.price\+r,t\.paneIndex\),([so])=this\._host\._screen\.gesturePlot\(t,t\.paneIndex\),l=null===\2\|\|null===n\.origin\?null:\{x:\2\.x-n\.origin\.x,y:\2\.y-n\.origin\.y\};for\(const e of n\.items\)\{const n=this\._host\.get\(e\.id\);if\(void 0===n\)continue;if\(void 0!==e\.viewportPoints\)\{const t=this\._host\._screen\.plotFrame\(e\.paneIndex\);null!==t&&null!==l&&\(n\.viewportPoints=this\._host\._screen\.shiftPinned\(n,e\.viewportPoints,l\.x,l\.y,t\)\);continue\}const \2=e\.paneIndex===t\.paneIndex;n\.points=e\.points\.map\(t=>\(\{\.\.\.t,time:t\.time\+i,price:\2\?t\.price\+r:this\._host\._screen\.offsetPrice\(t\.price,e\.paneIndex,\1\)\}\)\)\}/

const NEW_DRAG_BLOCK =
  `${RIGID_DRAG_MARKER}const _sc=this._host._screen,_ch=this._host._chart,e=this._pullShape(n,t.time-n.from.time,t.price-n.from.price),i=e?.dt??t.time-n.from.time,r=e?.dp??t.price-n.from.price,o=_sc.gesturePlot(t,t.paneIndex),l=null===o||null===n.origin?null:{x:o.x-n.origin.x,y:o.y-n.origin.y};let _dx=l?l.x:null,_dy=_sc.pixelDelta(n.from.price,null===e?t.price:n.from.price+r,t.paneIndex);if(null!==e){const _ld=null===n.anchor?void 0:n.items.find(x=>x.id===n.lead),_ap=void 0===_ld||void 0!==_ld.viewportPoints?void 0:_ld.points[n.anchor];if(void 0!==_ap){_dy=_sc.pixelDelta(_ap.price,_ap.price+e.dp,_ld.paneIndex);if("function"==typeof _ch.timeToCoordinate){const _x0=_ch.timeToCoordinate(_ap.time),_x1=_ch.timeToCoordinate(_ap.time+e.dt);Number.isFinite(_x0)&&Number.isFinite(_x1)&&(_dx=_x1-_x0)}}}else if(null===_dx&&"function"==typeof _ch.timeToCoordinate){const _x0=_ch.timeToCoordinate(n.from.time),_x1=_ch.timeToCoordinate(t.time);Number.isFinite(_x0)&&Number.isFinite(_x1)&&(_dx=_x1-_x0)}const _hasTime=null!==_dx&&Number.isFinite(_dx)&&"function"==typeof _ch.timeToCoordinate&&"function"==typeof _ch.coordinateToTime,_hasPrice="function"==typeof _ch.priceToCoordinate&&"function"==typeof _ch.coordinateToPrice;for(const e of n.items){const n=this._host.get(e.id);if(void 0===n)continue;if(void 0!==e.viewportPoints){const t=_sc.plotFrame(e.paneIndex);null!==t&&null!==l&&(n.viewportPoints=_sc.shiftPinned(n,e.viewportPoints,l.x,l.y,t));continue}n.points=e.points.map(t=>({...t,time:_hasTime?_sc.offsetTime(t.time,_dx):t.time+i,price:_hasPrice?_sc.offsetPrice(t.price,e.paneIndex,_dy):t.price+r}))}`

for (const file of DRAW_FILES) {
  const filePath = path.join(distDir, file)
  if (!fs.existsSync(filePath)) continue
  const content = fs.readFileSync(filePath, 'utf8')
  if (content.includes(RIGID_DRAG_MARKER)) {
    console.log(`[patch-openalgo-charts] ${file}: rigid drag already patched`)
    continue
  }
  if (!OLD_DRAG_RE.test(content)) {
    console.warn(`[patch-openalgo-charts] ${file}: rigid drag pattern not found`)
    continue
  }
  fs.writeFileSync(filePath, content.replace(OLD_DRAG_RE, NEW_DRAG_BLOCK), 'utf8')
  console.log(`[patch-openalgo-charts] ${file}: patched rigid drawing drag`)
  patchedAny = true
}

// ---------------------------------------------------------------------------
// 2. Draggable & fixed-position floating drawing toolbar (.oac-drawbar):
//    Stops jumping around with drawings and lets the user place it anywhere.
// ---------------------------------------------------------------------------
const DRAWBAR_MARKER = '/* openalgo-fixed-drawbar-patch */'

function buildDrawbarSetup({ bar, doc, container, getChartEl, getBounds, fnName, appendCall }) {
  // Helper snippet that replaces function F()/G() and installs drag handling
  const posHelper =
    `${DRAWBAR_MARKER}const _dbKey="oac:drawbar-pos";let _dbPos=null;try{const _raw=${doc}.defaultView?.localStorage?.getItem(_dbKey);if(_raw){const _p=JSON.parse(_raw);if(Number.isFinite(_p?.x)&&Number.isFinite(_p?.y))_dbPos={x:_p.x,y:_p.y}}}catch{}` +
    `const _dbClamp=(x,y)=>{const _el=${getChartEl}();if(null===_el)return{left:x,top:y,o:{left:0,top:0}};const o=${getBounds}(${container},_el),d=${bar}.offsetWidth,u=${bar}.offsetHeight,p=o.left+6,m=Math.max(p,o.right-6-d),g=o.top+6,f=Math.max(g,o.bottom-6-u);return{left:Math.round(Math.min(m,Math.max(p,x))),top:Math.round(Math.min(f,Math.max(g,y))),o}};` +
    `function ${fnName}(){const _el=${getChartEl}();if(null===_el||${bar}.hidden)return;const o=${getBounds}(${container},_el),d=${bar}.offsetWidth,u=${bar}.offsetHeight,p=o.left+6,m=Math.max(p,o.right-6-d),g=o.top+6,f=Math.max(g,o.bottom-6-u);const bx=null!==_dbPos?o.left+_dbPos.x:o.left+(o.right-o.left-d)/2,by=null!==_dbPos?o.top+_dbPos.y:o.top+12;${bar}.style.left=\`\${Math.round(Math.min(m,Math.max(p,bx)))}px\`;${bar}.style.top=\`\${Math.round(Math.min(f,Math.max(g,by)))}px\`}`

  const gripSetup = appendCall.replace(`${bar}.append(`, `${bar}.append(_dbGrip,`)

  const createGripAndDrag =
    `const _dbGrip=${doc}.createElement("span");_dbGrip.className="oac-drawbar__grip";_dbGrip.title="Drag toolbar";_dbGrip.setAttribute("aria-hidden","true");_dbGrip.innerHTML='<svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor"><circle cx="3" cy="3" r="1.1"/><circle cx="7" cy="3" r="1.1"/><circle cx="3" cy="7" r="1.1"/><circle cx="7" cy="7" r="1.1"/><circle cx="3" cy="11" r="1.1"/><circle cx="7" cy="11" r="1.1"/></svg>';` +
    `let _dbDrag=null;${bar}.addEventListener("pointerdown",ev=>{if(0!==ev.button)return;const _t=ev.target;if(_t&&_t.closest&&_t.closest("button,input,select,[role=button]")&&!_t.closest(".oac-drawbar__grip"))return;ev.preventDefault();const _l=parseFloat(${bar}.style.left)||0,_tp=parseFloat(${bar}.style.top)||0;_dbDrag={id:ev.pointerId,sx:ev.clientX,sy:ev.clientY,sl:_l,st:_tp};${bar}.classList.add("is-dragging");try{${bar}.setPointerCapture(ev.pointerId)}catch{}});` +
    `${bar}.addEventListener("pointermove",ev=>{if(!_dbDrag||ev.pointerId!==_dbDrag.id)return;const _r=_dbClamp(_dbDrag.sl+(ev.clientX-_dbDrag.sx),_dbDrag.st+(ev.clientY-_dbDrag.sy));${bar}.style.left=\`\${_r.left}px\`;${bar}.style.top=\`\${_r.top}px\`;_dbPos={x:_r.left-_r.o.left,y:_r.top-_r.o.top}});` +
    `const _dbEnd=ev=>{if(!_dbDrag||ev.pointerId!==_dbDrag.id)return;_dbDrag=null;${bar}.classList.remove("is-dragging");try{${bar}.releasePointerCapture(ev.pointerId)}catch{}if(_dbPos){try{${doc}.defaultView?.localStorage?.setItem(_dbKey,JSON.stringify(_dbPos))}catch{}}};` +
    `${bar}.addEventListener("pointerup",_dbEnd);${bar}.addEventListener("pointercancel",_dbEnd);`

  return { posHelper, gripSetup: createGripAndDrag + gripSetup }
}

const WIDGET_SPECS = [
  {
    file: 'openalgo-charts.widget.mjs',
    appendCall: 's.append(_.el,x,k,$,S,A,O(),L);',
    oldFnRe:
      /function F\(\)\{const e=l\(\);if\(null===e\|\|s\.hidden\)return;const o=et\(t,e\);let i=1\/0,a=-1\/0,r=1\/0,c=-1\/0;for\(const e of h\)for\(const t of n\.screenPoints\(e\)\?\?\[\]\)Number\.isFinite\(t\.x\)&&Number\.isFinite\(t\.y\)&&\(i=Math\.min\(i,t\.x\),a=Math\.max\(a,t\.x\),r=Math\.min\(r,t\.y\),c=Math\.max\(c,t\.y\)\);const d=s\.offsetWidth,u=s\.offsetHeight,p=o\.left\+6,m=Math\.max\(p,o\.right-6-d\),g=o\.top\+6,f=Math\.max\(g,o\.bottom-6-u\);let b,v;if\(Number\.isFinite\(i\)\)\{const e=o\.right-o\.left,t=Math\.max\(0,Math\.min\(e,i\)\),n=Math\.max\(0,Math\.min\(e,a\)\);b=o\.left\+\(t\+n\)\/2-d\/2;const s=o\.top\+r-10-u,l=o\.top\+c\+10;v=s>=g\?s:l<=f\?l:s\}else b=o\.left\+\(o\.right-o\.left-d\)\/2,v=g;s\.style\.left=`\$\{Math\.round\(Math\.min\(m,Math\.max\(p,b\)\)\)\}px`,s\.style\.top=`\$\{Math\.round\(Math\.min\(f,Math\.max\(g,v\)\)\)\}px`\}/,
    vars: {
      bar: 's',
      doc: 'a',
      container: 't',
      getChartEl: 'l',
      getBounds: 'et',
      fnName: 'F',
    },
  },
  {
    file: 'openalgo-charts.widget.standalone.js',
    appendCall: 'l.append(x.el,C,S,j,L,I,$(),P);',
    oldFnRe:
      /function G\(\)\{const e=c\(\);if\(null===e\|\|l\.hidden\)return;const o=w\(t,e\);let n=1\/0,i=-1\/0,r=1\/0,s=-1\/0;for\(const e of m\)for\(const t of a\.screenPoints\(e\)\?\?\[\]\)Number\.isFinite\(t\.x\)&&Number\.isFinite\(t\.y\)&&\(n=Math\.min\(n,t\.x\),i=Math\.max\(i,t\.x\),r=Math\.min\(r,t\.y\),s=Math\.max\(s,t\.y\)\);const d=l\.offsetWidth,u=l\.offsetHeight,p=o\.left\+6,h=Math\.max\(p,o\.right-6-d\),g=o\.top\+6,f=Math\.max\(g,o\.bottom-6-u\);let b,v;if\(Number\.isFinite\(n\)\)\{const e=o\.right-o\.left,t=Math\.max\(0,Math\.min\(e,n\)\),a=Math\.max\(0,Math\.min\(e,i\)\);b=o\.left\+\(t\+a\)\/2-d\/2;const l=o\.top\+r-10-u,c=o\.top\+s\+10;v=l>=g\?l:c<=f\?c:l\}else b=o\.left\+\(o\.right-o\.left-d\)\/2,v=g;l\.style\.left=`\$\{Math\.round\(Math\.min\(h,Math\.max\(p,b\)\)\)\}px`,l\.style\.top=`\$\{Math\.round\(Math\.min\(f,Math\.max\(g,v\)\)\)\}px`\}/,
    vars: {
      bar: 'l',
      doc: 'r',
      container: 't',
      getChartEl: 'c',
      getBounds: 'w',
      fnName: 'G',
    },
  },
]

const GRIP_CSS =
  '.oac-widget .oac-drawbar__grip { display: inline-flex; align-items: center; justify-content: center; padding: 0 4px; color: var(--oac-muted, #8b949e); cursor: grab; user-select: none; touch-action: none; border-radius: 5px; height: 24px; } ' +
  '.oac-widget .oac-drawbar__grip:hover { color: var(--oac-fg, #e6edf3); background: var(--oac-hover, rgba(255,255,255,0.06)); } ' +
  '.oac-widget .oac-drawbar.is-dragging, .oac-widget .oac-drawbar.is-dragging .oac-drawbar__grip { cursor: grabbing; } '

for (const spec of WIDGET_SPECS) {
  const filePath = path.join(distDir, spec.file)
  if (!fs.existsSync(filePath)) continue
  let content = fs.readFileSync(filePath, 'utf8')
  if (content.includes(DRAWBAR_MARKER)) {
    console.log(`[patch-openalgo-charts] ${spec.file}: fixed drawbar already patched`)
    continue
  }
  if (!spec.oldFnRe.test(content) || !content.includes(spec.appendCall)) {
    console.warn(`[patch-openalgo-charts] ${spec.file}: drawbar pattern not found`)
    continue
  }
  const { posHelper, gripSetup } = buildDrawbarSetup({
    ...spec.vars,
    appendCall: spec.appendCall,
  })
  content = content.replace(spec.appendCall, gripSetup)
  content = content.replace(spec.oldFnRe, posHelper)
  content = content.replace(
    '.oac-widget .oac-drawbar { ',
    `${GRIP_CSS}.oac-widget .oac-drawbar { `,
  )
  fs.writeFileSync(filePath, content, 'utf8')
  console.log(`[patch-openalgo-charts] ${spec.file}: patched draggable fixed drawbar`)
  patchedAny = true
}

if (patchedAny) {
  const viteCacheDir = path.resolve(__dirname, '../node_modules/.vite')
  if (fs.existsSync(viteCacheDir)) {
    fs.rmSync(viteCacheDir, { recursive: true, force: true })
    console.log('[patch-openalgo-charts] cleared node_modules/.vite cache')
  }
}
