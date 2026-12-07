(function () {
  var KEY = 'blog-theme';
  var root = document.documentElement;
  var btn = document.getElementById('theme-toggle');
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) {}
  if (saved === 'dark' || saved === 'light') { root.setAttribute('data-theme', saved); }
  function sync() {
    if (!btn) return;
    btn.textContent = root.getAttribute('data-theme') === 'dark' ? '浅色' : '深色';
  }
  sync();
  if (btn) {
    btn.addEventListener('click', function () {
      var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      try { localStorage.setItem(KEY, next); } catch (e) {}
      sync();
    });
  }
})();
