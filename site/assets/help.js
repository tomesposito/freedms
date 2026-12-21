const form = document.querySelector('form[role=search]');
const input = form.querySelector('input');
const results = document.querySelector('#results');
const groups = document.querySelector('.groups');
let index;

function filter() {
  const query = input.value.trim().toLowerCase();
  results.hidden = !query;
  groups.hidden = !!query;
  results.replaceChildren();
  if (!query) return;
  if (!index) {
    results.textContent = 'Loading help…';
    return;
  }
  const terms = query.split(/\s+/);
  for (const item of index) {
    const text = [item.kind, item.title, item.keywords].join(' ').toLowerCase();
    if (!terms.every(term => text.includes(term))) continue;
    const link = document.createElement('a');
    link.href = item.href;
    const label = item.kind === 'article' ? 'Article' : 'Release note';
    link.textContent = label + ' — ' + item.title;
    results.append(link);
  }
  if (!results.children.length) results.textContent = 'No matches. Try a shorter search or clear the box to browse.';
}

input.addEventListener('input', filter);
form.addEventListener('submit', event => {
  event.preventDefault();
  filter();
});
fetch('/help/search-index.json').then(response => {
  if (!response.ok) throw Error('Help index unavailable');
  return response.json();
}).then(data => {
  index = data;
  filter();
}).catch(() => {
  form.hidden = true;
  groups.hidden = false;
  results.hidden = false;
  results.textContent = 'Search is unavailable. Browse the articles and release notes below.';
});
