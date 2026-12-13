/**
 * The internal, narrowly scoped page scripts the browser adapter uses for structural
 * inspection, geometry acquisition and element-resolved interaction.
 *
 * These are the only JavaScript the browser subsystem evaluates inside a page, and they are
 * never exposed as a public tool: the adapter composes a fixed script from validated bounds
 * and a validated filter shape, and the page answers with bounded JSON. No unrestricted
 * evaluation surface exists — the expressions below are built here, not supplied by callers.
 *
 * Scope of traversal:
 * - Ordinary light DOM elements.
 * - Custom elements (any tag; no allow-list).
 * - Recursively nested **open** Shadow DOM: `element.shadowRoot` is readable on open roots,
 *   so the walker descends into them and marks elements by their shadow depth.
 * - Slotted content: a `<slot>` element's `assignedNodes({flatten:true})` are the light-DOM
 *   children assigned into the slot; they are walked through the slot so slotted geometry is
 *   reachable, with duplicates suppressed (an element is visited once, at its first position).
 * - Same-origin frames: an `<iframe>` whose `contentDocument` is readable is walked into its
 *   documentElement; a cross-origin frame is skipped, never guessed.
 * - **Closed** Shadow DOM is not reachable from `Runtime.evaluate` (`shadowRoot` is null on a
 *   closed root). The adapter additionally runs a CDP DOM pierce surface (`DOM.getDocument` with
 *   `pierce: true`) as a secondary inspection route where the page-script walker cannot reach:
 *   whether this host's DOM agent exposes closed-root children is measured at runtime, never assumed.
 *
 * Element references: every inspected element is stamped with its issued `data-moriarty-ref`
 *   attribute at inspection time and carries a structural path — a list of descent steps from the
 *   document root (`child`, `shadow`, `slot`, `frame`) — and a fingerprint of its tag, id and text
 *   excerpt. Resolution checks the stamp first, then replays the path and compares the fingerprint,
 *   so a replacement node carrying the same tag and fingerprint is refused instead of silently
 *   authorized. The adapter issues an opaque `el-N` reference per element.
 */

/** One descent step of a structural path: how to reach the next node from the current one. */
export type ElementPathStep =
  | { op: "child"; i: number }
  | { op: "shadow" }
  | { op: "slot"; i: number }
  | { op: "frame" }

/** The filter shape one inspect call carries; every field optional and bounded before use. */
export interface InspectFilters {
  /** Case-insensitive substring match against the element's visible text. */
  text?: string
  /** A CSS selector matched against each visited element (`matches`, errors named). */
  selector?: string
  /** When true, only elements the page reports as interactive are returned. */
  interactive?: boolean
  /** When true, only elements the page reports as visible are returned. */
  visible?: boolean
}

/** The bounded configuration one inspection script is built from. Traversal depth, the traversal
 *  work budget and the returned result limit are three separate bounds: a targeted search can
 *  reach deeply nested application controls (depth and budget) while the returned set stays
 *  bounded (limit) and the inference context is never flooded. */
export interface InspectConfig {
  limit: number
  depth: number
  /** Maximum nodes the walker visits: the work budget, separate from depth and from the result limit. */
  budget: number
  /** The el-N number the first element recorded by this inspection will receive. */
  refBase: number
  maxText: number
  /** Bounding rectangles, content dimensions, padding, margins, font metrics and clipping. */
  geometry: boolean
  /** A bounded subset of relevant computed styles. */
  styles: boolean
  filters: InspectFilters
}

export const DEFAULT_INSPECT_LIMIT = 150
export const MAX_INSPECT_LIMIT = 500
export const DEFAULT_INSPECT_DEPTH = 10
/** A targeted search (any filter present) defaults deeper: deeply nested application controls
 *  are reachable without raising the limit, so the returned set stays bounded. */
export const TARGETED_DEFAULT_DEPTH = 24
export const MAX_INSPECT_DEPTH = 48
export const DEFAULT_INSPECT_BUDGET = 8000
export const MAX_INSPECT_BUDGET = 50000
export const MAX_INSPECT_TEXT_CHARS = 160
/** The computed styles the explicit styles option reports; bounded, never the full list. */
export const INSPECT_STYLE_KEYS = [
  "display", "position", "font-size", "font-weight", "color", "background-color",
  "border-radius", "cursor", "overflow", "width", "height", "transform", "opacity", "z-index"
] as const

