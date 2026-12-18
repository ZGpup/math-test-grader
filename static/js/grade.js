'use strict';

const assignmentId = param('id');
let G = null; // grading state: problems (with comments), submissions (roster order), annotations
let pid = null; // current problem id
let sidx = 0; // current submission index
let page = 0; // the page being looked at, as an offset within the current submission
let editing = null; // id of the comment being edited
let keyView = false; // the answer key column is open beside the student's page
let keyScrolledFor = null; // the problem the key column was last scrolled to
let usesOpen = null; // id of the comment whose list of uses is open
let back = null; // the test a visit to a comment's uses left, { sidx, page }, for Back
let comments = new Map(); // comment id -> comment
const graded = new Set(); // "submissionId:problemId"

const DED_HINT = 'Points taken off. A negative number gives points instead, for bonus questions.';
const key = (sid, problemId) => `${sid}:${problemId}`;
const problem = () => G.problems.find((p) => p.id === pid);
const sub = () => G.submissions[sidx];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const slotOf = (s, blankPage) => clamp(s.page_map[blankPage] || 0, 0, s.page_count - 1);

// The Scratch paper tab, after the last problem: the pages on the end of a test past its printed
// ones, which it was pulled down over on the organize screen. They belong to no problem, so the tab
// has no score and no comments of its own; a problem's comments reach them by stepping there with
// Next page, like any other page of the test. The tab is there once some test has scratch paper.
const SCRATCH = 'scratch';
const onScratch = () => pid === SCRATCH;
const scratchPages = (s = sub()) =>
  Array.from({ length: Math.max(0, s.page_count - s.pages_per_test) }, (_, i) => s.pages_per_test + i);
const withScratch = () => G.submissions.filter((s) => scratchPages(s).length).length;

// The page of a test a problem starts on, and every page of it the problem is printed on: where it
// starts and each later page it runs onto, in page order, each once. On the Scratch paper tab, the
// test's scratch pages, and null for the page when it has none.
const mappedPage = (s = sub(), p = problem()) => (p ? slotOf(s, p.page) : scratchPages(s)[0] ?? null);
const problemPages = (s = sub(), p = problem()) =>
  (p ? [...new Set(p.pages.map((i) => slotOf(s, i)))].sort((a, b) => a - b) : scratchPages(s));
const viewer = $('#viewer');
const keyViewer = $('#key-viewer');
const keyPages = $('#key-pages');

function indexComments() {
  comments = new Map(G.problems.flatMap((p) => p.comments.map((c) => [c.id, c])));
}

// Same rule as app/db.py score_table: each placement of a comment deducts.
function scoreFor(s, p) {
  let deduction = 0;
  for (const a of G.annotations) {
    if (a.submission_id !== s.id) continue;
    const c = comments.get(a.comment_id);
    if (c && c.problem_id === p.id) deduction += c.deduction;
  }
  return Math.max(0, p.max_points - deduction);
}

let noticeTimer = null;
function notice(text) {
  $('#notice').textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $('#notice').textContent = ''; }, 3000);
}

// ------------------------------------------------------------------ answer key

// The key is a column of its own that scrolls beside the student's work: every page is there, so
// a key of any length is read by scrolling. The pages are built once, when the screen loads, and
// their images are fetched right away even though the column starts closed -- a page with no image
// yet has no height, and scrolling to one of them would land nowhere.
const hasKey = () => !!G.answer_key && G.answer_key_pages > 0;

function buildKeyPages() {
  if (!hasKey()) return;
  keyPages.replaceChildren(...Array.from({ length: G.answer_key_pages }, (_, i) => {
    const answers = G.problems.filter((p) => p.key_at === i).map((p) => p.label);
    return h('div', { class: 'sheet key-sheet' },
      h('img', { src: pageUrl(G.answer_key, i), alt: '', draggable: false }),
      h('div', { class: 'key-cap' }, `p. ${i + 1}`,
        answers.length
          ? h('span', { class: 'muted' }, ` · ${answers.length > 1 ? 'Problems' : 'Problem'} ${answers.join(', ')}`)
          : null));
  }));
}

// Where a problem's answers start: the key page chosen for it on the assignment screen, or the one
// sitting where the problem sits in the test (`key_at`, from app/pdf.py answer_key_page). That is
// where the column scrolls to when the key opens and when the problem changes; scrolling it by
// hand is left alone, so an answer running on over the next page is read by carrying on down.
function scrollKeyToProblem() {
  const target = keyPages.children[problem().key_at];
  if (target) target.scrollIntoView({ block: 'start' });
}

function toggleKey() {
  if (!hasKey()) return;
  keyView = !keyView;
  render();
}

