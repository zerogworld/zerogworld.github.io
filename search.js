document.addEventListener('DOMContentLoaded', function () {
  var input = document.getElementById('search-input');
  var list = document.querySelector('.post-list');
  var empty = document.getElementById('search-empty');
  if (!input || !list) return;
  var cards = Array.prototype.slice.call(list.querySelectorAll('.card'));
  var data = null;
  fetch('search.json').then(function (r) { return r.json(); }).then(function (j) { data = j; }).catch(function () {});
  function norm(s) { return (s || '').toLowerCase().replace(/\s+/g, ''); }
  input.addEventListener('input', function () {
    var q = norm(input.value.trim());
    var shown = 0;
    cards.forEach(function (card, i) {
      var hay = '';
      if (data && data[i]) hay = data[i].title + ' ' + data[i].desc + ' ' + data[i].tags;
      else hay = card.textContent || '';
      var hit = !q || norm(hay).indexOf(q) !== -1;
      card.style.display = hit ? '' : 'none';
      if (hit) shown++;
    });
    if (empty) empty.style.display = shown ? 'none' : '';
  });
});
