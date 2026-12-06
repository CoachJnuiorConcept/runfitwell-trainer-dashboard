> Status: implemented. This file is the original plan and is kept for reference; the code in `index.html` is the source of truth.

# PLAN: Admin panel + external roster.json for runfitwell-trainer-dashboard

## Change 1 — CONFIGURATION block
Replace the TRAINERS array with:

```js
const ROSTER_URL = 'roster.json';   // fetched at runtime; falls back to TRAINERS below
const GHPAT_LS = 'rfw.ghpat.v1';    // admin's GitHub PAT, browser-only
const TRAINERS = [];                 // fallback only — real roster loads from roster.json
```

## Change 2 — fetchSharedRoster (add right after rebuildRoster)

```js
async function fetchSharedRoster() {
  try {
    const resp = await fetch(ROSTER_URL, { cache: 'no-store' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    if (!Array.isArray(data)) throw new Error('roster.json is not an array);
    const valid = data.filter(t => t && t.name && t.calendarId).map(t => ({
      name: String(t.name).trim().slice(0, 60),
      calendarId: String(t.calendarId).trim(),
      type: normalizeType(t.type)
    }));
    if (valid.length) { TRAINERS.length = 0; valid.forEach(t => TRAINERS.push(t)); return true; }
  } catch (e) {
    setGlobalMsg('Could not load roster.json (' + e.message + '). Using the inline fallback list.');
  }
  return false;
}
```

In init(), replace `rebuildRoster();` with:
```js
await fetchSharedRoster();
rebuildRoster();
```

## Change 3 — Admin panel HTML (paste after the trainerPanel details block)

```html
<details class="panel" id="adminPanel" hidden>
  <summary>Admin – shared roster</summary>
  <p class="muted">Edits here update <code>roster.json</code> in the repo via GitHub API. Needs a PAT with repo write access.</p>
  <ul class="trainer-list" id="adminList"></ul>
  <form class="add" id="adminForm" autocomplete="off">
    <strong style="flex:1 1 100%">Add or edit a shared trainer</strong>
    <input id="adminName" type="text" placeholder="Trainer name" aria-label="Trainer name" maxlength="60" required>
    <input id="adminCal" type="text" placeholder="Google email or calendar ID" aria-label="Google email or calendar ID" required>
    <select id="adminType" aria-label="Professional type" required></select>
    <button class="primary" type="submit" id="btnAdminAdd">Add</button>
  </form>
  <div class="group" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px">
    <input id="ghPat" type="password" placeholder="GitHub personal access token (repo scope)" style="flex:1 1 200px">
    <button id="btnSaveRoster" class="primary" type="button">Save roster to GitHub</button>
  </div>
  <div id="adminMsg" class="muted" role="status"></div>
</details>
```

## Change 4 — Admin JS (paste after renderTrainerPanel)