function renderKey() {
  const on = keyView && hasKey();
  const button = $('#answer-key');
  button.hidden = !hasKey();
  button.classList.toggle('on', on);
  button.title = `${on ? 'Hide' : 'Show'} the answer key (a)`;
  keyViewer.hidden = !on;
  $('#key-splitter').hidden = !on;
  if (!on) {
    keyScrolledFor = null;
    return;
  }
  if (keyScrolledFor !== pid) {
    if (!onScratch()) scrollKeyToProblem(); // scratch paper has no answers: the key stays put
    keyScrolledFor = pid;
  }
}

// ------------------------------------------------------------------ rendering

// Anonymous grading sends no names, and the tests come in scan order, so a test is known by its
// place in that order. An unmatched test still says so: its grade would have nowhere to go.
function studentLabel(i = sidx) {
  const s = G.submissions[i];
  if (!G.anonymous) return studentName(s) || 'Unmatched';
  return `Test ${i + 1}${s.student_id ? '' : ' (unmatched)'}`;
}

function render() {
  const p = problem();
  const s = sub();
  closeSpot(); // a box written on one page must not be left hanging over another
  history.replaceState(null, '', `?id=${assignmentId}&problem=${pid}&sub=${s.id}`);
  renderTabs();
  $('#student').textContent = studentLabel();
  $('#student').classList.toggle('muted', !s.student_id);
  $('#position').textContent = `${sidx + 1}/${G.submissions.length}`;
  $('#prev-sub').disabled = sidx === 0;
  $('#next-sub').disabled = sidx === G.submissions.length - 1;
  if (back && back.sidx === sidx) back = null; // got back there, by Back or any other way
  $('#back').hidden = !back;
  if (back) $('#back').textContent = `← Back to ${studentLabel(back.sidx)}`;

  renderSheets();
  renderPageControls();
  renderKey();
  renderAnnotations();
  renderScore();
  renderComments();
  preload(p);
}

// The viewer holds every page of the problem, stacked, while the page being looked at is one of
// them, so a problem running over two pages is read and marked in one place. A look at any other
// page of the test shows that page on its own. Scratch paper on a test that has none shows nothing.
function shownPages() {
  if (page === null) return [];
  const own = problemPages();
  return own.includes(page) ? own : [page];
}

const sheets = () => [...viewer.querySelectorAll(':scope > .sheet')];

// The sheets are kept and their images swapped, rather than rebuilt, so a page never blinks.
function renderSheets() {
  const s = sub();
  const shown = shownPages();
  const have = sheets();
  viewer.querySelector(':scope > .nothing')?.remove();
  if (!shown.length) viewer.append(h('p', { class: 'nothing muted' }, 'No scratch paper on this test'));
  while (have.length > shown.length) have.pop().remove();
  while (have.length < shown.length) {
    const el = h('div', { class: 'sheet' }, h('img', { alt: '', draggable: 'false' }));
    viewer.append(el);
    have.push(el);
  }
  shown.forEach((offset, i) => {
    const im = have[i].querySelector('img');
    const src = pageSrc(s, offset);
    have[i].dataset.page = String(offset);
    if (im.getAttribute('src') !== src) im.src = src;
    im.className = flipClass(pageAt(s, offset));
  });
}

function renderPageControls() {
  const s = sub();
  $('#page-label').textContent = page === null ? `${s.page_count} pages` : `Page ${page + 1}/${s.page_count}`;
  $('#prev-page').disabled = page === null || page === 0;
  $('#next-page').disabled = page === null || page === s.page_count - 1;
}

// Prev and Next page step through the test one page at a time. A step onto another page of the
// problem scrolls the stack to it; a step off the problem's pages shows that page alone.
function stepPage(delta) {
  if (page === null) return;
  const before = shownPages().length;
  page = clamp(page + delta, 0, sub().page_count - 1);
  render();
  const shown = shownPages();
  if (before > 1 || shown.length > 1) bringIntoView(sheets()[shown.indexOf(page)]);
}

// Scrolls a sheet, or a comment box on one, into the viewer. A page whose image has not arrived yet
// has no height, so the scroll is made again once every image of the stack is in, unless the page
// being looked at has changed since.
function bringIntoView(el, block = 'start') {
  if (!el) return;
  el.scrollIntoView({ block });
  const waiting = sheets().map((x) => x.querySelector('img')).filter((im) => !im.complete);
  if (!waiting.length) return;
  const at = page;
  Promise.all(waiting.map((im) => im.decode().catch(() => {}))).then(() => {
    if (page === at && el.isConnected) el.scrollIntoView({ block });
  });
}