/** The structural inspection script: walks the document, applies the filters, returns bounded JSON. */
export const inspectScript = (config: InspectConfig): string => {
  const cfg = JSON.stringify(config)
  return `(function(){
  var cfg=${cfg};
  var out=[];var truncated=false;var seen=new Set();var selectorError=null;var visited=0;var budgetExhausted=false;
  function kids(el){return Array.prototype.filter.call(el.childNodes,function(n){return n.nodeType===1});}
  function textOf(el){var t=(el.innerText||el.textContent||"").replace(/\\s+/g," ").trim();return t.length>cfg.maxText?t.slice(0,cfg.maxText):t;}
  function rectOf(el){var r=el.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};}
  function inViewport(r){return r.width>0&&r.height>0&&r.x<window.innerWidth&&r.y<window.innerHeight&&r.x+r.width>0&&r.y+r.height>0;}
  function visibleOf(el){var cs=window.getComputedStyle(el);if(cs.display==="none"||cs.visibility==="hidden"||parseFloat(cs.opacity)===0)return false;var r=el.getBoundingClientRect();return r.width>0&&r.height>0;}
  function interactiveOf(el){var tag=el.tagName.toLowerCase();if(["button","a","input","select","textarea","label","summary","option"].indexOf(tag)!==-1)return true;return el.hasAttribute("role")||el.hasAttribute("tabindex")||el.hasAttribute("contenteditable");}
  function disabledOf(el){return el.disabled===true||el.getAttribute("aria-disabled")==="true"||el.hasAttribute("disabled");}
  function fingerprintOf(el){return el.tagName+"|"+(el.id||"")+"|"+textOf(el).slice(0,40);}
  function clippedBy(el){
    var root=el.getRootNode();var node=el.parentNode||(root&&root.host?root.host:null);var hops=0;
  var styleKeys=${JSON.stringify(INSPECT_STYLE_KEYS)};
    while(node&&node.nodeType===1&&hops<40){
      var cs=window.getComputedStyle(node);
      if(cs.overflow!=="visible"||cs.overflowX!=="visible"||cs.overflowY!=="visible"){
        var r=el.getBoundingClientRect();var clipBottom=node.clientY+node.clientHeight;var clipRight=node.clientX+node.clientWidth;
        if(r.y+r.height>clipBottom+1||r.x+r.width>clipRight+1)return true;
      }
      node=node.parentNode;hops++;
    }
    return false;
  }
  function include(el,text){
    if(cfg.filters.text!==undefined&&text.toLowerCase().indexOf(String(cfg.filters.text).toLowerCase())===-1)return false;
    if(cfg.filters.selector!==undefined){try{if(!el.matches(cfg.filters.selector))return false;}catch(e){selectorError=selectorError||String((e&&e.message)||e);return false;}}
    if(cfg.filters.interactive===true&&!interactiveOf(el))return false;
    if(cfg.filters.visible===true&&!visibleOf(el))return false;
    return true;
  }
  function record(el,path,ctx){
    if(out.length>=cfg.limit){truncated=true;return;}
    var text=textOf(el);
    if(!include(el,text))return;
    var r=rectOf(el);
    var entry={tag:el.tagName.toLowerCase(),interactive:interactiveOf(el),disabled:disabledOf(el),visible:visibleOf(el),inViewport:inViewport(r),depth:ctx.depth,inShadow:ctx.inShadow,slotted:ctx.slotted===true,path:path,fingerprint:fingerprintOf(el),ref:"el-"+(cfg.refBase+out.length)};
    // The stamped reference is the element's identity at inspection time: a replacement node
    // carrying the same tag and fingerprint is refused at resolution instead of silently authorized.
    try{el.setAttribute("data-moriarty-ref",entry.ref);}catch(e){/* a frozen or read-only node keeps path+fingerprint identity only */}
    if(el.id)entry.id=el.id;
    var classes=(typeof el.className==="string"?el.className:"").split(/\\s+/).filter(Boolean).slice(0,3);
    if(classes.length)entry.classes=classes;
    if(text)entry.text=text;
    var role=el.getAttribute("role");if(role)entry.role=role;
    var label=el.getAttribute("aria-label");if(label)entry.ariaLabel=label.slice(0,80);
    if(el.shadowRoot)entry.hasOpenShadow=true;
    if(cfg.geometry){
      var cs=window.getComputedStyle(el);
      entry.geometry={rect:{x:r.x,y:r.y,width:r.width,height:r.height},content:{scrollWidth:el.scrollWidth,scrollHeight:el.scrollHeight,clientWidth:el.clientWidth,clientHeight:el.clientHeight},padding:{top:cs.paddingTop,right:cs.paddingRight,bottom:cs.paddingBottom,left:cs.paddingLeft},margin:{top:cs.marginTop,right:cs.marginRight,bottom:cs.marginBottom,left:cs.marginLeft},font:{size:cs.fontSize,weight:cs.fontWeight},overflow:cs.overflow,clipped:clippedBy(el)};
    }
    if(cfg.styles){
      var cs=window.getComputedStyle(el);var styles={};
      for(var k=0;k<styleKeys.length;k++){var key=styleKeys[k];styles[key]=cs.getPropertyValue(key);}
      entry.styles=styles;
    }
    out.push(entry);
  }
  function walk(el,depth,path,ctx){
    // The work budget bounds traversal independently of the returned limit: reaching the limit
    // truncates the answer, never the walk; the walk ends only at depth or budget.
    if(visited>=cfg.budget){budgetExhausted=true;return;}
    visited++;
    if(seen.has(el))return;
    seen.add(el);
    record(el,path,ctx);
    if(depth>=cfg.depth)return;
    var children=kids(el);
    for(var i=0;i<children.length;i++)walk(children[i],depth+1,path.concat([{op:"child",i:i}]),ctx);
    var root=el.shadowRoot;
    if(root){
      var shadowKids=kids(root);
      for(var j=0;j<shadowKids.length;j++)walk(shadowKids[j],depth+1,path.concat([{op:"shadow"},{op:"child",i:j}]),{depth:ctx.depth,inShadow:true,slotted:false});
    }
    if(el.tagName&&el.tagName.toLowerCase()==="slot"&&typeof el.assignedNodes==="function"){
      var assigned=el.assignedNodes({flatten:true});
      for(var s=0;s<assigned.length;s++){var node=assigned[s];if(node&&node.nodeType===1)walk(node,depth+1,path.concat([{op:"slot",i:s}]),ctx);}
    }
    if(el.tagName&&el.tagName.toLowerCase()==="iframe"){
      try{var doc=el.contentDocument;if(doc&&doc.documentElement)walk(doc.documentElement,depth+1,path.concat([{op:"frame"}]),ctx);}catch(e){/* cross-origin: skipped, never guessed */}
    }
  }
  if(document.documentElement)walk(document.documentElement,0,[],{depth:0,inShadow:false,slotted:false});
  return JSON.stringify({url:location.href,title:document.title,viewport:{width:window.innerWidth,height:window.innerHeight,devicePixelRatio:window.devicePixelRatio},elements:out,truncated:truncated,selectorError:selectorError,visited:visited,budgetExhausted:budgetExhausted});
})()`
}

