export function mountOwner(doc = document, win = window) {
  const q = selector => doc.querySelector(selector);
  const notice = q('#owner-notice'), list = q('#people-list'), dialog = q('#token-dialog');
  const filters = q('#history-filters'), from = q('#filter-from'), to = q('#filter-to');
  const length = q('#history-length'), personFilter = q('#filter-person');
  const tokenSelect = q('#token-person-select'), personDialog = q('#person-dialog');
  let people = [], editingPersonId = null;
  let page = 1, historyGeneration = 0, busy = false;
  const today = q('.owner-page').dataset.today;
  const addDays = (date, count) => new Date(Date.parse(`${date}T00:00:00Z`) + count * 86400000).toISOString().slice(0, 10);
  const time = value => new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'medium', timeStyle: 'long' }).format(new Date(value));
  const text = (tag, value, className) => { const node = doc.createElement(tag); node.textContent = value; if (className) node.className = className; return node; };
  function report(message, error = false) { notice.textContent = message; notice.dataset.error = String(error); }
  async function api(path, options = {}) {
    const response = await win.fetch(`/api/owner/${path}`, { cache: 'no-store', ...options });
    let body;
    try { body = await response.json(); } catch { throw new Error('Could not read the server response. Refresh and try again.'); }
    if (!response.ok) throw new Error(body.error?.message || 'The request failed.');
    return body;
  }
  function selectedPerson() { return people.find(person => person.person_id === tokenSelect.value); }
  function updateControls() {
    const person = selectedPerson();
    const member = person?.role === 'member';
    const active = person?.token_status === 'active';
    q('#add-member-token').hidden = !member;
    q('#add-member-token').disabled = busy || !member;
    q('#add-member-token').textContent = active && member ? 'Replace member token' : 'Add member token';
    q('#revoke-member-token').hidden = !member || !active;
    q('#revoke-member-token').disabled = busy;
    q('#create-person button[type=submit]').disabled = busy;
    q('#add-person').disabled = busy;
    tokenSelect.disabled = busy;
    q('#edit-person-name')?.toggleAttribute('disabled', busy);
  }
  function renderPerson() {
    const person = selectedPerson();
    list.replaceChildren();
    q('#token-selection-status').textContent = !person ? 'Select a person to manage their member token.'
      : person.role === 'owner' ? 'This is the owner account. Choose a member or add a new person to create a member token.'
      : person.token_status === 'active' ? 'An active member token exists. Replacing it ends their existing sessions.'
      : 'No active member token. Generate one to give this person check-in access.';
    if (person) {
      const card = text('article', '', 'person-card');
      card.dataset.personId = person.person_id;
      card.append(text('h3', person.name), text('p', `${person.role === 'owner' ? 'Owner' : 'Member'} · ${person.token_status.replaceAll('_', ' ')}`, 'hint'));
      card.append(text('p', `Person ID: ${person.person_id}`, 'hint'));
      const edit = text('button', 'Edit saved name', 'text-button');
      edit.type = 'button'; edit.id = 'edit-person-name';
      edit.addEventListener('click', () => openPersonDialog(person));
      card.append(edit);
      if (person.role === 'owner') card.append(text('p', 'Your existing owner token is unchanged. Member tokens never grant owner access.', 'hint'));
      list.append(card);
    }
    updateControls();
  }
  async function mutate(action) {
    if (busy) return;
    busy = true; updateControls();
    try { await action(); }
    catch (error) { report(error.message || 'Could not connect. Try again.', true); }
    finally { busy = false; updateControls(); }
  }
  const jsonOptions = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  async function loadPeople(selectId = tokenSelect.value) {
    people = (await api('people')).people;
    const historyPerson = personFilter.value;
    personFilter.replaceChildren(new Option('Everyone', ''));
    tokenSelect.replaceChildren(new Option('Choose a person', ''));
    for (const person of people) {
      const label = `${person.name} (${person.person_id === 'jason' ? 'owner' : person.person_id.slice(0, 8)})`;
      personFilter.add(new Option(label, person.person_id));
      tokenSelect.add(new Option(label, person.person_id));
    }
    personFilter.value = historyPerson;
    tokenSelect.value = selectId;
    renderPerson();
  }
  function openPersonDialog(person = null) {
    if (busy) return;
    editingPersonId = person?.person_id || null;
    q('#person-dialog-title').textContent = person ? 'Edit saved name' : 'Add a person';
    q('#new-person-name').value = person?.name || '';
    q('#create-person button[type=submit]').textContent = person ? 'Save name' : 'Save person';
    personDialog.showModal();
  }
  q('#add-person').addEventListener('click', () => openPersonDialog());
  q('#close-person').addEventListener('click', () => personDialog.close());
  personDialog.addEventListener('close', () => { q('#new-person-name').value = ''; editingPersonId = null; });
  tokenSelect.addEventListener('change', renderPerson);
  q('#member-token-form').addEventListener('submit', event => {
    event.preventDefault();
    const person = selectedPerson();
    if (!person || person.role !== 'member') return;
    if (person.token_status === 'active' && !win.confirm(`Replace ${person.name}’s token? Their existing sessions will end.`)) return;
    void mutate(async () => {
      const { token } = await api(`people/${person.person_id}/token`, { method: 'POST' });
      q('#issued-token').value = token;
      q('#token-person').textContent = `For ${person.name} · ${person.person_id}`;
      q('#copy-notice').textContent = '';
      dialog.showModal();
      await loadPeople(person.person_id); report('Member token generated. Save it before closing the dialog. It works on the normal sign-in page.');
    });
  });
  q('#revoke-member-token').addEventListener('click', () => {
    const person = selectedPerson();
    if (!person || person.role !== 'member' || !win.confirm(`Revoke ${person.name}’s access? Their existing sessions will end.`)) return;
    void mutate(async () => {
      await api(`people/${person.person_id}/token`, { method: 'DELETE' });
      await loadPeople(person.person_id); report('Access revoked. Historical events are preserved.');
    });
  });

  async function loadHistory() {
    const generation = ++historyGeneration;
    q('#previous-page').disabled = q('#next-page').disabled = true;
    q('#attendance-events').replaceChildren();
    q('#history-summary').textContent = 'Loading attendance…';
    const params = new URLSearchParams(new FormData(filters)); params.set('page', String(page));
    try {
      const data = await api(`attendance?${params}`);
      if (generation !== historyGeneration) return;
      win.history.replaceState(null, '', `/owner?${params}`);
      const events = q('#attendance-events'); events.replaceChildren();
      for (const event of data.events) {
        const card = text('article', '', 'event-card');
        card.append(text('h3', `${event.personName} · ${event.eventType === 'check_in' ? 'Check in' : 'Check out'}`));
        card.append(text('p', `Captured ${time(event.capturedAt)}`), text('p', `Received ${time(event.receivedAt)}`, 'hint'));
        card.append(text('p', `${event.latitude}, ${event.longitude} · Reported accuracy ${event.accuracyMeters} m`));
        const map = text('a', 'View location ↗');
        map.href = `https://www.google.com/maps?q=${encodeURIComponent(`${event.latitude},${event.longitude}`)}`; map.target = '_blank'; map.rel = 'noopener noreferrer';
        card.append(map);
        const state = event.deliveryStatus === 'accepted' ? 'Accepted by OpenClaw; processing and notification unconfirmed' : event.deliveryStatus;
        card.append(text('p', `Delivery: ${state} · Attempts: ${event.attempts}`, 'hint'), text('p', `Event: ${event.eventId}`, 'hint'));
        events.append(card);
      }
      q('#history-summary').textContent = data.total ? `${data.total} ${data.total === 1 ? 'event' : 'events'} · ${data.filters.fromDate} through ${data.filters.toDate}` : 'No events match these filters.';
      const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
      q('#page-label').textContent = `Page ${page} of ${pages}`;
      q('#previous-page').disabled = page <= 1; q('#next-page').disabled = page >= pages;
    } catch (error) {
      if (generation === historyGeneration) { q('#history-summary').textContent = 'Attendance could not be loaded.'; report(error.message || 'Could not load attendance.', true); }
    }
  }

  for (const [id, showPeople] of [['#attendance-tab', false], ['#people-tab', true]]) q(id).addEventListener('click', () => {
    q('#attendance-panel').hidden = showPeople; q('#people-panel').hidden = !showPeople;
    q('#attendance-tab').setAttribute('aria-pressed', String(!showPeople)); q('#people-tab').setAttribute('aria-pressed', String(showPeople));
  });
  function applyLength() { if (length.value !== 'custom') { to.value = today; from.value = addDays(today, 1 - Number(length.value)); } }
  length.addEventListener('change', () => { applyLength(); page = 1; void loadHistory(); });
  for (const node of [from, to]) node.addEventListener('change', () => length.value = 'custom');
  filters.addEventListener('submit', event => { event.preventDefault(); page = 1; void loadHistory(); });
  q('#previous-page').addEventListener('click', () => { page--; void loadHistory(); });
  q('#next-page').addEventListener('click', () => { page++; void loadHistory(); });
  q('#create-person').addEventListener('submit', event => {
    event.preventDefault();
    const id = editingPersonId;
    const name = q('#new-person-name').value;
    void mutate(async () => {
      const { person } = await api(id ? `people/${id}` : 'people', jsonOptions(id ? 'PATCH' : 'POST', { name }));
      personDialog.close();
      await loadPeople(person.person_id);
      report(id ? 'Name saved. Historical event names are unchanged.' : 'Person saved and selected. Click Add member token to give them access.');
    });
  });
  const clearToken = () => { q('#issued-token').value = ''; q('#token-person').textContent = ''; q('#copy-notice').textContent = ''; };
  q('#close-token').addEventListener('click', () => { clearToken(); dialog.close(); });
  dialog.addEventListener('cancel', clearToken);
  dialog.addEventListener('close', clearToken);
  win.addEventListener('pagehide', () => { clearToken(); if (dialog.open) dialog.close(); });
  q('#copy-token').addEventListener('click', async () => {
    try { await win.navigator.clipboard.writeText(q('#issued-token').value); q('#copy-notice').textContent = 'Copied. Share privately.'; }
    catch { q('#issued-token').select(); q('#copy-notice').textContent = 'Select and copy the token manually.'; }
  });
  applyLength();
  const initial = new URLSearchParams(win.location.search);
  for (const name of ['from', 'to']) if (initial.has(name)) filters.elements.namedItem(name).value = initial.get(name);
  if (initial.has('from') || initial.has('to')) length.value = 'custom';
  if (/^[1-9]\d{0,5}$/.test(initial.get('page') || '')) page = Number(initial.get('page'));
  void (async () => {
    try { await loadPeople(); if (initial.has('personId')) personFilter.value = initial.get('personId'); await loadHistory(); }
    catch (error) { report(error.message || 'Could not load the owner view.', true); }
  })();
}
