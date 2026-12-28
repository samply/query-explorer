const find = selector => document.querySelector(selector);
const form = find('#filters');
const rows = find('#rows');
const count = find('#count');
// The same paging controls appear above and below the results.
const pagers = [...document.querySelectorAll('.pagination')];
for (const pager of pagers) pager.append(find('#pager').content.cloneNode(true));
const checkAll = find('#check-all');
const download = find('#export');
const notice = find('#notice');
const dialog = find('#detail');
const detail = find('#detail-content');
const detailNotice = find('#detail-notice');
const downloadDetail = find('#export-detail');
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
const maxListed = 500;
// The selection covers all pages. `listed` holds the selected IDs or, once everything matching
// the filters is selected, the IDs that were deselected again.
let allSelected = false;
const listed = new Set();
let filters = {};
let offset = 0;
let pageSize = 25;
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

const lastOffset = () => Math.max(0, Math.floor((total - 1) / pageSize) * pageSize);

function updateControls() {
  const chosen = selectedCount();
  checkAll.disabled = loading || !total;
  checkAll.checked = total > 0 && chosen === total;
  checkAll.indeterminate = chosen > 0 && chosen < total;
  for (const pager of pagers) {
    for (const button of pager.querySelectorAll('[data-page]')) {
      const backward = ['first', 'previous'].includes(button.dataset.page);
      button.disabled = loading || (backward ? offset === 0 : offset + pageSize >= total);
    }
    pager.querySelector('.page-size').value = pageSize;
  }
  download.disabled = loading || exporting || !total;
  download.textContent = exporting ? 'Exporting…'
    : chosen ? `Export ${chosen.toLocaleString()} selected` : 'Export filtered JSON';
}

const isSelected = id => allSelected !== listed.has(id);
const selectedCount = () => allSelected ? Math.max(0, total - listed.size) : listed.size;

function selectAll(all) {
  allSelected = all;
  listed.clear();
}

// Returns whether the query is selected afterwards.
function choose(id, checked) {
  if (checked === allSelected) listed.delete(id);
  else if (listed.size < maxListed) listed.add(id);
  else {
    showNotice(allSelected
      ? `You can deselect up to ${maxListed} queries. Use the filters to narrow the results instead.`
      : `You can select up to ${maxListed} queries one by one. Select all to go beyond that.`);
    return !checked;
  }
  if (!selectedCount()) selectAll(false);
  return checked;
}

