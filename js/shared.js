/**
 * JOEL FLOWSTACK — shared.js
 * Injects the site nav + footer on every inner page (so there's one
 * place to edit links) and runs a lightweight scroll-reveal for any
 * element with [data-reveal]. No dependencies, no build step.
 */
(function () {
  "use strict";

  // The cube-flip page transition (see the @view-transition CSS) works
  // by having the browser snapshot the ENTIRE outgoing page — including
  // the live WebGL canvas — into a bitmap, then cross-fading into a
  // snapshot of the incoming page. That canvas readback is the genuinely
  // expensive part, and it's inherent to how browsers handle WebGL
  // content in view transitions, not something stylable away. Rather
  // than removing the effect for everyone, it's tied to the same
  // reduced-effects signal cube.js uses (the "flow-fx-mode" localStorage
  // key, shared with initFxControl below): full effects keep the
  // transition, reduced effects fall back to a plain instant navigation.
  // This runs immediately (not waiting for DOMContentLoaded) since the
  // inline <style>@view-transition{...}</style> tag in <head> is already
  // parsed by the time this script — loaded at the end of body — runs,
  // and it only needs to be in place before any future navigation click.
  function setReducedUi(reduced) {
    // Same signal drives the cheaper glass variant in global.css ("Liquid Glass layer").
    document.documentElement.classList.toggle("fx-low", reduced);
    const tag = Array.from(document.querySelectorAll("style")).find(s => s.textContent.includes("@view-transition"));
    if (tag) tag.textContent = `@view-transition { navigation: ${reduced ? "none" : "auto"}; }`;
  }
  (function initTransitionMode() {
    let mode = "auto";
    try { mode = localStorage.getItem("flow-fx-mode") || "auto"; } catch {}
    setReducedUi(mode === "low" || (mode === "auto" && window.innerWidth < 760));
  })();
  // cube.js announces "flow:fx-low" when it starts a device in reduced mode
  // (software renderer) or downgrades one at runtime (sustained low FPS).
  // Registered here, at top level, because cube.js's first event can fire
  // before DOMContentLoaded — the pill/notice half of this lives in
  // initFxControl.
  window.addEventListener("flow:fx-low", () => setReducedUi(true));

  // Runs a task once the browser is idle, so non-essential work can't compete
  // with the first render and the cube's intro. `timeout` caps the wait;
  // Safari has no requestIdleCallback, so it falls back to a short timer.
  function whenIdle(task, timeout) {
    if ("requestIdleCallback" in window) requestIdleCallback(task, { timeout });
    else setTimeout(task, Math.min(timeout, 1500));
  }
  // Starts `delay` ms after the window "load" event, so none of this competes
  // with first paint, the loading screen or the cube's intro.
  function afterLoad(task, delay) {
    const go = () => setTimeout(task, delay);
    if (document.readyState === "complete") go();
    else window.addEventListener("load", go, { once: true });
  }

  // Fire-and-forget pageview beacon for the admin dashboard's visitor
  // count and bounce rate (see flow-V3's track_pageview action).
  // sessionId lives in sessionStorage specifically, not localStorage —
  // it should reset when the browser tab/session ends, so a visitor
  // returning tomorrow counts as a new session rather than an endless
  // continuation of their first one for bounce-rate purposes. Never
  // throws, never blocks anything, never visible to the visitor either
  // way — this is purely for the dashboard, not the page's own logic.
  (function trackPageview() {
    // Same request, same payload as before — it just waits for an idle moment
    // instead of firing during first render. If the visitor leaves (or hides
    // the tab) before that happens it is sent right then, so a short visit
    // is still counted.
    let sent = false;
    function send(leaving) {
      if (sent) return;
      sent = true;
      try {
        let sessionId = sessionStorage.getItem("flow-session-id");
        if (!sessionId) {
          sessionId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
          sessionStorage.setItem("flow-session-id", sessionId);
        }
        const url = "https://flow-v3-mu.vercel.app/api/chat";
        const payload = JSON.stringify({ action: "track_pageview", page: location.pathname, sessionId });
        // While the page is being left, sendBeacon is the mechanism browsers
        // guarantee to deliver (a JSON keepalive fetch can be dropped during
        // unload) — the same approach flowbot.js already uses for its events.
        // Same endpoint, same JSON body either way.
        if (leaving && navigator.sendBeacon && navigator.sendBeacon(url, new Blob([payload], { type: "application/json" }))) return;
        fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
          keepalive: true,
        }).catch(() => {});
      } catch {}
    }
    afterLoad(() => whenIdle(() => send(false), 3000), 5000); // arrow wrapper: requestIdleCallback passes a deadline object, which must not be read as `leaving`
    window.addEventListener("pagehide", () => send(true));
    document.addEventListener("visibilitychange", () => { if (document.hidden) send(true); });
  })();

  // Registers sw.js, whose only job is swapping the browser's default
  // network-error page (dinosaur game and all) for a custom branded
  // offline page — see sw.js's own header comment for exactly how and
  // its real first-visit limitation. Registration itself is cheap and
  // safe to just fire on every page load; the browser handles not
  // re-installing an already-current worker.
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {}); // offline support degrading to the browser default on failure is fine — never worth surfacing to the visitor
  }

  const NAV_LINKS = [
    { label: "Home",      href: "home" },
    { label: "About",     href: "about" },
    { label: "Services",  href: "services" },
    { label: "Portfolio", href: "portfolio" },
    { label: "Blog",      href: "blog" },
    { label: "Contact",   href: "contact" },
  ];

  const SOCIALS = [
    { label: "X",        href: "https://x.com/Joelfowstack" },
    { label: "Instagram",href: "https://instagram.com/joel.fflowstack" },
    { label: "Threads",  href: "https://threads.net/@joel.fflowstack" },
    { label: "YouTube",  href: "https://youtube.com/@joelflowstack" },
    { label: "TikTok",   href: "https://tiktok.com/@joelflowstack" },
    { label: "Medium",   href: "https://medium.com/@joelflowstack" },
  ];

  function currentFile() {
    const parts = window.location.pathname.split("/");
    return parts[parts.length - 1] || ""; // empty on the root/landing page — correctly matches none of NAV_LINKS, rather than incorrectly highlighting Home
  }

  // Mobile fires "scroll" far more often than the render rate ever needs
  // (momentum/elastic scrolling especially) — three separate listeners
  // below each doing a synchronous layout read (getBoundingClientRect /
  // offsetHeight / scrollHeight) on every single one, on top of whatever
  // the landing page's WebGL loop (cube.js) is doing the same frame, is
  // what produced the occasional mobile hangs. This coalesces however
  // many scroll events fire in a frame down to one update, run on the
  // next paint — same fix pattern as cube.js's scrollDirty flag.
  function rafThrottle(fn) {
    let scheduled = false;
    return function throttled(...args) {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        fn.apply(this, args);
      });
    };
  }

  function injectNav() {
    const mount = document.getElementById("site-nav");
    if (!mount) return;
    const here = currentFile();

    const linkItems = () => NAV_LINKS.map(l =>
      `<li><a href="${l.href}" ${l.href === here ? 'class="active" aria-current="page"' : ""}>${l.label}</a></li>`
    ).join("");

    // The mobile dropdown is deliberately built as a SEPARATE element,
    // a sibling of .site-nav rather than a child of it. .site-nav has
    // its own `transform` (for the GPU-layer scroll-flicker fix), and a
    // transform on an ancestor makes it the containing block for any
    // `position: fixed` descendant — exactly the same class of bug as
    // the documented perspective/position:fixed issue elsewhere in this
    // file. That silently made the old dropdown position itself relative
    // to the ~62px nav pill instead of the viewport, which is why it
    // wasn't visibly showing the page list. Keeping it outside .site-nav
    // (but still inside the plain, untransformed #site-nav mount) means
    // its position:fixed genuinely means "relative to the viewport".
    mount.innerHTML = `
      <nav class="site-nav">
        <a class="logo" href="/"><img src="assets/logo-96.png" alt="" width="26" height="26" style="border-radius:6px;vertical-align:middle;margin-right:8px;" /><b>JOEL</b> FLOWSTACK</a>
        <button id="cmdk-trigger" type="button" aria-label="Quick navigation (Ctrl+K)">
          <span>Search</span><kbd>&#8984;K</kbd>
        </button>
        <button class="nav-toggle" aria-label="Toggle menu" aria-expanded="false">&#9776;</button>
        <ul id="nav-links">${linkItems()}</ul>
      </nav>
      <div id="mobile-nav-overlay"><ul>${linkItems()}</ul></div>`;

    const toggle = mount.querySelector(".nav-toggle");
    const overlay = mount.querySelector("#mobile-nav-overlay");
    const setOpen = (open) => {
      overlay.classList.toggle("open", open);
      toggle.setAttribute("aria-expanded", String(open));
      toggle.innerHTML = open ? "&#10005;" : "&#9776;"; // ✕ vs ☰ — a real close affordance, not the same icon doing double duty
    };
    toggle.addEventListener("click", (e) => {
      e.stopPropagation();
      setOpen(!overlay.classList.contains("open"));
    });
    document.addEventListener("click", (e) => {
      if (!overlay.classList.contains("open")) return;
      if (overlay.contains(e.target) || toggle.contains(e.target)) return;
      setOpen(false);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") setOpen(false);
    });
    // Closing the mobile menu on link tap avoids it staying open while
    // the browser's native view transition plays over the new page.
    overlay.querySelectorAll("a").forEach(a => a.addEventListener("click", () => setOpen(false)));
  }

  function injectFooter() {
    const mount = document.getElementById("site-footer");
    if (!mount) return;
    const socials = SOCIALS.map(s => `<a href="${s.href}" target="_blank" rel="noopener">${s.label}</a>`).join("");

    mount.innerHTML = `
      <footer class="site-footer">
        <div class="container">
          <div class="foot-grid">
            <div>
              <div class="logo" style="margin-bottom:10px;"><img src="assets/logo-96.png" alt="" width="22" height="22" style="border-radius:5px;vertical-align:middle;margin-right:8px;" />JOEL FLOWSTACK</div>
              <a href="mailto:joelflowstack@gmail.com">joelflowstack@gmail.com</a>
            </div>
            <div class="socials">${socials}</div>
          </div>
          <div class="fine">&copy; ${new Date().getFullYear()} Joel FlowStack. Built with Three.js, no build step.</div>
        </div>
      </footer>`;
  }

  function animateCount(el) {
    const raw = el.textContent.trim();
    const match = raw.match(/^(-?\d+)(.*)$/); // leading integer + suffix (%, +, etc.)
    if (!match) { el.classList.add("counted"); return; } // non-numeric stat, e.g. "GitHub → Vercel"
    const target = parseInt(match[1], 10);
    const suffix = match[2] || "";
    if (Math.abs(target) > 999 || Number.isNaN(target)) { el.classList.add("counted"); return; }
    const duration = 900;
    const start = performance.now();
    function frame(now) {
      const p = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      el.textContent = Math.round(target * eased) + suffix;
      if (p < 1) requestAnimationFrame(frame);
      else el.classList.add("counted");
    }
    requestAnimationFrame(frame);
  }

  function initReveal() {
    const els = document.querySelectorAll("[data-reveal]");
    if (!els.length) return;
    const io = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          entry.target.classList.add("revealed");
          entry.target.querySelectorAll(".stat .num").forEach(animateCount);
          io.unobserve(entry.target);
        }
      });
    }, { threshold: 0.15 });
    els.forEach(el => io.observe(el));
  }

  function initTabs() {
    document.querySelectorAll("[data-tabs]").forEach((group) => {
      const buttons = group.querySelectorAll(".tab-btn");
      const panels = group.querySelectorAll(".tab-panel");
      buttons.forEach((btn) => {
        btn.addEventListener("click", () => {
          const target = btn.getAttribute("data-tab");
          buttons.forEach(b => b.classList.toggle("active", b === btn));
          panels.forEach(p => p.classList.toggle("active", p.getAttribute("data-panel") === target));
        });
      });
    });
  }

  function initScrollProgress() {
    const bar = document.createElement("div");
    bar.id = "scroll-progress";
    document.body.appendChild(bar);
    const update = () => {
      const h = document.documentElement;
      const pct = h.scrollHeight > h.clientHeight
        ? (h.scrollTop / (h.scrollHeight - h.clientHeight)) * 100
        : 0;
      bar.style.width = pct + "%";
    };
    window.addEventListener("scroll", rafThrottle(update), { passive: true });
    update();
  }

  // Typewriter effect for the landing hero's left-side brand block — types
  // the company name once, then cycles through a rotating set of taglines
  // (type out, pause, delete, next) indefinitely. No-op on any page
  // without these elements, and skips straight to final text for anyone
  // with reduced-motion set.
  // Cross-document view transitions can abort silently — no error, no
  // visual sign, just a normal instant navigation as if the CSS wasn't
  // there at all. This logs the actual reason to the console when that
  // happens, so "it's not working" becomes a concrete, checkable cause
  // instead of a guess.
  window.addEventListener("pageswap", (event) => {
    if (event.viewTransition) {
      event.viewTransition.finished.catch((err) => {
        console.warn("[view-transition] outgoing transition aborted:", err.name, err.message);
      });
    }
  });
  window.addEventListener("pagereveal", (event) => {
    if (event.viewTransition) {
      event.viewTransition.finished.catch((err) => {
        console.warn("[view-transition] incoming transition aborted:", err.name, err.message);
      });
    }
  });

  function initHeroTypewriter() {
    const nameEl = document.querySelector(".hero-brand-name");
    const sloganEl = document.querySelector(".hero-brand-slogan");
    if (!nameEl || !sloganEl) return;

    const companyName = "JOEL FLOWSTACK";
    const taglines = [
      "Building workflows that scale.",
      "Interfaces that think back.",
      "One person. Every layer, top to bottom.",
      "The bots ship. The workflows don't break.",
      "3D web. Real intelligence.",
      "Built once. No handoffs, no drift.",
    ];

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      nameEl.textContent = companyName;
      sloganEl.textContent = taglines[0];
      return;
    }

    nameEl.textContent = "";
    sloganEl.textContent = "";

    let ci = 0;
    function typeName() {
      if (ci <= companyName.length) {
        nameEl.textContent = companyName.slice(0, ci) + (ci < companyName.length ? "▍" : "");
        ci++;
        setTimeout(typeName, 55);
      } else {
        nameEl.textContent = companyName;
        setTimeout(() => typeTagline(0), 300);
      }
    }

    function typeTagline(ti) {
      const text = taglines[ti];
      let i = 0;
      function type() {
        if (i <= text.length) {
          sloganEl.textContent = text.slice(0, i) + (i < text.length ? "▍" : "");
          i++;
          setTimeout(type, 42);
        } else {
          setTimeout(erase, 1900);
        }
      }
      function erase() {
        if (i >= 0) {
          sloganEl.textContent = text.slice(0, i) + "▍";
          i--;
          setTimeout(erase, 22);
        } else {
          setTimeout(() => typeTagline((ti + 1) % taglines.length), 350);
        }
      }
      type();
    }

    typeName();
  }

  function initNavScrollState() {
    let lastY = window.scrollY;
    let idleTimer = null;
    // Re-queried each call rather than cached: the landing page's
    // eraseNav()/restoreNav() below actually removes and recreates this
    // element, so a cached reference would silently go stale after the
    // first erase/restore cycle. querySelector itself doesn't force a
    // layout the way getBoundingClientRect does, so this is cheap; the
    // rAF throttle below is what actually cuts the per-scroll-event cost.
    const update = () => {
      const nav = document.querySelector(".site-nav");
      if (!nav) return;
      const y = window.scrollY;
      nav.classList.toggle("scrolled", y > 40);

      if (y <= 40) {
        nav.classList.remove("nav-faded"); // always fully visible near the top
      } else if (y < lastY) {
        // Scrolling up — the person is looking back at content the pill
        // would otherwise sit on top of, so fade it out of the way.
        nav.classList.add("nav-faded");
      } else if (y > lastY) {
        nav.classList.remove("nav-faded");
      }
      lastY = y;

      // Never leave it stuck faded — settle back to full opacity once
      // scrolling actually stops, so it's always reachable just by
      // pausing (the CSS hover rule covers reaching it mid-fade too).
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => nav.classList.remove("nav-faded"), 900);
    };
    window.addEventListener("scroll", rafThrottle(update), { passive: true });
    update();
  }

  // Cube-face page transitions — like switching virtual desktops on a
  // Compiz-style desktop cube: the outgoing page rotates away as if it's
  // one face of a box, the incoming page (a separate page load) rotates
  // in from the opposite face. Since these are genuinely different page
  // loads (not client-side routing), the two halves coordinate through
  // one sessionStorage flag: the outgoing click decides a direction and
  // stashes it; the incoming page reads it on load and animates in.
  // Page-to-page transitions are now handled natively by the browser's
  // View Transitions API (see the @view-transition rule in global.css) —
  // no click interception or manual routing needed here anymore. This
  // list is kept only for prefetching order/targets below.
  const PAGE_ORDER = ["home", "about", "services", "portfolio", "blog", "contact"];

  // Prefetches every page in the background shortly after load, so by the
  // time someone actually clicks a nav link, the browser already has it
  // cached and the real navigation underneath the view transition is
  // close to instant.
  function prefetchPages() {
    const here = window.location.pathname.split("/").pop() || "";
    const targets = ["/", ...PAGE_ORDER].filter(p => p !== here);
    setTimeout(() => {
      targets.forEach((p) => {
        const link = document.createElement("link");
        link.rel = "prefetch";
        link.href = p;
        document.head.appendChild(link);
      });
    }, 1200); // waits until shortly after this page's own load finishes, so it doesn't compete with it for bandwidth
  }

  // On the landing page only (where #scroll-hero exists), the nav is
  // genuinely removed from the DOM — not hidden via CSS — while the cube
  // hero is on screen. It only gets created once the person has scrolled
  // past it into regular page content, i.e. once they've come out the
  // "back door" below the cube. Real erasure, not a display/opacity trick.
  function initHeroNavVisibility() {
    const hero = document.getElementById("scroll-hero");
    const mount = document.getElementById("site-nav");
    if (!hero || !mount) return; // not the landing page — nav stays as normal

    let navExists = true;
    const eraseNav = () => { if (navExists) { mount.innerHTML = ""; navExists = false; } };
    const restoreNav = () => { if (!navExists) { injectNav(); navExists = true; } };

    eraseNav(); // starts fully removed, before any scroll

    // Hysteresis, not just a single threshold: without a gap between the
    // "erase" and "restore" trigger points, a scroll position that settles
    // right at the boundary (e.g. iOS elastic overscroll bouncing a few px
    // either side of it) would erase/restore — a full innerHTML rebuild —
    // repeatedly, many times a second. 4px was that single threshold; now
    // restoring needs 4px of clearance but erasing needs to fall back
    // further (24px), so a few px of jitter around the line doesn't retrigger it.
    const update = () => {
      const total = hero.offsetHeight - window.innerHeight;
      const scrolled = -hero.getBoundingClientRect().top;
      if (total <= 0) { restoreNav(); return; }
      if (!navExists && scrolled >= total - 4) restoreNav();
      else if (navExists && scrolled < total - 24) eraseNav();
    };
    window.addEventListener("scroll", rafThrottle(update), { passive: true });
    update();
  }

  // Lets specific same-origin links opt OUT of the page-transition animation
  // (e.g. the index.html "backdoor" card grid) while every other normal
  // nav link still gets it. A plain <a href> click is real, user-initiated
  // navigation, so the browser fires the transition by default unless told
  // otherwise for that specific navigation — a sessionStorage flag set at
  // click time, read once in pageswap, does that per-navigation opt-out.
  function initTransitionSkipping() {
    document.addEventListener("click", (e) => {
      const link = e.target.closest("[data-no-transition]");
      if (link) sessionStorage.setItem("skip-vt", "1");
    });
    window.addEventListener("pageswap", (event) => {
      if (event.viewTransition && sessionStorage.getItem("skip-vt")) {
        sessionStorage.removeItem("skip-vt");
        event.viewTransition.skipTransition();
      }
    });
  }

  // ---------------------------------------------------------------
  // LEAD CAPTURE POPUP — shows once per new visitor, a few seconds
  // after landing on any page. Closing it (X, "No thanks", backdrop
  // click, or Escape) is treated as a real answer, not a snooze: it
  // sets the same "don't show again" flag as actually submitting, so
  // no one — including Joel testing his own site — gets nagged by it
  // on a later visit.
  //
  // Submits to Flow V3's existing /api/chat endpoint with
  // { action: "capture_lead" }, a small addition to that file's
  // handler (not a new serverless function — Vercel Hobby's 12-
  // function cap on that project is already maxed) that appends to
  // content/leads.json in this repo via GitHub's Contents API. Open
  // that file on GitHub anytime to see everyone who's signed up.
  // ---------------------------------------------------------------
  const LEAD_API_URL = "https://flow-v3-mu.vercel.app/api/chat";
  const LEAD_STORAGE_KEY = "leadPromptDone";
  const LEAD_SKIPS_KEY = "leadPromptSkips";
  const LEAD_NEXT_KEY = "leadPromptNextAt";
  // Backing off, not nagging forever: first prompt at 20s, then — only if
  // it was actually dismissed unanswered, not submitted — re-prompt at
  // increasingly generous gaps (1min, 3min, 10min). After that last
  // attempt also goes unanswered, it stops asking for good rather than
  // fighting for attention indefinitely; a popup that reappears every
  // few seconds reads as a dark pattern and tends to hurt trust (and
  // conversions) more than it helps.
  const LEAD_DELAYS = [20000, 60000, 180000, 600000];

  function initLeadCapture() {
    if (localStorage.getItem(LEAD_STORAGE_KEY)) return;
    if (document.title.startsWith("404")) return; // an error page is a bad first impression to pitch on

    let skips = 0;
    try { skips = parseInt(localStorage.getItem(LEAD_SKIPS_KEY) || "0", 10); } catch {}
    if (skips >= LEAD_DELAYS.length) { markLeadPromptDone(); return; }

    // No stored "next attempt" time yet → this is the very first prompt
    // this visitor has ever been eligible for, so just use the initial
    // delay. Otherwise a previous skip already set an absolute point in
    // time to try again — respecting that (rather than restarting the
    // delay) is what makes this work correctly across page navigations,
    // not just within one page.
    //
    // The countdown no longer starts at page load: it starts once the visitor
    // has actually engaged with the page (see whenEngaged), so a popup is never
    // sprung on someone who is still watching the page load or the 3D intro.
    // The delay itself is unchanged (first prompt 20s after engagement; after a
    // dismissal, the stored absolute retry time is still respected).
    whenEngaged(() => {
      let storedNextAt = 0;
      try { storedNextAt = parseInt(localStorage.getItem(LEAD_NEXT_KEY) || "0", 10); } catch {}
      const delay = storedNextAt ? Math.max(1000, storedNextAt - Date.now()) : LEAD_DELAYS[0];
      setTimeout(showLeadModal, delay);
    });
  }

  // Calls `callback` once, the first time the visitor does something deliberate:
  //  - landing page: scrolls past the 3D hero (scroll, clicks and keys there
  //    drive the cube / navigate, so they don't count as "reading the page")
  //  - other pages: scrolls about a third of a screen, clicks/taps, or presses a key
  function whenEngaged(callback) {
    const hero = document.getElementById("scroll-hero");
    const startY = window.scrollY;
    let fired = false;
    function fire() {
      if (fired) return;
      fired = true;
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("click", fire);
      window.removeEventListener("keydown", fire);
      callback();
    }
    function onScroll() {
      if (hero) {
        if (window.scrollY >= hero.offsetHeight - window.innerHeight) fire();
      } else if (Math.abs(window.scrollY - startY) > window.innerHeight * 0.3) {
        fire();
      }
    }
    window.addEventListener("scroll", onScroll, { passive: true });
    if (!hero) {
      window.addEventListener("click", fire, { passive: true });
      window.addEventListener("keydown", fire);
    }
    onScroll(); // e.g. a reload that restored a scroll position already past the threshold
  }

  function markLeadPromptDone() {
    try {
      localStorage.setItem(LEAD_STORAGE_KEY, "1");
      localStorage.removeItem(LEAD_SKIPS_KEY);
      localStorage.removeItem(LEAD_NEXT_KEY);
    } catch (_) { /* private browsing — fine, just may reappear next visit */ }
  }

  // Called when the modal is dismissed WITHOUT submitting. Returns the
  // delay (ms) until the next attempt, or null once the schedule is
  // exhausted (in which case this also marks it permanently done).
  function scheduleNextLeadPrompt() {
    let skips = 0;
    try { skips = parseInt(localStorage.getItem(LEAD_SKIPS_KEY) || "0", 10) + 1; } catch {}
    if (skips >= LEAD_DELAYS.length) { markLeadPromptDone(); return null; }
    try {
      localStorage.setItem(LEAD_SKIPS_KEY, String(skips));
      localStorage.setItem(LEAD_NEXT_KEY, String(Date.now() + LEAD_DELAYS[skips]));
    } catch (_) {}
    return LEAD_DELAYS[skips];
  }

  // Hidden admin entry point: Ctrl+Shift+F only does anything while the
  // lead-capture modal is actually open on screen — a visitor pressing
  // it any other time gets completely normal behavior, nothing to
  // discover or stumble into. Checked live against the DOM (not a
  // stored "is it open" flag) so it can never fire against a stale
  // state.
  document.addEventListener("keydown", (e) => {
    if (!e.ctrlKey || !e.shiftKey || e.key.toLowerCase() !== "f") return;
    const modal = document.getElementById("lead-modal-overlay");
    if (!modal || !modal.classList.contains("open")) return;
    e.preventDefault();
    location.href = "admin";
  });

  function showLeadModal() {
    if (localStorage.getItem(LEAD_STORAGE_KEY)) return; // e.g. submitted on another tab since this timer was set
    // Don't stack on top of the mobile menu or the command palette if
    // either happens to be open right as the timer fires — try again
    // shortly rather than silently losing this attempt for good.
    if (document.querySelector("#mobile-nav-overlay.open, #cmdk-overlay.open")) {
      setTimeout(showLeadModal, 5000);
      return;
    }

    const overlay = document.createElement("div");
    overlay.id = "lead-modal-overlay";
    overlay.innerHTML = `
      <div class="lead-modal" role="dialog" aria-modal="true" aria-labelledby="lead-modal-title">
        <button type="button" class="lead-modal-close" aria-label="Close">&#10005;</button>
        <span class="eyebrow">Have a project in mind?</span>
        <h3 id="lead-modal-title">Leave your email — I'll reach out.</h3>
        <form id="lead-form" novalidate>
          <input type="text" name="website" class="lead-honeypot" tabindex="-1" autocomplete="off" aria-hidden="true" />
          <input type="text" name="name" placeholder="Name (optional)" autocomplete="name" />
          <input type="email" name="email" placeholder="Email" autocomplete="email" required />
          <select name="interest" class="js-custom-select">
            <option value="">What are you interested in? (optional)</option>
            <option>3D website</option>
            <option>AI chatbot / agent</option>
            <option>Discord / Telegram / WhatsApp bot</option>
            <option>n8n automation</option>
            <option>Something else</option>
          </select>
          <button type="submit" class="btn btn-solid">Keep me posted</button>
          <p class="lead-error" hidden></p>
        </form>
        <button type="button" class="lead-no-thanks">No thanks</button>
      </div>`;
    document.body.appendChild(overlay);
    // the popup is built long after page load, so ask enhance.js to upgrade its select now
    document.dispatchEvent(new CustomEvent("flow:enhance-selects"));
    requestAnimationFrame(() => overlay.classList.add("open"));

    const close = (submitted) => {
      document.removeEventListener("keydown", onEsc); // each popup used to leave its Escape listener behind; stale ones all fired on the next Escape and over-counted skips
      overlay.classList.remove("open");
      if (submitted) {
        markLeadPromptDone();
      } else {
        const delay = scheduleNextLeadPrompt();
        if (delay != null) setTimeout(showLeadModal, delay);
      }
      setTimeout(() => overlay.remove(), 300);
    };
    // Dismissals must call close(false) explicitly: passing `close` straight to
    // addEventListener hands it the click EVENT as `submitted` (truthy), which
    // used to mark the prompt permanently done on every click-dismissal and
    // skip the retry schedule entirely.
    overlay.querySelector(".lead-modal-close").addEventListener("click", () => close(false));
    overlay.querySelector(".lead-no-thanks").addEventListener("click", () => close(false));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(false); });
    function onEsc(e) { if (e.key === "Escape") close(false); }
    document.addEventListener("keydown", onEsc);

    const form = overlay.querySelector("#lead-form");
    const errorEl = overlay.querySelector(".lead-error");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const submitBtn = form.querySelector("button[type=submit]");
      submitBtn.disabled = true;
      submitBtn.textContent = "Sending\u2026";
      errorEl.hidden = true;

      try {
        const res = await fetch(LEAD_API_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "capture_lead",
            lead: {
              name: fd.get("name") || "",
              email: fd.get("email") || "",
              interest: fd.get("interest") || "",
              page: location.pathname,
              honeypot: fd.get("website") || "",
            },
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Something went wrong.");

        overlay.querySelector(".lead-modal").innerHTML = `<p class="lead-thanks">Thanks \u2014 I'll be in touch.</p>`;
        setTimeout(() => close(true), 1800);
      } catch (err) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Keep me posted";
        errorEl.textContent = "Couldn't send that \u2014 try again, or just email joelflowstack@gmail.com directly.";
        errorEl.hidden = false;
      }
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    injectNav();
    injectFooter();
    initReveal();
    initTabs();
    initScrollProgress();
    // Floating-glass particles now live inside cube.js's own Three.js
    // scene (genuinely behind the cube, properly occluded by it) rather
    // than as a separate flat 2D overlay — see buildFloatingGlass() there.
    initNavScrollState();
    initHeroTypewriter();
    initHeroNavVisibility();
    initTransitionSkipping();
    initLeadCapture();
    initFxControl();
    prefetchPages();
  });
  // ---------- Visual-effects toggle ----------
  // cube.js reads/writes the same "flow-fx-mode" localStorage key to
  // decide how much rendering cost the cube pays (antialiasing, pixel
  // ratio, clearcoat, shard count — see cube.js's `lowFX`). This is the
  // person-facing side of that: a small always-available control so
  // anyone can drop to reduced effects for smoother performance, or
  // put them back to full, at any time — not just a one-time prompt
  // they might miss. cube.js can also flip this automatically if it
  // measures sustained low framerate; the toast below is what explains
  // that when it happens.
  const FX_KEY = "flow-fx-mode";
  function getFxMode() {
    try { return localStorage.getItem(FX_KEY) || "auto"; } catch { return "auto"; }
  }
  function setFxMode(mode) {
    try { localStorage.setItem(FX_KEY, mode); } catch {}
    location.reload(); // simplest reliable way to apply — several of the settings this controls (antialiasing, material clearcoat) can't be hot-swapped on an already-built scene
  }

  const FX_LABELS = { auto: "Auto", high: "Full", low: "Reduced" };

  function initFxControl() {
    const btn = document.createElement("button");
    btn.id = "fx-toggle";
    btn.setAttribute("aria-label", "Visual effects setting");
    const renderLabel = () => { btn.textContent = `⚡ Effects: ${FX_LABELS[getFxMode()]}`; };
    renderLabel();
    document.body.appendChild(btn);

    const menu = document.createElement("div");
    menu.id = "fx-menu";
    menu.innerHTML = ["auto", "high", "low"].map(m =>
      `<button data-mode="${m}">${FX_LABELS[m]}</button>`
    ).join("");
    menu.hidden = true;
    // mark which mode is current (radio-menu semantics; styled in global.css)
    menu.setAttribute("role", "menu");
    menu.querySelectorAll("button").forEach((b) => {
      b.setAttribute("role", "menuitemradio");
      b.setAttribute("aria-checked", String(b.dataset.mode === getFxMode()));
    });
    document.body.appendChild(menu);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !menu.hidden) { menu.hidden = true; btn.focus(); } });

    btn.addEventListener("click", () => { menu.hidden = !menu.hidden; });
    menu.addEventListener("click", (e) => {
      const mode = e.target.closest("button")?.dataset.mode;
      if (mode) setFxMode(mode);
    });
    document.addEventListener("click", (e) => {
      if (!menu.hidden && !menu.contains(e.target) && e.target !== btn) menu.hidden = true;
    });

    // cube.js can downgrade a struggling device while the page is running
    // (see its downgradeToLowFX): it saves "low" itself and fires
    // "flow:fx-low" with reason "fps" — no reload. This updates the pill and
    // shows a deliberately small, one-time notice (kept compact so it can
    // never become the page's largest-paint element). Restoring Full effects
    // is the one action that needs a reload (antialiasing and material
    // settings are fixed when the scene is built), so it is an explicit
    // button, never automatic.
    window.addEventListener("flow:fx-low", (e) => {
      if (!e.detail || e.detail.reason !== "fps") return;
      renderLabel();
      menu.querySelectorAll("button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.mode === getFxMode())));
      if (document.getElementById("fx-toast")) return;
      const toast = document.createElement("div");
      toast.id = "fx-toast";
      toast.setAttribute("role", "status");
      toast.innerHTML = `
        <span>Effects reduced to keep things smooth.</span>
        <div class="fx-toast-actions">
          <button data-action="restore" title="Reloads the page to apply">Restore full effects &#8635;</button>
          <button data-action="dismiss" aria-label="Dismiss">&times;</button>
        </div>`;
      document.body.appendChild(toast);
      toast.addEventListener("click", (ev) => {
        const action = ev.target.closest("button")?.dataset.action;
        if (action === "restore") setFxMode("high");
        else if (action === "dismiss") toast.remove();
      });
    });
  }

})();