/** The narrowly scoped live-viewport measurement used for capture geometry. */
export const viewportMetricsScript = (): string =>
  `(function(){var vv=window.visualViewport;return JSON.stringify({width:window.innerWidth,height:window.innerHeight,devicePixelRatio:window.devicePixelRatio,scrollX:window.scrollX||0,scrollY:window.scrollY||0,visualViewport:vv?{width:vv.width,height:vv.height,x:vv.x,y:vv.y,scale:vv.scale}:null});})()`

/** The target one element reference resolves to: the stamped reference, the structural path and
 *  its fingerprint. The stamp is the primary identity check; the path and fingerprint corroborate. */
export interface ResolveTarget {
  ref: string
  path: ElementPathStep[]
  fingerprint: string
  /** The document URL the reference was inspected at; a different URL means navigation. */
  url: string
  tag: string
}

/** The narrowly scoped bench telemetry probe: the deterministic measurement channel calibration
 *  reads on the bundled test bench. Never a public evaluation surface: a fixed script only. */
export const benchProbeScript = (): string =>
  `(function(){if(typeof window.__bench==="undefined"||!window.__bench||typeof window.__bench.targets!=="function")return JSON.stringify({ready:false});var t=window.__bench.targets();return JSON.stringify({ready:true,targets:t.slice(0,12),viewport:{width:window.innerWidth,height:window.innerHeight,dpr:window.devicePixelRatio}});})()`

/** The narrowly scoped bench telemetry read-back: the most recent recorded click and its coordinate. */
export const benchTraceScript = (): string =>
  `(function(){if(typeof window.__bench==="undefined"||!window.__bench||typeof window.__bench.report!=="function")return JSON.stringify({ready:false});var r=window.__bench.report();var tr=r.trace||[];var last=null;for(var i=0;i<tr.length;i++){if(tr[i].kind==="click"){last=tr[i];break;}}return JSON.stringify({ready:true,lastClick:last,viewport:r.viewport});})()`


/** The narrowly scoped hit-test at one validated point: what the page actually reports there.
 *  The coordinates are embedded only after the adapter has validated them as finite numbers; this
 *  is a fixed script shape, never a caller-supplied expression. */
export const hitTestScript = (x: number, y: number): string =>
  `(function(){var el=document.elementFromPoint(${x},${y});return JSON.stringify({found:el!==null,tag:el&&el.tagName?el.tagName.toLowerCase():null});})()`
/** The element-resolution script: replays the structural path, validates the fingerprint,
 * recomputes current geometry, scrolls into view explicitly when needed, selects a valid
 * exposed point and hit-tests it. Returns bounded JSON; never invokes application handlers. */