// While the pages are stacked, the page being looked at is the one filling most of the viewer, so
// the page label and Prev/Next page follow a scroll by hand, and a new test opening on the same
// spot. The page already being looked at wins a tie, which keeps a step to the last page from
// being undone when it can't scroll to the top.
function followScroll() {
  const all = sheets();
  if (all.length < 2) return;
  const v = viewer.getBoundingClientRect();
  let best = page;
  let most = -Infinity;
  for (const el of all) {
    const r = el.getBoundingClientRect();
    const seen = Math.min(r.bottom, v.bottom) - Math.max(r.top, v.top);
    const offset = Number(el.dataset.page);
    if (seen > most || (seen === most && offset === page)) {
      most = seen;
      best = offset;
    }
  }
  if (best === page) return;
  page = best;
  renderPageControls();
}

viewer.addEventListener('scroll', followScroll);

function renderTabs() {
  const n = G.submissions.length;
  const scratch = withScratch();
  $('#tabs').replaceChildren(...G.problems.map((p) => {
    const done = G.submissions.filter((s) => graded.has(key(s.id, p.id))).length;
    return h('button', { class: p.id === pid ? 'active' : '', title: `Problem ${p.label}`, onclick: () => selectProblem(p.id) },
      p.label, h('span', { class: 'count' }, `${done}/${n}`));
  }), scratch ? h('button', {
    class: onScratch() ? 'active scratch' : 'scratch',
    title: `${plural(scratch, 'test has', 'tests have')} scratch paper`,
    onclick: () => selectProblem(SCRATCH),
  }, 'Scratch paper', h('span', { class: 'count' }, scratch)) : '');
}

function renderScore() {
  const scratch = onScratch();
  $('#score-row').hidden = scratch;
  $('#problem-side').hidden = scratch;
  $('#scratch-side').hidden = !scratch;
  $('#scratch-hint').hidden = !scratch;
  $('#next').title = scratch ? 'The next test with scratch paper (Enter)' : 'Mark graded and go to the next student (Enter)';
  if (scratch) {
    const n = scratchPages().length;
    $('#scratch-count').textContent = n ? `${plural(n, 'page', 'pages')} of scratch paper` : 'No scratch paper';
    return;
  }
  const p = problem();
  const s = sub();
  const isGraded = graded.has(key(s.id, p.id));
  $('#score').textContent = `${fmt(scoreFor(s, p))} / ${fmt(p.max_points)}`;
  $('#graded-state').textContent = isGraded ? 'Graded' : 'Ungraded';
  $('#graded-state').classList.toggle('on', isGraded);
  $('#graded-state').title = isGraded ? 'Mark ungraded' : 'Mark graded';
}

// Points off, or points on when the deduction is negative. The unit keeps a bare
// number from reading as part of the comment's math (see .ann .ded, drawn as a superscript).
function points(d) {
  return d > 0 ? `−${fmt(d)}pts` : `+${fmt(-d)}pts`;
}

function annContent(c) {
  const box = tex('div', c.text, { class: 'ann' });
  if (c.deduction) box.append(h('span', { class: c.deduction < 0 ? 'ded bonus' : 'ded' }, points(c.deduction)));
  return box;
}

function renderAnnotations() {
  const s = sub();
  for (const el of sheets()) {
    for (const box of el.querySelectorAll('.ann')) box.remove();
    const offset = Number(el.dataset.page);
    for (const a of G.annotations) {
      if (a.submission_id !== s.id || a.page !== offset) continue;
      const c = comments.get(a.comment_id);
      if (c) el.append(annBox(a, c));
    }
  }
}

function annBox(a, c) {
  const box = annContent(c);
  box.dataset.id = String(a.id);
  box.style.left = `${a.x * 100}%`;
  box.style.top = `${a.y * 100}%`;
  if (c.problem_id !== pid) {
    const other = G.problems.find((p) => p.id === c.problem_id);
    box.classList.add('other');
    box.title = other ? `Problem ${other.label}` : '';
    return box;
  }
  const remove = h('button', { class: 'x', title: 'Remove' }, '×');
  remove.addEventListener('pointerdown', (e) => e.stopPropagation());
  remove.addEventListener('click', (e) => {
    e.stopPropagation();
    removeAnnotation(a);
  });
  box.append(remove);
  box.addEventListener('pointerdown', (e) => startMove(e, box, a));
  // Double-click edits it in place, in the same box a double-click on the page writes one in.
  box.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    openSpot(box.closest('.sheet'), a.x, a.y, c);
  });
  return box;
}

