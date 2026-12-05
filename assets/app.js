/* ============================================================
   Perimeter — static site logic
   Renders the per-provider Markdown guides into the guide pane.
   Two dimensions: provider (aws|azure|gcp) and variant (base|edge).
   Markdown stays the single source of truth; this only presents it.

   URLs:  #aws            the AWS baseline guide
          #aws/edge       the AWS public-edge guide
          #aws/base/<id>  a section of a guide (same for /edge/<id>)
          #peering/aws-azure  a cross-cloud connection (also aws-gcp, azure-gcp)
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
  var PEERINGS = {
    "aws-azure": { providers: ["aws", "azure"], label: "AWS + Azure", tunnels: 4 },
    "aws-gcp": { providers: ["aws", "gcp"], label: "AWS + Google Cloud", tunnels: 4 },
    "azure-gcp": { providers: ["azure", "gcp"], label: "Azure + Google Cloud", tunnels: 2 }
  };
  var lastVariant = "base", lastPeering = "aws-azure";
  var ACCENTS = { aws: "#ff9900", azure: "#0078d4", gcp: "#1a73e8" };
  var DIAGRAMS = {
    aws: {
      base: "AWS private VPC with a managed prefix list, a secure Ubuntu VM, private endpoints, RDS and CloudWatch Logs",
      edge: "AWS public edge with CloudFront, WAF, an ALB and inspected egress in front of the private baseline VPC: app, secure Ubuntu VM, endpoints, allowlist and CloudWatch Logs"
    },
    azure: {
      base: "Azure private VNet with an IP Group, a secure Ubuntu VM, Private Endpoints, private DNS and Log Analytics",
      edge: "Azure public edge with Front Door, WAF, Application Gateway and Azure Firewall in front of the private baseline VNet: app, secure Ubuntu VM, Private Endpoints, allowlist and Log Analytics"
    },
    gcp: {
      base: "GCP private VPC with a firewall allowlist, a secure Ubuntu VM, Private Service Connect, private Cloud SQL and Cloud Logging",
      edge: "GCP public edge with Cloud Armor, a load balancer and inspected egress in front of the private baseline VPC: Cloud Run, secure Ubuntu VM, private access, allowlist and Cloud Logging"
    }
  };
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
  function guideInfo(p, v) {
    return p === "peering"
      ? { label: PEERINGS[v].label + " peering", base: "peering", file: v + ".md" }
      : { label: PROVIDERS[p].label + " \u00b7 " + VARIANTS[v].label, base: PROVIDERS[p].base, file: VARIANTS[v].file };
  }

  /* ---- URLs ---- */
  function hashFor(p, v, slug) {
    if (p === "peering") return "#peering/" + v + (slug ? "/" + slug : "");
    if (slug) return "#" + p + "/" + v + "/" + slug;
    return v === "edge" ? "#" + p + "/edge" : "#" + p;
  }
  function parseHash() {
    var h = (location.hash || "").replace(/^#/, "");
    try { h = decodeURIComponent(h); } catch (e) { /* keep the raw text */ }
    if (!h) return null;
    var parts = h.split("/");
    var p = parts[0];
    if (p === "peering") {
      var pair = parts[1] || "aws-azure";
      if (!Object.prototype.hasOwnProperty.call(PEERINGS, pair)) return null;
      return { p: p, v: pair, slug: parts.slice(2).join("/") };
    }
    if (!PROVIDERS[p]) return null;            // #overview, #guides: plain page anchors
    var v = "base", slug = "";
    if (parts[1] && VARIANTS[parts[1]]) { v = parts[1]; slug = parts.slice(2).join("/"); }
    else if (parts[1]) { slug = parts.slice(1).join("/"); }   // #aws/<section> means the baseline
    return { p: p, v: v, slug: slug };
  }
  /* The tab title follows the address, so bookmarks, history entries and
     shared links name the guide (and section) they point at. */
  var SITE_TITLE = document.title;
  function setTitle() {
    var s = parseHash();
    if (!s) { document.title = SITE_TITLE; return; }
    var h = s.slug && s.p === current.p && s.v === current.v ? document.getElementById(s.slug) : null;
    document.title = (h && docEl.contains(h) ? titleOf(h) + " · " : "") + guideInfo(s.p, s.v).label + " — Perimeter";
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
    var peering = p === "peering";
    if (peering ? !Object.prototype.hasOwnProperty.call(PEERINGS, v) : !PROVIDERS[p]) return;
    if (!peering && !VARIANTS[v]) v = "base";
    opts = opts || {};
    current = { p: p, v: v };
    if (peering) lastPeering = v;
    else lastVariant = v;
    var info = guideInfo(p, v);
    setTitle();

    tabs.forEach(function (t) { t.setAttribute("aria-selected", String(t.dataset.p === p)); });
    variantBtns.forEach(function (b) { b.setAttribute("aria-selected", String(b.dataset.v === lastVariant)); });
    document.getElementById("variants").hidden = peering;
    document.getElementById("peering-controls").hidden = !peering;
    document.getElementById("values-note").hidden = !valueCount();
    if (peering) { guidesEl.style.removeProperty("--accent"); syncPeering(v); }
    else guidesEl.style.setProperty("--accent", ACCENTS[p]);

    var key = p + ":" + v;
    if (cache[key]) { paint(cache[key], info.base, opts); return; }

    docEl.innerHTML = '<p class="loading">Loading the ' + info.label + " guide&hellip;</p>";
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

    fetch(info.base + "/" + info.file, { cache: "no-cache" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); })
      .then(function (md) {
        var html = window.marked ? marked.parse(md) : md;
        cache[key] = html;
        // the reader may have moved on while this was loading
        if (current.p === p && current.v === v) paint(html, info.base, opts);
      })
      .catch(function (err) {
        if (current.p !== p || current.v !== v) return;
        docEl.innerHTML =
          '<div class="notice"><strong>Could not load the guide.</strong> Fetching <code>' +
          info.base + "/" + info.file + "</code> failed (" +
          escapeHtml(String(err.message || err)) + "). Make sure the Markdown files sit next to this page.</div>";
      });
  }

  function paint(html, base, opts) {
    docEl.innerHTML = html;
    addHeadingIds(docEl);
    fixLinks(docEl, base);
    showDiagrams(docEl, base);
    initChecklists(docEl);        // before values are swapped in, so an item's key is its original text
    addSourceViewers(docEl);
    applyValues(docEl);
    highlight(docEl);
    markValues(docEl);
    addCopyButtons(docEl);
    buildToc(docEl);
    addHeadingAnchors(docEl);
    printMeta();
    setTitle();
    if (opts.slug && goToSection(opts.slug, !opts.instant)) return;
    if (opts.scroll) guidesEl.scrollIntoView({ block: "start", behavior: motion(!opts.instant) });
  }

  /* The Markdown is the Mermaid source; the site uses pre-rendered images so
     its CSP does not need to allow Mermaid's inline styles or scripts. */
  function showDiagrams(root, base) {
    root.querySelectorAll("pre > code.language-mermaid").forEach(function (code) {
      var pre = code.parentNode, figure = document.createElement("figure");
      var peer = current.p === "peering";
      var name = peer ? current.v : current.v === "edge" ? "public-edge" : "architecture";
      figure.className = "diagram";
      ["light", "dark"].forEach(function (theme) {
        var img = document.createElement("img");
        img.className = "diagram-" + theme;
        img.alt = diagramAlt(peer
          ? PEERINGS[current.v].label + ": private workloads connected by " + PEERINGS[current.v].tunnels +
            " configured IKEv2 IPsec VPN tunnels with BGP, scoped application access and provider logging; encrypted public internet transport, not native peering"
          : DIAGRAMS[current.p][current.v]);
        img.addEventListener("error", function () {
          if (figure.querySelector(".diagram-error")) return;
          var notice = document.createElement("p");
          notice.className = "diagram-error notice";
          notice.textContent = "Could not load the generated diagram. The Mermaid source is shown below.";
          figure.appendChild(notice);
          figure.appendChild(pre);
        });
        img.src = base + "/" + name + (theme === "dark" ? "-dark" : "") + ".svg";
        personalizeDiagram(img);
        figure.appendChild(img);
      });
      addDiagramDownload(figure, "perimeter-" + current.p + "-" + (peer ? current.v : current.v === "edge" ? "public-edge" : "private-baseline"),
        peer ? guideInfo(current.p, current.v).label : PROVIDERS[current.p].label + " " + VARIANTS[current.v].label.toLowerCase());
      pre.replaceWith(figure);
    });
  }

  function addDiagramDownload(figure, filename, description) {
    var actions = document.createElement("div"), status = document.createElement("p");
    var button = document.createElement("button");
    actions.className = "diagram-actions";
    status.className = "diagram-download-status";
    status.setAttribute("role", "status");
    button.className = "tool-btn diagram-download";
    button.type = "button";
    button.textContent = "Download PNG";
    button.setAttribute("aria-label", "Download " + description + " diagram as PNG");
    button.addEventListener("click", function () {
      status.textContent = "";
      var theme = themeNow(), img = figure.querySelector("img.diagram-" + theme);
      if (!img || (img.complete && (!img.naturalWidth || !img.naturalHeight))) {
        status.textContent = "The diagram could not be loaded, so a PNG cannot be downloaded.";
        return;
      }
      if (img.dataset.diagramUpdating) {
        status.textContent = "The diagram is still updating. Please try again in a moment.";
        return;
      }
      if (!img.complete) {
        status.textContent = "The diagram is still loading. Please try again in a moment.";
        return;
      }
      try {
        var canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth * 2;
        canvas.height = img.naturalHeight * 2;
        var context = canvas.getContext("2d");
        if (!context) throw new Error("Canvas is unavailable.");
        context.drawImage(img, 0, 0, canvas.width, canvas.height);
        var png = canvas.toDataURL("image/png");
        if (png.indexOf("data:image/png;base64,") !== 0) throw new Error("PNG encoding failed.");
        var link = document.createElement("a");
        link.href = png;
        link.download = filename + "-" + theme + ".png";
        document.body.appendChild(link);
        try { link.click(); } finally { link.remove(); }
      } catch (error) {
        console.error("Could not download diagram as PNG:", error);
        status.textContent = "Could not create the PNG. Please try again.";
      }
    });
    actions.appendChild(status);
    actions.appendChild(button);
    var caption = figure.querySelector("figcaption");
    if (caption) figure.insertBefore(actions, caption);
    else figure.appendChild(actions);
  }

  /* The diagrams tag the guide's example values (data-field). When the reader
     has their own, fetch the SVG, put their values in and show it as a data:
     image, which the CSP already allows. A label that would now be too wide
     for its box (data-max) is squeezed to fit. On any failure the generated
     image stays as it is. */
  var diagramSources = {};
  /* The diagrams have three network rows (cidr1..cidr3, each with a -label for
     its name). A shorter list leaves rows unused; a longer one counts the rest
     on the third row. */
  function diagramValue(field) {
    var m = /^cidr([1-3])(-label)?$/.exec(field);
    if (!m) return values[field];
    var list = values.cidrs, names = values.netNames || [], i = Number(m[1]) - 1;
    if (m[2]) {
      if (list && i >= list.length) return "\u2014";
      return names[i] || (list && list[i] !== NETS.examples[i] ? "Network " + (i + 1) : NETS.labels[i]);
    }
    if (!list) return null;
    if (i >= list.length) return "not used";
    return i === 2 && list.length > 3 ? list[2] + " +" + (list.length - 3) + " more" : list[i];
  }
  /* The reader's diagram options: the Ubuntu VM left out or renamed, named
     workloads and managed services, a sign-in IdP. These change a diagram's layout, so the diagram
     is drawn again in the browser by the same code that generated it
     (scripts/diagram-browser.js), and then the values are swapped in. */
  function layoutOptions() {
    var o = {}, signIn = idpById(values.idp);
    if (values.systemName) o.systemName = values.systemName;
    if (values.summary) o.summary = values.summary;
    if (values.ubuntu === false) o.ubuntu = false;
    if (values.ubuntuName) o.ubuntuName = values.ubuntuName;
    if (values.workloads) o.workloads = values.workloads;
    if (values.services) o.services = values.services;
    // fewer than three networks: the allowlist card leaves out the unused rows
    if (values.cidrs && values.cidrs.length < 3) o.networks = values.cidrs.length;
    if (signIn) o.idp = signIn.label;
    return Object.keys(o).length ? o : null;
  }
  function diagramAlt(text) {
    var o = layoutOptions() || {};
    if (o.systemName) text = "System: " + o.systemName + ". " + text;
    if (o.summary) text += ". Summary: " + o.summary;
    if (current.p === "peering") return text;
    if (o.ubuntu === false) text = text.replace(/(a )?secure Ubuntu VM, /, "");
    else if (o.ubuntuName) text = text.replace("secure Ubuntu VM", "secure Ubuntu VM (" + o.ubuntuName + ")");
    if (o.workloads) text += ". Private workloads: " + o.workloads.join(", ");
    if (o.services) text += ". Managed services: " + o.services.join(", ");
    if (o.idp && current.v === "edge") text += ". Users sign in with " + o.idp;
    return text;
  }
  var renderer = null;
  function diagramSource(url) {
    var layout = layoutOptions();
    var m = /^(?:\.\/)?(architecture|(?:aws|azure|gcp)\/(?:architecture|public-edge)|peering\/(?:aws-azure|aws-gcp|azure-gcp))(-dark)?\.svg$/.exec(url);
    if (layout && m) {
      if (!renderer) {
        renderer = import(new URL("scripts/diagram-browser.js", document.baseURI).href);
        renderer.catch(function () { renderer = null; });
      }
      return renderer.then(function (mod) { return [mod.renderDiagram(m[1], m[2] ? "dark" : "light", layout), true]; });
    }
    if (!diagramSources[url]) {
      diagramSources[url] = fetch(url, { cache: "no-cache" }).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.text();
      });
      diagramSources[url].catch(function () { delete diagramSources[url]; });
    }
    return diagramSources[url].then(function (source) { return [source, false]; });
  }
  function personalizeDiagram(img) {
    var url = img.dataset.src || img.getAttribute("src");
    var wanted = JSON.stringify(values);
    img.dataset.src = url;
    img.dataset.values = wanted;
    if (!Object.keys(values).length) {
      delete img.dataset.diagramUpdating;
      if (img.getAttribute("src") !== url) img.src = url;
      return;
    }
    img.dataset.diagramUpdating = "true";
    diagramSource(url).then(function (result) {
      if (img.dataset.values !== wanted) return;      // the values changed again meanwhile
      var doc = new DOMParser().parseFromString(result[0], "image/svg+xml"), changed = result[1];
      if (doc.querySelector("parsererror")) throw new Error("Invalid diagram SVG: " + url);
      doc.querySelectorAll("[data-field]").forEach(function (el) {
        var mine = diagramValue(el.getAttribute("data-field"));
        if (mine) { el.textContent = mine; changed = true; }
      });
      // the reader's network range, wherever a label shows an address
      var where = /^(?:\.\/)?(aws|azure|gcp|peering)\/([a-z-]+?)(?:-dark)?\.svg$/.exec(url);
      var nets = where ? netSwaps(where[1], where[2]) : [];
      if (nets.length) {
        var walker = doc.createTreeWalker(doc.documentElement, NodeFilter.SHOW_TEXT), node;
        while ((node = walker.nextNode())) {
          var swapped = swapNets(node.nodeValue, nets, function (f, v) { return v; });
          if (swapped !== node.nodeValue) { node.nodeValue = swapped; changed = true; }
        }
      }
      if (!changed) { if (img.getAttribute("src") !== url) img.src = url; return; }
      var headingContext = null;
      doc.querySelectorAll("text[data-max]").forEach(function (label) {
        var size = parseFloat(label.getAttribute("font-size")) || 12;
        var per = /mono/i.test(label.getAttribute("font-family") || "") ? 0.62 : 0.58;
        var max = parseFloat(label.getAttribute("data-max"));
        var width = label.textContent.length * size * per;
        if (label.hasAttribute("data-heading")) {
          if (!headingContext) headingContext = document.createElement("canvas").getContext("2d");
          if (!headingContext) throw new Error("Unable to measure diagram headings.");
          var family = label.getAttribute("font-family") || doc.documentElement.getAttribute("font-family") || "sans-serif";
          headingContext.font = (label.getAttribute("font-weight") || "normal") + " " + size + "px " + family;
          width = headingContext.measureText(label.textContent).width;
        }
        // Leave room for glyphs whose ink extends beyond their measured advance.
        var limit = label.hasAttribute("data-heading") ? max - 4 : max;
        if (width > limit) {
          label.setAttribute("textLength", String(limit));
          label.setAttribute("lengthAdjust", "spacingAndGlyphs");
        }
      });
      img.src = "data:image/svg+xml;charset=utf-8," +
        encodeURIComponent(new XMLSerializer().serializeToString(doc.documentElement));
    }).catch(function (error) { console.error("Could not personalize diagram:", error); }).then(function () {
      if (img.dataset.values === wanted) delete img.dataset.diagramUpdating;
    });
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
            applyValues(body);
            highlight(body);
            markValues(body);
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

  /* ---- your values ----
     The guides use the same few placeholders throughout. The reader can supply
     real ones once; they are stored in this browser and swapped into every
     command. Each swapped value is marked so it is obvious what was changed. */
  var STORE_KEY = "perimeter.values.v1";
  var MARK_BASE = 0xE000, MARK_END = "\uE0FF";   // private-use characters that survive highlighting

  function checkCidr(raw) {
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(raw);
    if (!m) return { error: "Use an IPv4 range such as 203.0.113.0/24, or a single address." };
    var o = [m[1], m[2], m[3], m[4]].map(Number);
    var bits = m[5] === undefined ? 32 : Number(m[5]);
    if (o.some(function (x) { return x > 255; }) || bits > 32) return { error: "That is not a valid IPv4 range." };
    if (bits === 0) return { error: "A /0 range admits the whole internet, which defeats the allowlist." };
    var ip = ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
    var mask = bits === 32 ? 0xFFFFFFFF : (~(0xFFFFFFFF >>> bits)) >>> 0;
    var net = (ip & mask) >>> 0;
    var value = [net >>> 24, (net >>> 16) & 255, (net >>> 8) & 255, net & 255].join(".") + "/" + bits;
    var notes = [];
    if (value !== raw) notes.push("Will be written as " + value + ".");
    if (bits < 16) notes.push("That is a wide range: " + Math.pow(2, 32 - bits).toLocaleString("en-US") + " addresses.");
    return { value: value, note: notes.join(" ") };
  }
  /* A network's name goes into descriptions and comments, often inside double
     quotes in a shell or HCL string, so it is kept to characters that are safe
     there: no quotes, $, backticks or backslashes. */
  /* Names that only label diagrams (workloads, services, the VM) may also use "\u00b7". */
  function checkName(raw, diagramOnly) {
    var v = raw.replace(/\s+/g, " ").trim();
    if (!v) return { value: "" };
    if (v.length > 32) return { error: "Keep the name to 32 characters." };
    var re = diagramOnly ? /^[\p{L}\p{N}][\p{L}\p{N} ._,:()\/&+@\u00b7-]*$/u : /^[\p{L}\p{N}][\p{L}\p{N} ._,:()\/&+@-]*$/u;
    if (!re.test(v))
      return { error: "Use letters, digits, spaces and . _ , : ( ) / & + @ " + (diagramOnly ? "\u00b7 " : "") + "- only, starting with a letter or digit." };
    return { value: v };
  }
  function checkDiagramText(raw, max) {
    var value = raw.replace(/\s+/g, " ").trim();
    if (value.length > max) return { error: "Keep the text to " + max + " characters or fewer." };
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/.test(value))
      return { error: "Remove control characters." };
    return { value: value };
  }
  /* A cloud's network range. The guides build every baseline at 10.0.0.0/16;
     two networks can only be connected when their ranges differ, so the reader
     may move one. Only the first two octets change, which keeps every subnet
     in the guides at the same place inside the new range. */
  function checkNet(raw) {
    var m = /^(\d{1,3})\.(\d{1,3})(?:\.0\.0)?(?:\/16)?$/.exec(raw);
    if (!m) return { error: "Use a /16 such as 10.20.0.0/16." };
    var a = Number(m[1]), b = Number(m[2]);
    var isPrivate = a === 10 ? b <= 255 : a === 172 ? b >= 16 && b <= 31 : a === 192 && b === 168;
    if (!isPrivate) return { error: "Use a private range: 10.x.0.0/16, 172.16.0.0/16 to 172.31.0.0/16, or 192.168.0.0/16." };
    if (a === 10 && (b === 1 || b === 10))
      return { error: "The guides use 10.1.0.0/16 for the edge network and 10.10.0.0/16 for Google managed services. Pick another." };
    var value = a + "." + b + ".0.0/16";
    return { value: value, note: value !== raw ? "Will be written as " + value + "." : "" };
  }
  function checkPattern(re, message) {
    return function (raw) { return re.test(raw) ? { value: raw } : { error: message }; };
  }

  /* rules: each pattern has one leading group (the context to keep) followed
     by the guide's example, which is what gets replaced. */
  /* The known networks are a list of one or more. The guides show three
     examples; see applyNetworks for how a longer or shorter list is written. */
  var NETS = { key: "cidrs", list: true, group: "Known networks (the allowlist)", label: "Network",
    examples: ["203.0.113.0/24", "198.51.100.7/32", "192.0.2.10/32"], labels: ["HQ office", "Corp VPN egress", "On-call admin"],
    check: checkCidr, max: 50 };
  var FIELDS = [
    NETS,
    { key: "host", group: "Public app (edge guides)", label: "Public hostname", example: "app.example.com",
      check: function (raw) {
        var v = raw.toLowerCase();
        return /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(v)
          ? { value: v } : { error: "Use a host name such as app.example.com, without https://." };
      },
      rules: [/(^|[^\w.-])app\.example\.com(?![\w-])/g] },
    { key: "awsRegion", group: "AWS", label: "Region", example: "us-east-1", exact: true,
      check: checkPattern(/^[a-z]{2}(-[a-z]+)+-\d$/, "Use a region code such as eu-west-1."),
      rules: [/(AWS_DEFAULT_REGION=)us-east-1(?![\w-])/g, /(secretsmanager\.)us-east-1(?=\.amazonaws\.com)/g, /(\bregion\s*=\s*")us-east-1(?=")/g] },
    { key: "awsNet", group: "AWS", label: "Network range (a /16)", example: "10.0.0.0/16", net: "aws", check: checkNet },
    { key: "azLocation", group: "Azure", label: "Location", example: "eastus", exact: true,
      check: checkPattern(/^[a-z][a-z0-9]{3,29}$/, "Use a location name such as westeurope."),
      rules: [/(\bLOCATION=)eastus(?![\w-])/g, /(\blocation\s*=\s*")eastus(?=")/g] },
    { key: "azNet", group: "Azure", label: "Network range (a /16)", example: "10.0.0.0/16", net: "azure", check: checkNet },
    { key: "gcpProject", group: "Google Cloud", label: "Project ID", example: "perimeter-prod", exact: true,
      check: checkPattern(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, "Use a project ID: 6 to 30 lowercase letters, digits or hyphens."),
      rules: [/(\bPROJECT=)perimeter-prod(?![\w-])/g, /(\bproject_id\s*=\s*")perimeter-prod(?=")/g] },
    { key: "gcpRegion", group: "Google Cloud", label: "Region", example: "us-central1", exact: true,
      check: checkPattern(/^[a-z]+-[a-z]+\d+$/, "Use a region name such as europe-west4."),
      rules: [/(\bREGION=)us-central1(?![\w-])/g, /(\bregion\s*=\s*")us-central1(?=")/g] },
    { key: "gcpNet", group: "Google Cloud", label: "Network range (a /16)", example: "10.0.0.0/16", net: "gcp", check: checkNet }
  ];

  /* Sign-in. The edge guides' OIDC examples use Okta; a known IdP's issuer and
     endpoints replace Okta's (the <...> parts stay for the reader to complete),
     and the edge diagrams name it. */
  var OKTA = "https://<your-org>.okta.com/oauth2/default";
  function idp(id, label, name, issuer, auth, token, userinfo) {
    return { id: id, label: label, name: name, issuer: issuer, auth: auth, token: token, userinfo: userinfo };
  }
  var ENTRA = "https://login.microsoftonline.com/<tenant-id>", AUTH0 = "https://<tenant>.us.auth0.com";
  var PING = "https://auth.pingone.com/<env-id>/as", ONELOGIN = "https://<subdomain>.onelogin.com/oidc/2";
  var KEYCLOAK = "https://<keycloak-host>/realms/<realm>", JUMPCLOUD = "https://oauth.id.jumpcloud.com";
  var COGNITO = "https://<domain>.auth.<region>.amazoncognito.com/oauth2";
  var IDPS = [
    idp("entra", "Microsoft Entra ID", "Microsoft Entra ID", ENTRA + "/v2.0", ENTRA + "/oauth2/v2.0/authorize", ENTRA + "/oauth2/v2.0/token", "https://graph.microsoft.com/oidc/userinfo"),
    idp("okta", "Okta", "Okta", OKTA, OKTA + "/v1/authorize", OKTA + "/v1/token", OKTA + "/v1/userinfo"),
    idp("google", "Google", "Google (Workspace / Cloud Identity)", "https://accounts.google.com", "https://accounts.google.com/o/oauth2/v2/auth",
      "https://oauth2.googleapis.com/token", "https://openidconnect.googleapis.com/v1/userinfo"),
    idp("auth0", "Auth0", "Auth0 (Okta Customer Identity)", AUTH0 + "/", AUTH0 + "/authorize", AUTH0 + "/oauth/token", AUTH0 + "/userinfo"),
    idp("pingone", "PingOne", "PingOne (Ping Identity)", PING, PING + "/authorize", PING + "/token", PING + "/userinfo"),
    idp("onelogin", "OneLogin", "OneLogin", ONELOGIN, ONELOGIN + "/auth", ONELOGIN + "/token", ONELOGIN + "/me"),
    idp("keycloak", "Keycloak", "Keycloak", KEYCLOAK, KEYCLOAK + "/protocol/openid-connect/auth", KEYCLOAK + "/protocol/openid-connect/token",
      KEYCLOAK + "/protocol/openid-connect/userinfo"),
    idp("jumpcloud", "JumpCloud", "JumpCloud", JUMPCLOUD + "/", JUMPCLOUD + "/oauth2/auth", JUMPCLOUD + "/oauth2/token", JUMPCLOUD + "/userinfo"),
    idp("cognito", "Amazon Cognito", "Amazon Cognito", "https://cognito-idp.<region>.amazonaws.com/<pool-id>", COGNITO + "/authorize", COGNITO + "/token", COGNITO + "/userInfo")
  ];
  function idpById(id) { return IDPS.filter(function (p) { return p.id === id; })[0] || null; }
  var WORKLOADS_MAX = 12;

  /* Only values that still pass their own check are used, so a hand-edited
     store cannot put arbitrary text into the page. A store from before the
     list (cidr1..cidr3, empty meaning "keep the example") is read as a list. */
  function cleanNetworks(list) {
    var out = [];
    list.forEach(function (raw) {
      if (typeof raw !== "string" || !raw || out.length >= NETS.max) return;
      var r = checkCidr(raw.trim());
      if (r.value && out.indexOf(r.value) < 0) out.push(r.value);
    });
    return out.join() === NETS.examples.join() ? [] : out;
  }
  /* Names line up with the networks (the reader's, or the examples); "" means
     unnamed. A list with no name is dropped, and so are the guides' own names
     on the guides' own ranges. */
  function cleanNames(names, count, mine) {
    if (!Array.isArray(names)) return [];
    var out = [];
    for (var i = 0; i < count; i++) {
      var r = typeof names[i] === "string" ? checkName(names[i]) : { value: "" };
      out.push(r.value || "");
    }
    return out.some(function (n, i) { return n && (mine || n !== NETS.labels[i]); }) ? out : [];
  }
  /* Workload and managed service names label the diagrams only; duplicates are dropped. */
  function cleanWorkloads(list) {
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (raw) {
      if (typeof raw !== "string" || out.length >= WORKLOADS_MAX) return;
      var r = checkName(raw, true);
      if (r.value && out.indexOf(r.value) < 0) out.push(r.value);
    });
    return out;
  }
  function loadValues() {
    var out = {}, raw = {};
    try { raw = JSON.parse(localStorage.getItem(STORE_KEY) || "{}") || {}; } catch (e) { raw = {}; }
    var nets = Array.isArray(raw.cidrs) ? raw.cidrs
      : (raw.cidr1 || raw.cidr2 || raw.cidr3) ? NETS.examples.map(function (ex, i) { return raw["cidr" + (i + 1)] || ex; }) : [];
    nets = cleanNetworks(nets);
    if (nets.length) out.cidrs = nets;
    var names = cleanNames(raw.netNames, (out.cidrs || NETS.examples).length, !!out.cidrs);
    if (names.length) out.netNames = names;
    FIELDS.forEach(function (f) {
      if (f.list || typeof raw[f.key] !== "string" || !raw[f.key]) return;
      var r = f.check(raw[f.key]);
      if (r.value && r.value !== f.example) out[f.key] = r.value;
    });
    if (typeof raw.idp === "string" && idpById(raw.idp)) out.idp = raw.idp;
    if (raw.ubuntu === false) out.ubuntu = false;
    ["systemName", "summary"].forEach(function (key) {
      if (typeof raw[key] !== "string") return;
      var r = checkDiagramText(raw[key], key === "systemName" ? 60 : 120);
      if (r.value) out[key] = r.value;
    });
    var ubuntuName = typeof raw.ubuntuName === "string" ? checkName(raw.ubuntuName, true) : {};
    if (ubuntuName.value) out.ubuntuName = ubuntuName.value;
    var workloads = cleanWorkloads(raw.workloads);
    if (workloads.length) out.workloads = workloads;
    var services = cleanWorkloads(raw.services);
    if (services.length) out.services = services;
    return out;
  }
  function valueCount() {
    return Object.keys(values).reduce(function (n, k) {
      if (k === "netNames") return n + values[k].filter(Boolean).length;
      return n + (Array.isArray(values[k]) ? values[k].length : 1);
    }, 0);
  }
  function saveValues() {
    try {
      if (Object.keys(values).length) localStorage.setItem(STORE_KEY, JSON.stringify(values));
      else localStorage.removeItem(STORE_KEY);
    } catch (e) { /* private browsing: the values simply last for this visit */ }
  }
  var values = loadValues();

  /* Swap the examples for the reader's values in code, wrapping each one in
     marker characters. Runs before highlighting, when each code element still
     holds plain text. The text diagrams are left alone: different lengths
     would break the drawing. */
  function reEscape(s) { return s.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&"); }
  var EX = NETS.examples.map(reEscape), NOT_IN = "(^|[^\\d.\\uE000-\\uE0FF])";
  // the three examples on three consecutive lines (an hcl list, ufw rules, a JSON array...)
  var NET_LINES = new RegExp("^([^\\n]*?)" + EX[0] + "(?!\\d)([^\\n]*)\\n([^\\n]*?)" + EX[1] +
    "(?!\\d)([^\\n]*)\\n([^\\n]*?)" + EX[2] + "(?!\\d)([^\\n]*)$", "gm");
  // the three examples in one list on one line, comma- or space-separated
  var NET_SEQ = new RegExp(NOT_IN + EX[0] + "(,[ ]?|[ \\t]+)" + EX[1] + "(?:\\2)" + EX[2] + "(?!\\d)", "g");
  var NET_ONE = EX.map(function (e) { return new RegExp(NOT_IN + e + "(?!\\d)", "g"); });
  var NET_LABELS = new RegExp(NETS.labels.map(reEscape).join("|"), "g");

  /* Where the guide writes the whole allowlist (three lines, or one list), the
     reader's list replaces it, however long: the first line is the pattern for
     the first network, the last line for the last, the middle line for the
     rest. Anywhere else, example n becomes network n, and an example with no
     network of the reader's to stand for stays as it is. On those lines each
     network is labelled with the reader's name for it; an unnamed one keeps
     the guide's name only while it is still the guide's range. */
  var NAME_MARK = function () { return String.fromCharCode(MARK_BASE + FIELDS.length); };
  function applyNetworks(text, open) {
    var mine = values.cidrs, list = mine || NETS.examples, names = values.netNames || [];
    function put(v) { return mine ? open + v + MARK_END : v; }
    text = text.replace(NET_LINES, function (m, p0, s0, p1, s1, p2, s2) {
      var t = [[p0, s0], [p1, s1], [p2, s2]];
      return list.map(function (v, j) {
        var k = j === list.length - 1 ? 2 : Math.min(j, 1);
        var fix = function (s) {
          if (names[j]) return s.replace(NET_LABELS, NAME_MARK() + names[j] + MARK_END);
          return s.replace(NET_LABELS, v === NETS.examples[j] ? NETS.labels[j] : "Known network " + (j + 1));
        };
        return fix(t[k][0]) + put(v) + fix(t[k][1]);
      }).join("\n");
    });
    if (!mine) return text;
    NET_SEQ.lastIndex = 0;
    text = text.replace(NET_SEQ, function (m, pre, sep) { return pre + list.map(put).join(sep); });
    NET_ONE.forEach(function (re, i) {
      if (i >= list.length) return;
      re.lastIndex = 0;
      text = text.replace(re, function (m, pre) { return pre + put(list[i]); });
    });
    return text;
  }

  /* A cloud's network range. In that cloud's own guides every 10.0.x.x address
     moves into the reader's range. The peering guides give each cloud a range
     of its own (PEER_NET), and there the reader's range replaces that one.
     netSwaps lists what to replace in the guide
     (p, v); swapNets does it in one pass, so an address that was just written
     is never read again as another cloud's example. */
  var PEER_NET = { aws: "10.0.", azure: "10.20.", gcp: "10.40." };
  /* The range a cloud has in a peering guide: the reader's, or the guide's. */
  function peerRange(cloud) {
    var f = FIELDS.filter(function (x) { return x.net === cloud; })[0];
    return values[f.key] || PEER_NET[cloud] + "0.0/16";
  }
  function netSwaps(p, v) {
    var out = [];
    FIELDS.forEach(function (f) {
      if (!f.net || !values[f.key]) return;
      var from = p === f.net ? "10.0."
        : p === "peering" && PEERINGS[v] && PEERINGS[v].providers.indexOf(f.net) >= 0 ? PEER_NET[f.net] : null;
      if (from) out.push({ from: from, to: values[f.key].replace(/0\.0\/16$/, ""), f: f });
    });
    return out;
  }
  function swapNets(text, swaps, wrap) {
    if (!swaps.length) return text;
    var re = new RegExp(NOT_IN + "(" + swaps.map(function (s) { return reEscape(s.from); }).join("|") +
      ")(\\d{1,3}\\.\\d{1,3}(?:\\/\\d{1,2})?)(?![\\d.])", "g");
    return text.replace(re, function (m, pre, from, rest) {
      var s = swaps.filter(function (x) { return x.from === from; })[0];
      return pre + wrap(s.f, s.to + rest);
    });
  }

  /* The reader's IdP in place of the guides' Okta: its URLs, its short name in
     provider names and callback paths, and its label in "# Sign-in IdP:" comments. */
  var IDP_MARK = function () { return String.fromCharCode(MARK_BASE + FIELDS.length + 1); };
  var OKTA_URL = new RegExp(reEscape(OKTA) + "(/v1/(?:authorize|token|userinfo)|/\\.well-known/openid-configuration)?(?![\\w/-])", "g");
  var OKTA_SLUG = /(--provider-name |\/\.auth\/login\/|providers create-oidc )okta(?![\w-])/g;
  var OKTA_LABEL = /(# Sign-in IdP: )Okta\b/g;
  function applyIdp(text, p) {
    function put(v) { return IDP_MARK() + v + MARK_END; }
    var tails = { "/v1/authorize": p.auth, "/v1/token": p.token, "/v1/userinfo": p.userinfo,
      "/.well-known/openid-configuration": p.issuer.replace(/\/$/, "") + "/.well-known/openid-configuration" };
    OKTA_URL.lastIndex = OKTA_SLUG.lastIndex = OKTA_LABEL.lastIndex = 0;
    return text.replace(OKTA_URL, function (m, tail) { return put(tail ? tails[tail] : p.issuer); })
      .replace(OKTA_SLUG, function (m, pre) { return pre + put(p.id); })
      .replace(OKTA_LABEL, function (m, pre) { return pre + put(p.label); });
  }

  function applyValues(root) {
    var active = FIELDS.filter(function (f) { return values[f.key] || (f.list && values[f.names]); });
    var signIn = idpById(values.idp);
    if (!active.length && !signIn) return;
    var nets = netSwaps(current.p, current.v);
    var markNet = function (f, v) { return String.fromCharCode(MARK_BASE + FIELDS.indexOf(f)) + v + MARK_END; };
    root.querySelectorAll("code").forEach(function (code) {
      if (code.closest("details:not(.src)")) return;
      var inline = !code.closest("pre");
      var walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT), n, nodes = [];
      while ((n = walker.nextNode())) nodes.push(n);
      nodes.forEach(function (t) {
        var before = t.nodeValue, text = before;
        active.forEach(function (f) {
          var open = String.fromCharCode(MARK_BASE + FIELDS.indexOf(f));
          if (f.list) { text = applyNetworks(text, open); return; }
          if (f.net) return;                       // handled together, below
          var put = open + values[f.key] + MARK_END;
          if (f.exact && inline && text === f.example) { text = put; return; }
          f.rules.forEach(function (re) {
            re.lastIndex = 0;
            text = text.replace(re, function (m, pre) { return pre + put; });
          });
        });
        if (signIn) text = applyIdp(text, signIn);
        text = swapNets(text, nets, markNet);
        if (text !== before) t.nodeValue = text;
      });
    });
  }

  /* Turn each marked value into a highlighted span, and drop any marker that
     highlighting split across two nodes. */
  function markValues(root) {
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), n, hits = [];
    while ((n = walker.nextNode())) if (/[\uE000-\uE0FF]/.test(n.nodeValue)) hits.push(n);
    hits.forEach(function (t) {
      var parts = t.nodeValue.split(/([\uE000-\uE0FE][^\uE000-\uE0FF]*\uE0FF)/);
      var frag = document.createDocumentFragment();
      parts.forEach(function (part) {
        var m = /^([\uE000-\uE0FE])([^\uE000-\uE0FF]*)\uE0FF$/.exec(part);
        var at = m ? m[1].charCodeAt(0) - MARK_BASE : -1;
        var f = FIELDS[at] || null;
        if (f || at === FIELDS.length || at === FIELDS.length + 1) {
          var span = document.createElement("span");
          span.className = "val";
          span.title = at === FIELDS.length + 1 ? "From your identity provider. The guide's example is Okta"
            : !f ? "Your name for this network. The guide's examples are " + NETS.labels.join(", ")
            : f.list ? "One of your known networks. The guide's examples are " + f.examples.join(", ")
            : f.net ? "In your network range. The guide's example range is " + f.example
            : "Your value. The guide's example is " + f.example;
          span.textContent = m[2];
          frag.appendChild(span);
        } else if (part) {
          frag.appendChild(document.createTextNode(part.replace(/[\uE000-\uE0FF]/g, "")));
        }
      });
      t.parentNode.replaceChild(frag, t);
    });
  }

  /* Re-render the guide on screen without losing the reader's place. */
  function repaintInPlace() {
    var key = current.p + ":" + current.v;
    if (!cache[key]) return;
    var heads = docEl.querySelectorAll("h2[id], h3[id]"), anchor = null, offset = 0;
    for (var i = 0; i < heads.length; i++) {
      var top = heads[i].getBoundingClientRect().top;
      if (top >= 0) { anchor = heads[i].id; offset = top; break; }
    }
    paint(cache[key], guideInfo(current.p, current.v).base, {});
    var el = anchor ? document.getElementById(anchor) : null;
    if (el) window.scrollBy({ top: el.getBoundingClientRect().top - offset, behavior: "instant" });
  }

  function showValuesState() {
    var count = valueCount();
    var badge = document.getElementById("values-badge"), note = document.getElementById("values-note");
    badge.hidden = !count; badge.textContent = count ? String(count) : "";
    note.hidden = !count;
    if (current.p === "peering") syncPeering(current.v);   // its overlap warning depends on the values
    document.getElementById("values-note-text").textContent = count
      ? (count === 1 ? "One of your values is active" : count + " of your values are active") + "; command changes are highlighted. System Name and Summary apply to diagrams only."
      : "";
    document.querySelectorAll("figure.diagram img").forEach(function (img) {
      if (!img.closest("#doc")) personalizeDiagram(img);   // the overview; guide diagrams repaint with the guide
    });
  }

  function initValues() {
    var dialog = document.getElementById("values-dialog"), form = document.getElementById("values-form");
    var holder = document.getElementById("values-fields"), groups = {}, rows = [], nets = [], netBox, addBtn, customTexts = [];
    if (!dialog || !dialog.showModal) {            // very old browser: hide the feature rather than half-work
      document.getElementById("values-open").hidden = true;
      return;
    }
    function makeRow(id, labelText, placeholder) {
      var row = document.createElement("div"), label = document.createElement("label");
      var input = document.createElement("input"), msg = document.createElement("p");
      row.className = "field"; msg.className = "msg"; msg.id = id + "-msg";
      label.htmlFor = id; label.textContent = labelText;
      input.id = id; input.type = "text"; input.placeholder = placeholder;
      input.autocomplete = "off"; input.spellcheck = false;
      input.setAttribute("autocapitalize", "none"); input.setAttribute("aria-describedby", msg.id);
      row.appendChild(label); row.appendChild(input); row.appendChild(msg);
      return { input: input, msg: msg, row: row, label: label };
    }
    FIELDS.forEach(function (f) {
      var set = groups[f.group];
      if (!set) {
        set = groups[f.group] = document.createElement("fieldset");
        var legend = document.createElement("legend");
        legend.textContent = f.group;
        set.appendChild(legend);
        holder.appendChild(set);
      }
      if (f.list) {
        var hint = document.createElement("p");
        hint.className = "hint"; hint.id = "val-nets-hint";
        hint.textContent = "One row per network you trust: a name, then an IP address or a CIDR range. The name is optional; " +
          "it labels the network in the diagrams and in the allowlist descriptions and comments. Add network adds a row; " +
          "\u00d7 removes one, and at least one must stay. The guides' three example ranges are replaced by your list, " +
          "however many entries it has.";
        netBox = document.createElement("div"); netBox.className = "nets";
        addBtn = document.createElement("button");
        addBtn.type = "button"; addBtn.className = "btn small add-net"; addBtn.id = "values-add-net";
        addBtn.textContent = "+ Add network";
        addBtn.addEventListener("click", function () { addNet("", "").nameInput.focus(); });
        set.appendChild(hint); set.appendChild(netBox); set.appendChild(addBtn);
        return;
      }
      var entry = makeRow("val-" + f.key, f.label, f.example);
      entry.f = f; entry.input.name = f.key;
      set.appendChild(entry.row);
      rows.push(entry);
      entry.input.addEventListener("input", function () { judge(entry); });
    });

    function hintFor(set, id, text) {
      var hint = document.createElement("p");
      hint.className = "hint"; hint.id = id; hint.textContent = text;
      set.appendChild(hint);
    }
    function fieldset(title) {
      var set = document.createElement("fieldset"), legend = document.createElement("legend");
      legend.textContent = title; set.appendChild(legend); holder.appendChild(set);
      return set;
    }
    var systemSet = fieldset("System Name and Summary");
    hintFor(systemSet, "val-system-hint", "Set a title and summary for the system shown in the cloud diagrams. Leave either blank to keep that guide's default. These values change diagrams only, not commands.");
    [["systemName", "System Name", "My private cloud"], ["summary", "Summary", "Private workloads and services behind controlled access."]]
      .forEach(function (item) {
        var max = item[0] === "systemName" ? 60 : 120;
        var entry = makeRow("val-" + item[0], item[1], item[2]);
        entry.input.name = item[0]; entry.input.maxLength = max;
        entry.input.setAttribute("aria-describedby", entry.msg.id + " val-system-hint");
        entry.max = max;
        entry.input.addEventListener("input", function () { judgeCustomText(entry); });
        systemSet.appendChild(entry.row); customTexts.push(entry);
      });
    holder.insertBefore(systemSet, holder.firstChild);
    var signInSet = fieldset("Sign-in (edge guides)");
    hintFor(signInSet, "val-idp-hint", "The identity provider your users sign in with. It fills the OIDC sign-in examples " +
      "in the public-edge guides with its issuer and endpoints (the guides' example is Okta) and names it in the edge " +
      "diagrams. Complete the <\u2026> parts with your own tenant's details.");
    var idpRow = document.createElement("div"), idpLabel = document.createElement("label"), idpSelect = document.createElement("select");
    idpRow.className = "field"; idpLabel.htmlFor = idpSelect.id = "val-idp"; idpLabel.textContent = "Identity provider";
    idpSelect.name = "idp"; idpSelect.setAttribute("aria-describedby", "val-idp-hint");
    [["", "As in the guides (Okta example)"]].concat(IDPS.map(function (p) { return [p.id, p.name]; })).forEach(function (o) {
      var option = document.createElement("option");
      option.value = o[0]; option.textContent = o[1];
      idpSelect.appendChild(option);
    });
    idpRow.appendChild(idpLabel); idpRow.appendChild(idpSelect); signInSet.appendChild(idpRow);

    var diagramSet = fieldset("Diagrams: private workloads");
    hintFor(diagramSet, "val-wl-hint", "Name the workloads in your private subnet; the diagrams list them (up to five rows, " +
      "then a count). The secure Ubuntu VM can be left out of the diagrams or given your name for it. These change the " +
      "diagrams only, not the commands.");
    var ubuntuRow = document.createElement("div"), ubuntuBox = document.createElement("input"), ubuntuLabel = document.createElement("label");
    ubuntuRow.className = "field check"; ubuntuBox.type = "checkbox"; ubuntuBox.id = ubuntuLabel.htmlFor = "val-ubuntu";
    ubuntuLabel.textContent = "Include the secure Ubuntu VM";
    ubuntuRow.appendChild(ubuntuBox); ubuntuRow.appendChild(ubuntuLabel); diagramSet.appendChild(ubuntuRow);
    var ubuntuName = makeRow("val-ubuntu-name", "Ubuntu VM name", "Secure Ubuntu 24.04");
    ubuntuName.input.classList.add("name"); ubuntuName.input.maxLength = 40;
    ubuntuName.input.addEventListener("input", function () { judgeName(ubuntuName); });
    ubuntuBox.addEventListener("change", function () { ubuntuName.input.disabled = !ubuntuBox.checked; });
    diagramSet.appendChild(ubuntuName.row);
    /* A list of names for one diagram card (workloads, managed services): rows with
       a remove button, an add button, and no duplicates. */
    function nameList(set, opt) {
      var box = document.createElement("div"), add = document.createElement("button"), list = { entries: [] };
      box.className = "nets";
      add.type = "button"; add.className = "btn small add-net"; add.id = "values-add-" + opt.id; add.textContent = "+ Add " + opt.noun;
      add.addEventListener("click", function () { addEntry("").input.focus(); });
      set.appendChild(box); set.appendChild(add);
      function addEntry(name) {
        var entry = makeRow("", "", ""), remove = document.createElement("button");
        remove.type = "button"; remove.className = "x net-remove"; remove.textContent = "\u00d7";
        entry.row.classList.add("wl"); entry.row.insertBefore(remove, entry.msg);
        entry.input.classList.add("name"); entry.input.maxLength = 40; entry.input.value = name; entry.remove = remove;
        entry.input.addEventListener("input", judgeList);
        remove.addEventListener("click", function () {
          var at = list.entries.indexOf(entry);
          list.entries.splice(at, 1); entry.row.remove(); renumber(); judgeList();
          (list.entries[Math.min(at, list.entries.length - 1)] || { input: add }).input.focus();
        });
        list.entries.push(entry); box.appendChild(entry.row); renumber();
        return entry;
      }
      function renumber() {
        list.entries.forEach(function (entry, i) {
          var id = "val-" + opt.id + "-" + (i + 1), title = opt.noun.charAt(0).toUpperCase() + opt.noun.slice(1);
          entry.input.id = id; entry.input.name = id; entry.label.htmlFor = id; entry.msg.id = id + "-msg";
          entry.input.setAttribute("aria-describedby", entry.msg.id + " " + opt.hint);
          entry.label.textContent = title + " " + (i + 1);
          entry.input.placeholder = opt.examples[i] || title + " name";
          entry.remove.setAttribute("aria-label", "Remove " + opt.noun + " " + (i + 1));
        });
        add.disabled = list.entries.length >= WORKLOADS_MAX;
      }
      /* returns the names to store, or null when one is invalid; empty rows are skipped */
      function judgeList() {
        var names = [], bad = false;
        list.entries.forEach(function (entry) {
          var v = judgeName(entry);
          if (v === null) { bad = true; return; }
          if (!v) return;
          if (names.indexOf(v) >= 0) { showResult(entry, v + " is already in the list."); bad = true; return; }
          names.push(v);
        });
        return bad ? null : names;
      }
      list.fill = function (names) {
        list.entries.forEach(function (entry) { entry.row.remove(); });
        list.entries = [];
        (names || []).forEach(function (name) { addEntry(name); });
        renumber(); judgeList();
      };
      list.judge = judgeList;
      list.firstBad = function () {
        return list.entries.filter(function (entry) { return entry.row.classList.contains("bad"); })[0].input;
      };
      return list;
    }
    var workloads = nameList(diagramSet, { id: "wl", noun: "workload", hint: "val-wl-hint",
      examples: ["Payroll API", "Customer portal", "Batch jobs"] });
    var serviceSet = fieldset("Diagrams: managed services");
    hintFor(serviceSet, "val-svc-hint", "Name the managed services your workloads reach over private endpoints (databases, " +
      "storage, secrets, queues). They replace the examples in the diagrams' managed services card (up to five rows, then " +
      "a count). The diagrams only, not the commands.");
    var services = nameList(serviceSet, { id: "svc", noun: "service", hint: "val-svc-hint",
      examples: ["Orders database", "Document storage", "App secrets"] });
    /* returns the name to store ("" for none), or null when invalid */
    function judgeName(entry) {
      var r = checkName(entry.input.value, true);
      showResult(entry, r.error);
      return r.error ? null : r.value;
    }
    function addNet(value, name) {
      var entry = makeRow("", "", "");
      var remove = document.createElement("button"), nameInput = document.createElement("input");
      remove.type = "button"; remove.className = "x net-remove"; remove.textContent = "\u00d7";
      nameInput.type = "text"; nameInput.className = "net-name"; nameInput.autocomplete = "off"; nameInput.maxLength = 40;
      entry.row.classList.add("net"); entry.row.insertBefore(nameInput, entry.input); entry.row.insertBefore(remove, entry.msg);
      entry.remove = remove; entry.nameInput = nameInput; entry.f = NETS; entry.input.value = value; nameInput.value = name;
      nameInput.addEventListener("input", judgeNets);
      remove.addEventListener("click", function () {
        var at = nets.indexOf(entry);
        if (nets.length < 2 || at < 0) return;
        nets.splice(at, 1); entry.row.remove(); renumber();
        nets[Math.min(at, nets.length - 1)].input.focus();
      });
      entry.input.addEventListener("input", judgeNets);
      nets.push(entry); netBox.appendChild(entry.row); renumber();
      return entry;
    }
    function renumber() {
      nets.forEach(function (entry, i) {
        var id = "val-net-" + (i + 1);
        entry.input.id = id; entry.input.name = id; entry.label.htmlFor = id;
        entry.msg.id = id + "-msg";
        entry.input.setAttribute("aria-describedby", entry.msg.id + " val-nets-hint");
        entry.label.textContent = "Network " + (i + 1);
        entry.input.placeholder = NETS.examples[i] || "10.20.0.0/16";
        entry.input.setAttribute("aria-label", "Network " + (i + 1) + " IP or CIDR");
        entry.nameInput.id = id + "-name"; entry.nameInput.name = id + "-name";
        entry.nameInput.placeholder = NETS.labels[i] || "Branch office";
        entry.nameInput.setAttribute("aria-label", "Network " + (i + 1) + " name (optional)");
        entry.nameInput.setAttribute("aria-describedby", entry.msg.id + " val-nets-hint");
        entry.remove.setAttribute("aria-label", "Remove network " + (i + 1));
        entry.remove.disabled = nets.length < 2;
      });
      addBtn.disabled = nets.length >= NETS.max;
    }

    function showResult(entry, error, note) {
      entry.row.classList.toggle("bad", !!error);
      if (error) entry.input.setAttribute("aria-invalid", "true"); else entry.input.removeAttribute("aria-invalid");
      entry.msg.textContent = error || note || "";
    }
    function judgeCustomText(entry) {
      var r = checkDiagramText(entry.input.value, entry.max);
      showResult(entry, r.error);
      return r.error ? null : r.value;
    }
    /* returns the value to store ("" for the example), or null when invalid */
    function judge(entry) {
      var raw = entry.input.value.trim();
      showResult(entry);
      if (!raw) return "";
      var r = entry.f.check(raw);
      if (r.error) { showResult(entry, r.error); return null; }
      showResult(entry, null, r.note);
      return r.value === entry.f.example ? "" : r.value;
    }
    /* returns { list, names } to store (list [] for the examples, names [] for
       none of the reader's own), or null when a row is invalid. A row without a
       range is skipped, name and all. */
    function judgeNets() {
      var list = [], names = [], bad = false;
      nets.forEach(function (entry) {
        var raw = entry.input.value.trim(), n = checkName(entry.nameInput.value);
        showResult(entry);
        entry.nameInput.removeAttribute("aria-invalid");
        if (n.error) { showResult(entry, n.error); entry.input.removeAttribute("aria-invalid"); entry.nameInput.setAttribute("aria-invalid", "true"); bad = true; return; }
        if (!raw) return;
        var r = checkCidr(raw);
        if (r.error) { showResult(entry, r.error); bad = true; return; }
        if (list.indexOf(r.value) >= 0) { showResult(entry, r.value + " is already in the list."); bad = true; return; }
        showResult(entry, null, r.note);
        list.push(r.value); names.push(n.value);
      });
      if (bad) return null;
      var mine = list.join() !== NETS.examples.join();
      return { list: mine ? list : [], names: cleanNames(names, names.length, mine) };
    }
    function fill() {
      rows.forEach(function (entry) { entry.input.value = values[entry.f.key] || ""; judge(entry); });
      customTexts.forEach(function (entry) {
        entry.input.value = values[entry.input.name] || "";
        judgeCustomText(entry);
      });
      nets.slice().forEach(function (entry) { entry.row.remove(); });
      nets = [];
      var names = values.netNames || (values.cidrs ? [] : NETS.labels);
      (values.cidrs || NETS.examples).forEach(function (v, i) { addNet(v, names[i] || ""); });
      judgeNets();
      idpSelect.value = values.idp || "";
      ubuntuBox.checked = values.ubuntu !== false; ubuntuName.input.disabled = !ubuntuBox.checked;
      ubuntuName.input.value = values.ubuntuName || ""; judgeName(ubuntuName);
      workloads.fill(values.workloads);
      services.fill(values.services);
    }
    function openDialog() { fill(); dialog.showModal(); }
    function clearValues() { values = {}; saveValues(); showValuesState(); repaintInPlace(); }

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var next = {}, firstBad = null;
      var judged = judgeNets();
      if (judged === null) {
        var badRow = nets.filter(function (entry) { return entry.row.classList.contains("bad"); })[0];
        firstBad = badRow.nameInput.getAttribute("aria-invalid") ? badRow.nameInput : badRow.input;
      } else {
        if (judged.list.length) next.cidrs = judged.list;
        if (judged.names.length) next.netNames = judged.names;
      }
      rows.forEach(function (entry) {
        var v = judge(entry);
        if (v === null) { firstBad = firstBad || entry.input; return; }
        if (v) next[entry.f.key] = v;
      });
      customTexts.forEach(function (entry) {
        var v = judgeCustomText(entry);
        if (v === null) { firstBad = firstBad || entry.input; return; }
        if (v) next[entry.input.name] = v;
      });
      if (idpById(idpSelect.value)) next.idp = idpSelect.value;
      if (!ubuntuBox.checked) next.ubuntu = false;
      var named = judgeName(ubuntuName);
      if (named === null) firstBad = firstBad || ubuntuName.input;
      else if (named) next.ubuntuName = named;
      [["workloads", workloads], ["services", services]].forEach(function (pair) {
        var listed = pair[1].judge();
        if (listed === null) firstBad = firstBad || pair[1].firstBad();
        else if (listed.length) next[pair[0]] = listed;
      });
      if (firstBad) { firstBad.focus(); return; }
      values = next; saveValues(); showValuesState();
      dialog.close();
      repaintInPlace();
    });
    document.getElementById("values-open").addEventListener("click", openDialog);
    document.getElementById("values-edit").addEventListener("click", openDialog);
    document.getElementById("values-close").addEventListener("click", function () { dialog.close(); });
    document.getElementById("values-reset").addEventListener("click", function () { dialog.close(); clearValues(); });
    document.getElementById("values-clear").addEventListener("click", clearValues);
    dialog.addEventListener("click", function (e) { if (e.target === dialog) dialog.close(); });   // click on the backdrop
    showValuesState();
  }

  /* ---- checklists ----
     Markdown task lists arrive as disabled checkboxes. Make them real: each
     item can be ticked, progress is shown above the list, and the ticks are
     remembered per guide in this browser. An item is keyed by its own text,
     so adding or reordering items does not shuffle the ticks. */
  var CHECKS_KEY = "perimeter.checks.v1";
  function loadChecks() {
    try { var v = JSON.parse(localStorage.getItem(CHECKS_KEY) || "{}"); return v && typeof v === "object" ? v : {}; }
    catch (e) { return {}; }
  }
  function saveChecks(all) {
    try { localStorage.setItem(CHECKS_KEY, JSON.stringify(all)); } catch (e) { /* ticks last for this visit */ }
  }
  function textKey(text) {
    var h = 5381, s = text.replace(/\s+/g, " ").trim();
    for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  function initChecklists(root) {
    var boxes = Array.prototype.slice.call(root.querySelectorAll('li > input[type="checkbox"]'));
    if (!boxes.length) return;
    var guide = current.p + ":" + current.v;
    var ticked = loadChecks()[guide];
    if (!Array.isArray(ticked)) ticked = [];
    var lists = [];

    boxes.forEach(function (box) {
      var li = box.parentNode, list = li.parentNode;
      var key = textKey(li.textContent);
      var label = document.createElement("label");
      while (li.firstChild) label.appendChild(li.firstChild);
      li.appendChild(label);
      li.classList.add("task");
      box.disabled = false;
      box.checked = ticked.indexOf(key) >= 0;
      li.classList.toggle("done", box.checked);
      box.setAttribute("data-key", key);
      box.addEventListener("change", function () {
        li.classList.toggle("done", box.checked);
        store(list);
      });
      if (lists.indexOf(list) < 0) lists.push(list);
    });

    lists.forEach(function (list) {
      list.classList.add("tasks");
      var bar = document.createElement("div"), count = document.createElement("span");
      var meter = document.createElement("progress"), clear = document.createElement("button");
      bar.className = "tasks-bar"; count.className = "tasks-count"; clear.className = "link-btn";
      count.setAttribute("aria-live", "polite");
      clear.type = "button"; clear.textContent = "Clear ticks";
      clear.addEventListener("click", function () {
        list.querySelectorAll('input[type="checkbox"]').forEach(function (b) {
          b.checked = false; b.parentNode.parentNode.classList.remove("done");
        });
        store(list);
      });
      bar.appendChild(count); bar.appendChild(meter); bar.appendChild(clear);
      list.parentNode.insertBefore(bar, list);
      list.tasksBar = { count: count, meter: meter, clear: clear };
      progress(list);
    });

    function progress(list) {
      var all = list.querySelectorAll('input[type="checkbox"]'), done = list.querySelectorAll('input[type="checkbox"]:checked').length;
      var ui = list.tasksBar;
      ui.meter.max = all.length; ui.meter.value = done;
      ui.count.textContent = done === all.length ? "All " + all.length + " done" : done + " of " + all.length + " done";
      ui.clear.hidden = done === 0;
    }
    function store(list) {
      var all = loadChecks(), keys = [];
      root.querySelectorAll('li.task input[type="checkbox"]:checked').forEach(function (b) { keys.push(b.getAttribute("data-key")); });
      if (keys.length) all[guide] = keys; else delete all[guide];
      saveChecks(all);
      progress(list);
    }
  }

  /* ---- search ----
     The guides are small, so the index is built in the browser the first
     time search opens: each guide is rendered off-screen and cut into one
     entry per h2/h3 section. Every word of the query must appear in a section
     for it to match; matches in a heading rank highest. */
  var searchIndex = null, searchBuilding = null, flashNext = null;

  function sectionsOf(p, v, html) {
    // parsed in a document with no browsing context, so its images never load
    var box = new DOMParser().parseFromString(html, "text/html").body;
    addHeadingIds(box);
    var h1 = box.querySelector("h1"), h2 = "", out = [];
    var entry = { p: p, v: v, id: "", title: h1 ? h1.textContent.trim() : guideInfo(p, v).label, parent: "", text: "" };
    Array.prototype.forEach.call(box.children, function (el) {
      if (el.tagName === "H2" || el.tagName === "H3") {
        out.push(entry);
        if (el.tagName === "H2") h2 = el.textContent.trim();
        entry = { p: p, v: v, id: el.id, title: el.textContent.trim(), parent: el.tagName === "H3" ? h2 : "", text: "" };
      } else if (el.tagName !== "H1" && el.tagName !== "DETAILS" && el.tagName !== "HR") {
        entry.text += " " + el.textContent;
      }
    });
    out.push(entry);
    return out.filter(function (e) { return e.title !== "Trademarks"; }).map(function (e) {
      e.text = e.text.replace(/\s+/g, " ").trim();
      e.titleLc = e.title.toLowerCase();
      e.parentLc = e.parent.toLowerCase();
      e.hay = e.titleLc + " " + e.text.toLowerCase();
      return e;
    });
  }

  function buildSearchIndex() {
    if (searchBuilding) return searchBuilding;
    var jobs = [], guides = [];
    Object.keys(PROVIDERS).forEach(function (p) {
      Object.keys(VARIANTS).forEach(function (v) { guides.push([p, v]); });
    });
    Object.keys(PEERINGS).forEach(function (v) { guides.push(["peering", v]); });
    guides.forEach(function (guide) {
      var p = guide[0], v = guide[1], info = guideInfo(p, v), key = p + ":" + v;
      var html = cache[key] ? Promise.resolve(cache[key])
        : fetch(info.base + "/" + info.file, { cache: "no-cache" })
            .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); })
            .then(function (md) { return (cache[key] = marked.parse(md)); });
      jobs.push(html.then(function (h) { return sectionsOf(p, v, h); }));
    });
    searchBuilding = Promise.all(jobs).then(function (lists) {
      searchIndex = Array.prototype.concat.apply([], lists);
      return searchIndex;
    });
    searchBuilding.catch(function () { searchBuilding = null; });   // let the next open try again
    return searchBuilding;
  }

  function searchFor(query) {
    var terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (query.trim().length < 2 || !searchIndex) return { terms: terms, hits: [] };
    var phrase = terms.join(" "), hits = [];
    searchIndex.forEach(function (e) {
      var score = 0;
      for (var i = 0; i < terms.length; i++) {
        var t = terms[i];
        if (e.hay.indexOf(t) < 0) return;                       // every word must appear
        if (e.titleLc.indexOf(t) >= 0) score += 12;
        else if (e.parentLc.indexOf(t) >= 0) score += 2;
        score += Math.min(5, e.hay.split(t).length - 1);
      }
      if (terms.length > 1 && e.hay.indexOf(phrase) >= 0) score += 8;
      if (e.p === current.p && e.v === current.v) score += 1;   // a nudge towards the guide being read
      hits.push({ e: e, score: score });
    });
    hits.sort(function (a, b) { return b.score - a.score; });
    return { terms: terms, hits: hits.slice(0, 30) };
  }

  /* a line of text with the query's words wrapped in <mark> */
  function fillMarked(el, text, terms) {
    var live = terms.filter(Boolean).map(function (t) { return t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); });
    if (!live.length) { el.textContent = text; return; }
    text.split(new RegExp("(" + live.join("|") + ")", "ig")).forEach(function (part, i) {
      if (!part) return;
      if (i % 2) { var m = document.createElement("mark"); m.textContent = part; el.appendChild(m); }
      else el.appendChild(document.createTextNode(part));
    });
  }
  function snippetOf(e, terms) {
    var lc = e.text.toLowerCase(), at = -1;
    terms.forEach(function (t) { var i = lc.indexOf(t); if (i >= 0 && (at < 0 || i < at)) at = i; });
    if (at < 0) return e.text.slice(0, 150) + (e.text.length > 150 ? "\u2026" : "");
    var from = Math.max(0, at - 60), to = Math.min(e.text.length, at + 100);
    return (from > 0 ? "\u2026" : "") + e.text.slice(from, to) + (to < e.text.length ? "\u2026" : "");
  }

  function initSearch() {
    var dialog = document.getElementById("search-dialog"), input = document.getElementById("search-input");
    var list = document.getElementById("search-results"), hint = document.getElementById("search-hint");
    var opener = document.getElementById("search-open"), active = -1;
    if (!dialog || !dialog.showModal) { opener.hidden = true; return; }

    function setActive(i) {
      var items = list.children;
      if (!items.length) { active = -1; input.removeAttribute("aria-activedescendant"); return; }
      active = (i + items.length) % items.length;
      Array.prototype.forEach.call(items, function (li, n) { li.classList.toggle("active", n === active); li.setAttribute("aria-selected", String(n === active)); });
      input.setAttribute("aria-activedescendant", items[active].id);
      items[active].scrollIntoView({ block: "nearest" });
    }
    function show() {
      var q = input.value;
      list.innerHTML = "";
      if (!searchIndex) { hint.textContent = "Loading the guides\u2026"; return; }
      if (q.trim().length < 2) { hint.textContent = "Type two or more letters. Every word has to appear in a section for it to match."; setActive(-1); return; }
      var res = searchFor(q);
      hint.textContent = res.hits.length ? (res.hits.length === 30 ? "Top 30 sections" : res.hits.length + (res.hits.length === 1 ? " section" : " sections"))
                                         : "Nothing matches \u201C" + q.trim() + "\u201D.";
      res.hits.forEach(function (h, i) {
        var e = h.e, li = document.createElement("li"), a = document.createElement("a");
        var where = document.createElement("span"), title = document.createElement("span"), snip = document.createElement("span");
        li.id = "search-hit-" + i; li.setAttribute("role", "option");
        a.href = hashFor(e.p, e.v, e.id);
        where.className = "where"; title.className = "title"; snip.className = "snip";
        where.textContent = guideInfo(e.p, e.v).label + (e.parent ? " \u00B7 " + e.parent : "");
        where.style.setProperty("--dot", ACCENTS[e.p]);
        fillMarked(title, e.title, res.terms);
        fillMarked(snip, snippetOf(e, res.terms), res.terms);
        a.appendChild(where); a.appendChild(title); a.appendChild(snip);
        a.addEventListener("click", function (ev) {
          if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;   // let "open in new tab" work
          ev.preventDefault();
          var target = a.getAttribute("href");
          flashNext = e.id || null;
          dialog.close();
          if (location.hash === target) onHashChange(); else location.hash = target;
        });
        li.appendChild(a);
        list.appendChild(li);
      });
      setActive(res.hits.length ? 0 : -1);
    }
    function openSearch() {
      if (dialog.open) return;
      dialog.showModal();
      input.select();
      show();
      buildSearchIndex().then(show, function () {
        hint.textContent = "Could not load the guides to search them. Search needs the page to be served over HTTP.";
      });
    }

    opener.addEventListener("click", openSearch);
    document.getElementById("search-close").addEventListener("click", function () { dialog.close(); });
    dialog.addEventListener("click", function (e) { if (e.target === dialog) dialog.close(); });
    input.addEventListener("input", show);
    input.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown") { e.preventDefault(); setActive(active + 1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); setActive(active - 1); }
      else if (e.key === "Enter") {
        e.preventDefault();
        var hit = list.children[active < 0 ? 0 : active];
        if (hit) hit.querySelector("a").click();
      }
      // a search field's own Escape only clears the text; one press should close
      else if (e.key === "Escape") { e.preventDefault(); dialog.close(); }
    });
    // "/" anywhere outside a text field, or Ctrl/Cmd+K, opens search
    document.addEventListener("keydown", function (e) {
      var t = e.target, typing = t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
      var slash = e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !typing;
      var k = (e.key === "k" || e.key === "K") && (e.ctrlKey || e.metaKey) && !e.altKey;
      if ((slash || k) && !document.querySelector("dialog[open]")) { e.preventDefault(); openSearch(); }
    });
  }

  /* ---- light / dark ----
     With no choice saved the page follows the system. The header switch flips
     to the other theme and remembers it; flipping back to what the system
     wants forgets the choice again, so the page goes back to following it. */
  var THEME_KEY = "perimeter.theme";
  var systemDark = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : { matches: false };
  function themeNow() {
    return document.documentElement.getAttribute("data-theme") || (systemDark.matches ? "dark" : "light");
  }
  function syncTheme() {
    var forced = document.documentElement.getAttribute("data-theme");
    var light = document.getElementById("hljs-light"), dark = document.getElementById("hljs-dark");
    // the two code-highlighting stylesheets are switched by their media attribute
    // paper always gets the light code theme, whatever the screen shows
    if (light) light.media = forced ? (forced === "light" ? "all" : "print") : "print, (prefers-color-scheme: light)";
    if (dark) dark.media = forced ? (forced === "dark" ? "screen" : "not all") : "screen and (prefers-color-scheme: dark)";
    var btn = document.getElementById("theme-toggle"), now = themeNow();
    if (btn) {
      var label = "Switch to " + (now === "dark" ? "light" : "dark") + " theme";
      btn.setAttribute("data-mode", now);
      btn.setAttribute("aria-label", label);
      btn.title = label;
    }
  }
  function setTheme(theme) {
    var system = systemDark.matches ? "dark" : "light";
    if (theme === system) {
      document.documentElement.removeAttribute("data-theme");
      try { localStorage.removeItem(THEME_KEY); } catch (e) {}
    } else {
      document.documentElement.setAttribute("data-theme", theme);
      try { localStorage.setItem(THEME_KEY, theme); } catch (e) {}
    }
    syncTheme();
  }
  function initTheme() {
    var btn = document.getElementById("theme-toggle");
    if (btn) btn.addEventListener("click", function () { setTheme(themeNow() === "dark" ? "light" : "dark"); });
    if (systemDark.addEventListener) systemDark.addEventListener("change", syncTheme);
    syncTheme();
  }

  /* ---- print / save as PDF ----
     The print stylesheet lays out the guide on screen as a document: no
     header, hero, toolbar or sidebar, wrapped code, link addresses spelled
     out. Paper is always light, so the theme is switched for the duration. */
  var themeBeforePrint;
  function printMeta() {
    var el = document.getElementById("print-meta");
    if (!el || !current.p) return;
    var when = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
    el.textContent = "Perimeter · " + guideInfo(current.p, current.v).label +
      " · " + location.href.replace(/^https?:\/\//, "") + " · printed " + when +
      (Object.keys(values).length ? " · commands show your own values" : "");
  }
  function initPrint() {
    var btn = document.getElementById("print-guide");
    if (btn) btn.addEventListener("click", function () { window.print(); });
    window.addEventListener("beforeprint", function () {
      printMeta();
      themeBeforePrint = document.documentElement.getAttribute("data-theme");
      document.documentElement.setAttribute("data-theme", "light");
      syncTheme();
    });
    window.addEventListener("afterprint", function () {
      if (themeBeforePrint) document.documentElement.setAttribute("data-theme", themeBeforePrint);
      else document.documentElement.removeAttribute("data-theme");
      syncTheme();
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
      if (flashNext === slug) {                 // arriving from search: show where the result is
        flashNext = null;
        t.classList.add("flash");
        setTimeout(function () { t.classList.remove("flash"); }, 2200);
      }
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
      setTitle();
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
    setTitle();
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

  function syncPeering(pair) {
    var a = document.getElementById("peering-a"), b = document.getElementById("peering-b");
    var selected = [a.value, b.value];
    if (PEERINGS[pair].providers.some(function (p) { return selected.indexOf(p) < 0; })) {
      a.value = PEERINGS[pair].providers[0]; b.value = PEERINGS[pair].providers[1];
    }
    [a, b].forEach(function (select, i) {
      Array.prototype.forEach.call(select.options, function (option) { option.disabled = option.value === (i ? a : b).value; });
      document.getElementById(i ? "peering-b-logo" : "peering-a-logo").src = select.value + "/logo.svg";
    });
    var clouds = PEERINGS[pair].providers;
    document.getElementById("peering-status").textContent = PEERINGS[pair].label + ": " +
      PEERINGS[pair].tunnels + " configured IPsec tunnels with BGP. Both workload networks remain private." +
      (peerRange(clouds[0]) === peerRange(clouds[1])
        ? " Your values give both networks the range " + peerRange(clouds[0]) + ": they must differ before the two can be connected." : "");
  }

  function init() {
    configureMarked();
    registerHcl();
    initTheme();
    initPrint();
    initValues();
    initSearch();
    addDiagramDownload(document.querySelector("#overview figure.diagram"), "perimeter-overview", "shared model");
    tabs.forEach(function (t) {
      t.addEventListener("click", function () { go(t.dataset.p, t.dataset.p === "peering" ? lastPeering : lastVariant); });
    });
    variantBtns.forEach(function (b) {
      b.addEventListener("click", function () { go(PROVIDERS[current.p] ? current.p : "aws", b.dataset.v); });
    });
    ["peering-a", "peering-b"].forEach(function (id) {
      document.getElementById(id).addEventListener("change", function () {
        var selected = [document.getElementById("peering-a").value, document.getElementById("peering-b").value];
        var pair = Object.keys(PROVIDERS).filter(function (p) { return selected.indexOf(p) >= 0; }).join("-");
        if (!Object.prototype.hasOwnProperty.call(PEERINGS, pair)) {
          document.getElementById("peering-status").textContent = "Choose two different cloud providers.";
          return;
        }
        go("peering", pair);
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
    // a deep link goes straight to its guide or section; a bare load keeps the hero
    var s = parseHash();
    if (s) render(s.p, s.v, { scroll: true, slug: s.slug, instant: true });
    else render("aws", "base", {});
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