export const elementResolveScript = (target: ResolveTarget): string => {
  const t = JSON.stringify(target)
  return `(function(){
  var t=${t};
  function fail(reason,detail){return JSON.stringify({ok:false,reason:reason,detail:detail||""});}
  if(location.href!==t.url)return fail("navigation","the document is now "+location.href+"; the element was inspected at "+t.url);
  // The replay starts where the walker starts: the walker records documentElement with an empty
  // path, so child steps are relative to documentElement's children. Starting at document would
  // be off by the documentElement step and refuse every element below the document root.
  var node=document.documentElement;
  for(var s=0;s<t.path.length;s++){
    var step=t.path[s];var next=null;
    if(step.op==="child"){var children=Array.prototype.filter.call(node.childNodes,function(n){return n.nodeType===1});next=children[step.i]||null;}
    else if(step.op==="shadow"){next=node.shadowRoot||null;}
    else if(step.op==="slot"){var assigned=typeof node.assignedNodes==="function"?node.assignedNodes({flatten:true}):[];next=assigned[step.i]||null;}
    else if(step.op==="frame"){try{var doc=node.contentDocument;next=doc&&doc.documentElement?doc.documentElement:null;}catch(e){next=null;}}
    if(!next||next.nodeType!==1)return fail("missing","the structural path no longer resolves at step "+s+(step.op==="shadow"?" (a closed shadow root is not reachable from this surface)":""));
    node=next;
  }
  var el=node;
  // The stamped reference is checked before anything else: a node that was replaced, re-created
  // or re-stamped carries a different stamp, and the reference refuses instead of resolving to it.
  var stamped=el.getAttribute?el.getAttribute("data-moriarty-ref"):null;
  if(stamped!==t.ref)return fail("replaced","the element at that position no longer carries the inspected reference stamp (it is "+(stamped||"unmarked")+"); the inspected element was replaced or the document was rebuilt");
  var text=(el.innerText||el.textContent||"").replace(/\\s+/g," ").trim().slice(0,40);
  var fp=el.tagName+"|"+(el.id||"")+"|"+text;
  if(fp!==t.fingerprint)return fail("replaced","the element at that position is no longer the inspected one");
  var cs=window.getComputedStyle(el);
  if(el.disabled===true||el.getAttribute("aria-disabled")==="true"||el.hasAttribute("disabled"))return fail("disabled","the element reports a disabled state; it cannot receive interaction");
  var vw=window.innerWidth,vh=window.innerHeight;
  function intersects(r){return r.width>0&&r.height>0&&r.x<vw&&r.y<vh&&r.x+r.width>0&&r.y+r.height>0;}
  var r=el.getBoundingClientRect();
  var scrolled=false;
  if(!intersects(r)||cs.display==="none"||cs.visibility==="hidden"){
    // Explicit scroll into view: only the containers that hold the element move; no navigation,
    // no unrelated container, and focus is never taken.
    try{el.scrollIntoView({block:"center",inline:"center"});scrolled=true;}catch(e){}
    r=el.getBoundingClientRect();
  }
  if(cs.display==="none"||cs.visibility==="hidden"||parseFloat(cs.opacity)===0||r.width<=0||r.height<=0)return fail("invisible","the element reports no visible geometry after scrolling into view");
  if(!intersects(r))return fail("offscreen","the element still does not intersect the viewport after scrolling into view");
  function hitsSelf(x,y){
    var hit=document.elementFromPoint(x,y);
    if(!hit)return false;
    if(hit===el)return true;
    if(typeof el.contains==="function"&&el.contains(hit))return true;
    var path=typeof hit.composedPath==="function"?hit.composedPath():[];
    return path.indexOf(el)!==-1;
  }
  var inView=function(x,y){return x>=1&&y>=1&&x<=vw-1&&y<=vh-1;};
  var candidates=[];
  candidates.push({x:r.x+r.width/2,y:r.y+r.height/2});
  var fractions=[0.25,0.5,0.75];
  for(var fy=0;fy<fractions.length;fy++)for(var fx=0;fx<fractions.length;fx++)candidates.push({x:r.x+r.width*fractions[fx],y:r.y+r.height*fractions[fy]});
  var inset=Math.min(6,r.width/4,r.height/4);
  candidates.push({x:r.x+inset,y:r.y+inset},{x:r.x+r.width-inset,y:r.y+r.height-inset},{x:r.x+r.width-inset,y:r.y+inset},{x:r.x+inset,y:r.y+r.height-inset});
  for(var c=0;c<candidates.length;c++){
    var x=candidates[c].x,y=candidates[c].y;
    if(!inView(x,y))continue;
    if(hitsSelf(x,y))return JSON.stringify({ok:true,x:x,y:y,scrolled:scrolled,rect:{x:r.x,y:r.y,width:r.width,height:r.height}});
  }
  return fail("obscured","no point of the element is exposed to hit-testing at its current position; something overlaps or clips it");
})()`
}