/* ============================================================
   Perimeter — static site logic
   Renders the per-provider Markdown guides into the guide pane.
   Two dimensions: provider (aws|azure|gcp) and variant (base|edge).
   Markdown stays the single source of truth; this only presents it.

   URLs:  #aws            the AWS baseline guide
          #aws/edge       the AWS public-edge guide
          #aws/base/<id>  a section of a guide (same for /edge/<id>)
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
  var REPO = "https://github.com/artofscripting/perimeter";
  var SOURCE_FILE = /\.(tf|hcl|tfvars(\.example)?)$/;   // files shown inline rather than downloaded

  var docEl = document.getElementById("doc");
  var tocEl = document.getElementById("toc");
  var tocMobile = document.getElementById("toc-mobile");
  var tocMobileList = document.getElementById("toc-mobile-list");
  var tocCurrent = document.getElementById("toc-current");
  var guidesEl = document.getElementById("guides");
  var tabs = Array.prototype.slice.call(document.querySelectorAll(".tab"));
  var variantBtns = Array.prototype.slice.call(document.querySelectorAll(".seg-btn"));
  var cache = {};
  var current = { p: null, v: "base" };
  var spy = null;   // the scroll-spy observer for the guide on screen
  var calm = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };

  /* ---- helpers ---- */
  function isRelative(url) {
    return url && !/^([a-z][a-z0-9+.-]*:|\/\/|\/|#|data:|mailto:)/i.test(url);
  }
  function slugify(text) {
    return text.toLowerCase().trim()
      .replace(/[^\w\- ]+/g, "").replace(/\s+/g, "-").replace(/-+/g, "-");
  }
  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function titleOf(h) { return h.getAttribute("data-title") || h.textContent; }
  /* glide when asked to, unless the reader has asked for less motion */
  function motion(smooth) { return smooth && !calm.matches ? "smooth" : "instant"; }

  /* ---- URLs ---- */
  function hashFor(p, v, slug) {
    if (slug) return "#" + p + "/" + v + "/" + slug;
    return v === "edge" ? "#" + p + "/edge" : "#" + p;
  }
  function parseHash() {
    var h = (location.hash || "").replace(/^#/, "");
    try { h = decodeURIComponent(h); } catch (e) { /* keep the raw text */ }
    if (!h) return null;
    var parts = h.split("/");
    var p = parts[0];
    if (!PROVIDERS[p]) return null;            // #overview, #guides: plain page anchors
    var v = "base", slug = "";
    if (parts[1] && VARIANTS[parts[1]]) { v = parts[1]; slug = parts.slice(2).join("/"); }
    else if (parts[1]) { slug = parts.slice(1).join("/"); }   // #aws/<section> means the baseline
    return { p: p, v: v, slug: slug };
  }
  function configureMarked() {
    if (window.marked && marked.setOptions) {
      marked.setOptions({ gfm: true, breaks: false, headerIds: false, mangle: false });
    }
  }

  /* The highlight.js bundle has no Terraform grammar, so teach it a small one. */
  function registerHcl() {
    if (!window.hljs || hljs.getLanguage("hcl")) return;
    hljs.registerLanguage("hcl", function (h) {
      return {
        name: "HCL",
        aliases: ["terraform", "tf"],
        keywords: {
          keyword: "resource data variable output locals module provider terraform dynamic content " +
                   "lifecycle precondition validation for in if else",
          literal: "true false null"
        },
        contains: [
          h.HASH_COMMENT_MODE,
          h.C_LINE_COMMENT_MODE,
          h.C_BLOCK_COMMENT_MODE,
          { className: "string", begin: /"/, end: /"/,
            contains: [h.BACKSLASH_ESCAPE, { className: "subst", begin: /\$\{/, end: /\}/ }] },
          { className: "number", begin: /\b\d+(\.\d+)?\b/ },
          { className: "attr", begin: /^[ \t]*[A-Za-z_][\w-]*(?=[ \t]*=[^=])/ }
        ]
      };
    });
  }

  /* ---- rendering ---- */
  /* opts: { scroll: go to the top of the guide, slug: go to a section,
             instant: jump rather than glide (used for the first load) } */
  function render(p, v, opts) {
    if (!PROVIDERS[p]) return;
    if (!VARIANTS[v]) v = "base";
    opts = opts || {};
    current = { p: p, v: v };

    tabs.forEach(function (t) { t.setAttribute("aria-selected", String(t.dataset.p === p)); });
    variantBtns.forEach(function (b) { b.setAttribute("aria-selected", String(b.dataset.v === v)); });
    guidesEl.style.setProperty("--accent", ACCENTS[p]);

    var key = p + ":" + v;
    if (cache[key]) { paint(cache[key], PROVIDERS[p].base, opts); return; }

    docEl.innerHTML = '<p class="loading">Loading the ' + PROVIDERS[p].label + " &mdash; " +
      VARIANTS[v].label + " guide&hellip;</p>";
    clearToc();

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
        // the reader may have moved on while this was loading
        if (current.p === p && current.v === v) paint(html, PROVIDERS[p].base, opts);
      })
      .catch(function (err) {
        docEl.innerHTML =
          '<div class="notice"><strong>Could not load the guide.</strong> Fetching <code>' +
          PROVIDERS[p].base + "/" + VARIANTS[v].file + "</code> failed (" +
          escapeHtml(String(err.message || err)) + "). Make sure the Markdown files sit next to this page.</div>";
      });
  }

  function paint(html, base, opts) {
    docEl.innerHTML = html;
    addHeadingIds(docEl);
    fixLinks(docEl, base);
    addSourceViewers(docEl);
    highlight(docEl);
    addCopyButtons(docEl);
    buildToc(docEl);
    addHeadingAnchors(docEl);
    if (opts.slug && goToSection(opts.slug, !opts.instant)) return;
    if (opts.scroll) guidesEl.scrollIntoView({ block: "start", behavior: motion(!opts.instant) });
  }

  function addHeadingIds(root) {
    var seen = {};
    root.querySelectorAll("h1,h2,h3,h4,h5,h6").forEach(function (h) {
      var text = h.textContent || "";
      var id = slugify(text);
      if (!id) return;
      if (seen[id] != null) { seen[id]++; id = id + "-" + seen[id]; } else { seen[id] = 0; }
      h.id = id;
      h.setAttribute("data-title", text.trim());
    });
  }

  /* Every h2-h4 gets a "#" link carrying its full address, so a section can be
     shared, bookmarked or opened in a new tab. */
  function addHeadingAnchors(root) {
    root.querySelectorAll("h2[id], h3[id], h4[id]").forEach(function (h) {
      var a = document.createElement("a");
      a.className = "anchor";
      a.href = hashFor(current.p, current.v, h.id);
      a.setAttribute("aria-label", "Link to this section: " + titleOf(h));
      a.textContent = "#";
      sectionLink(a, h.id);
      h.appendChild(a);
    });
  }

  /* Point links and images at the right place now that the guide lives inside
     this page rather than in its own folder:
       #section            -> that section's full address
       README.md, public-edge.md (+ optional #section) -> the sibling guide, in-app
       other relative paths -> prefixed with the provider folder
       absolute URLs        -> open in a new tab */
  function fixLinks(root, base) {
    root.querySelectorAll("img[src]").forEach(function (img) {
      var s = img.getAttribute("src");
      if (isRelative(s)) img.setAttribute("src", base + "/" + s);
    });
    root.querySelectorAll("a[href]").forEach(function (a) {
      var h = a.getAttribute("href") || "";
      if (h.charAt(0) === "#") {
        var id = h.slice(1);
        var target = id ? document.getElementById(id) : null;
        if (target && root.contains(target)) {
          a.setAttribute("href", hashFor(current.p, current.v, id));
          sectionLink(a, id);
        }
        return;
      }
      var m = /^(?:\.\/)?(README|public-edge)\.md(?:#(.*))?$/.exec(h);
      if (m) {
        a.setAttribute("href", hashFor(current.p, m[1] === "README" ? "base" : "edge", m[2] || ""));
        return;                                  // a plain hash link: the router takes it from here
      }
      if (!isRelative(h)) { a.setAttribute("target", "_blank"); a.setAttribute("rel", "noopener"); return; }
      var path = base + "/" + h.replace(/^\.\//, "");
      if (/\/$/.test(h) || SOURCE_FILE.test(h)) {
        // a folder or a source file: the page has nothing to show at that
        // address, so link to it in the repository (source files also get an
        // inline viewer, below)
        a.setAttribute("href", REPO + (/\/$/.test(h) ? "/tree/main/" : "/blob/main/") + path);
        a.setAttribute("target", "_blank"); a.setAttribute("rel", "noopener");
        if (SOURCE_FILE.test(h)) a.setAttribute("data-src", path);
      } else {
        a.setAttribute("href", path);
      }
    });
  }

  /* A list item that starts with a link to a source file becomes an
     expandable row: the file is fetched and shown the first time it opens. */
  function addSourceViewers(root) {
    root.querySelectorAll("li > a[data-src]:first-child").forEach(function (a) {
      var li = a.parentNode, path = a.getAttribute("data-src"), repoUrl = a.getAttribute("href");
      var det = document.createElement("details"), sum = document.createElement("summary");
      var name = document.createElement("span"), body = document.createElement("div");
      det.className = "src"; name.className = "src-name"; body.className = "src-body";
      while (a.firstChild) name.appendChild(a.firstChild);   // the file name toggles the row instead of navigating
      li.replaceChild(name, a);
      while (li.firstChild) sum.appendChild(li.firstChild);
      det.appendChild(sum); det.appendChild(body);
      li.appendChild(det); li.classList.add("src-item");
      det.addEventListener("toggle", function () {
        if (!det.open || det.getAttribute("data-state")) return;
        det.setAttribute("data-state", "loading");
        body.innerHTML = '<p class="loading">Loading ' + escapeHtml(path) + "&hellip;</p>";
        fetch(path, { cache: "no-cache" })
          .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); })
          .then(function (text) {
            var pre = document.createElement("pre"), code = document.createElement("code");
            code.className = "language-hcl";
            code.textContent = text.replace(/\s+$/, "");
            pre.appendChild(code);
            body.innerHTML = "";
            body.appendChild(pre);
            highlight(body);
            addCopyButtons(body);
            var p = document.createElement("p");
            p.className = "src-link";
            p.innerHTML = '<a href="' + escapeHtml(repoUrl) + '" target="_blank" rel="noopener">Open ' +
              escapeHtml(path) + " on GitHub</a>";
            body.appendChild(p);
            det.setAttribute("data-state", "loaded");
          })
          .catch(function (err) {
            det.removeAttribute("data-state");             // allow another try on the next open
            body.innerHTML = '<p class="loading">Could not load this file (' + escapeHtml(String(err.message || err)) +
              '). <a href="' + escapeHtml(repoUrl) + '" target="_blank" rel="noopener">Open it on GitHub</a>.</p>';
          });
      });
    });
  }
  function highlight(root) {
    if (!window.hljs) return;
    root.querySelectorAll("pre code").forEach(function (code) {
      if (/\blanguage-\w/.test(code.className)) {
        try { hljs.highlightElement(code); } catch (e) { /* fall through to plain */ }
      }
      // unlabelled blocks, and languages the bundle doesn't know, stay plain
      if (!code.classList.contains("hljs")) code.classList.add("plain");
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

  /* ---- sections ---- */
  /* Scroll to a section of the guide on screen. Images above it shift it as
     they load, so wait for those (briefly) before moving. */
  function goToSection(slug, smooth) {
    var t = slug ? document.getElementById(slug) : null;
    if (!t || !docEl.contains(t)) return false;
    var go = function () {
      t.scrollIntoView({ behavior: motion(smooth), block: "start" });
      t.setAttribute("tabindex", "-1");
      t.focus({ preventScroll: true });        // keyboard and screen-reader users land here too
    };
    var pending = Array.prototype.filter.call(docEl.querySelectorAll("img"), function (img) {
      return !img.complete && (img.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    if (!pending.length) { go(); return true; }
    var left = pending.length, fired = false;
    var fire = function () { if (!fired) { fired = true; go(); } };
    pending.forEach(function (img) {
      var one = function () { if (--left === 0) fire(); };
      img.addEventListener("load", one, { once: true });
      img.addEventListener("error", one, { once: true });
    });
    setTimeout(fire, 1500);
    return true;
  }

  /* A click on a section link updates the address (one history entry per
     jump) and scrolls there. Modified clicks keep their browser meaning. */
  function sectionLink(a, id) {
    a.addEventListener("click", function (e) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      tocMobile.open = false;
      var h = hashFor(current.p, current.v, id);
      if (location.hash !== h) history.pushState(null, "", h);
      goToSection(id, true);
    });
  }

  /* ---- table of contents ---- */
  function clearToc() {
    if (spy) { spy.disconnect(); spy = null; }
    tocEl.innerHTML = ""; tocMobileList.innerHTML = "";
    tocMobile.open = false; tocMobile.hidden = true; tocCurrent.textContent = "";
  }

  /* The same list of headings feeds two navs: the sidebar on wide screens and
     the sticky drop-down on narrow ones. */
  function buildToc(root) {
    clearToc();
    var heads = Array.prototype.slice.call(root.querySelectorAll("h2[id], h3[id]"));
    if (!heads.length) return;
    var items = "";
    heads.forEach(function (h) {
      items += '<a class="' + (h.tagName === "H3" ? "h3" : "h2") + '" data-id="' + h.id + '" href="' +
        hashFor(current.p, current.v, h.id) + '">' + escapeHtml(titleOf(h)) + "</a>";
    });
    tocEl.innerHTML = '<div class="toc-title">On this page</div>' + items;
    tocMobileList.innerHTML = items;
    tocMobile.hidden = false;
    var links = Array.prototype.slice.call(document.querySelectorAll("#toc a, #toc-mobile-list a"));
    links.forEach(function (a) { sectionLink(a, a.getAttribute("data-id")); });
    spyScroll(heads, links);
  }

  function spyScroll(heads, links) {
    if (!("IntersectionObserver" in window)) return;
    var byId = {};
    links.forEach(function (a) {
      var id = a.getAttribute("data-id");
      (byId[id] = byId[id] || []).push(a);
    });
    // the narrow layout has the drop-down bar under the header, so look lower
    var top = window.matchMedia("(max-width: 960px)").matches ? 124 : 80;
    spy = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        links.forEach(function (l) { l.classList.remove("active"); });
        (byId[en.target.id] || []).forEach(function (l) { l.classList.add("active"); });
        tocCurrent.textContent = titleOf(en.target);
      });
    }, { rootMargin: "-" + top + "px 0px -70% 0px", threshold: 0 });
    heads.forEach(function (h) { spy.observe(h); });
  }

  /* ---- routing ---- */
  /* The address is the source of truth: tabs, cards, the header and links
     inside a guide all just change the hash, and this reacts to it. */
  function onHashChange() {
    var s = parseHash();
    if (!s) return;
    if (s.p !== current.p || s.v !== current.v) { render(s.p, s.v, { scroll: true, slug: s.slug }); return; }
    if (s.slug && goToSection(s.slug, true)) return;
    guidesEl.scrollIntoView({ block: "start", behavior: motion(true) });
  }
  function go(p, v) {
    var h = hashFor(p, v);
    if (location.hash === h) onHashChange();   // already there: just bring the guide into view
    else location.hash = h;
  }

  function init() {
    configureMarked();
    registerHcl();
    tabs.forEach(function (t) {
      t.addEventListener("click", function () { go(t.dataset.p, current.v); });
    });
    variantBtns.forEach(function (b) {
      b.addEventListener("click", function () { go(current.p || "aws", b.dataset.v); });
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
    // a deep link goes straight to its guide or section; a bare load keeps the hero
    var s = parseHash();
    if (s) render(s.p, s.v, { scroll: true, slug: s.slug, instant: true });
    else render("aws", "base", {});
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
