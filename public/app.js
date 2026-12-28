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

const fieldNames = {
  gender: 'Gender', age: 'Age', diagnosis: 'Diagnosis', age_at_diagnosis: 'Age at diagnosis',
  'date-of-birth': 'Birth date', 'date-of-diagnosis': 'Date of diagnosis',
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
  const unit = { age: ' years', age_at_diagnosis: ' years', body_weight: ' kg' }[key] ?? '';
  if (min === max) return min + unit;
  if (min === undefined) return (typeof max === 'string' ? 'on or before ' : 'at most ') + max + unit;
  if (max === undefined) return (typeof min === 'string' ? 'on or after ' : 'at least ') + min + unit;
  return min + ' to ' + max + unit;
}

function renderAst({ key, operand, children }) {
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

function queryViews(ast, source) {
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
      if (!ast) {
        panel.replaceChildren(node('p', 'This query could not be fully reconstructed. Select CQL to inspect the original query.', 'uninterpreted'));
        return;
      }
      const list = node('ul', undefined, 'criteria');
      list.append(renderAst(ast));
      panel.replaceChildren(list);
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
        section.append(queryViews(library.ast[index], source));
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
