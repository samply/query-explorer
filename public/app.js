const find = selector => document.querySelector(selector);
const form = find('#filters');
const rows = find('#rows');
const count = find('#count');
const range = find('#range');
const previous = find('#previous');
const next = find('#next');
const checkPage = find('#check-page');
const download = find('#export');
const notice = find('#notice');
const dialog = find('#detail');
const detail = find('#detail-content');
const detailNotice = find('#detail-notice');
const downloadDetail = find('#export-detail');
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
const pageSize = 25;
const maxSelected = 500;
const selected = new Set();
let filters = {};
let offset = 0;
let total = 0;
let page = [];
let loading = false;
let exporting = false;
let listRequest;
let detailRequest;
let detailId;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function formatDate(value) {
  return value && Number.isFinite(Date.parse(value)) ? dateFormat.format(new Date(value)) : value ?? 'Unavailable';
}

function showNotice(message = '', element = notice) {
  element.textContent = message;
  element.hidden = !message;
}

async function request(path, options) {
  const response = await fetch(path, options);
  if (response.ok) return response;
  const data = await response.json().catch(() => null);
  throw new Error(data?.error ?? `Request failed (${response.status})`);
}

function updateControls() {
  checkPage.disabled = loading || !page.length;
  checkPage.checked = page.length > 0 && page.every(item => selected.has(item.id));
  checkPage.indeterminate = !checkPage.checked && page.some(item => selected.has(item.id));
  previous.disabled = loading || offset === 0;
  next.disabled = loading || offset + pageSize >= total;
  download.disabled = loading || exporting || (!total && !selected.size);
  download.textContent = exporting ? 'Exporting…'
    : selected.size ? `Export ${selected.size} selected` : 'Export filtered JSON';
}

function choose(id, checked) {
  if (checked && selected.size >= maxSelected && !selected.has(id)) {
    showNotice(`You can export up to ${maxSelected} selected records. Clear the selection to export all matching records.`);
    return false;
  }
  if (checked) selected.add(id);
  else selected.delete(id);
  return checked;
}

function render(message) {
  rows.replaceChildren();
  for (const item of page) {
    const check = node('input');
    check.type = 'checkbox';
    check.checked = selected.has(item.id);
    check.setAttribute('aria-label', 'Select ' + item.title);
    check.addEventListener('change', () => {
      check.checked = choose(item.id, check.checked);
      updateControls();
    });
    const name = node('button', item.title, 'query-name');
    name.type = 'button';
    name.addEventListener('click', () => openDetail(item.id, item.title));
    const checkCell = node('td', undefined, 'check');
    checkCell.append(check);
    const title = node('td');
    title.append(name, node('span', 'Measure/' + item.id, 'query-id'));
    const row = node('tr');
    row.append(checkCell, title, node('td', formatDate(item.date)));
    rows.append(row);
  }
  if (!page.length) {
    const cell = node('td', message ?? 'No queries match the current filters.', 'empty');
    cell.colSpan = 3;
    const row = node('tr');
    row.append(cell);
    rows.append(row);
  }
  count.textContent = message ? '' : `${total.toLocaleString()} ${total === 1 ? 'record' : 'records'}`;
  range.textContent = page.length ? `${offset + 1}–${offset + page.length} of ${total}` : '';
  updateControls();
}

async function load() {
  listRequest?.abort();
  const controller = new AbortController();
  listRequest = controller;
  loading = true;
  page = [];
  total = 0;
  showNotice();
  render('Loading query history…');
  try {
    const params = new URLSearchParams({ ...filters, offset, limit: pageSize });
    const data = await (await request('api/queries?' + params, { signal: controller.signal })).json();
    if (controller.signal.aborted) return;
    total = data.total;
    page = data.items;
    // The page can disappear when records are deleted; go to the last page instead.
    if (offset > 0 && !page.length && total) {
      offset = Math.floor((total - 1) / pageSize) * pageSize;
      return load();
    }
    loading = false;
    render();
  } catch (error) {
    if (controller.signal.aborted) return;
    loading = false;
    showNotice(error.message);
    render('Query history is unavailable.');
  }
}

function addField(list, label, value) {
  if (value !== null && value !== undefined) list.append(node('dt', label), node('dd', value));
}

const groupLabels = { all: 'AND', any: 'OR', not: 'NOT' };
const symbols = {
  'less than': '<', before: '<', 'more than': '>', after: '>',
  'at most': '≤', 'on or before': '≤', 'at least': '≥', 'on or after': '≥',
};

