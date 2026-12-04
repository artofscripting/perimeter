/* Applies a saved light/dark choice before the page paints, so there is no
   flash of the other theme. It is a separate, tiny file because the page's
   content security policy allows no inline script. The switch itself, and
   everything else, lives in app.js. */
(function () {
  try {
    var saved = localStorage.getItem("perimeter.theme");
    if (saved === "light" || saved === "dark") document.documentElement.setAttribute("data-theme", saved);
  } catch (e) { /* storage unavailable: follow the system setting */ }
})();
