'use strict';

const batchId = param('batch');
let S = null; // {id, name, course, batch, slots, tests, spare}
let flat = []; // every page of the scan in order; the columns are this list cut into tests

// A test is pages per test long, plus the scratch paper on its end: the pages after it in the scan
// that it was pulled down over, because the student's scrap work went through the scanner behind
// their test.
const slots = () => S.batch.pages_per_test;
const lengths = () => S.tests.map((t) => t.pages.length);
const STEP = 162; // a cell and the gap under it (.organize .cell height and .col gap)

// Where each test starts in the flat list.
function starts() {
  let at = 0;
  return lengths().map((n) => (at += n) - n);
}

// ------------------------------------------------------------------ rendering

function render() {
  const b = S.batch;
  const scratch = S.tests.filter((t) => t.pages.length > slots()).length;
  $('#file').textContent = b.filename;
  $('#count').textContent = `${plural(b.tests, 'test', 'tests')} of ${plural(slots(), 'page', 'pages')}` +
    (scratch ? `, ${scratch} with scratch paper` : '');
  $('#checked-state').replaceChildren(b.checked
    ? h('span', {}, '✓ Order checked')
    : h('span', { class: 'warning' }, 'Order not checked yet'));
  $('#warning').replaceChildren(b.annotations
    ? h('span', { class: 'warning' },
      `${plural(b.annotations, 'comment is', 'comments are')} already placed on these tests. ` +
      'Moving a page now leaves them on the slot they were placed on.')
    : '');
  if (!flat.length) {
    $('#board').replaceChildren(h('p', { class: 'muted' }, 'This file has no pages in it.'));
    return;
  }
  const at = starts();
  $('#board').replaceChildren(h('div', { class: 'organize' },
    labelColumn(), S.tests.map((t, i) => testColumn(t, i, at[i])), spareColumn()));
}

// The pages past the last test. They belong to no test, but can be dragged into one, or taken as
// scratch paper by pulling the last test down over them.
function spareColumn() {
  const first = lengths().reduce((a, n) => a + n, 0);
  if (first >= flat.length) return null;
  const cells = [];
  for (let i = first; i < flat.length; i++) cells.push(cell(i));
  return h('div', { class: 'col spare' },
    h('div', { class: 'head' },
      h('strong', {}, 'Left over'),
      h('div', { class: 'muted' }, 'Not part of any test')),
    cells);
}

// One row per page slot, then one per page of scratch paper the longest test has.
function labelColumn() {
  const rows = [];
  for (let k = 0; k < Math.max(slots(), ...lengths()); k++) {
    rows.push(h('div', { class: 'slot' },
      h('div', {}, `Page ${k + 1}`),
      h('div', { class: 'muted' }, k < slots() ? S.slots[k] || '' : 'Scratch paper'),
      h('div', { class: 'row' },
        h('button', { class: 'link', title: 'Turn this row upside down', onclick: () => flipRow(k, 'upside_down') }, 'All 180°'),
        h('button', { class: 'link', title: 'Mirror this row', onclick: () => flipRow(k, 'mirrored') }, 'All ⇄'))));
  }
  return h('div', { class: 'col labels' }, h('div', { class: 'head' }), rows);
}

function testColumn(t, i, first) {
  return h('div', { class: 'col' },
    h('div', { class: 'head' },
      h('strong', {}, `Test ${i + 1}`),
      h('div', { class: 'muted' }, studentName(t))),
    t.pages.map((_, k) => cell(first + k, k >= slots())),
    pullBar(t, i));
}

function thumb(p) {
  return h('img', { src: pageUrl(S.batch.key, p.scan_page, true), alt: '', loading: 'lazy', class: flipClass(p) });
}