// The text after an attribute's name, such as ": male or female" or " ≥ 10 and ≤ 90 years".
function conditionText({ operator, values, unit }) {
  const suffix = unit ? ' ' + unit : '';
  if (operator === 'between') return ` ≥ ${values[0]} and ≤ ${values[1]}${suffix}`;
  if (symbols[operator]) return ` ${symbols[operator]} ${values[0]}${suffix}`;
  // "is", "is not", "is missing" and "is present"
  return ': ' + [operator.replace(/^is ?/, ''), values.join(' or ')].filter(Boolean).join(' ') + suffix;
}

function criteriaNode(item) {
  const element = node('li');
  if (item.type === 'attribute') {
    element.append(node('strong', item.attribute), conditionText(item));
  } else if (item.type === 'everyone') {
    element.append('All patients (no restrictions)');
  } else if (item.type === 'unknown') {
    element.append(node('span', 'Not interpreted: ', 'uninterpreted'), node('code', item.cql));
  } else {
    if (item.type === 'record') {
      element.append('Has a record of type ', node('strong', item.record), item.children.length ? ' where' : '');
    } else element.append(node('span', groupLabels[item.type], 'operator'));
    if (item.children.length) {
      const list = node('ul');
      list.append(...item.children.map(criteriaNode));
      element.append(list);
    }
  }
  return element;
}

async function openDetail(id, title) {
  detailRequest?.abort();
  const controller = new AbortController();
  detailRequest = controller;
  detailId = id;
  showNotice('', detailNotice);
  find('#detail-title').textContent = title;
  detail.replaceChildren(node('p', 'Loading query details…'));
  dialog.showModal();
  try {
    const item = await (await request('api/queries/' + encodeURIComponent(id), { signal: controller.signal })).json();
    if (controller.signal.aborted) return;
    const metadata = node('dl');
    addField(metadata, 'Measure', 'Measure/' + item.id);
    addField(metadata, 'Stored', formatDate(item.date));
    addField(metadata, 'Measure URL', item.url);
    addField(metadata, 'Measure version', item.version);
    detail.replaceChildren(metadata);
    if (item.unresolvedLibraries.length) {
      detail.append(node('p', 'Unresolved Library references: ' + item.unresolvedLibraries.join(', ')));
    }
    for (const library of item.libraries) {
      const section = node('section');
      section.append(node('h3', library.title ?? library.url ?? 'Library/' + library.id));
      if (!library.cql.length) section.append(node('p', 'This Library contains no CQL.'));
      library.cql.forEach((source, index) => {
        const criteria = library.criteria[index];
        section.append(node('h4', 'Search criteria'));
        if (criteria) {
          const list = node('ul', undefined, 'criteria');
          list.append(criteriaNode(criteria));
          section.append(list);
        } else section.append(node('p', 'This CQL does not define InInitialPopulation, so no criteria can be shown.'));
        const pre = node('pre');
        pre.tabIndex = 0;
        pre.append(node('code', source));
        const full = node('details');
        full.append(node('summary', 'Full CQL'), pre);
        section.append(full);
      });
      detail.append(section);
    }
  } catch (error) {
    if (!controller.signal.aborted) detail.replaceChildren(node('p', error.message));
  }
}

function applyFilters() {
  filters = Object.fromEntries([...new FormData(form)].filter(([, value]) => value.trim()));
  selected.clear();
  offset = 0;
  load();
}

form.addEventListener('submit', event => { event.preventDefault(); applyFilters(); });
find('#clear').addEventListener('click', () => { form.reset(); applyFilters(); });
previous.addEventListener('click', () => { offset -= pageSize; load(); });
next.addEventListener('click', () => { offset += pageSize; load(); });
find('#refresh').addEventListener('click', () => load());
dialog.addEventListener('close', () => detailRequest?.abort());
checkPage.addEventListener('change', () => {
  for (const item of page) choose(item.id, checkPage.checked);
  render();
});
async function saveExport(body) {
  const response = await request('api/export', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const href = URL.createObjectURL(await response.blob());
  const link = node('a');
  link.href = href;
  link.download = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] ?? 'queries.json';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

downloadDetail.addEventListener('click', async () => {
  const id = detailId;
  showNotice('', detailNotice);
  downloadDetail.disabled = true;
  try {
    await saveExport({ ids: [id] });
  } catch (error) {
    if (id === detailId) showNotice(error.message, detailNotice);
  } finally {
    downloadDetail.disabled = false;
  }
});
download.addEventListener('click', async () => {
  exporting = true;
  showNotice();
  updateControls();
  try {
    await saveExport(selected.size ? { ids: [...selected] } : { filters });
  } catch (error) {
    showNotice(error.message);
  } finally {
    exporting = false;
    updateControls();
  }
});

load();
