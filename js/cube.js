/**
 * JOEL FLOWSTACK — cube.js
 * ------------------------------------------------------------------
 * A 26-piece Rubik's cube (hollow center, like a real cube) rendered
 * in glossy black/charcoal checkerboard — matching the studio-black
 * reference video. Two modes, chosen automatically per page:
 *
 *   PORTAL MODE  (#scroll-hero present, i.e. index.html)
 *     Scroll drives one continuous animation: tumble -> zoom -> lock
 *     face-forward. Once locked, the 8 outer front tiles become
 *     clickable nav squares; the center front tile shows a small
 *     nested decorative mini-cube. Clicking a tile scatters all 26
 *     pieces outward, then navigates.
 *
 *   DECORATIVE MODE  (#cube-canvas present, no #scroll-hero)
 *     Same engine, same materials, gentle idle tumble + mouse
 *     parallax. No nav behaviour.
 *
 * ARCHITECTURE — READ BEFORE EDITING
 *   The scroll-driven animation is fully STATELESS: every rotation,
 *   camera, and opacity value is recomputed from scratch each frame
 *   from `elapsed` (clock time) and `P` (scroll progress 0..1) using
 *   smoothstep/easing. Nothing is incrementally integrated frame to
 *   frame. This was a deliberate rewrite of an earlier phase-machine
 *   version that desynced; do not reintroduce mutable "current angle"
 *   state for the scroll animation.
 *
 *   The BOOT-SOLVE fly-in is the one place with real state (each
 *   piece's home/scattered position + a start timestamp), because it
 *   only runs once. Its easing (easeOutBack) legitimately overshoots
 *   past 1.0 before settling — do NOT clamp the eased output to 1,
 *   only clamp the time fraction that feeds into it. A hard final
 *   snap-to-exact-position runs once the timer passes duration, to
 *   kill any float drift.
 * ------------------------------------------------------------------
 */

import * as THREE from "three";