function renderComments() {
  const p = problem();
  const s = sub();
  if (!p) return $('#comments').replaceChildren(); // the Scratch paper tab has none of its own
  const placedOn = new Map(); // comment id -> ids of the tests it is placed on
  for (const a of G.annotations) {
    if (!placedOn.has(a.comment_id)) placedOn.set(a.comment_id, new Set());
    placedOn.get(a.comment_id).add(a.submission_id);
  }
  $('#comments').replaceChildren(...p.comments.map((c) => {
    if (editing === c.id) return editRow(c);
    const tests = placedOn.get(c.id) || new Set();
    return commentRow(c, tests.has(s.id), tests.size > (tests.has(s.id) ? 1 : 0));
  }));
}

// "Previous uses" is offered once the comment is on some other test, and opens the list of them.
function commentRow(c, applied, usedElsewhere) {
  const open = usedElsewhere && usesOpen === c.id;
  const li = h('li', { class: [applied ? 'applied' : '', open ? 'uses-open' : ''].join(' ').trim(), draggable: true },
    tex('span', c.text, { class: 'text' }),
    h('span', { class: c.deduction < 0 ? 'ded bonus' : 'ded' }, c.deduction ? points(c.deduction) : ''),
    h('span', { class: 'tools' },
      h('button', { class: 'link', onclick: () => { editing = c.id; renderComments(); } }, 'Edit'),
      h('button', { class: 'link', onclick: () => duplicateComment(c) }, 'Duplicate'),
      h('button', { class: 'link', onclick: () => deleteComment(c) }, 'Delete'),
      usedElsewhere
        ? h('button', { class: open ? 'link on' : 'link', onclick: () => toggleUses(c) }, 'Previous uses')
        : null),
    open ? usesList(c) : null);
  li.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('application/x-comment', String(c.id));
    e.dataTransfer.effectAllowed = 'copy';
  });
  return li;
}

function toggleUses(c) {
  usesOpen = usesOpen === c.id ? null : c.id;
  renderComments();
}

// Every test the comment is placed on, in grading order, with the pages it sits on there and the
// test on screen marked. It stays open while tests change, so the uses are gone through one by one.
function usesList(c) {
  const placed = G.annotations.filter((a) => a.comment_id === c.id).sort((a, b) => a.page - b.page || a.y - b.y);
  const rows = [];
  G.submissions.forEach((s, i) => {
    const here = placed.filter((a) => a.submission_id === s.id);
    if (!here.length) return;
    rows.push(h('button', { class: i === sidx ? 'current' : '', onclick: () => visitUse(i, here[0]) },
      h('span', { class: 'name' }, studentLabel(i)),
      h('span', { class: 'muted' }, `p. ${[...new Set(here.map((a) => a.page + 1))].join(', ')}`)));
  });
  return h('div', { class: 'uses' }, rows);
}

// A use is shown where it sits: its page, scrolled to the box, which flashes. The test being graded
// is remembered on the first visit only, so Back returns there however many uses are looked at.
function visitUse(i, a) {
  if (!back && i !== sidx) back = { sidx, page };
  sidx = i;
  page = a.page;
  editing = null;
  render();
  const box = viewer.querySelector(`.ann[data-id="${a.id}"]`);
  if (!box) return;
  bringIntoView(box, 'center');
  box.classList.add('flash');
}

function goBack() {
  if (!back) return;
  ({ sidx, page } = back);
  editing = null;
  render();
  const shown = shownPages();
  if (shown.length > 1) bringIntoView(sheets()[shown.indexOf(page)]);
}

function usesOf(c) {
  return new Set(G.annotations.filter((a) => a.comment_id === c.id).map((a) => a.submission_id)).size;
}

