document.addEventListener('DOMContentLoaded', function () {
  var input = document.getElementById('search-input');
  var list = document.querySelector('.post-list');
  var empty = document.getElementById('search-empty');
  if (!input || !list) return;
  var cards = Array.prototype.slice.call(list.querySelectorAll('.card'));
  var byUrl = {};
  fetch('search.json').then(function (r) { return r.json(); }).then(function (j) {
    j.forEach(function (it) { byUrl[it.url] = it.title + ' ' + it.desc + ' ' + it.tags; });
    input.dispatchEvent(new Event('input'));
  }).catch(function () {});
  function norm(s) { return (s || '').toLowerCase(); }
  input.addEventListener('input', function () {
    var words = norm(input.value.trim()).split(/\s+/).filter(Boolean);
    var shown = 0;
    cards.forEach(function (card) {
      var a = card.querySelector('a'); var url = a ? a.getAttribute('href') : '';
      var hay = norm(byUrl[url] || card.textContent || '');
      var hit = words.every(function (w) { return hay.indexOf(w) !== -1; });
      card.style.display = hit ? '' : 'none';
      if (hit) shown++;
    });
    if (empty) empty.style.display = shown ? 'none' : '';
  });
});