function cell(i, scratch = false) {
  const p = flat[i];
  const flipButton = (field, label, title) => h('button', {
    class: p[field] ? 'on' : '',
    title,
    onclick: (e) => { e.stopPropagation(); flip(i, field); },
  }, label);
  const el = h('div', { class: scratch ? 'cell scratch' : 'cell', draggable: true, 'data-at': String(i) },
    thumb(p),
    h('span', { class: 'pnum' }, `p. ${p.scan_page + 1}`),
    scratch ? h('span', { class: 'tag' }, 'Scratch') : null,
    h('span', { class: 'tools' },
      flipButton('upside_down', '180°', 'Upside down'),
      flipButton('mirrored', '⇄', 'Mirrored')));
  el.addEventListener('click', () => showImage(pageUrl(S.batch.key, p.scan_page), flipClass(p)));
  el.addEventListener('dragstart', (e) => {
    // text/plain as well: WebKit drops a drag whose data has no type it knows.
    e.dataTransfer.setData('application/x-page', String(i));
    e.dataTransfer.setData('text/plain', String(i));
    e.dataTransfer.effectAllowed = 'move';
    el.classList.add('dragging');
  });
  // A cancelled drag does not always end with dragend in WebKit, so the next press clears it too.
  el.addEventListener('dragend', () => el.classList.remove('dragging'));
  el.addEventListener('mousedown', () => {
    document.querySelectorAll('.organize .dragging').forEach((c) => c.classList.remove('dragging'));
  });
  el.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes('application/x-page')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    el.classList.add('drop-target');
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    el.classList.remove('drop-target');
    move(parseInt(e.dataTransfer.getData('application/x-page'), 10), i);
  });
  return el;
}

// ------------------------------------------------------------------ scratch paper

const pullLabel = (extra) => (extra ? `⇕ ${plural(extra, 'scratch page', 'scratch pages')}` : '⇣ Scratch paper');

// The bar under a test pulls it longer or shorter, a page at a time. Pulled down, it takes the pages
// after it as scratch paper, and every test after it moves along by as many; pushed back up, it
// gives them back. It never gets shorter than pages per test.
function pullBar(t, i) {
  const bar = h('div', {
    class: 'pull',
    title: 'Pull down to take the pages below as this test’s scratch paper; push up to give them back',
  }, pullLabel(t.pages.length - slots()));
  bar.addEventListener('pointerdown', (e) => startPull(e, bar, i));
  return bar;
}

// While pulling, the pages to be taken show up faded under the test and fade out where they are
// now; pages to be given back fade out of it. The board scrolls when the pointer nears its edge,
// the faster the nearer, and gets room below the columns to scroll into: a bar at the bottom of the
// window has nowhere to be pulled down to otherwise.
function startPull(e, bar, i) {
  if (e.button !== 0) return;
  e.preventDefault();
  const board = $('#board');
  const col = bar.parentElement;
  const size = S.tests[i].pages.length;
  const end = starts()[i] + size;
  const most = flat.length - starts()[i]; // every page after it
  const y0 = e.clientY;
  const top0 = board.scrollTop;
  let y = e.clientY;
  let want = size;
  let frame = 0;

  const show = () => {
    const steps = Math.round((y - y0 + board.scrollTop - top0) / STEP);
    const next = Math.min(most, Math.max(slots(), size + steps));
    if (next === want) return;
    want = next;
    col.querySelectorAll('.ghost').forEach((g) => g.remove());
    for (let k = end; k < end + want - size; k++) {
      bar.before(h('div', { class: 'cell scratch ghost' },
        thumb(flat[k]), h('span', { class: 'pnum' }, `p. ${flat[k].scan_page + 1}`), h('span', { class: 'tag' }, 'Scratch')));
    }
    for (const c of board.querySelectorAll('.cell[data-at]')) {
      const at = Number(c.dataset.at);
      c.classList.toggle('taken', at >= end && at < end + want - size);
      c.classList.toggle('leaving', at >= end - size + want && at < end);
    }
    bar.textContent = pullLabel(want - slots());
  };
  const edge = () => {
    const r = board.getBoundingClientRect();
    const by = y > r.bottom - 48 ? Math.min(12, (y - r.bottom + 48) / 4)
      : y < r.top + 48 ? -Math.min(12, (r.top + 48 - y) / 4) : 0;
    if (by) {
      board.scrollTop += by;
      show();
    }
    frame = requestAnimationFrame(edge);
  };
  const onMove = (ev) => {
    y = ev.clientY;
    show();
  };
  const finish = (ev) => {
    cancelAnimationFrame(frame);
    board.classList.remove('pulling');
    bar.removeEventListener('pointermove', onMove);
    bar.removeEventListener('pointerup', finish);
    bar.removeEventListener('pointercancel', finish);
    if (ev.type === 'pointerup' && want !== size) resize(i, want);
    else render();
  };
  bar.setPointerCapture(e.pointerId);
  bar.classList.add('pulling');
  board.classList.add('pulling');
  bar.addEventListener('pointermove', onMove);
  bar.addEventListener('pointerup', finish);
  bar.addEventListener('pointercancel', finish);
  frame = requestAnimationFrame(edge);
}