(function () {
  "use strict";

  const canvas = document.getElementById("cube-canvas");
  if (!canvas) {
    console.warn("[cube.js] no #cube-canvas on this page — skipping.");
    return;
  }
  if (!window.WebGLRenderingContext) {
    showFallback("This browser doesn't support WebGL, so the 3D cube can't render here. Everything else on the site still works.");
    return;
  }

  const heroEl = document.getElementById("scroll-hero");
  const PORTAL_MODE = !!heroEl;

  const NAV_ITEMS = [
    { key: "home",      label: "Home",      href: "home" },
    { key: "about",     label: "About",     href: "about" },
    { key: "services",  label: "Services",  href: "services" },
    { key: "portfolio", label: "Portfolio", href: "portfolio" },
    { key: "blog",      label: "Blog",      href: "blog" },
    { key: "contact",   label: "Contact",   href: "contact" },
    { key: "youtube",   label: "YouTube",   href: "https://youtube.com/@joelflowstack" },
    { key: "tiktok",    label: "TikTok",    href: "https://tiktok.com/@joelflowstack" },
  ];
  // Grid positions (x,y) on the front face (z = +1), in reading order
  // matching NAV_ITEMS above, skipping the center (0,0) which gets
  // the decorative mini-cube instead of a nav link.
  const FRONT_GRID = [
    [-1, 1], [0, 1], [1, 1],
    [-1, 0],         [1, 0],
    [-1,-1], [0,-1], [1,-1],
  ];

  const CONFIG = {
    pieceSize: 0.94,
    gap: 0.06,
    tileColorA: 0x0c0c0d,   // near-black checker square
    tileColorB: 0x1c1d20,   // charcoal checker square
    plasticColor: 0x030303,
    clearcoat: 1.0,
    clearcoatRoughness: 0.18,
    roughness: 0.32,
    metalness: 0.08,
    bootDuration: 1.5,      // seconds
    scatterDuration: 0.75,  // seconds
    clickPulseDuration: 170, // ms — brief "confirmed" flash before scatter begins
    lockFitMargin: 1.42,    // headroom so the 3x3 grid never touches the viewport edge when locked — was clipping top/bottom at 1.22
  };
  const GRID_SPAN = 3 * (CONFIG.pieceSize + CONFIG.gap); // full width/height of the 3x3 front face
  const LOCK_START = 0.32; // tumble ends, easing into lock begins
  const LOCK_POINT = 0.55; // fully locked + interactive from here to P=1 — a long, deliberate dwell

  let lockedCameraZ = 6; // recomputed from viewport + FOV in onResize()/init(), not a magic number

  let renderer, scene, camera, cubeGroup, shadowCatcher;
  let hoveredNavIndex = -1;
  let keyboardNavIndex = -1; // -1 = no keyboard selection; mouse movement clears it back
  let pointerPixel = { x: -9999, y: -9999 };
  let pointerMoved = true; // starts true so the first frame still resolves hover state correctly
  let clickPulsePiece = null;
  let clickPulseStart = 0;
  let floatingGlass = null;
  let nebulaMesh = null;
  let nebulaBaseX = 0;
  let nebulaBaseY = 0;
  // Draw-call batching: each piece's 6 faces used to be 6 separate draw calls
  // (26 pieces x 6 = ~156 per frame). Now every piece is an INVISIBLE proxy mesh
  // that still owns the animated transform + raycasting, and the visible faces
  // are drawn by a handful of InstancedMeshes (one per material x face slot,
  // ~20 draws total). See buildPieces() and syncFaceInstances().
  let faceBatches = []; // [{im: InstancedMesh, pieces: piece[]}]
  let pieces = []; // {mesh, grid:{x,y,z}, home:Vector3, scattered:Vector3, delay:number, isFrontOuter:bool, navIndex:number}
  let navMeshesCache = []; // pieces[].isNavTile never changes after buildPieces(), so this is computed once instead of filter+map on every raycast (was happening every animation frame in updateTileHover)
  let clock = new THREE.Clock();
  let raycaster = new THREE.Raycaster();
  let pointer = new THREE.Vector2();
  let mouseTargetX = 0, mouseTargetY = 0, mouseCurX = 0, mouseCurY = 0;
  let bootStart = null;
  let bootDone = false;
  let scatterActive = false;
  let scatterStart = 0;
  let scatterTargetHref = null;
  let scrollP = 0; // 0..1, updated on scroll (portal mode only)
  let scrollDirty = true; // set on scroll, consumed once per rendered frame in animate() — see onScroll
  let pinStageEl = null; // cached in init(), avoids a querySelector on every scroll event
  let cornerGlowShown = false; // one-time latch — see the corner-glow fade-in trigger in updatePortalFrame
  // ---- Render-loop gating ----
  // Declared up here (not next to the functions that use them) for the same
  // reason rafPaused used to be: animate() runs for the first time before
  // later `let`s are reached, and touching one then is a TDZ ReferenceError.
  //   rafId      id of the ONE queued animation frame (0 = none queued). The
  //              loop is only ever (re)started through syncLoop(), which
  //              refuses to queue a second frame while one is pending — so
  //              two loops can never run at once.
  //   docVisible tab visibility (document.hidden)
  //   inViewport whether the 3D scene can currently be seen — see
  //              initVisibilityObserver()
  let rafId = 0;
  let docVisible = !document.hidden;
  let inViewport = true;
  // ---- Frame timing ----
  // frameScale = time since the last RENDERED frame, in 60Hz-frame units.
  // Everything that used to advance "per frame" is scaled by it (or by the
  // k* easing factors derived from it), so motion speed depends on time, not on
  // how often frames happen — required once frames can be paced or slow.
  // At a steady 60fps frameScale is 1 and the maths is exactly what it was.
  let lastRenderAt = 0;
  let frameScale = 1;
  let kMouse = 0.06, kHover = 0.25, kScatter = 0.2;
  // Adaptive pacing (reduced-effects mode only): when frames are measurably
  // expensive on the main thread (software WebGL, very weak CPUs — a GPU-backed
  // device returns from render() almost instantly and never trips this), wait
  // roughly one frame-cost between renders so the main thread keeps idle gaps
  // for input, scrolling and the browser's own work instead of back-to-back
  // long tasks. Full mode is never paced.
  //
  // "Cost" is NOT just the time inside this callback: with software WebGL the
  // draw calls only queue work, and the main thread then blocks AFTER the
  // callback returns (profiled: ~0.8s per frame while JavaScript was <10% of
  // it). So cost = time in the callback + how late the next tick arrives.
  //
  // While the visitor is interacting (scroll/pointer/keys/click), render about
  // every `cost` (<=~50% duty). With no input for a moment and nothing but
  // ambient drift on screen, space frames further apart (~20% duty) — on a
  // device that already manages only a few frames per second that is barely
  // perceptible, and it frees the main thread for everything else.
  const PACE_ABOVE_MS = 100;  // smoothed cost above which pacing starts
  const PACE_ACTIVE_FACTOR = 1;
  const PACE_IDLE_FACTOR = 4;
  const PACE_MAX_ACTIVE_MS = 600;
  const PACE_MAX_IDLE_MS = 1200;
  const PACE_MAX_BOOT_MS = 300; // while the intro is still playing, keep the progress bar moving
  // Moderately expensive frames (profiled: ~30ms each on a software renderer) are
  // not "long tasks", but back to back they keep the main thread ~100% busy. When
  // the visitor is IDLE and frames cost more than this, ambient animation renders
  // at about half rate (factor 2) — a barely visible change for drifting shards —
  // so the main thread has room for everything else. Active interaction is only
  // paced by the heavier rule above (cost > PACE_ABOVE_MS).
  const PACE_IDLE_ABOVE_MS = 24;
  const PACE_IDLE_LIGHT_FACTOR = 2;
  // Early downgrade (Auto only): do not wait several seconds of fps windows when
  // frames are plainly unaffordable. Three consecutive rendered frames that each
  // cost > EARLY_SLOW_MS (after the first two, which include one-off shader
  // compilation) means this device cannot run full effects — a real GPU-backed
  // machine renders these frames in a few ms and never gets near this. Explicit
  // Full ("high") is never touched: fxMode must be "auto".
  const EARLY_SLOW_MS = 120;
  let costSamples = 0;
  let slowStreak = 0;
  const IDLE_AFTER_MS = 1500;  // no input for this long = idle
  let frameCostEma = 0;
  let paceGapMs = 0;
  let lastWorkEnd = 0;         // when the last rendered frame's callback finished
  let lastWorkMs = 0;          // ...and how long that callback ran
  let lastInputAt = 0;
  // Perf-stats overlay state (see toggleStats/updateStats further down). Declared
  // here, not next to those functions: animate() calls updateStats() on its very
  // first run, which happens before execution reaches that later point in the
  // file, so these must already be initialized or that first call throws a
  // temporal-dead-zone ReferenceError (which surfaced as the false "3D cube
  // failed to load" box, even though every later frame rendered fine).
  let statsEl = null;
  let statsVisible = false;
  let statsFrameCount = 0;
  let statsLastUpdate = 0;
  let isMobile = window.innerWidth < 760; // viewport-width guess — kept for onResize's own pixel-ratio recompute

  // `lowFX` is what every rendering-cost trim below actually checks
  // (antialiasing, pixel ratio, clearcoat, shard count, render rate) —
  // this used to just BE `isMobile`, which correctly caught phones but
  // completely missed any wide-screen device with a weak GPU (a
  // Chromebook's integrated graphics, an older laptop): those got full
  // desktop settings and full lag, with no way to tell the site to back
  // off. `lowFX` starts from that same isMobile guess but can also be
  // set explicitly (a stored preference, read by the toggle control in
  // shared.js) or flipped on automatically at runtime if this specific
  // device measures sustained low framerate — see monitorPerformance().
  const FX_KEY = "flow-fx-mode"; // "auto" | "high" | "low" — shared.js's toggle control reads/writes the same key
  function getFxMode() {
    try { return localStorage.getItem(FX_KEY) || "auto"; } catch { return "auto"; }
  }
  let fxMode = getFxMode();
  // A software rasteriser (SwiftShader, llvmpipe, Windows' basic driver, or a
  // GPU the browser has blocklisted) renders every WebGL pixel on the CPU, so
  // full effects can't run smoothly there no matter what — start those
  // devices in reduced mode from the very first frame instead of letting them
  // struggle for several seconds first. Only consulted in "auto": an explicit
  // Full choice is always honoured. Re-applied on resize (see onResize) so a
  // window resize can't silently flip it back off.
  function detectSoftwareRenderer() {
    try {
      const c = document.createElement("canvas");
      const gl = c.getContext("webgl") || c.getContext("experimental-webgl");
      if (!gl) return false;
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "";
      const lose = gl.getExtension("WEBGL_lose_context");
      if (lose) lose.loseContext(); // release the probe context immediately
      return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
    } catch (e) {
      return false;
    }
  }
  const softwareGL = fxMode === "auto" && detectSoftwareRenderer();
  // Software rasterisation cost scales with pixel count, so those devices also
  // render at 1x instead of the 1.5x reduced-mode ratio.
  const pixelRatioCapFor = (low) => (low ? (softwareGL ? 1 : 1.5) : 1.75);
  let lowFX = fxMode === "low" ? true : fxMode === "high" ? false : (isMobile || softwareGL);
  if (softwareGL) {
    // Silent (no toast) — nothing "happened" to the visitor; this is just the
    // starting point. Lets shared.js match its own reduced-mode CSS/transition.
    window.dispatchEvent(new CustomEvent("flow:fx-low", { detail: { reason: "software" } }));
  }

  // Runtime framerate watch — only active while fxMode is "auto" and
  // still on full effects. Measures real, sustained framerate (not a
  // device/screen-size guess) over a few rolling windows; if it's
  // consistently poor, this is a device where lowFX SHOULD have been on
  // from the start but the viewport-width guess couldn't tell (a
  // Chromebook or older laptop with a normal-width screen but a weak
  // GPU, for instance). Saves the same preference the manual toggle
  // uses and applies the reduced settings to the LIVE scene — no page
  // reload (a reload during loading is itself costly and put the page
  // through a second boot). See applyLowFXNow() for exactly which settings
  // can be changed in place; antialiasing can't, so that one takes effect
  // on the next page load, which already starts in reduced mode because
  // the preference is saved.
  let fxCheckStartElapsed = null;
  let fxCheckFrameCount = 0;
  let fxBadWindows = 0;
  const FX_CHECK_WINDOW = 2.5; // seconds per sample window
  const FX_FPS_THRESHOLD = 35;
  const FX_BAD_WINDOWS_NEEDED = 2; // ~5s of sustained struggle before acting — avoids reacting to one brief hiccup

  function monitorPerformance(elapsed) {
    if (fxMode !== "auto" || lowFX || !bootDone) return;
    if (fxCheckStartElapsed === null) { fxCheckStartElapsed = elapsed; fxCheckFrameCount = 0; return; }
    fxCheckFrameCount++;
    const windowElapsed = elapsed - fxCheckStartElapsed;
    if (windowElapsed < FX_CHECK_WINDOW) return;

    const avgFps = fxCheckFrameCount / windowElapsed;
    if (avgFps < FX_FPS_THRESHOLD) {
      fxBadWindows++;
      if (fxBadWindows >= FX_BAD_WINDOWS_NEEDED) {
        downgradeToLowFX();
        return;
      }
    } else {
      fxBadWindows = 0; // any good window resets the streak — only sustained trouble triggers this
    }
    fxCheckStartElapsed = elapsed;
    fxCheckFrameCount = 0;
  }
  // Auto-downgrade, no reload. fxMode becomes "low" first so the monitor above
  // stops and onResize can't flip lowFX back; the saved preference makes every
  // later page start reduced from its first frame (and is what keeps this a
  // one-time event — there is nothing left to downgrade, so no loop is
  // possible). shared.js listens for the event to update the effects pill,
  // the reduced-glass CSS and the one-time notice.
  function downgradeToLowFX() {
    fxMode = "low";
    try { localStorage.setItem(FX_KEY, "low"); } catch {}
    applyLowFXNow();
    window.dispatchEvent(new CustomEvent("flow:fx-low", { detail: { reason: "fps" } }));
  }

  // Applies, to the already-built scene, every reduced-effects setting that
  // CAN be changed in place:
  //   pixel ratio  renderer.setPixelRatio — takes effect immediately
  //   clearcoat    zeroed on every physical material + needsUpdate, which makes
  //                three.js recompile those shaders without the clearcoat term
  //   shards       the extra glass shards are removed (to the same counts
  //                buildFloatingGlass uses when lowFX is set at creation)
  //   env map      the reflection map is released (portal page only)
  // NOT possible in place: antialiasing (MSAA is a context attribute fixed when
  // the WebGL context is created). That is the one setting that waits for the
  // next load.
  function applyLowFXNow() {
    lowFX = true;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, pixelRatioCapFor(true)));

    const mats = new Set();
    scene.traverse((o) => {
      if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => mats.add(m));
    });
    Object.keys(plasticMatCache).forEach((k) => mats.add(plasticMatCache[k]));
    if (blackFaceMatCache) mats.add(blackFaceMatCache);
    mats.forEach((m) => {
      if (m.isMeshPhysicalMaterial && m.clearcoat > 0) {
        m.clearcoat = 0;
        m.needsUpdate = true;
      }
    });

    if (floatingGlass) {
      const keep = PORTAL_MODE ? 11 : 6;
      while (floatingGlass.length > keep) {
        const shard = floatingGlass.pop();
        scene.remove(shard);
        shard.material.dispose();
      }
    }

    if (scene.environment) {
      scene.environment.dispose();
      scene.environment = null;
    }
  }
  let checkerTexCache = {}; // keyed by parity (0/1) — see makeCheckerTexture
  let plasticMatCache = {}; // keyed by parity (0/1) — see makePlasticMaterial
  let blackFaceMatCache = null; // single shared instance — see makeBlackFaceMaterial
  // Cursor reach for the floating glass shards, in the same rough world
  // units the shards live in — see updateFloatingGlass. Declared here
  // (not next to updateFloatingGlass further down) for the same reason
  // as rafPaused above: animate() runs for the first time long before
  // this point in the file is reached in source order, so anything it
  // references has to already be initialized up here, not just above
  // the function that happens to use it.
  const SHARD_REPEL_RADIUS = 2.3;
  const SHARD_REPEL_STRENGTH = 1.15;

  try {
    init();
    animate();
  } catch (err) {
    console.error("[cube.js] failed to initialize:", err);
    showFallback("The 3D cube failed to load (see console for details). Everything else on the site still works.");
  }

  function showFallback(msg) {
    const note = document.createElement("div");
    note.textContent = msg;
    note.style.cssText =
      "position:fixed;bottom:16px;left:16px;z-index:9999;max-width:320px;" +
      "background:#0a0a0b;color:#ccc;border:1px solid #38393e;" +
      "border-radius:4px;padding:12px 14px;font:12.5px/1.4 monospace;";
    document.body.appendChild(note);
    console.warn("[cube.js]", msg);
  }

  // ---------------------------------------------------------------
  // INIT
  // ---------------------------------------------------------------
  function init() {
    // MSAA (antialias) has a genuine fill-rate cost, and buys very little
    // on a phone screen where pixel density is already doing most of the
    // smoothing anti-aliasing would — off on mobile, on for desktop.
    renderer = new THREE.WebGLRenderer({ canvas, antialias: !lowFX, alpha: false });
    // Mobile GPUs push a lot fewer pixels/sec than desktop — capping the
    // ratio lower keeps this smooth on weaker devices. Was 1.3, bumped to
    // 1.5 after reports of visible softness/low-res look on higher-DPI
    // phones — 1.5 is still a real saving over the full 1.75 without
    // looking noticeably blurry.
    const pixelRatioCap = pixelRatioCapFor(lowFX);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, pixelRatioCap));
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;

    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x030304); // opaque — was transparent, which bled the page's blue gradient through as a visible seam once that gradient was introduced

    camera = new THREE.PerspectiveCamera(34, window.innerWidth / window.innerHeight, 0.1, 100);
    camera.position.set(0, 0.2, PORTAL_MODE ? 11 : 6.2);

    scene.add(new THREE.AmbientLight(0xcabaf0, 0.5)); // soft lavender tint instead of flat white — picks up the nebula's palette

    // single sharp specular key light, matching the reference video —
    // kept close to neutral white since this is the "obsidian, one hard
    // highlight" identity the cube was originally built around; too much
    // color here and it stops reading as obsidian at all.
    const key = new THREE.DirectionalLight(0xf3edff, 3.2);
    key.position.set(4, 6, 6.5);
    scene.add(key);

    // Fill leans purple, rim leans blue — together they echo the two
    // dominant tones actually present in the nebula backdrop, rather than
    // lighting the cube as if that backdrop weren't there.
    const fill = new THREE.DirectionalLight(0x9b6bd1, 0.55);
    fill.position.set(-5, -2, 3);
    scene.add(fill);

    const rim = new THREE.DirectionalLight(0x5aa8e6, 0.85);
    rim.position.set(-2, 3, -6);
    scene.add(rim);

    cubeGroup = new THREE.Group();
    scene.add(cubeGroup);

    buildPieces();
    navMeshesCache = pieces.filter(p => p.isNavTile).map(p => p.mesh);
    buildShadowCatcher();
    buildNebulaBackdrop();
    buildFloatingGlass();

    lockedCameraZ = computeLockedCameraZ();

    if (PORTAL_MODE) {
      // Edge light is now a static CSS glow (see #scroll-hero .pin-stage
      // in global.css) instead of an animated SVG perimeter sweep — that
      // sweep called getPointAtLength() and multiple setAttribute() calls
      // every single frame, a real and entirely avoidable cost for a
      // decorative element. A static corner glow costs nothing per frame.
      pinStageEl = document.querySelector("#scroll-hero .pin-stage");
      window.addEventListener("scroll", onScroll, { passive: true });
      onScroll();
      canvas.addEventListener("pointerdown", onPortalClick);
      canvas.addEventListener("pointermove", onPortalPointerMove);
      canvas.style.cursor = "default";
      window.addEventListener("keydown", onPortalKeydown);
    }

    window.addEventListener("mousemove", onMouseMove, { passive: true });
    window.addEventListener("resize", onResize);

    bootStart = performance.now();
    initVisibilityObserver();

    // Two halves of the same fix, both about WebGL context accumulation:
    //
    // 1) pagehide: as soon as this page might be going into the browser's
    //    back-forward cache (bfcache), proactively release the WebGL
    //    context. Every page here creates its own THREE.WebGLRenderer;
    //    browsers cap how many live contexts a tab can hold (commonly
    //    ~16), and bfcache keeping several previous pages alive in memory
    //    burns through that budget fast. Releasing it here means a
    //    bfcached copy of this page holds zero GPU resources while it's
    //    not being looked at.
    //
    // 2) pageshow with persisted=true: this page is being restored FROM
    //    bfcache, meaning its WebGL context is the one we just released
    //    in step 1 — it's dead and can't be resurrected. Rather than try
    //    to cleverly reinitialize Three.js in place (real risk of leaked
    //    listeners or duplicate scenes), force a clean reload — the cube
    //    boots fresh, exactly like a normal first visit, and any
    //    scattered-mid-navigation state is moot because nothing carries
    //    over from a reload.
    window.addEventListener("pagehide", () => {
      try { renderer.dispose(); renderer.forceContextLoss(); } catch (e) { /* already gone — fine */ }
    });
    window.addEventListener("pageshow", (e) => {
      if (!e.persisted) return;
      window.location.reload();
    });
  }

  // ---------------------------------------------------------------
  // GEOMETRY / MATERIALS
  // ---------------------------------------------------------------
  function makeCheckerTexture(seedOffset) {
    // The checker pattern only ever depends on seedOffset's PARITY
    // (isA = (x+y+seedOffset) % 2) — every even seedOffset and every odd
    // seedOffset produces pixel-for-pixel the same 256x256 canvas. Despite
    // that, this used to be called with a dozen+ distinct seedOffset
    // values across the 26 pieces, generating that many separate
    // <canvas> elements + GPU texture uploads for only 2 actually-unique
    // results. Caching by parity cuts that to 2 real textures, and lets
    // every matching face share the exact same texture object — which
    // also lets the renderer batch those faces instead of rebinding a
    // "new" (but visually identical) texture between them.
    const parity = ((seedOffset % 2) + 2) % 2;
    if (checkerTexCache[parity]) return checkerTexCache[parity];

    const size = 256;
    const c = document.createElement("canvas");
    c.width = c.height = size;
    const ctx = c.getContext("2d");
    const squares = 4;
    const step = size / squares;
    for (let y = 0; y < squares; y++) {
      for (let x = 0; x < squares; x++) {
        const isA = (x + y + parity) % 2 === 0;
        ctx.fillStyle = isA ? "#0c0c0d" : "#1c1d20";
        ctx.fillRect(x * step, y * step, step, step);
      }
    }
    // subtle vignette for depth
    const grad = ctx.createRadialGradient(size/2, size/2, size*0.1, size/2, size/2, size*0.7);
    grad.addColorStop(0, "rgba(255,255,255,0.04)");
    grad.addColorStop(1, "rgba(0,0,0,0.25)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    checkerTexCache[parity] = tex;
    return tex;
  }

  function makePlasticMaterial(seedOffset) {
    // Every call uses identical roughness/metalness/clearcoat — the only
    // thing that ever varies is which of the 2 checker textures it gets
    // (see makeCheckerTexture above), so the material itself is cached by
    // that same parity and reused wholesale, not just its texture. Fewer
    // distinct Material objects means fewer shader/uniform rebinds
    // between draw calls, which is the more expensive part on mobile GPUs.
    const parity = ((seedOffset % 2) + 2) % 2;
    if (plasticMatCache[parity]) return plasticMatCache[parity];
    const mat = new THREE.MeshPhysicalMaterial({
      map: makeCheckerTexture(parity),
      color: 0xffffff,
      roughness: CONFIG.roughness,
      metalness: CONFIG.metalness,
      // Clearcoat is the single most expensive term in this shader (a full
      // extra specular BRDF evaluation per light, per pixel) — worth its
      // keep on desktop for the glossy plastic look, but real cost on
      // mobile GPUs multiplied across every face of all 26 pieces, every
      // frame. Dropping it there is the highest-impact single change for
      // mobile smoothness; roughness/metalness (cheap either way) stay so
      // the material doesn't just look flat-gray without it.
      clearcoat: lowFX ? 0 : CONFIG.clearcoat,
      clearcoatRoughness: CONFIG.clearcoatRoughness,
    });
    plasticMatCache[parity] = mat;
    return mat;
  }

  function makeBlackFaceMaterial() {
    // Fully static — same params every single call, no texture — so
    // this is the simplest possible case for sharing one instance across
    // every inner/hidden face on every piece instead of creating a new
    // (identical) material per face.
    if (blackFaceMatCache) return blackFaceMatCache;
    blackFaceMatCache = new THREE.MeshPhysicalMaterial({
      color: CONFIG.plasticColor,
      roughness: 0.55,
      metalness: 0.05,
      clearcoat: lowFX ? 0 : 0.6,
      clearcoatRoughness: 0.3,
    });
    return blackFaceMatCache;
  }

  function makeLabelMaterial(text) {
    const size = 256;
    const c = document.createElement("canvas");
    c.width = c.height = size;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#0c0c0d";
    ctx.fillRect(0, 0, size, size);
    ctx.strokeStyle = "rgba(255,255,255,0.15)";
    ctx.lineWidth = 4;
    ctx.strokeRect(10, 10, size - 20, size - 20);
    ctx.fillStyle = "#e9e9e8";
    ctx.font = "600 26px 'IBM Plex Mono', monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    // wrap long labels onto two lines if needed
    if (text.length > 8) {
      ctx.font = "600 22px 'IBM Plex Mono', monospace";
    }
    ctx.fillText(text.toUpperCase(), size / 2, size / 2);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return new THREE.MeshPhysicalMaterial({
      map: tex, color: 0xffffff,
      roughness: CONFIG.roughness, metalness: CONFIG.metalness,
      clearcoat: lowFX ? 0 : CONFIG.clearcoat, clearcoatRoughness: CONFIG.clearcoatRoughness,
      emissive: 0xf2f2f0, emissiveIntensity: 0, // hover/click glow, modulated per-frame in updateTileHover — neutral white, not blue
      transparent: true, opacity: 1, // enables the hover "ghosting" transparency dip
    });
  }

  // "JF" monogram — used on the center front tile and on every face of the
  // nested mini-cube, so the logo reads as one consistent mark at both scales.
  function makeLogoTexture(scale) {
    const size = 256;
    const c = document.createElement("canvas");
    c.width = c.height = size;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#0c0c0d";
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = "#f0f0ee";
    ctx.font = `700 ${Math.round(size * 0.42 * scale)}px 'Space Grotesk', system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("JF", size / 2, size / 2 + size * 0.02);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  function makeLogoMaterial(scale = 1) {
    return new THREE.MeshPhysicalMaterial({
      map: makeLogoTexture(scale), color: 0xffffff,
      roughness: CONFIG.roughness, metalness: CONFIG.metalness,
      clearcoat: lowFX ? 0 : CONFIG.clearcoat, clearcoatRoughness: CONFIG.clearcoatRoughness,
    });
  }

  function buildPieces() {
    const s = CONFIG.pieceSize;
    const gap = CONFIG.gap;
    const step = s + gap;
    let navIndex = 0;

    // Shared by all 26 pieces: one box (transform carrier + raycast target) and
    // one material that is never drawn (renderer skips material.visible=false,
    // while Mesh.raycast does not look at it, so hover/click hit-testing is
    // exactly what it was). Children (the mini-cube) still render normally.
    const boxGeo = new THREE.BoxGeometry(s, s, s);
    const proxyMat = new THREE.MeshBasicMaterial({ visible: false });
    const faceGeos = Array.from({ length: 6 }, (_, f) => extractFaceGeometry(boxGeo, f));
    const batchMap = new Map(); // "slot|material.uuid" -> {mat, slot, pieces}

    for (let x = -1; x <= 1; x++) {
      for (let y = -1; y <= 1; y++) {
        for (let z = -1; z <= 1; z++) {
          if (x === 0 && y === 0 && z === 0) continue; // hollow center

          // material order: [+x,-x,+y,-y,+z,-z]
          const isFrontOuterFace = (z === 1);
          const gridKeyMatch = isFrontOuterFace
            ? FRONT_GRID.findIndex(([gx, gy]) => gx === x && gy === y)
            : -1;

          let frontMat;
          let isCenterTile = false;
          if (z === 1 && x === 0 && y === 0) {
            isCenterTile = true;
            frontMat = makeLogoMaterial(1); // JF monogram tile; mini-cube nests on top of it
          } else if (gridKeyMatch >= 0) {
            frontMat = makeLabelMaterial(NAV_ITEMS[gridKeyMatch].label);
          } else if (z === 1) {
            frontMat = makePlasticMaterial(x + y);
          }

          const materials = [
            x === 1  ? makePlasticMaterial(y + 1) : makeBlackFaceMaterial(), // +x
            x === -1 ? makePlasticMaterial(y + 2) : makeBlackFaceMaterial(), // -x
            y === 1  ? makePlasticMaterial(x + 1) : makeBlackFaceMaterial(), // +y
            y === -1 ? makePlasticMaterial(x + 2) : makeBlackFaceMaterial(), // -y
            z === 1  ? frontMat : makePlasticMaterial(x + y + 3),            // +z
            z === -1 ? makePlasticMaterial(x + y + 4) : makeBlackFaceMaterial(), // -z
          ];

          const mesh = new THREE.Mesh(boxGeo, proxyMat);
          const home = new THREE.Vector3(x * step, y * step, z * step);

          // scattered start position: pushed far out along its own
          // direction from center, with jitter, for the boot-solve fly-in
          const dir = home.clone().normalize();
          if (dir.lengthSq() === 0) dir.set(Math.random()-0.5, Math.random()-0.5, Math.random()-0.5).normalize();
          const scattered = dir.multiplyScalar(7 + Math.random() * 4).add(
            new THREE.Vector3((Math.random()-0.5)*2, (Math.random()-0.5)*2, (Math.random()-0.5)*2)
          );

          mesh.position.copy(scattered);
          mesh.rotation.set(
            (Math.random()-0.5) * Math.PI,
            (Math.random()-0.5) * Math.PI,
            (Math.random()-0.5) * Math.PI
          );

          cubeGroup.add(mesh);

          const piece = {
            mesh, home, scattered,
            delay: Math.random() * 0.35,
            isNavTile: gridKeyMatch >= 0,
            isCenterTile,
            navIndex: gridKeyMatch,
            frontMat: materials[4], // the +z face material (label/logo/plastic); hover glow drives this one
            glow: 0, // eased emissive intensity for hover/click feedback
          };
          pieces.push(piece);

          // register each of this piece's 6 faces with the batch for (slot, material)
          for (let f = 0; f < 6; f++) {
            const mat = materials[f];
            const key = f + "|" + mat.uuid;
            let b = batchMap.get(key);
            if (!b) { b = { mat, slot: f, pieces: [] }; batchMap.set(key, b); }
            b.pieces.push(piece);
          }

          if (isCenterTile) buildMiniCube(mesh);
        }
      }
    }

    batchMap.forEach((b) => {
      const im = new THREE.InstancedMesh(faceGeos[b.slot], b.mat, b.pieces.length);
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      im.frustumCulled = false; // instances move every frame; the cube is nearly always on screen anyway
      cubeGroup.add(im);
      faceBatches.push({ im, pieces: b.pieces });
    });
    syncFaceInstances();
  }

  // One face of a BoxGeometry as its own 4-vertex geometry, in the box's own
  // local space: positions, normals and UVs copied verbatim, so texture
  // orientation (which matters: a 4x4 checker flips parity if rotated 90deg)
  // is exactly what the original per-face material groups produced.
  function extractFaceGeometry(box, f) {
    const g = box.groups[f];
    const idx = [];
    for (let i = g.start; i < g.start + g.count; i++) idx.push(box.index.getX(i));
    const base = Math.min(...idx);
    const pos = box.attributes.position, nor = box.attributes.normal, uv = box.attributes.uv;
    const P = new Float32Array(12), N = new Float32Array(12), T = new Float32Array(8);
    for (let i = 0; i < 4; i++) {
      const v = base + i;
      P.set([pos.getX(v), pos.getY(v), pos.getZ(v)], i * 3);
      N.set([nor.getX(v), nor.getY(v), nor.getZ(v)], i * 3);
      T.set([uv.getX(v), uv.getY(v)], i * 2);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(P, 3));
    geo.setAttribute("normal", new THREE.BufferAttribute(N, 3));
    geo.setAttribute("uv", new THREE.BufferAttribute(T, 2));
    geo.setIndex(idx.map((i) => i - base));
    return geo;
  }

  // Copies every piece's current local transform into its face instances.
  // Must run AFTER everything that moves pieces this frame (boot fly-in, scatter,
  // hover scale) and BEFORE renderer.render; see animate().
  function syncFaceInstances() {
    for (let i = 0; i < pieces.length; i++) pieces[i].mesh.updateMatrix();
    for (let i = 0; i < faceBatches.length; i++) {
      const b = faceBatches[i];
      const arr = b.im.instanceMatrix.array;
      for (let j = 0; j < b.pieces.length; j++) b.pieces[j].mesh.matrix.toArray(arr, j * 16);
      b.im.instanceMatrix.needsUpdate = true;
    }
  }

  // small nested decorative cube on the center front tile — same JF
  // monogram as the tile beneath it, on all six faces, at a smaller scale
  // so it stays legible on the tiny mini-cube geometry.
  function buildMiniCube(parentMesh) {
    const geo = new THREE.BoxGeometry(0.32, 0.32, 0.32);
    // All 6 faces show the exact same JF logo at the same scale — one
    // shared material for all of them, not 6 separately-generated
    // (but pixel-identical) textures and material instances.
    const sharedMat = makeLogoMaterial(0.85);
    const mini = new THREE.Mesh(geo, sharedMat); // single material -> one draw call, not one per face
    mini.position.set(0, 0, CONFIG.pieceSize / 2 + 0.2);
    mini.name = "miniCube";
    parentMesh.add(mini);
  }

  function buildShadowCatcher() {
    const geo = new THREE.PlaneGeometry(20, 20);
    const mat = new THREE.ShadowMaterial({ opacity: 0.0 }); // kept subtle/off; page bg is pure black
    shadowCatcher = new THREE.Mesh(geo, mat);
    shadowCatcher.position.y = -3;
    shadowCatcher.rotation.x = -Math.PI / 2;
    shadowCatcher.visible = false; // reference video has no visible ground plane in this crop
  }

  // Procedural nebula backdrop — soft purple/blue glow far behind
  // everything else, generated on a canvas rather than sourced from an
  // external image. No hotlinking fragility, no licensing question, and
  // it's built from the exact same palette as the glass shards and site
  // theme rather than an approximate stock photo.
  function buildNebulaBackdrop() {
    const loader = new THREE.TextureLoader();
    const tex = loader.load("assets/nebula-bg.jpg");
    tex.colorSpace = THREE.SRGBColorSpace;

    // Sized to the image's real aspect ratio (794x444) so it doesn't
    // stretch/distort. A little oversized relative to the frame — that
    // headroom is what lets it shift with the parallax effect below
    // without ever revealing an edge.
    const mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.85, depthWrite: false });
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(48, 27), mat);
    plane.position.z = -16;
    scene.add(plane);
    nebulaMesh = plane;
    nebulaBaseX = plane.position.x;
    nebulaBaseY = plane.position.y;

    // Real environment map for cube reflections — genuinely worth its
    // GPU cost (loading the image a second time + a PMREMGenerator pass)
    // on the interactive index-page cube, where it's the visual
    // centerpiece being looked at up close. On every other page the cube
    // is a small idle background decoration nobody is scrutinizing for
    // reflection accuracy — paying this same cost there on every single
    // page navigation was pure waste, and likely a real contributor to
    // "site feels slow loading a new page" since it ran unconditionally
    // before this.
    if (!PORTAL_MODE || lowFX) return;
    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    pmremGenerator.compileEquirectangularShader();
    new THREE.TextureLoader().load("assets/nebula-bg.jpg", (envTex) => {
      if (lowFX) { // reduced mode kicked in while this was still loading
        envTex.dispose();
        pmremGenerator.dispose();
        return;
      }
      envTex.mapping = THREE.EquirectangularReflectionMapping;
      envTex.colorSpace = THREE.SRGBColorSpace;
      scene.environment = pmremGenerator.fromEquirectangular(envTex).texture;
      envTex.dispose();
      pmremGenerator.dispose();
    });
  }

  function updateNebulaBackdrop(elapsed) {
    if (!nebulaMesh) return;
    // The interactive replacement for the paint effect: the whole backdrop
    // drifts opposite the cursor (parallax), on top of a slow ambient sway
    // and a gentle breathing scale — genuinely responds to the cursor,
    // without the live-repainted-canvas complexity that didn't land well.
    nebulaMesh.position.x = nebulaBaseX - mouseCurX * 1.4 + Math.sin(elapsed * 0.018) * 0.6;
    nebulaMesh.position.y = nebulaBaseY - mouseCurY * 0.9 + Math.cos(elapsed * 0.013) * 0.4;
    nebulaMesh.rotation.z = Math.sin(elapsed * 0.01) * 0.015;
    nebulaMesh.scale.setScalar(1 + Math.sin(elapsed * 0.02) * 0.015);
  }

  // Purple glass shards, genuinely placed behind the cube in 3D — not a
  // flat 2D overlay. Because they live in the same scene, the cube's own
  // geometry naturally occludes them when it's in front, and they catch
  // the same lights the cube does, so they read as actually being THERE
  // rather than pasted on top.
  function buildFloatingGlass() {
    const shardGeo = new THREE.OctahedronGeometry(1, 0);
    // Portal page: full count, since these are a deliberate visual
    // feature of the hero people actually look at. Decorative pages:
    // it's a small idle background cube — cut further on top of the
    // existing mobile trim, since nobody's looking closely and this
    // setup cost is paid fresh on every single page navigation.
    const count = lowFX ? (PORTAL_MODE ? 11 : 6) : (PORTAL_MODE ? 24 : 12);
    floatingGlass = [];

    for (let i = 0; i < count; i++) {
      const size = 0.1 + Math.random() * 0.2;
      // `transmission` used to be on for full-effects devices — it forces
      // WebGLRenderer to render an entire extra copy of the opaque scene
      // to a texture, every single frame, regardless of how many
      // transmissive objects exist. That's one of the most expensive
      // things a material can ask for, and it was costing EVERY visitor
      // on "full" effects this tax for a background decoration, not just
      // mobile. Given how persistent the reported lag has been even with
      // the adaptive lowFX system in place, this is worth giving up
      // universally rather than trusting auto-detection to catch it in
      // time — opacity + clearcoat + emissive + the real env map still
      // reads as glass-like without the extra render pass.
      const mat = new THREE.MeshPhysicalMaterial({
        color: 0xe4d6ff,
        transparent: true,
        opacity: 0.45 + Math.random() * 0.22,
        roughness: 0.14,
        metalness: 0,
        clearcoat: lowFX ? 0 : 0.85,
        clearcoatRoughness: 0.1,
        emissive: 0x8b5cf6,
        emissiveIntensity: 0.65,
      });
      const mesh = new THREE.Mesh(shardGeo, mat);
      mesh.scale.setScalar(size);
      mesh.position.set(
        (Math.random() - 0.5) * 8.5,
        (Math.random() - 0.5) * 5.5,
        -2.2 - Math.random() * 5.5 // behind the cube, which sits around z=0
      );
      mesh.rotation.set(Math.random() * Math.PI, Math.random() * Math.PI, Math.random() * Math.PI);
      mesh.userData.vrx = (Math.random() - 0.5) * 0.006;
      mesh.userData.vry = (Math.random() - 0.5) * 0.008;
      // Each shard wanders both axes independently (different speed, phase,
      // and radius per shard) — this is what makes the field read as
      // actually drifting around the screen rather than just bobbing in
      // place. baseX/baseY is the center each shard wanders around.
      mesh.userData.driftSpeedX = 0.06 + Math.random() * 0.1;
      mesh.userData.driftSpeedY = 0.15 + Math.random() * 0.25;
      mesh.userData.driftPhaseX = Math.random() * Math.PI * 2;
      mesh.userData.driftPhaseY = Math.random() * Math.PI * 2;
      mesh.userData.driftAmpX = 0.6 + Math.random() * 0.7;
      mesh.userData.driftAmpY = 0.45 + Math.random() * 0.45;
      mesh.userData.baseY = mesh.position.y;
      mesh.userData.baseX = mesh.position.x;
      scene.add(mesh);
      floatingGlass.push(mesh);
    }
  }

  // SHARD_REPEL_RADIUS / SHARD_REPEL_STRENGTH are declared up in the
  // top-level state block near rafPaused, not here — see the comment
  // there for why.

  function updateFloatingGlass(elapsed) {
    if (!floatingGlass) return;
    // Rough cursor position in the shards' world-unit space (see the
    // comment above SHARD_REPEL_RADIUS) — computed once per frame, not
    // per shard.
    const cursorWX = mouseCurX * 4.5;
    const cursorWY = -mouseCurY * 3;

    floatingGlass.forEach((mesh) => {
      const u = mesh.userData;
      mesh.rotation.x += u.vrx * frameScale;
      mesh.rotation.y += u.vry * frameScale;

      // Autonomous wander: each shard's own path, independent of the
      // cursor entirely — this is the "moving around the screen" part.
      const wx = u.baseX + Math.sin(elapsed * u.driftSpeedX + u.driftPhaseX) * u.driftAmpX;
      const wy = u.baseY + Math.sin(elapsed * u.driftSpeedY + u.driftPhaseY) * u.driftAmpY;

      // Cursor repulsion: shards within SHARD_REPEL_RADIUS of the cursor
      // get pushed away individually, strength fading smoothly to zero at
      // the edge of that radius. A real per-shard reaction, not the whole
      // field shifting together like before.
      const dx = wx - cursorWX, dy = wy - cursorWY;
      const dist = Math.sqrt(dx * dx + dy * dy);
      let pushX = 0, pushY = 0;
      if (dist < SHARD_REPEL_RADIUS && dist > 0.0001) {
        const push = (1 - dist / SHARD_REPEL_RADIUS) * SHARD_REPEL_STRENGTH;
        pushX = (dx / dist) * push;
        pushY = (dy / dist) * push;
      }

      mesh.position.x = wx + pushX;
      mesh.position.y = wy + pushY;
    });
  }

  // ---------------------------------------------------------------
  // NAV LABELS (2D DOM overlay, positioned each frame from 3D)
  // ---------------------------------------------------------------

  // Raycasts from the actual pointer position (not just on click) to find
  // which nav tile, if any, is currently under the cursor, then eases
  // every nav tile's emissive glow + scale toward its target each frame —
  // smooth in and out, not a hard on/off flip.
  function updateTileHover(visibility) {
    if (!PORTAL_MODE) return;
    const interactive = visibility > 0.9 && !scatterActive;

    if (interactive) {
      if (keyboardNavIndex >= 0) {
        // Arrow-key selection reuses the exact same glow system as mouse
        // hover — same visual language either way, just a different
        // input driving hoveredNavIndex.
        hoveredNavIndex = keyboardNavIndex;
      } else if (pointerMoved) {
        // This used to raycast against all 8 nav tiles unconditionally,
        // every single frame, forever — including every frame the mouse
        // sits perfectly still (which is most of them). Ray-triangle
        // intersection tests aren't free; only re-running this when the
        // pointer actually moved cuts that cost to near-zero while idle,
        // with zero visible difference since the result can't change
        // without the pointer moving anyway.
        pointerMoved = false;
        pointer.x = (pointerPixel.x / window.innerWidth) * 2 - 1;
        pointer.y = -(pointerPixel.y / window.innerHeight) * 2 + 1;
        raycaster.setFromCamera(pointer, camera);
        const hits = raycaster.intersectObjects(navMeshesCache, false);
        const hitPiece = hits.length ? pieces.find(p => p.mesh === hits[0].object) : null;
        hoveredNavIndex = hitPiece ? hitPiece.navIndex : -1;
      }
      canvas.style.cursor = hoveredNavIndex >= 0 ? "pointer" : "default";
    } else {
      hoveredNavIndex = -1;
      keyboardNavIndex = -1;
      canvas.style.cursor = "default";
    }

    const now = performance.now();
    const pulseActive = clickPulsePiece && (now - clickPulseStart) < CONFIG.clickPulseDuration;

    pieces.forEach((p) => {
      if (!p.isNavTile) return;
      let target = (p.navIndex === hoveredNavIndex) ? 0.3 : 0; // softer, colorless glow (was a bold blue)
      let scaleTarget = (p.navIndex === hoveredNavIndex) ? 1.05 : 1;
      let opacityTarget = (p.navIndex === hoveredNavIndex) ? 0.72 : 1; // a light "ghosting" transparency dip on hover

      if (pulseActive && p === clickPulsePiece) {
        const t = (now - clickPulseStart) / CONFIG.clickPulseDuration;
        target = 0.9 * Math.sin(t * Math.PI); // quick flash, peaks mid-pulse — still colorless, just brighter
        scaleTarget = 1 + 0.14 * Math.sin(t * Math.PI);
        opacityTarget = 1;
      }

      p.glow += (target - p.glow) * kHover;
      const frontMat = p.frontMat;
      if (frontMat && frontMat.emissiveIntensity !== undefined) frontMat.emissiveIntensity = Math.max(0, p.glow);
      if (frontMat && frontMat.opacity !== undefined) frontMat.opacity += (opacityTarget - frontMat.opacity) * kHover;
      const curScale = p.mesh.scale.x + (scaleTarget - p.mesh.scale.x) * kHover;
      p.mesh.scale.setScalar(curScale);
    });

    if (clickPulsePiece && !pulseActive) clickPulsePiece = null;
  }

  // ---------------------------------------------------------------
  // EVENTS
  // ---------------------------------------------------------------
  function onMouseMove(e) {
    lastInputAt = performance.now();
    mouseTargetX = (e.clientX / window.innerWidth - 0.5) * 2;
    mouseTargetY = (e.clientY / window.innerHeight - 0.5) * 2;
  }

  function onResize() {
    isMobile = window.innerWidth < 760;
    // Only let a resize/rotation change lowFX when the person hasn't
    // explicitly picked a mode — an explicit "high" or "low" choice
    // (from the toggle control, or from an auto-detected downgrade)
    // should survive rotating a phone or resizing a window, not get
    // silently overwritten by the viewport-width guess.
    if (fxMode === "auto") lowFX = isMobile || softwareGL;
    renderer.setSize(window.innerWidth, window.innerHeight);
    const pixelRatioCap = pixelRatioCapFor(lowFX);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, pixelRatioCap));
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    lockedCameraZ = computeLockedCameraZ();
  }

  // Distance at which the full 3x3 grid (all 9 front tiles) fits inside the
  // viewport with margin, on both axes — not a guessed constant. Recomputed
  // whenever the viewport or FOV changes so "locked" always means fully framed.
  function computeLockedCameraZ() {
    const vFov = THREE.MathUtils.degToRad(camera.fov);
    const halfSpan = (GRID_SPAN / 2) * CONFIG.lockFitMargin;

    const distForHeight = halfSpan / Math.tan(vFov / 2);

    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
    const distForWidth = halfSpan / Math.tan(hFov / 2);

    return Math.max(distForHeight, distForWidth);
  }

  // Mobile fires many more scroll events per second than the render loop
  // ever needs (momentum/elastic scrolling in particular) — doing a
  // getBoundingClientRect() + querySelector on every single one forces a
  // synchronous layout on top of the WebGL frame work already competing
  // for the main thread, which is what produced the occasional mobile
  // hangs. Scroll now just flips a flag; the actual (cheap, ~60fps-rate)
  // read happens once per rendered frame in animate() via computeScrollP().
  function onScroll() {
    lastInputAt = performance.now();
    scrollDirty = true;
  }

  function computeScrollP() {
    if (!heroEl) return;
    const rect = heroEl.getBoundingClientRect();
    const total = heroEl.offsetHeight - window.innerHeight;
    const scrolled = -rect.top;
    scrollP = total > 0 ? Math.min(1, Math.max(0, scrolled / total)) : 0;

    // With position:fixed (not sticky), the pin-stage is ALWAYS pinned to
    // the viewport regardless of scroll — this explicitly hides it once
    // fully scrolled past, which sticky used to do on its own.
    if (pinStageEl) pinStageEl.classList.toggle("hero-passed", scrollP >= 1);
  }

  function onPortalPointerMove(e) {
    pointerPixel.x = e.clientX;
    pointerPixel.y = e.clientY;
    keyboardNavIndex = -1;
    pointerMoved = true; // consumed (and cleared) in updateTileHover — skips a full raycast on frames where nothing actually changed
  }

  // Arrow keys cycle the same 8 nav tiles the mouse can hover; Enter/Space
  // activates the current selection exactly like a click would (same
  // confirmTileClick pulse-then-scatter path, so there's only one
  // "navigate" code path total, not a separate keyboard one). Gated by
  // the same scrollP/scatterActive checks onPortalClick already uses, so
  // arrow keys don't do anything before the cube is actually locked.
  function onPortalKeydown(e) {
    lastInputAt = performance.now();
    if (scatterActive || bootStart === null || !bootDone || !inViewport) return; // !inViewport: the cube isn't on screen, so arrow keys/Enter must not drive it
    if (scrollP < LOCK_POINT) return;
    const count = NAV_ITEMS.length;

    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      keyboardNavIndex = keyboardNavIndex < 0 ? 0 : (keyboardNavIndex + 1) % count;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      keyboardNavIndex = keyboardNavIndex < 0 ? count - 1 : (keyboardNavIndex - 1 + count) % count;
    } else if (e.key === "Enter" || e.key === " ") {
      if (keyboardNavIndex < 0) return;
      e.preventDefault();
      const piece = pieces.find(p => p.navIndex === keyboardNavIndex);
      if (piece) confirmTileClick(piece);
    } else if (e.key === "Escape") {
      keyboardNavIndex = -1;
    }
  }

  function onPortalClick(e) {
    lastInputAt = performance.now();
    if (scatterActive || bootStart === null || !bootDone) return;
    if (scrollP < LOCK_POINT) return; // interactive as soon as the cube is visually locked — not later

    pointer.x = (e.clientX / window.innerWidth) * 2 - 1;
    pointer.y = -(e.clientY / window.innerHeight) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects(navMeshesCache, false);
    if (hits.length === 0) return;
    const hitMesh = hits[0].object;
    const piece = pieces.find(p => p.mesh === hitMesh);
    if (!piece) return;

    confirmTileClick(piece);
  }

  // Shared by both the raycast-on-canvas click and the DOM label click —
  // a short, obvious "this one" pulse (scale + emissive flash) before the
  // whole cube scatters, so the click reads as acknowledged rather than
  // the cube just abruptly flying apart.
  function confirmTileClick(piece) {
    if (scatterActive) return;
    clickPulsePiece = piece;
    clickPulseStart = performance.now();
    setTimeout(() => startScatter(NAV_ITEMS[piece.navIndex].href), CONFIG.clickPulseDuration);
  }

  function startScatter(href) {
    scatterActive = true;
    scatterStart = performance.now();
    scatterTargetHref = href;
    syncLoop(); // the scatter-then-navigate animation must always get frames to finish
  }

  // ---------------------------------------------------------------
  // EASING
  // ---------------------------------------------------------------
  function smoothstep(edge0, edge1, x) {
    const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  }
  // Perlin's quintic "smootherstep" — zero first AND second derivative at
  // both ends, so the rotation eases in/out with none of smoothstep's
  // faint velocity kink. Used for the cube's own motion; smoothstep is
  // still used for simpler UI fades (opacity, labels) where it's plenty.
  function smootherstep(edge0, edge1, x) {
    const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
    return t * t * t * (t * (t * 6 - 15) + 10);
  }
  function easeOutBack(x) {
    const c1 = 1.70158, c3 = c1 + 1;
    return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
  }
  function easeInOutCubic(x) {
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
  }

  // ---------------------------------------------------------------
  // ANIMATE
  // ---------------------------------------------------------------
  // ONE controller decides whether the WebGL loop runs, from two signals that
  // are combined here and nowhere else: the tab is visible AND the scene can
  // be seen. Safe to stop and restart because every frame is recomputed from
  // clock.getElapsedTime()/scrollP — there is no saved "last frame" state.
  //
  // It keeps running regardless of viewport while the intro (bootDone) or a
  // click-scatter is in progress, so those always finish and the loading
  // screen always clears.
  function shouldRender() {
    return docVisible && (inViewport || !bootDone || scatterActive);
  }

  // Idempotent: call it whenever any input to shouldRender() changes. Starting
  // is gated on rafId so a second frame can never be queued while one is
  // pending (the old resume path queued an extra frame while the one from
  // before the pause was still outstanding, leaving two loops running).
  function syncLoop() {
    if (shouldRender()) {
      if (!rafId) {
        scrollDirty = true;         // re-read scroll position first, so the cube doesn't resume at a stale angle
        fxCheckStartElapsed = null; // the paused gap isn't a "slow frame" — restart the FPS sample
        fxBadWindows = 0;
        rafId = requestAnimationFrame(animate);
      }
    } else if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  document.addEventListener("visibilitychange", () => {
    docVisible = !document.hidden;
    syncLoop();
  });

  // Landing page: the pinned stage is on screen exactly while the hero's
  // bottom edge is still below the bottom of the viewport (scrollP < 1 — the
  // moment computeScrollP adds .hero-passed and hides the stage). That is
  // observed with plain geometry rather than rootMargin arithmetic (percentage
  // or pixel margins have to match the observer's real root size, and a margin
  // larger than the root silently inverts the rectangle and the cube would
  // never render):
  //   - the hero itself        -> heroIn:  any part of the hero is on screen
  //   - a 1px sentinel placed  -> endIn:   the hero's bottom edge has reached
  //     directly under the hero             the viewport (stage is hidden now)
  // The cube runs while heroIn && !endIn. Nothing here depends on viewport
  // size, so resizes and rotation need no special handling — the browser
  // re-evaluates intersections whenever geometry changes.
  // Other pages: the decorative canvas is observed directly. No
  // IntersectionObserver support just means the loop runs as it always did.
  function initVisibilityObserver() {
    if (!("IntersectionObserver" in window)) return;
    try {
      if (!PORTAL_MODE) {
        new IntersectionObserver((entries) => {
          inViewport = entries[entries.length - 1].isIntersecting;
          syncLoop();
        }).observe(canvas);
        return;
      }
      let heroIn = true;  // optimistic until the first callbacks arrive, so the intro is never starved
      let endIn = false;
      const update = () => {
        inViewport = heroIn && !endIn;
        // Refresh scrollP / the .hero-passed class from the CURRENT geometry before the loop starts or stops.
        // Otherwise a layout change with no scroll event (rotation, window resize, mobile URL-bar resize) could
        // pause the loop while the fixed stage is still displayed — a frozen cube covering the page.
        computeScrollP();
        syncLoop();
      };
      const sentinel = document.createElement("div");
      sentinel.setAttribute("aria-hidden", "true");
      sentinel.style.cssText = "position:absolute;left:0;top:100%;width:1px;height:1px;pointer-events:none;visibility:hidden;";
      heroEl.appendChild(sentinel); // #scroll-hero is position:relative, so top:100% is its bottom edge
      new IntersectionObserver((entries) => { heroIn = entries[entries.length - 1].isIntersecting; update(); }).observe(heroEl);
      new IntersectionObserver((entries) => { endIn = entries[entries.length - 1].isIntersecting; update(); }).observe(sentinel);
    } catch (err) {
      console.warn("[cube.js] visibility observer unavailable — rendering continuously:", err);
    }
  }

  // ---------- Hidden perf stats overlay ----------
  // Ctrl+Alt+Shift+D toggles a small on-screen readout of FPS and the
  // renderer's own draw-call/triangle counts (renderer.info) — not for
  // visitors, just a real debugging tool so future perf questions can
  // be answered with actual numbers instead of guessing from a
  // screen-recording or a verbal "it feels laggy". Never shown unless
  // explicitly toggled; adds zero cost while hidden.
  //
  // This was originally bound to Ctrl+Shift+P, which turned out to
  // collide with the browser's own Print command on Windows/Chrome —
  // missing a preventDefault() meant the OS print dialog fired right
  // alongside it. Moved to a four-modifier combo specifically because
  // essentially nothing else claims it, and preventDefault() is now
  // called regardless as a second layer of protection against this
  // exact class of collision happening again with some other browser.

  function toggleStats() {
    statsVisible = !statsVisible;
    if (statsVisible && !statsEl) {
      statsEl = document.createElement("div");
      statsEl.style.cssText = "position:fixed;bottom:8px;right:8px;z-index:9999;background:rgba(0,0,0,.75);color:#0f0;font:11px monospace;padding:6px 9px;border-radius:4px;pointer-events:none;white-space:pre;";
      document.body.appendChild(statsEl);
    }
    if (statsEl) statsEl.style.display = statsVisible ? "block" : "none";
  }
  window.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.altKey && e.shiftKey && e.key.toLowerCase() === "d") {
      e.preventDefault();
      toggleStats();
    }
  });

  function updateStats(elapsed) {
    if (!statsVisible) return;
    statsFrameCount++;
    if (elapsed - statsLastUpdate < 0.5) return; // refresh twice a second — reading it doesn't need to be per-frame, and per-frame DOM writes would add their own cost
    const fps = Math.round(statsFrameCount / (elapsed - statsLastUpdate));
    statsFrameCount = 0;
    statsLastUpdate = elapsed;
    const info = renderer.info;
    statsEl.textContent = `FPS: ${fps}\nDraw calls: ${info.render.calls}\nTriangles: ${info.render.triangles}\nlowFX: ${lowFX}`;
  }

  function animate() {
    rafId = 0; // this frame has now fired — nothing is queued until we queue the next one below
    if (!shouldRender()) return;
    rafId = requestAnimationFrame(animate);
    const frameStart = performance.now();
    if (lastWorkEnd) { // first tick after a rendered frame: how long did the main thread stay blocked after it?
      // A next tick about one vsync (~17ms) after the callback means the main
      // thread was free. A clearly later tick means it was occupied for about
      // that whole delay (not "delay minus a vsync": a frame that blocks for
      // 30ms shows up as a ~33ms tick, i.e. 30ms of cost, not 13ms).
      const delay = frameStart - lastWorkEnd;
      const lateness = delay > 20 ? delay : 0;
      const cost = lastWorkMs + lateness;
      frameCostEma = frameCostEma ? frameCostEma * 0.6 + cost * 0.4 : cost;
      lastWorkEnd = 0;
      costSamples++;
      slowStreak = cost > EARLY_SLOW_MS ? slowStreak + 1 : 0;
      if (fxMode === "auto" && !lowFX && costSamples > 2 && slowStreak >= 3) downgradeToLowFX();
      const active = scatterActive || frameStart - lastInputAt < IDLE_AFTER_MS;
      paceGapMs = (lowFX && frameCostEma > PACE_ABOVE_MS)
        ? Math.min(frameCostEma * (active ? PACE_ACTIVE_FACTOR : PACE_IDLE_FACTOR), !bootDone ? PACE_MAX_BOOT_MS : active ? PACE_MAX_ACTIVE_MS : PACE_MAX_IDLE_MS)
        : (lowFX && bootDone && !active && frameCostEma > PACE_IDLE_ABOVE_MS)
          ? Math.min(frameCostEma * PACE_IDLE_LIGHT_FACTOR, PACE_MAX_IDLE_MS)
          : 0;
    }
    if (paceGapMs > 0 && frameStart - lastRenderAt < paceGapMs) return; // adaptive pacing: skip this tick (the next one is already queued)
    frameScale = lastRenderAt ? Math.min(6, Math.max(0.5, (frameStart - lastRenderAt) / 16.667)) : 1;
    lastRenderAt = frameStart;
    kMouse = 1 - Math.pow(1 - 0.06, frameScale);
    kHover = 1 - Math.pow(1 - 0.25, frameScale);
    kScatter = 1 - Math.pow(1 - 0.2, frameScale);
    const elapsed = clock.getElapsedTime();

    if (scrollDirty) {
      computeScrollP();
      scrollDirty = false;
    }

    mouseCurX += (mouseTargetX - mouseCurX) * kMouse;
    mouseCurY += (mouseTargetY - mouseCurY) * kMouse;

    updateBoot();
    monitorPerformance(elapsed);
    updateStats(elapsed);
    updateFloatingGlass(elapsed);
    updateNebulaBackdrop(elapsed);
    if (scatterActive) {
      updateScatter();
    } else if (PORTAL_MODE) {
      updatePortalFrame(elapsed);
    } else {
      updateDecorativeFrame(elapsed);
    }

    // Frame-skipping (rendering every other tick) used to happen here for
    // lowFX devices, but for a CONTINUOUSLY rotating object specifically,
    // cutting the render rate is the single most visually obvious corner
    // to cut — it reads as literal stutter/skipped steps, not just "a bit
    // softer" the way the other lowFX trims (no clearcoat, fewer shards,
    // lower pixel ratio) do. Those other trims give up real GPU cost
    // without being nearly as perceptible, so they're doing the actual
    // performance work now and every frame renders at full rate again.
    syncFaceInstances();
    renderer.render(scene, camera);

    lastWorkEnd = performance.now();
    lastWorkMs = lastWorkEnd - frameStart;
  }

  // ---- boot-solve fly-in (runs once at load, real state by design) ----
  function updateBoot() {
    if (bootDone || bootStart === null) return;
    const now = performance.now();
    let allSettled = true;
    let sumFrac = 0;

    pieces.forEach((p) => {
      const localStart = bootStart + p.delay * 1000;
      const rawFrac = (now - localStart) / (CONFIG.bootDuration * 1000);
      const x = Math.min(1, Math.max(0, rawFrac)); // clamp TIME, not the eased output
      sumFrac += x;
      if (x < 1) allSettled = false;

      const e = easeOutBack(x); // legitimately overshoots past 1 — do not clamp this
      // Vector3.lerpVectors(a, b, alpha) = a + (b-a)*alpha, with no internal
      // clamp on alpha — this is what lets the overshoot actually render.
      p.mesh.position.lerpVectors(p.scattered, p.home, e);

      if (x >= 1) {
        p.mesh.position.copy(p.home); // hard snap — kill float drift from overshoot
        p.mesh.rotation.set(0, 0, 0);
      } else {
        p.mesh.rotation.x *= (1 - x * 0.15);
        p.mesh.rotation.y *= (1 - x * 0.15);
      }
    });

    const loaderPct = document.querySelector("#boot-loader .pct");
    const loader = document.getElementById("boot-loader");
    if (loaderPct) {
      const pct = Math.round((sumFrac / pieces.length) * 100);
      loaderPct.textContent = Math.min(100, pct) + "%";
      const loaderFill = document.querySelector("#boot-loader .boot-bar-fill");
      if (loaderFill) loaderFill.style.transform = "scaleX(" + Math.min(1, pct / 100) + ")";
    }
    if (allSettled) {
      bootDone = true;
      if (loader) {
        loader.classList.add("hidden");
        setTimeout(() => loader.remove(), 600);
      }
    }
  }

  // ---- scatter-on-click, then navigate (own local timer, fine to be stateful: one-shot) ----
  function updateScatter() {
    const t = (performance.now() - scatterStart) / (CONFIG.scatterDuration * 1000);
    const x = Math.min(1, t);
    const e = easeInOutCubic(x);
    pieces.forEach((p) => {
      const dir = p.home.clone().normalize();
      if (dir.lengthSq() === 0) dir.set(0, 0, 1);
      const flungTarget = p.home.clone().add(dir.multiplyScalar(14));
      p.mesh.position.lerpVectors(p.home, flungTarget, e);
      p.mesh.rotation.x += 0.15 * frameScale;
      p.mesh.rotation.y += 0.2 * frameScale;
      p.mesh.scale.setScalar(p.mesh.scale.x + (1 - p.mesh.scale.x) * kScatter);
    });
    const wrap = document.getElementById("nav-tile-labels");
    if (wrap) wrap.style.opacity = String(1 - e);

    if (x >= 1 && scatterTargetHref) {
      const href = scatterTargetHref;
      scatterTargetHref = null;
      window.location.href = href;
    }
  }

  // ---- PORTAL MODE: stateless, recomputed fresh from elapsed + scrollP ----
  function updatePortalFrame(elapsed) {
    const P = scrollP;

    // Phase A 0 -> .32: dramatic tumble. Phase B .32 -> .55: eases to lock.
    // Phase C .55 -> 1: fully locked and interactive — a full 45% of the
    // scroll-hero's height is now just "sit here, take your time, click
    // a tile" rather than rushing on to the next section.
    const tumbleAmt = smootherstep(0, LOCK_START, P);
    const tumbleX = tumbleAmt * Math.PI * 2.4
      + Math.sin(elapsed * 0.3) * 0.05
      + Math.sin(elapsed * 0.72 + 1.3) * 0.02; // faster, quieter secondary layer — organic, not metronomic
    const tumbleY = tumbleAmt * Math.PI * 3.1
      + Math.cos(elapsed * 0.25) * 0.05
      + Math.cos(elapsed * 0.61 + 0.8) * 0.02;

    // Phase B: rotation eases toward locked-forward (0,0,0)
    const lockAmt = smootherstep(LOCK_START, LOCK_POINT, P);
    const rotX = tumbleX * (1 - lockAmt);
    const rotY = tumbleY * (1 - lockAmt);

    cubeGroup.rotation.set(
      rotX + mouseCurY * 0.05 * (1 - lockAmt),
      rotY + mouseCurX * 0.05 * (1 - lockAmt),
      Math.sin(elapsed * 0.2) * 0.015 * (1 - lockAmt)
    );

    // camera zoom: starting distance -> lockedCameraZ (the exact distance
    // that fully frames all 9 front tiles for the current viewport/FOV).
    // Starts from P=0 (not LOCK_START) so the approach begins on the very
    // first scroll pixel, running alongside the tumble rather than only
    // kicking in once rotation is already easing toward lock.
    const zoomAmt = smootherstep(0, LOCK_POINT, P);
    const startZ = 17;
    camera.position.z = startZ - zoomAmt * (startZ - lockedCameraZ);
    camera.position.y = 0.2 - zoomAmt * 0.2;

    // Final approach: once locked, keep gently pushing in as the "backdoor"
    // card section starts overlapping the sticky cube underneath it —
    // tiles grow further so their scale reads as continuous with the
    // (square, cube-face-sized) cards revealed on top of them.
    const BACKDOOR_START = 0.83;
    if (P > BACKDOOR_START) {
      const finalZoomAmt = smootherstep(BACKDOOR_START, 1.0, P);
      camera.position.z -= finalZoomAmt * (lockedCameraZ * 0.18);
    }

    // Company name/tagline fades out almost immediately once scrolling
    // starts — it's meant to be seen at rest, then get out of the way the
    // instant the person engages with the cube.
    const heroBrand = document.querySelector("#scroll-hero .hero-brand");
    if (heroBrand) heroBrand.style.opacity = String(1 - smoothstep(0, 0.06, P));
    const scrollCue = document.querySelector("#scroll-hero .scroll-cue");
    if (scrollCue) scrollCue.style.opacity = String(1 - smoothstep(0, 0.08, P));

    // Labels only start appearing in the last stretch of the lock phase,
    // once rotation has mostly settled — they were previously fading in
    // across the SAME window as the rotation itself, so partially-visible
    // text was swinging along with the still-spinning cube.
    const labelAmt = smootherstep(LOCK_POINT - 0.06, LOCK_POINT, P);
    updateTileHover(labelAmt);

    // Fades the static corner glow in once, at the same point the old
    // per-frame-animated version used to fade in — a single boolean
    // check + classList.add guarded by cornerGlowShown, not a per-frame
    // write, so this adds no meaningful cost to a function that's
    // already running every frame regardless.
    if (!cornerGlowShown && labelAmt > 0.5) {
      cornerGlowShown = true;
      if (pinStageEl) pinStageEl.classList.add("locked");
    }

    // gentle idle spin on the mini-cube regardless of phase
    pieces.forEach((p) => {
      if (p.isCenterTile) {
        const mini = p.mesh.getObjectByName("miniCube");
        if (mini) { mini.rotation.y = elapsed * 0.6; mini.rotation.x = elapsed * 0.35; }
      }
    });
  }

  // ---- DECORATIVE MODE: idle tumble + mouse parallax ----
  function updateDecorativeFrame(elapsed) {
    cubeGroup.rotation.set(
      Math.sin(elapsed * 0.18) * 0.25 + mouseCurY * 0.15,
      elapsed * 0.14 + mouseCurX * 0.2,
      Math.sin(elapsed * 0.11) * 0.06
    );
    pieces.forEach((p) => {
      if (p.isCenterTile) {
        const mini = p.mesh.getObjectByName("miniCube");
        if (mini) { mini.rotation.y = elapsed * 0.5; mini.rotation.x = elapsed * 0.3; }
      }
    });
  }
})();