// A comment's text box. It wraps and grows with what is typed, so a long comment is written in
// full instead of scrolling past one line: Enter saves the comment, shift+Enter starts a new line.
// Returns the function that resizes it, for a caller that changes the value itself.
function fitBox(box, preview) {
  const grow = () => {
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight + 2}px`; // scrollHeight leaves out the border
  };
  box.addEventListener('input', () => { grow(); renderTex(preview, box.value); });
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    e.preventDefault();
    box.form.requestSubmit();
  });
  renderTex(preview, box.value);
  requestAnimationFrame(grow);
  return grow;
}

function commentBox(value, preview, placeholder = 'Comment') {
  const box = h('textarea', { rows: 1, placeholder, autocomplete: 'off', spellcheck: 'false' });
  box.value = value;
  fitBox(box, preview);
  return box;
}

function editRow(c) {
  const preview = h('div', { class: 'preview' });
  const text = commentBox(c.text, preview);
  const ded = h('input', { type: 'number', step: 'any', value: String(c.deduction), title: DED_HINT });
  const uses = usesOf(c);
  const cancel = () => { editing = null; renderComments(); };
  const form = h('form', { class: 'comment-form' },
    text, preview,
    h('div', { class: 'row' },
      h('label', { title: DED_HINT }, 'Points off ', ded),
      uses ? h('span', { class: 'muted' }, `Used on ${uses}`) : null,
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', onclick: cancel }, 'Cancel'),
      h('button', { class: 'primary' }, 'Save')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const deduction = parseFloat(ded.value || '0');
    if (!text.value.trim() || !Number.isFinite(deduction)) return showError('A comment needs text and a number of points');
    await PATCH(`/api/comments/${c.id}`, { text: text.value.trim(), deduction });
    c.text = text.value.trim();
    c.deduction = deduction;
    editing = null;
    render();
  });
  form.addEventListener('keydown', (e) => { if (e.key === 'Escape') cancel(); });
  setTimeout(() => text.focus());
  return h('li', { class: 'editing' }, form);
}

function preload(p) {
  for (const j of [sidx + 1, sidx - 1]) {
    const s = G.submissions[j];
    if (s) for (const offset of problemPages(s, p)) new Image().src = pageSrc(s, offset);
  }
}

// ------------------------------------------------------------------ placing comments

// The page image of the sheet an element sits on.
function imageRect(el) {
  return el.closest('.sheet').querySelector('img').getBoundingClientRect();
}

// Size of a comment box as fractions of the page it goes on.
function measure(c, el) {
  const rect = imageRect(el);
  if (!rect.width || !rect.height) return { w: 0.3, h: 0.04 };
  const box = annContent(c);
  box.style.visibility = 'hidden';
  box.style.left = '0';
  box.style.top = '0';
  el.append(box);
  const size = { w: box.offsetWidth / rect.width, h: box.offsetHeight / rect.height };
  box.remove();
  return size;
}

// A comment lands at (x, y) on the page of that sheet, with its box kept inside the page.
async function placeAnnotation(c, el, x, y) {
  const s = sub();
  const size = measure(c, el);
  const a = await POST(`/api/submissions/${s.id}/annotations`, {
    comment_id: c.id,
    page: Number(el.dataset.page),
    x: clamp(x, 0, Math.max(0, 1 - size.w)),
    y: clamp(y, 0, Math.max(0, 1 - size.h)),
  });
  G.annotations.push(a);
  if (sub() === s) render();
}

async function removeAnnotation(a) {
  await DELETE(`/api/annotations/${a.id}`);
  G.annotations = G.annotations.filter((x) => x !== a);
  render();
}

function startMove(e, box, a) {
  if (e.button !== 0) return;
  e.preventDefault();
  const rect = imageRect(box);
  const startX = e.clientX;
  const startY = e.clientY;
  const maxX = Math.max(0, 1 - box.offsetWidth / rect.width);
  const maxY = Math.max(0, 1 - box.offsetHeight / rect.height);
  let x = a.x;
  let y = a.y;
  let moved = false;
  box.setPointerCapture(e.pointerId);
  box.classList.add('dragging');
  const onMove = (ev) => {
    moved = moved || Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) > 2;
    x = clamp(a.x + (ev.clientX - startX) / rect.width, 0, maxX);
    y = clamp(a.y + (ev.clientY - startY) / rect.height, 0, maxY);
    box.style.left = `${x * 100}%`;
    box.style.top = `${y * 100}%`;
  };
  const onUp = async () => {
    box.removeEventListener('pointermove', onMove);
    box.removeEventListener('pointerup', onUp);
    box.removeEventListener('pointercancel', onUp);
    box.classList.remove('dragging');
    if (!moved) return;
    a.x = x;
    a.y = y;
    await PATCH(`/api/annotations/${a.id}`, { x, y });
  };
  box.addEventListener('pointermove', onMove);
  box.addEventListener('pointerup', onUp);
  box.addEventListener('pointercancel', onUp);
}

// A comment is dropped on whichever page of the stack is under it.
const clearDropTarget = () => { for (const el of sheets()) el.classList.remove('drop-target'); };
viewer.addEventListener('dragover', (e) => {
  if (!e.dataTransfer.types.includes('application/x-comment')) return;
  const target = e.target.closest('.sheet');
  for (const el of sheets()) el.classList.toggle('drop-target', el === target);
  if (!target) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
viewer.addEventListener('dragleave', (e) => {
  if (!viewer.contains(e.relatedTarget)) clearDropTarget();
});
viewer.addEventListener('drop', (e) => {
  clearDropTarget();
  const target = e.target.closest('.sheet');
  const c = comments.get(parseInt(e.dataTransfer.getData('application/x-comment'), 10));
  if (!target || !c || c.problem_id !== pid) return;
  e.preventDefault();
  const rect = imageRect(target);
  placeAnnotation(c, target, (e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height);
});

// ------------------------------------------------------------------ writing on the page

// A comment reaches a test two ways and no others: dragged out of the sidebar, or written in the
// box a double-click opens where it will sit. Nothing places a comment by itself -- writing one in
// the sidebar only adds it to the list -- so a comment never lands somewhere it was not put.
let spot = null;

function closeSpot() {
  if (spot) spot.remove();
  spot = null;
}

// With a comment, the box edits that placed comment where it sits instead of writing a new one.
// The text and points belong to the comment, so the change shows on every test that uses it,
// exactly as the sidebar's Edit does; the box says so when there is more than this one.
function openSpot(el, x, y, edit = null) {
  closeSpot();
  const preview = h('div', { class: 'preview' });
  const text = commentBox(edit ? edit.text : '', preview, 'Comment here');
  const ded = h('input', { type: 'number', step: 'any', value: String(edit ? edit.deduction : 0), title: DED_HINT });
  const uses = edit ? usesOf(edit) : 0;
  const form = h('form', { class: 'comment-form spot-form' },
    text, preview,
    h('div', { class: 'row' },
      h('label', { title: DED_HINT }, 'Points off ', ded),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', onclick: closeSpot }, 'Cancel'),
      h('button', { class: 'primary' }, edit ? 'Save' : 'Place')),
    uses > 1 ? h('div', { class: 'muted' }, `Also changes it on the ${uses - 1} other ${uses === 2 ? 'test' : 'tests'} using it`) : null);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const value = text.value.trim();
    const deduction = parseFloat(ded.value || '0');
    if (!value) return;
    if (!Number.isFinite(deduction)) return showError('Points off must be a number');
    if (edit) {
      await PATCH(`/api/comments/${edit.id}`, { text: value, deduction });
      edit.text = value;
      edit.deduction = deduction;
      closeSpot();
      render();
      return;
    }
    const p = problem();
    const c = await POST(`/api/problems/${p.id}/comments`, { text: value, deduction });
    p.comments.push(c);
    indexComments();
    closeSpot();
    await placeAnnotation(c, el, x, y);
  });
  form.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSpot(); });
  // The box sits on the page, so the page's own handlers must leave it alone.
  form.addEventListener('pointerdown', (e) => e.stopPropagation());
  form.addEventListener('dblclick', (e) => e.stopPropagation());
  el.append(form);
  const rect = imageRect(el);
  form.style.left = `${clamp(x, 0, Math.max(0, 1 - form.offsetWidth / rect.width)) * 100}%`;
  form.style.top = `${clamp(y, 0, Math.max(0, 1 - form.offsetHeight / rect.height)) * 100}%`;
  spot = form;
  text.focus();
}

viewer.addEventListener('dblclick', (e) => {
  const target = e.target.closest('.sheet');
  if (!target || e.target.closest('.ann, .spot-form')) return;
  if (onScratch()) return notice('Open the problem this work belongs to, to comment on it');
  const rect = imageRect(target);
  if (!rect.width || !rect.height) return;
  openSpot(target, clamp((e.clientX - rect.left) / rect.width, 0, 1), clamp((e.clientY - rect.top) / rect.height, 0, 1));
});

// ------------------------------------------------------------------ zoom

// A two-finger pinch zooms a column of pages about the point under the fingers: the student's
// pages, and the answer key's, each with a zoom of its own. The sheets are made wider rather than
// scaled, so comment boxes grow with them and every rect-based placement above stays exact. A zoom
// is kept across students and pages: the same spot on the next test.
function pinchZoom(scroller, sheetsOf) {
  let zoom = 1;
  let gesturing = false; // WebKit sends its own gesture events; ignore its ctrl+wheel while they run
  let gestureStart = 1;

  // The sheet at that height, or the first one: the point on it stays under the fingers.
  function sheetAt(clientY) {
    const all = sheetsOf();
    return all.find((el) => {
      const r = el.getBoundingClientRect();
      return clientY >= r.top && clientY <= r.bottom;
    }) || all[0];
  }

  // Makes a change that resizes the sheets, keeping the spot on the page at (clientX, clientY)
  // where it is on screen.
  function keepStill(clientX, clientY, change) {
    const sheet = sheetAt(clientY);
    const before = sheet && sheet.getBoundingClientRect();
    change();
    if (!before || !before.width || !before.height) return; // a closed key column: nothing on screen to keep still
    const fx = (clientX - before.left) / before.width;
    const fy = (clientY - before.top) / before.height;
    const after = sheet.getBoundingClientRect();
    scroller.scrollLeft += after.left + fx * after.width - clientX;
    scroller.scrollTop += after.top + fy * after.height - clientY;
  }

  function zoomTo(z, clientX, clientY) {
    z = clamp(z, 0.5, 5);
    if (z === zoom || !sheetsOf().length) return;
    keepStill(clientX, clientY, () => {
      zoom = z;
      scroller.style.setProperty('--zoom', z);
    });
  }

  // Chrome and Firefox report a trackpad pinch as a wheel event with ctrlKey set.
  scroller.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    if (!gesturing) zoomTo(zoom * Math.exp(-e.deltaY / 100), e.clientX, e.clientY);
  }, { passive: false });

  // Safari and the app's WebKit window report it as gesture events carrying a cumulative scale.
  scroller.addEventListener('gesturestart', (e) => {
    e.preventDefault();
    gesturing = true;
    gestureStart = zoom;
  });
  scroller.addEventListener('gesturechange', (e) => {
    e.preventDefault();
    zoomTo(gestureStart * e.scale, e.clientX, e.clientY);
  });
  scroller.addEventListener('gestureend', (e) => {
    e.preventDefault();
    gesturing = false;
  });

  return {
    scroller,
    reset() {
      const r = scroller.getBoundingClientRect();
      zoomTo(1, r.left, r.top);
    },
    // A column resized by its handle: the line at the top of it stays at the top.
    hold(change) {
      const r = scroller.getBoundingClientRect();
      keepStill(r.left + r.width / 2, r.top + 1, change);
    },
  };
}

const zooms = [pinchZoom(viewer, sheets), pinchZoom(keyPages, () => [...keyPages.children])];

// `0` puts back the zoom of the column under the pointer, or of both when it is over neither.
function resetZoom() {
  const hovered = zooms.filter((z) => z.scroller.matches(':hover'));
  for (const z of hovered.length ? hovered : zooms) z.reset();
}

// ------------------------------------------------------------------ column widths

// The answer key and the sidebar are dragged narrower or wider by the handle on their left, the
// student's work taking what they leave. The sheets are as wide as their column, so a resize keeps
// the line at the top of each column where it was, as a pinch does, and closes a double-click box
// written for where the page used to be. The sidebar can be dragged shut altogether, Enter still
// being Next, and is opened again from the strip it leaves.
const holdingScroll = (change) => zooms[0].hold(() => zooms[1].hold(change));
splitter($('#key-splitter'), keyViewer, { name: 'grade.key', give: [viewer], around: holdingScroll, onstart: closeSpot });
splitter($('#side-splitter'), $('#sidebar'), {
  name: 'grade.side', give: [viewer, keyViewer], collapsible: true, around: holdingScroll, onstart: closeSpot,
});

// ------------------------------------------------------------------ comments

// A copy right below the original, opened for editing: the mistake that is a slight variation of
// another gets a comment that is a slight variation of its own, ready to be dragged out.
async function duplicateComment(c) {
  const copy = await POST(`/api/comments/${c.id}/duplicate`);
  const p = G.problems.find((x) => x.id === c.problem_id);
  p.comments.splice(p.comments.indexOf(c) + 1, 0, copy);
  indexComments();
  editing = copy.id;
  renderComments();
}

async function deleteComment(c) {
  const uses = usesOf(c);
  if (uses > 0) {
    const ok = await confirmBox(
      `This comment is used on ${uses} ${uses === 1 ? 'submission' : 'submissions'}. Delete it and remove it from all of them?`);
    if (!ok) return;
  }
  await DELETE(`/api/comments/${c.id}`);
  const p = G.problems.find((x) => x.id === c.problem_id);
  p.comments = p.comments.filter((x) => x !== c);
  G.annotations = G.annotations.filter((a) => a.comment_id !== c.id);
  indexComments();
  render();
}

const ncFit = fitBox($('#nc-text'), $('#nc-preview'));
$('#nc-text').addEventListener('keydown', (e) => { if (e.key === 'Escape') e.target.blur(); });
$('#new-comment').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('#nc-text').value.trim();
  const deduction = parseFloat($('#nc-ded').value || '0');
  if (!text) return;
  if (!Number.isFinite(deduction)) return showError('Points off must be a number');
  const p = problem();
  const c = await POST(`/api/problems/${p.id}/comments`, { text, deduction });
  p.comments.push(c);
  indexComments();
  $('#nc-text').value = '';
  $('#nc-ded').value = '0';
  renderTex($('#nc-preview'), '');
  ncFit();
  document.activeElement.blur();
  // The comment joins the list and nothing more: it reaches a test when it is dragged there.
  render();
});

// ------------------------------------------------------------------ navigation

function go(i) {
  sidx = clamp(i, 0, G.submissions.length - 1);
  page = mappedPage();
  editing = null;
  render();
  followScroll();
}

function selectProblem(id) {
  pid = id;
  usesOpen = null;
  back = null; // it was a place in grading the problem left behind
  if (onScratch()) return go(nextWithScratch(sidx - 1, true));
  const firstUngraded = G.submissions.findIndex((s) => !graded.has(key(s.id, pid)));
  go(firstUngraded >= 0 ? firstUngraded : sidx);
}

// The first test after `from` that has scratch paper, or -1. Scratch paper opens on the test being
// graded when it has some, since it is usually opened to read that student's; otherwise on the next
// one that does, coming round from the start (`wrap`).
function nextWithScratch(from, wrap = false) {
  const n = G.submissions.length;
  for (let k = 1; k <= (wrap ? n : n - 1 - from); k++) {
    const i = (from + k) % n;
    if (scratchPages(G.submissions[i]).length) return i;
  }
  return wrap ? sidx : -1;
}

async function setGraded(s, p, value) {
  const k = key(s.id, p.id);
  if (value) graded.add(k);
  else graded.delete(k);
  try {
    await PUT(`/api/submissions/${s.id}/graded/${p.id}`, { graded: value });
  } catch (err) {
    if (value) graded.delete(k);
    else graded.add(k);
    render();
    throw err;
  }
}

// Mark graded and advance. Updates locally first so fast repeated presses never skip a student.
function next() {
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  if (onScratch()) {
    // Nothing to mark graded: Next only finds the next test with scratch paper.
    const i = nextWithScratch(sidx);
    if (i >= 0) go(i);
    else notice('No more scratch paper');
    return;
  }
  const s = sub();
  const p = problem();
  setGraded(s, p, true).catch(() => {});
  if (sidx < G.submissions.length - 1) return go(sidx + 1);
  const firstUngraded = G.submissions.findIndex((x) => !graded.has(key(x.id, p.id)));
  if (firstUngraded >= 0) {
    go(firstUngraded);
    notice('Back to first ungraded');
  } else {
    render();
    notice(`Problem ${p.label} graded`);
  }
}

$('#next').addEventListener('click', next);
$('#graded-state').addEventListener('click', async () => {
  const s = sub();
  const p = problem();
  if (!p) return;
  await setGraded(s, p, !graded.has(key(s.id, p.id)));
  render();
});
$('#prev-sub').addEventListener('click', () => go(sidx - 1));
$('#next-sub').addEventListener('click', () => go(sidx + 1));
$('#back').addEventListener('click', goBack);
$('#prev-page').addEventListener('click', () => stepPage(-1));
$('#next-page').addEventListener('click', () => stepPage(1));
$('#answer-key').addEventListener('click', toggleKey);

document.addEventListener('keydown', (e) => {
  if (!G || !G.submissions.length || !G.problems.length) return;
  if (modalOpen() || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest('input, textarea, select')) return;
  if (e.key === 'ArrowLeft') {
    e.preventDefault();
    go(sidx - 1);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    go(sidx + 1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    next();
  } else if (e.key === 'a' || e.key === 'A') {
    e.preventDefault();
    toggleKey();
  } else if (e.key === '0') {
    e.preventDefault();
    resetZoom();
  } else if (e.key === 'Escape') {
    closeSpot();
  }
});

// ------------------------------------------------------------------ load

async function load() {
  G = await GET(`/api/assignments/${assignmentId}/grading`);
  header(assignmentCrumbs(G, 'Grade'));
  $('#results').href = `results.html?id=${assignmentId}`;
  $('#anonymous').hidden = !G.anonymous;
  for (const [s, p] of G.graded) graded.add(key(s, p));
  indexComments();
  if (!G.problems.length || !G.submissions.length) {
    $('#student').textContent = G.problems.length ? 'No tests' : 'No problems';
    for (const el of document.querySelectorAll('button, input')) el.disabled = true;
    return;
  }
  buildKeyPages();
  const requestedProblem = param('problem') === SCRATCH && withScratch() ? SCRATCH : parseInt(param('problem'), 10);
  pid = requestedProblem === SCRATCH || G.problems.some((p) => p.id === requestedProblem) ? requestedProblem : G.problems[0].id;
  const requestedSub = G.submissions.findIndex((s) => String(s.id) === param('sub'));
  const firstUngraded = G.submissions.findIndex((s) => !graded.has(key(s.id, pid)));
  go(requestedSub >= 0 ? requestedSub : Math.max(0, firstUngraded));
}

load();