async function resize(i, size) {
  const next = lengths();
  next[i] = size;
  const lost = losses(next);
  if (lost && !await confirmBox(lost, 'Go ahead')) return render();
  apply(flat, next);
}

// What dealing the pages out at these lengths would take away, said in a sentence, or '' when
// nothing: a test pushed off the end, which goes with its name match and comments, and comments on
// pages a test gives up. app/db.py set_batch_pages deals them out the same way.
function losses(next) {
  let left = flat.length;
  const said = [];
  S.tests.forEach((t, i) => {
    const size = Math.min(next[i], left);
    const kept = size < slots() ? 0 : size;
    left -= kept;
    const gone = t.marks.filter((p) => p >= kept).length;
    const name = studentName(t) ? ` (${studentName(t)})` : '';
    if (!kept && (t.student_id || gone)) {
      const what = [t.student_id ? 'its name match' : null, gone ? plural(gone, 'comment', 'comments') : null];
      said.push(`Test ${i + 1}${name} runs out of pages and is removed with ${what.filter(Boolean).join(' and ')}.`);
    } else if (gone) {
      said.push(`Test ${i + 1}${name} gives up pages carrying ${plural(gone, 'comment', 'comments')}, which are removed.`);
    }
  });
  return said.join(' ');
}

// ------------------------------------------------------------------ editing

// Show the new order at once, then save it. The server has the last word. New test lengths wait
// for it: it is the one that knows which tests they make.
async function apply(next, sizes) {
  flat = next;
  if (!sizes) render();
  try {
    S = await PUT(`/api/batches/${batchId}/pages`, { pages: flat, sizes });
    flat = flatten(S);
    render();
  } catch (err) {
    await load();
  }
}

// Pull the page out and put it back in at `to`; everything in between shifts along.
function move(from, to) {
  if (!(from >= 0) || from === to) return;
  const next = [...flat];
  next.splice(to, 0, next.splice(from, 1)[0]);
  apply(next);
}

function flip(i, field) {
  apply(flat.map((p, k) => (k === i ? { ...p, [field]: p[field] ? 0 : 1 } : p)));
}

// Turn a whole row: all of it back the right way up if it is already flipped, otherwise all flipped.
function flipRow(slot, field) {
  const inRow = new Set(starts().filter((_, i) => slot < S.tests[i].pages.length).map((at) => at + slot));
  const value = flat.some((p, k) => inRow.has(k) && !p[field]) ? 1 : 0;
  apply(flat.map((p, k) => (inRow.has(k) ? { ...p, [field]: value } : p)));
}

$('#reset').addEventListener('click', async () => {
  if (!await confirmBox('Put every page back in the order it was scanned and undo all flips?', 'Reset')) return;
  apply([...flat]
    .sort((a, b) => a.scan_page - b.scan_page)
    .map((p) => ({ scan_page: p.scan_page, upside_down: 0, mirrored: 0 })));
});

$('#confirm').addEventListener('click', async () => {
  await PATCH(`/api/batches/${batchId}`, { checked: true });
  location.href = `assignment.html?id=${S.id}`;
});

// ------------------------------------------------------------------ load

const flatten = (state) => [...state.tests.flatMap((t) => t.pages), ...state.spare];

async function load() {
  S = await GET(`/api/batches/${batchId}/pages`);
  flat = flatten(S);
  header(assignmentCrumbs(S, 'Page order'));
  render();
}

load();