function render(message) {
  rows.replaceChildren();
  for (const item of page) {
    const check = node('input');
    check.type = 'checkbox';
    check.checked = isSelected(item.id);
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
    row.append(checkCell, title, node('td', formatDate(item.date) + (item.date ? ' UTC' : '')));
    rows.append(row);
  }
  if (!page.length) {
    const cell = node('td', message ?? 'No queries match the current filters.', 'empty');
    cell.colSpan = 3;
    const row = node('tr');
    row.append(cell);
    rows.append(row);
  }
  count.textContent = total ? `Select all ${total.toLocaleString()} ${total === 1 ? 'query' : 'queries'}` : 'Select all';
  for (const pager of pagers) {
    pager.querySelector('.range').textContent = page.length ? `${offset + 1}–${offset + page.length} of ${total}` : '';
  }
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
      offset = lastOffset();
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

const fieldNames = {
  gender: 'Gender', donor_age: 'Age', diagnosis: 'Diagnosis', diagnosis_age_donor: 'Age at diagnosis',
  'date-of-birth': 'Birth date', date_of_diagnosis: 'Date of diagnosis', identifier: 'Patient identifier',
  SampleDiagnosis: 'Sample diagnosis', lastUpdated: 'Patient record last updated',
  body_weight: 'Body weight', bmi: 'BMI', smoking_status: 'Smoking status',
  sample_kind: 'Sample type', sampling_date: 'Sampling date', fasting_status: 'Fasting status',
  storage_temperature: 'Storage temperature',
};
const valueNames = {
  gender: new Map([['male', 'Male'], ['female', 'Female'], ['other', 'Other'], ['unknown', 'Unknown']]),
  sample_kind: new Map([['blood-serum', 'Serum'], ['blood-plasma', 'Plasma'], ['whole-blood', 'Whole blood']]),
  storage_temperature: new Map([['temperatureRoom', 'Room temperature'], ['temperatureLN', 'Liquid nitrogen']]),
};

function valueText({ key, type, value }) {
  if (type !== 'BETWEEN') return valueNames[key]?.get(value) ?? String(value);
  const { min, max } = value;
  const unit = { donor_age: ' years', diagnosis_age_donor: ' years', body_weight: ' kg', bmi: ' kg/m²' }[key] ?? '';
  if (min === max) return min + unit;
  if (min === undefined) return (typeof max === 'string' ? 'on or before ' : 'at most ') + max + unit;
  if (max === undefined) return (typeof min === 'string' ? 'on or after ' : 'at least ') + min + unit;
  return min + ' to ' + max + unit;
}

function renderCheck({ field, check, value, children }) {
  const row = node('li');
  if (check === 'exists' || check === 'absent') {
    row.append(check === 'absent' ? 'No ' : 'Has a matching ', field, ' record');
    if (children.length) {
      const list = node('ul');
      list.append(...children.map(renderAst));
      row.append(' where', list);
    }
    return row;
  }
  row.append(node('strong', Object.hasOwn(fieldNames, field) ? fieldNames[field] : field));
  if (check === 'missing' || check === 'present') row.append(' is ' + check);
  else if (check === 'ambiguous') {
    row.append(' ' + value.code + ' (original selection could be ' + value.options.join(' or ') + ')');
  } else {
    const unit = { bmi: ' kg/m²', body_weight: ' kg' }[field] ?? '';
    row.append(' ' + check + ' ' + value + unit);
  }
  return row;
}

function renderAst(item) {
  if (item.check) return renderCheck(item);
  const { key, operand, children } = item;
  if (!children.length) return node('li', 'All patients (no restrictions)');
  if (!key && operand !== 'NOT' && children.length === 1) return renderAst(children[0]);
  const row = node('li');
  if (key) {
    row.append(node('strong', fieldNames[key] ?? key), ' ');
    children.forEach((child, i) => {
      if (i) row.append(node('span', ' OR ', 'operator'));
      row.append(valueText(child));
    });
  } else {
    const label = { AND: 'Match all (AND)', OR: 'Match any (OR)', NOT: 'Exclude (NOT)' }[operand];
    const list = node('ul');
    list.append(...children.map(renderAst));
    row.append(node('span', label, 'operator'), list);
  }
  return row;
}

function hasNegation(item) {
  return item.operand === 'NOT' || item.children?.some(hasNegation);
}

function queryViews(ast, source, display) {
  const block = node('div', undefined, 'query-views');
  const controls = node('div', undefined, 'view-controls');
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', 'Query view');
  const panel = node('div');
  const summary = node('button', 'Search criteria', 'text-button');
  const tree = node('button', 'AST', 'text-button');
  const cql = node('button', 'CQL', 'text-button');
  tree.disabled = !ast;
  function show(view) {
    for (const button of controls.children) button.setAttribute('aria-pressed', String(button === view));
    if (view === summary) {
      if (!ast && !display) {
        panel.replaceChildren(node('p', 'This query could not be fully reconstructed. Select CQL to inspect the original query.', 'uninterpreted'));
        return;
      }
      const list = node('ul', undefined, 'criteria');
      list.append(renderAst(ast ?? display));
      panel.replaceChildren(list);
      if (!ast) panel.append(node('p', 'A unique BBMRI AST could not be reconstructed. The export retains the CQL with a null AST.', 'uninterpreted'));
    } else {
      const pre = node('pre');
      pre.tabIndex = 0;
      pre.append(node('code', view === tree ? JSON.stringify(ast, null, 2) : source));
      panel.replaceChildren(pre);
    }
  }
  for (const button of [summary, tree, cql]) {
    button.type = 'button';
    button.addEventListener('click', () => show(button));
    controls.append(button);
  }
  block.append(controls, panel);
  if (ast && hasNegation(ast)) {
    block.append(node('p', 'This Lens AST uses NOT. Focus supports only AND and OR.', 'uninterpreted'));
  }
  show(summary);
  return block;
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
        if (library.cql.length > 1) section.append(node('h4', 'Query ' + (index + 1)));
        section.append(queryViews(library.ast[index], source, library.display?.[index]));
      });
      detail.append(section);
    }
  } catch (error) {
    if (!controller.signal.aborted) detail.replaceChildren(node('p', error.message));
  }
}

function applyFilters() {
  filters = Object.fromEntries([...new FormData(form)].filter(([, value]) => value.trim()));
  selectAll(false);
  offset = 0;
  load();
}

form.addEventListener('submit', event => { event.preventDefault(); applyFilters(); });
find('#clear').addEventListener('click', () => { form.reset(); applyFilters(); });
for (const pager of pagers) {
  pager.addEventListener('click', event => {
    const target = event.target.closest('[data-page]')?.dataset.page;
    if (!target) return;
    offset = { first: 0, previous: Math.max(0, offset - pageSize), next: offset + pageSize, last: lastOffset() }[target];
    load();
  });
  pager.querySelector('.page-size').addEventListener('change', event => {
    pageSize = Number(event.target.value);
    // Stay on the page that contains the first result currently shown.
    offset = Math.floor(offset / pageSize) * pageSize;
    load();
  });
}
find('#refresh').addEventListener('click', () => load());
dialog.addEventListener('close', () => detailRequest?.abort());
checkAll.addEventListener('change', () => {
  selectAll(checkAll.checked);
  showNotice();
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
    await saveExport(allSelected ? { filters, exclude: [...listed] } : listed.size ? { ids: [...listed] } : { filters });
  } catch (error) {
    showNotice(error.message);
  } finally {
    exporting = false;
    updateControls();
  }
});

load();