```js
function getPat() { return lsGet(GHPAT_LS) || ''; }
function savePat(pat) { if (pat) lsSet(GHPAT_LS, pat); else localStorage.removeItem(GHPAT_LS); }

function renderAdminPanel() {
  const pat = getPat();
  const panel = document.getElementById('adminPanel);
  panel.hidden = !pat;
  if (!pat) return;
  const shared = state.trainers.filter(t => t.source === 'shared);
  document.getElementById('adminList').innerHTML = shared.map(t =>
    '<li><span class="nm">' + esc(t.name) + '</span><span class="pill">' + esc(t.type) + '</span>' +
    '<span class="cid">' + esc(t.calendarId) + '</span>' +
    '<button type="button" data-admin-remove="' + esc(t.id) + '">Remove</button></li>').join('') ||
    '<li class="muted">No shared trainers.</li>';
  document.getElementById('ghPat').value = pat;
}

function adminAddTrainer(name, calId, type) {
  name = name.trim(); calId = calId.trim();
  if (!name || !calId) return 'Enter both a name and a calendar ID.';
  if (PROFESSIONAL_TYPES.indexOf(type) === -1) return 'Choose a professional type.';
  if (/\s/.test(calId)) return 'The calendar ID cannot contain spaces.';
  if (state.trainers.some(t => t.calendarId.toLowerCase() === calId.toLowerCase())) return 'That calendar is already in the roster.';
  TRAINERS.push({ name: name.slice(0, 60), calendarId: calId, type: normalizeType(type) });
  rebuildRoster();
  renderAdminPanel(); renderTrainerPanel(); renderAll();
  return null;
}

function adminRemoveTrainer(id) {
  const t = state.trainers.find(x => x.id === id);
  if (!t || t.source !== 'shared' || !confirm('Remove ' + t.name + ' from the shared roster?')) return;
  const idx = TRAINERS.findIndex(x => x.calendarId.toLowerCase() === t.calendarId.toLowerCase());
  if (idx !== -1) TRAINERS.splice(idx, 1);
  rebuildRoster();
  renderAdminPanel(); renderTrainerPanel(); renderAll();
}

async function saveRosterToGitHub() {
  const pat = getPat();
  const msg = document.getElementById('adminMsg);
  if (!pat) { msg.textContent = 'Paste a GitHub PAT first.'; return; }
  const repo = 'CoachJnuiorConcept/runfitwell-trainer-dashboard';
  const api = 'https://api.github.com/repos/' + repo + '/contents/roster.json';
  const body = JSON.stringify(state.trainers.filter(t => t.source === 'shared')
    .map(t => ({ name: t.name, calendarId: t.calendarId, type: t.type })));
  const b64 = btoa(body);
  msg.textContent = 'Saving…';
  try {
    const cur = await fetch(api, { headers: { Authorization: 'token ' + pat, Accept: 'application/vnd.github+json' } });
    let sha = null;
    if (cur.ok) { const j = await cur.json(); sha = j.sha; }
    else if (cur.status !== 404) throw new Error('GET failed: ' + cur.status);
    const put = await fetch(api, {
      method: 'PUT",
      headers: { Authorization: 'token ' + pat, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Update shared trainer roster', content: b64, sha: sha, branch: 'main' })
    });
    if (!put.ok) { const e = await put.json(); throw new Error(e.message || put.status); }
    msg.textContent = 'Saved. roster.json updated on main.';
  } catch (e) { msg.textContent = 'Save failed: ' + e.message; }
}
```

## Change 5 — Event wiring (inside init, after the trainerList click handler)

```js
  document.getElementById('ghPat').addEventListener('change', e => savePat(e.target.value.trim()));
  document.getElementById('adminForm').addEventListener('submit', e => {
    e.preventDefault();
    const err = adminAddTrainer(document.getElementById('adminName').value,
      document.getElementById('adminCal').value, document.getElementById('adminType').value);
    document.getElementById('adminMsg').textContent = err || 'Trainer added to shared roster (not saved to GitHub yet).';
    if (err) return;
    document.getElementById('adminName').value = '';
    document.getElementById('adminCal').value = '';
    document.getElementById('adminType').selectedIndex = 0;
  });
  document.getElementById('adminList').addEventListener('click', e => {
    const b = e.target.closest('[data-admin-remove]');
    if (b) adminRemoveTrainer(b.dataset.adminRemove);
  });
  document.getElementById('btnSaveRoster').addEventListener('click', saveRosterToGitHub);
```

Also update fillTypeSelects to populate adminType:
```js
  document.getElementById('adminType').innerHTML = '<option value="" disabled selected>Professional type…</option>' + PROFESSIONAL_TYPES.map(opt).join('');
```

## Change 6 — Create roster.json in repo root

```json
[
  { "name": "CJ Jibao", "calendarId": "cjjibao@example.com", "type": "Personal Trainer" }
]
```
(Replace with real trainer data from the current TRAINERS / local roster.)

## Test plan
1. python3 -m http.server 8000, open localhost:8000
2. Confirm roster.json loads (check Network tab); fallback message appears if missing
3. Paste a GitHub PAT (classic, repo scope) in the admin panel
4. Add a trainer via admin form, click Save — confirm roster.json updates in the repo
5. Reload — new trainer appears from roster.json
6. Remove a trainer, save, reload — gone
