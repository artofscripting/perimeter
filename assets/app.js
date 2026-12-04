/* ============================================================
   Perimeter — static site logic
   Renders the per-provider Markdown guides into the guide pane.
   Two dimensions: provider (aws|azure|gcp) and variant (base|edge).
   Markdown stays the single source of truth; this only presents it.
   ============================================================ */
(function () {
  "use strict";

  var PROVIDERS = {
    aws:   { label: "AWS",          base: "aws" },
    azure: { label: "Azure",        base: "azure" },
    gcp:   { label: "Google Cloud", base: "gcp" }
  };
  var VARIANTS = {
    base: { label: "Private baseline", file: "README.md" },
    edge: { label: "Public edge app",  file: "public-edge.md" }
  };
  var ACCENTS = { aws: "#ff9900", azure: "#0078d4", gcp: "#1a73e8" };

  var docEl = document.getElementById("doc");
  var tocEl = document.getElementById("toc");
  var tocMobile = document.getElementById("toc-mobile");
  var tocMobileList = document.getElementById("toc-mobile-list");
  var tocCurrent = document.getElementById("toc-current");
  var spy = null;   // the scroll-spy observer for the guide on screen
  var tabs = Array.prototype.slice.call(document.querySelectorAll(".tab"));
  var variantBtns = Array.prototype.slice.call(document.querySelectorAll(".seg-btn"));
  var cache = {};
  var current = { p: null, v: "base" };

  /* ---- helpers ---- */
  function isRelative(url) {
    return url && !/^([a-z][a-z0-9+.-]*:|\/\/|\/|#|data:|mailto:)/i.test(url);
  }
  function slugify(text) {
    return text.toLowerCase().trim()
      .replace(/[^\w\- ]+/g, "").replace(/\s+/g, "-").replace(/-+/g, "-");
  }
  function hashFor(p, v) { return v === "edge" ? "#" + p + "/edge" : "#" + p; }
  function parseHash() {
    var h = (location.hash || "").replace(/^#/, "");
    if (!h) return null;
    var parts = h.split("/");
    var p = parts[0];
    var v = parts[1] === "edge" ? "edge" : "base";
    return PROVIDERS[p] ? { p: p, v: v } : null;
  }
  function configureMarked() {
    if (window.marked && marked.setOptions) {
      marked.setOptions({ gfm: true, breaks: false, headerIds: false, mangle: false });
    }
  }

  /* ---- rendering ---- */
  function render(p, v, scroll) {
    if (!PROVIDERS[p]) return;
    if (!VARIANTS[v]) v = "base";
    current = { p: p, v: v };

    tabs.forEach(function (t) { t.setAttribute("aria-selected", String(t.dataset.p === p)); });
    variantBtns.forEach(function (b) { b.setAttribute("aria-selected", String(b.dataset.v === v)); });
    document.querySelector(".guide").style.setProperty("--accent", ACCENTS[p]);

    var key = p + ":" + v;
    if (cache[key]) { paint(cache[key], PROVIDERS[p].base, scroll); return; }

    docEl.innerHTML = '<p class="loading">Loading the ' + PROVIDERS[p].label + " &mdash; " +
      VARIANTS[v].label + " guide&hellip;</p>";
    tocEl.innerHTML = "";

    if (location.protocol === "file:") {
      docEl.innerHTML =
        '<div class="notice"><strong>Served file needed.</strong> This page loads the ' +
        "guides from their Markdown files, which browsers block when you open " +
        "<code>index.html</code> directly from disk (<code>file://</code>). " +
        "It works once the folder is served over HTTP — for example on GitHub Pages, " +
        "or locally with <code>python -m http.server</code> then visiting " +
        "<code>http://localhost:8000</code>.</div>";
      return;
    }

    fetch(PROVIDERS[p].base + "/" + VARIANTS[v].file, { cache: "no-cache" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); })
      .then(function (md) {
        var html = window.marked ? marked.parse(md) : md;
        cache[key] = html;
        paint(html, PROVIDERS[p].base, scroll);
      })
      .catch(function (err) {
        docEl.innerHTML =
          '<div class="notice"><strong>Could not load the guide.</strong> Fetching <code>' +
          PROVIDERS[p].base + "/" + VARIANTS[v].file + "</code> failed (" +
          String(err.message || err) + "). Make sure the Markdown files sit next to this page.</div>";
      });
  }

  function paint(html, base, scroll) {
    docEl.innerHTML = html;
    addHeadingIds(docEl);
    fixPaths(docEl, base);
    linkVariants(docEl);
    highlight(docEl);
    addCopyButtons(docEl);
    interceptAnchors(docEl);
    buildToc(docEl);
    if (scroll) document.getElementById("guides").scrollIntoView({ block: "start", behavior: "smooth" });
  }

  function addHeadingIds(root) {
    var seen = {};
    root.querySelectorAll("h1,h2,h3,h4,h5,h6").forEach(function (h) {
      var id = slugify(h.textContent || "");
      if (!id) return;
      if (seen[id] != null) { seen[id]++; id = id + "-" + seen[id]; } else { seen[id] = 0; }
      h.id = id;
    });
  }

  function fixPaths(root, base) {
    root.querySelectorAll("img[src]").forEach(function (img) {
      var s = img.getAttribute("src");
      if (isRelative(s)) img.setAttribute("src", base + "/" + s);
    });
    root.querySelectorAll("a[href]").forEach(function (a) {
      var h = a.getAttribute("href");
      if (h && h.charAt(0) === "#") return;
      if (isRelative(h)) a.setAttribute("href", base + "/" + h);
      else a.setAttribute("target", "_blank");
    });
  }

  /* Links to a sibling guide (README.md / public-edge.md) switch the variant
     in-app instead of navigating away to the raw Markdown. */
  function linkVariants(root) {
    root.querySelectorAll("a[href]").forEach(function (a) {
      var h = a.getAttribute("href") || "";
      var toEdge = /(^|\/)public-edge\.md$/.test(h);
      var toBase = /(^|\/)README\.md$/.test(h);
      if (!toEdge && !toBase) return;
      a.addEventListener("click", function (e) {
        e.preventDefault();
        var v = toEdge ? "edge" : "base";
        location.hash = hashFor(current.p, v);
        render(current.p, v, true);
      });
    });
  }

  function highlight(root) {
    if (!window.hljs) return;
    root.querySelectorAll("pre code").forEach(function (code) {
      if (/\blanguage-\w/.test(code.className)) {
        try { hljs.highlightElement(code); } catch (e) { code.classList.add("plain"); }
      } else { code.classList.add("plain"); }
    });
  }

  function addCopyButtons(root) {
    root.querySelectorAll("pre").forEach(function (pre) {
      var wrap = document.createElement("div");
      wrap.className = "code-wrap";
      pre.parentNode.insertBefore(wrap, pre);
      wrap.appendChild(pre);
      var btn = document.createElement("button");
      btn.className = "copy"; btn.type = "button"; btn.textContent = "Copy";
      btn.addEventListener("click", function () {
        var text = pre.innerText;
        var done = function () {
          btn.textContent = "Copied"; btn.classList.add("done");
          setTimeout(function () { btn.textContent = "Copy"; btn.classList.remove("done"); }, 1400);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, done);
        else {
          var ta = document.createElement("textarea");
          ta.value = text; document.body.appendChild(ta); ta.select();
          try { document.execCommand("copy"); } catch (e) {}
          document.body.removeChild(ta); done();
        }
      });
      wrap.appendChild(btn);
    });
  }

  function interceptAnchors(root) {
    root.querySelectorAll('a[href^="#"]').forEach(function (a) {
      a.addEventListener("click", function (e) {
        var target = document.getElementById(a.getAttribute("href").slice(1));
        if (target) { e.preventDefault(); target.scrollIntoView({ behavior: "smooth", block: "start" }); }
      });
    });
  }

  /* The same list of headings feeds two navs: the sidebar on wide screens and
     the sticky drop-down on narrow ones. */
  function buildToc(root) {
    var heads = Array.prototype.slice.call(root.querySelectorAll("h2, h3"));
    if (spy) { spy.disconnect(); spy = null; }
    tocMobile.open = false;
    tocCurrent.textContent = "";
    if (!heads.length) {
      tocEl.innerHTML = ""; tocMobileList.innerHTML = ""; tocMobile.hidden = true;
      return;
    }
    var items = "";
    heads.forEach(function (h) {
      items += '<a class="' + (h.tagName === "H3" ? "h3" : "h2") + '" href="#' + h.id + '">' +
        escapeHtml(h.textContent) + "</a>";
    });
    tocEl.innerHTML = '<div class="toc-title">On this page</div>' + items;
    tocMobileList.innerHTML = items;
    tocMobile.hidden = false;
    var links = Array.prototype.slice.call(document.querySelectorAll("#toc a, #toc-mobile-list a"));
    links.forEach(function (a) {
      a.addEventListener("click", function (e) {
        var t = document.getElementById(a.getAttribute("href").slice(1));
        if (!t) return;
        e.preventDefault();
        tocMobile.open = false;
        t.scrollIntoView({ behavior: "smooth", block: "start" });
        history.replaceState(null, "", hashFor(current.p, current.v));
      });
    });
    spyScroll(heads, links);
  }

  function spyScroll(heads, links) {
    if (!("IntersectionObserver" in window)) return;
    var byId = {};
    links.forEach(function (a) {
      var id = a.getAttribute("href").slice(1);
      (byId[id] = byId[id] || []).push(a);
    });
    // the narrow layout has the drop-down bar under the header, so look lower
    var top = window.matchMedia("(max-width: 960px)").matches ? 124 : 80;
    spy = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        links.forEach(function (l) { l.classList.remove("active"); });
        (byId[en.target.id] || []).forEach(function (l) { l.classList.add("active"); });
        tocCurrent.textContent = en.target.textContent;
      });
    }, { rootMargin: "-" + top + "px 0px -70% 0px", threshold: 0 });
    heads.forEach(function (h) { spy.observe(h); });
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* ---- routing ---- */
  function onHashChange() {
    var s = parseHash();
    if (s && (s.p !== current.p || s.v !== current.v)) render(s.p, s.v, true);
  }

  function init() {
    configureMarked();
    tabs.forEach(function (t) {
      t.addEventListener("click", function () {
        var p = t.dataset.p;
        location.hash = hashFor(p, current.v);
        render(p, current.v, true);
      });
    });
    variantBtns.forEach(function (b) {
      b.addEventListener("click", function () {
        var v = b.dataset.v;
        location.hash = hashFor(current.p || "aws", v);
        render(current.p || "aws", v, true);
      });
    });
    window.addEventListener("hashchange", onHashChange);
    // the narrow-screen drop-down closes on Escape or a tap outside it
    document.addEventListener("click", function (e) {
      if (tocMobile.open && !tocMobile.contains(e.target)) tocMobile.open = false;
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && tocMobile.open) {
        tocMobile.open = false;
        tocMobile.querySelector("summary").focus();
      }
    });
    var s = parseHash();
    render(s ? s.p : "aws", s ? s.v : "base", !!s);  // deep link scrolls; a bare load keeps the hero
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
