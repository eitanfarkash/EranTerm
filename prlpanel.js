/* global api, el, $, ask, toast, cleanErr, tiSvg, tiBtn, multiSelect, addVmServers, openServer, views, servers, featureOn */
// Parallels (feature 'parallels'): one component for a Mac's server tab and for Home → Parallels (all Macs).
// The prlctl work is in main (parallels.js).
const PRL_ACTS = { // id: [icon, label, confirmation (none: run at once), red]
  start: ['play', 'Start'], resume: ['play', 'Resume'],
  shutdown: ['power', 'Shut down', 'The guest operating system is asked to shut down.'],
  restart: ['rotate', 'Restart', 'The guest operating system is asked to restart.'],
  suspend: ['pause', 'Suspend', 'The virtual machine is paused and its memory saved.'],
  kill: ['stop', 'Force stop', 'Like pulling the power cable: unsaved data in the guest is lost.', true],
};
// Macs known to have prlctl (seen on their server tab or on the Home page).
const prlKnown = () => { try { return new Set(JSON.parse(localStorage.getItem('prlHosts')) || []); } catch { return new Set(); } };
function prlRemember(id, has) {
  const k = prlKnown();
  if (has) k.add(id); else k.delete(id);
  try { localStorage.setItem('prlHosts', JSON.stringify([...k])); } catch { /* not remembered */ }
}
const prlConns = new Map(); // server id → connId opened by the Home page (a server tab's own connection is reused)
async function prlConnect(s) {
  const tab = views.get(s.id)?.connId;
  if (tab) return tab;
  if (!prlConns.has(s.id)) prlConns.set(s.id, api.ssh.connect(s.id).catch(e => { prlConns.delete(s.id); throw e; }));
  return prlConns.get(s.id);
}
function prlDisconnect() {
  for (const p of prlConns.values()) p.then(c => api.ssh.disconnect(c), () => {});
  prlConns.clear();
}

// What a Mac's running VMs take, plus `extra` ones about to start. Levels: '' | 'warn' (orange) | 'bad' (red).
// Stopped and suspended VMs take nothing until they start.
function prlLoad(d, extra = []) {
  const on = [...d.vms.filter(m => !['stopped', 'suspended'].includes(m.state)), ...extra];
  const memGB = on.reduce((n, m) => n + (m.memMB || 0), 0) / 1024, cpus = on.reduce((n, m) => n + (m.cpus || 0), 0);
  const over = (v, warn, bad) => (v > bad ? 'bad' : v > warn ? 'warn' : '');
  return {
    mem: { used: +memGB.toFixed(1), level: d.memGB ? over(memGB / d.memGB, 0.75, 0.9) : '' },
    cpu: { used: cpus, level: d.cpus ? over(cpus / d.cpus, 1, 1.5) : '' },
    disk: { level: d.freeGB == null ? '' : d.freeGB < 20 ? 'bad' : d.freeGB < 50 ? 'warn' : '' },
  };
}
// The load in words, only the parts at one of `levels`.
function prlLoadText(d, load, levels) {
  return [levels.includes(load.mem.level) && `Memory: ${load.mem.used} of ${d.memGB} GB given to running VMs.`,
    levels.includes(load.cpu.level) && `CPU: ${load.cpu.used} CPUs given to running VMs on ${d.cpus} cores.`,
    levels.includes(load.disk.level) && `Disk: only ${d.freeGB} GB free.`].filter(Boolean).join(' ');
}

const prlGB = mb => (mb ? `${+(mb / 1024).toFixed(1)} GB` : '');
const prlStamp = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const prlBaseName = n => n.replace(/-template.*$/i, '').replace(/[-_]*\d{8}-\d{6}$/, '') || n;
// A button that never submits a dialog's form.
const prlBtn = (icon, title, fn, cls = '') => Object.assign(tiBtn(icon, title, fn, ('prlbtn ' + cls).trim()), { type: 'button', ariaLabel: title });
const prlField = (label, input) => el('label', { className: 'prlfield' }, el('span', { textContent: label }), input);
const prlSelect = (opts, value = '') => {
  const s = el('select', {}, ...opts.map(([v, t]) => el('option', { value: v, textContent: t })));
  s.value = value;
  return s;
};
const PRL_NETS = [['bridged', 'Bridged (own address on your network)'], ['shared', 'Shared (behind the Mac)']];
const prlHwFields = () => ({
  cpus: prlSelect([['', 'Keep'], ...[1, 2, 4, 6, 8, 12, 16].map(n => [String(n), `${n} CPU${n > 1 ? 's' : ''}`])]),
  mem: prlSelect([['', 'Keep'], ...[2, 4, 8, 16, 32, 64].map(n => [String(n * 1024), `${n} GB`])]),
  net: prlSelect([['', 'Keep'], ...PRL_NETS]),
});

// hosts(): the servers to show. single: the server tab (one Mac, always open, no bulk filters).
function initParallels(root, { hosts, single = false }) {
  const state = new Map(); // server id → { server, data, err, loading, shut, tpl, timer }
  const busy = new Map(); // "server|vm" → action running
  const creating = []; // { host, name } while prlctl clones
  const picked = new Set();
  let anchor = null, order = [], snaps = null; // snaps: { key, list, err } of the open snapshot drawer
  const filter = el('input', { type: 'search', className: 'prlfilter', placeholder: 'Filter by name or IP…', spellcheck: false });
  const runOnly = el('input', { type: 'checkbox' });
  const bulk = el('div', { className: 'prlbulk' });
  const list = el('div', { className: 'prllist' });
  const stamp = el('span', { className: 'muted mono prltime' });
  root.replaceChildren(el('div', { className: 'prlwrap' },
    el('div', { className: 'prlbar' }, el('h2', { textContent: 'Parallels' }), stamp, el('span', { className: 'grow' }), bulk, filter,
      single ? null : el('label', { className: 'row prlonly' }, runOnly, 'Running only'),
      prlBtn('plus', 'New VM', () => createDlg(), 'solid'), prlBtn('refresh', 'Refresh', () => load())),
    list));
  filter.oninput = paint;
  runOnly.onchange = paint;

  const key = (h, m) => `${h.server.id}|${m.id}`;
  const shown = () => root.isConnected && !root.closest('[hidden]');
  const hostsReady = () => [...state.values()].filter(h => h.data);

  async function load() {
    const want = hosts();
    for (const id of [...state.keys()]) if (!want.some(s => s.id === id)) state.delete(id);
    for (const s of want) if (!state.has(s.id)) state.set(s.id, { server: s, shut: false, tpl: false });
    paint();
    await Promise.all(want.map(s => loadHost(state.get(s.id))));
  }
  async function loadHost(h) {
    if (!h || h.loading) return;
    h.loading = true;
    paint();
    try {
      const conn = await prlConnect(h.server);
      if (!single && !(await api.parallels.has(conn))) { // a Mac without Parallels: not listed
        prlRemember(h.server.id, false);
        state.delete(h.server.id);
        return;
      }
      h.data = await api.parallels.host(conn);
      h.err = '';
      prlRemember(h.server.id, true);
      stamp.textContent = 'listed ' + new Date().toLocaleTimeString();
    } catch (e) {
      if (/Not connected/.test(e.message)) prlConns.delete(h.server.id);
      h.err = cleanErr(e);
    } finally {
      h.loading = false;
      paint();
    }
    clearTimeout(h.timer); // "stopping", "starting"…: list again until it settles
    if (h.data?.vms.some(m => m.state !== 'running' && m.state.endsWith('ing'))) h.timer = setTimeout(() => { if (shown()) loadHost(h); }, 3000);
  }

  // Runs one operation on a host and lists it again. true when it worked.
  async function run(h, m, op, args, done) {
    const k = key(h, m);
    busy.set(k, op);
    paint();
    let ok = false;
    try {
      await api.parallels.run(await prlConnect(h.server), op, args);
      toast(done);
      ok = true;
    } catch (e) { toast(`${m.name}: ${cleanErr(e)}`, true); }
    finally { if (busy.get(k) === op) busy.delete(k); }
    await loadHost(h);
    return ok;
  }
  const confirm = (title, text, ok, danger) => ask({ title, ok, danger: !!danger, body: [el('p', { className: 'hint', textContent: text })] });
  // true: go on. Asks only when starting `extra` on this Mac would leave something in the red.
  async function roomFor(h, extra) {
    const text = h.data && prlLoadText(h.data, prlLoad(h.data, extra), ['bad']);
    return !text || confirm(`${h.server.name} is short of resources`, `${text} Start anyway?`, 'Start anyway', true);
  }
  const STARTS = ['start', 'resume'];
  async function power(h, m, a) {
    const [, label, warn, danger] = PRL_ACTS[a];
    if (warn && !(await confirm(`${label}: ${m.name}?`, warn, label, danger))) return;
    if (STARTS.includes(a) && !(await roomFor(h, [m]))) return;
    if (busy.has(key(h, m)) && a !== 'kill') return;
    run(h, m, a, { id: m.id }, `${label}: ${m.name} done`);
  }
  async function bulkPower(a) {
    const todo = hostsReady().flatMap(h => h.data.vms.filter(m => picked.has(key(h, m)) && m.actions.includes(a) && !busy.has(key(h, m))).map(m => [h, m]));
    const [, label, warn, danger] = PRL_ACTS[a];
    if (!todo.length) return toast(`None of the selected virtual machines can ${label.toLowerCase()}`, true);
    if (warn && !(await confirm(`${label} ${todo.length} virtual machine(s)?`, `${warn} ${todo.map(([, m]) => m.name).join(', ')}`, label, danger))) return;
    if (STARTS.includes(a)) for (const h of new Set(todo.map(([x]) => x))) if (!(await roomFor(h, todo.filter(([x]) => x === h).map(([, m]) => m)))) return;
    for (const [h, m] of todo) run(h, m, a, { id: m.id }, `${label}: ${m.name} done`);
    picked.clear();
    paint();
  }

  // ---- New VM: a full clone of a template or a stopped VM ----
  async function createDlg(host, source) {
    const ready = hostsReady();
    if (!ready.length) return toast('No Mac with Parallels is listed yet', true);
    const macSel = prlSelect(ready.map(h => [h.server.id, h.server.name]), (host || ready[0]).server.id);
    const src = el('select'), nameIn = el('input', { maxLength: 70, spellcheck: false }), count = el('input', { type: 'number', min: 1, max: 10, value: 1 });
    const hw = prlHwFields(), start = el('input', { type: 'checkbox' }), unique = el('input', { type: 'checkbox' }), note = el('p', { className: 'prlnote' });
    const cur = () => state.get(macSel.value);
    const sources = () => [...cur().data.templates, ...cur().data.vms.filter(m => m.state === 'stopped')];
    const names = () => { const n = Math.min(Math.max(Math.trunc(count.value) || 1, 1), 10), base = nameIn.value.trim(); return Array.from({ length: n }, (_, i) => (n > 1 ? `${base}-${i + 1}` : base)); };
    let typed = false;
    const suggest = () => { const m = sources().find(x => x.id === src.value); if (!typed && m) nameIn.value = `${prlBaseName(m.name)}-${prlStamp()}`; };
    // The copies as they would run: nothing when they are only created.
    const added = m => (m && (start.checked || unique.checked) ? names().map(() => ({ cpus: Number(hw.cpus.value) || m.cpus, memMB: Number(hw.mem.value) || m.memMB })) : []);
    const check = () => {
      const h = cur(), m = sources().find(x => x.id === src.value);
      const taken = new Set([...h.data.vms, ...h.data.templates].map(x => x.name.toLowerCase()));
      const bad = !m ? 'This Mac has no template or stopped virtual machine to copy.'
        : !/^[A-Za-z0-9_(][A-Za-z0-9 ._()+-]{0,79}$/.test(nameIn.value.trim()) ? 'Use letters, digits, spaces and . _ ( ) + - in the name.'
          : names().find(n => taken.has(n.toLowerCase())) ? 'That name is already in use.' : '';
      const warn = [];
      if (m?.os === 'macosx' && start.checked && h.data.vms.filter(x => x.os === 'macosx' && x.state === 'running').length + names().length > 2) warn.push('macOS allows two running macOS VMs per Mac: the extra ones will be created but not start.');
      const load = prlLoad(h.data, added(m)), short = prlLoadText(h.data, load, ['warn', 'bad']);
      if (short) warn.push(short);
      if (unique.checked && m) {
        if (m.tools === 'not_installed') warn.push('No Parallels Tools in this source: its identity cannot be changed.');
        else if (m.os === 'macosx') warn.push('The Mac serial number and hardware UUID stay the same as the source.');
        else if (/^win/.test(m.os)) warn.push('The Windows SID stays the same as the source (that needs sysprep).');
      }
      note.textContent = bad || warn.join(' ');
      note.classList.toggle('err', !!bad || Object.values(load).some(x => x.level === 'bad'));
      $('#actDlg .actOk').disabled = !!bad;
    };
    const fillSources = () => {
      const list = sources();
      src.replaceChildren(...list.map(m => el('option', { value: m.id, textContent: cur().data.templates.includes(m) ? `${m.name}  (template)` : m.name })));
      if (source && list.some(m => m.id === source.id)) src.value = source.id;
      suggest();
    };
    macSel.onchange = () => { fillSources(); check(); };
    src.onchange = () => { suggest(); check(); };
    nameIn.oninput = () => { typed = true; check(); };
    count.oninput = start.onchange = unique.onchange = hw.cpus.onchange = hw.mem.onchange = check;
    fillSources();
    const answer = ask({ title: 'New virtual machine', ok: 'Create', body: [el('div', { className: 'prlform' },
      single ? null : prlField('Mac', macSel), prlField('Copy of', src), prlField('Name', nameIn), prlField('How many', count),
      prlField('CPU', hw.cpus), prlField('Memory', hw.mem), prlField('Network', hw.net),
      el('label', { className: 'row', title: 'Starts each copy, then sets its own computer name, SSH host keys and (Linux) machine ID. Needs Parallels Tools.' }, unique, 'Unique identity'),
      el('label', { className: 'row' }, start, 'Start after creating'), note)] });
    check();
    if (!(await answer)) return;
    const h = cur(), all = names(), from = src.value, src_ = sources().find(x => x.id === from), os = src_.os;
    const extra = added(src_);
    if (extra.length ? !(await roomFor(h, extra)) : prlLoad(h.data).disk.level === 'bad' && !(await confirm(`${h.server.name} is short of disk`, `Only ${h.data.freeGB} GB free. Create anyway?`, 'Create anyway', true))) return;
    for (const name of all) {
      const job = { host: h.server.id, name };
      creating.push(job);
      paint();
      try {
        await api.parallels.run(await prlConnect(h.server), 'create', { source: from, name, cpus: Number(hw.cpus.value) || 0, memMB: Number(hw.mem.value) || 0, net: hw.net.value, start: start.checked && !unique.checked });
        if (unique.checked) {
          job.step = 'Setting its identity (starts the VM, takes a few minutes)…';
          paint();
          const host = await api.parallels.identity(await prlConnect(h.server), name, os, start.checked);
          toast(`Created ${name}, computer name ${host}`);
        } else toast(`Created ${name}`);
      } catch (e) { toast(`${name}: ${cleanErr(e)}`, true); }
      creating.splice(creating.indexOf(job), 1);
      await loadHost(h);
    }
  }

  async function editDlg(h, m) {
    const nameIn = el('input', { value: m.name, maxLength: 80, spellcheck: false }), hw = prlHwFields();
    if (!(await ask({ title: `Edit ${m.name}`, ok: 'Save', body: [el('div', { className: 'prlform' },
      prlField('Name', nameIn), prlField(`CPU (now ${m.cpus ?? '?'})`, hw.cpus), prlField(`Memory (now ${prlGB(m.memMB) || '?'})`, hw.mem), prlField(`Network (now ${m.net || '?'})`, hw.net))] }))) return;
    const name = nameIn.value.trim();
    const args = { id: m.id, name: name === m.name ? '' : name, cpus: Number(hw.cpus.value) || 0, memMB: Number(hw.mem.value) || 0, net: hw.net.value };
    if (args.name || args.cpus || args.memMB || args.net) run(h, m, 'edit', args, `Saved ${name}`);
  }
  async function deleteDlg(h, m) {
    const typed = el('input', { spellcheck: false, autocomplete: 'off', placeholder: m.name });
    const answer = ask({ title: `Delete ${m.name}?`, ok: 'Delete', danger: true, okDisabled: true, body: [
      el('p', { className: 'hint', textContent: 'The virtual machine and its disks are removed from the Mac. This cannot be undone.' }),
      el('div', { className: 'prlform' }, prlField('Type its name to confirm', typed))] });
    typed.oninput = () => { $('#actDlg .actOk').disabled = typed.value !== m.name; };
    if (await answer) run(h, m, 'delete', { id: m.id }, `Deleted ${m.name}`);
  }
  async function toTemplate(h, m, on) {
    if (await confirm(on ? `Turn ${m.name} into a template?` : `Turn ${m.name} back into a virtual machine?`,
      on ? 'It moves to Templates: it can be copied but not started.' : 'It can be started again, and stops being offered as a template.', 'Convert')) run(h, m, 'template', { id: m.id, on }, `Converted ${m.name}`);
  }

  // ---- snapshots: a drawer under the row ----
  async function loadSnaps(h, m) {
    const k = key(h, m);
    try {
      const got = await api.parallels.snapshots(await prlConnect(h.server), m.id);
      if (snaps?.key === k) snaps = { key: k, list: got };
    } catch (e) { if (snaps?.key === k) snaps = { key: k, list: [], err: cleanErr(e) }; }
    paint();
  }
  function toggleSnaps(h, m) {
    const k = key(h, m);
    snaps = snaps?.key === k ? null : { key: k };
    paint();
    if (snaps) loadSnaps(h, m);
  }
  async function snapOp(h, m, op, snap, done) {
    await run(h, m, op, { id: m.id, ...snap }, done);
    if (snaps?.key === key(h, m)) loadSnaps(h, m);
  }
  function drawer(h, m) {
    const nameIn = el('input', { placeholder: 'New snapshot name', maxLength: 80, spellcheck: false });
    const take = () => snapOp(h, m, 'snapTake', { name: nameIn.value.trim() || `Snapshot ${prlStamp()}` }, `Snapshot of ${m.name} taken`);
    nameIn.onkeydown = e => { if (e.key === 'Enter') take(); };
    const items = (snaps.list || []).map(s => el('div', { className: 'prlsnap' + (s.current ? ' current' : '') },
      el('b', { textContent: s.name || '(no name)' }), el('span', { className: 'muted mono', textContent: s.date }),
      s.current ? el('span', { className: 'prlchip', textContent: 'current' }) : null, el('span', { className: 'grow' }),
      prlBtn('history', `Revert to ${s.name}`, async () => { if (await confirm(`Revert ${m.name} to "${s.name}"?`, 'Everything changed since that snapshot is lost.', 'Revert', true)) snapOp(h, m, 'snapRevert', { snap: s.id }, `Reverted ${m.name}`); }),
      prlBtn('trash', `Delete snapshot ${s.name}`, async () => { if (await confirm(`Delete snapshot "${s.name}"?`, `The snapshot of ${m.name} is removed for good. The virtual machine stays as it is.`, 'Delete', true)) snapOp(h, m, 'snapDelete', { snap: s.id }, 'Snapshot deleted'); }, 'danger')));
    return el('div', { className: 'prldrawer' },
      el('div', { className: 'prlsnapnew' }, nameIn, prlBtn('camera', 'Take snapshot', take)),
      snaps.err ? el('p', { className: 'prlnote err', textContent: snaps.err }) : !snaps.list ? el('p', { className: 'muted', textContent: 'Loading snapshots…' })
        : items.length ? el('div', {}, ...items) : el('p', { className: 'muted', textContent: 'No snapshots yet.' }));
  }

  async function more(h, m, isTpl) {
    const ip = m.ip.split(', ')[0], reach = ip && m.net !== 'shared';
    const off = m.state === 'stopped' || m.state === 'suspended';
    const pick = await api.menu(isTpl ? [{ id: 'untemplate', label: 'Convert to virtual machine' }] : [
      { id: 'kill', label: 'Force stop', enabled: m.actions.includes('kill') }, { sep: true },
      { id: 'server', label: reach ? 'Add as server (SSH / RDP)…' : 'Add as server (needs a bridged IP)', enabled: !!reach },
      { id: 'screen', label: 'Screen Sharing', enabled: !!reach && !/^win/.test(m.os) }, { sep: true },
      { id: 'template', label: 'Convert to template', enabled: m.state === 'stopped' },
      { id: 'delete', label: off ? 'Delete…' : 'Delete (stop it first)', enabled: off },
    ]);
    if (pick === 'kill') power(h, m, 'kill');
    else if (pick === 'server') addVmServers([{ name: m.name, host: ip, hostName: m.name, windows: /^win/.test(m.os) }]);
    else if (pick === 'screen') api.parallels.screen(ip).catch(e => toast(cleanErr(e), true));
    else if (pick === 'template') toTemplate(h, m, true);
    else if (pick === 'untemplate') toTemplate(h, m, false);
    else if (pick === 'delete') deleteDlg(h, m);
  }

  function row(h, m, isTpl) {
    const k = key(h, m), op = busy.get(k), stopped = m.state === 'stopped';
    const specs = [m.os, m.cpus && `${m.cpus} CPU`, prlGB(m.memMB), m.net].filter(Boolean).join(' · ');
    const acts = isTpl ? [prlBtn('copy', 'New VM from this template', () => createDlg(h, m))]
      : op ? [el('span', { className: 'prlworking', textContent: `${PRL_ACTS[op]?.[1] || 'Working'}…` }),
        // a guest that never answers keeps prlctl waiting for minutes: Force stop stays available
        op === 'kill' ? null : prlBtn('stop', 'Force stop', () => power(h, m, 'kill'), 'danger')]
        : [...m.actions.filter(a => a !== 'kill').map(a => prlBtn(PRL_ACTS[a][0], PRL_ACTS[a][1], () => power(h, m, a), a === 'start' || a === 'resume' ? 'go' : '')),
          el('span', { className: 'prlsep' }),
          prlBtn('copy', stopped ? 'Clone' : 'Clone (stop it first)', () => createDlg(h, m)),
          prlBtn('camera', 'Snapshots', () => toggleSnaps(h, m), snaps?.key === k ? 'on' : ''),
          prlBtn('edit', stopped ? 'Edit name, CPU, memory, network' : 'Edit (stop it first)', () => editDlg(h, m))];
    if (!isTpl && !op) { acts[acts.length - 3].disabled = !stopped; acts[acts.length - 1].disabled = !stopped; }
    const el_ = el('div', { className: `prlrow ${isTpl ? 'tpl' : m.state}${picked.has(k) ? ' picked' : ''}`, title: `${m.name}\n${isTpl ? 'template' : m.state} · Parallels Tools: ${m.tools || 'unknown'}` },
      el('span', { className: 'prldot', title: isTpl ? 'template' : m.state }),
      el('div', { className: 'prlname' }, el('b', { textContent: m.name }), el('span', { className: 'muted', textContent: isTpl ? specs : `${m.state} · ${specs}` })),
      el('span', { className: 'prlip mono', textContent: m.ip || '' }),
      el('div', { className: 'prlacts' }, ...acts, op ? null : prlBtn('dots', 'More actions', () => more(h, m, isTpl))));
    if (!isTpl) el_.onclick = e => {
      if (e.target.closest('button')) return;
      multiSelect(picked, e, order, k, anchor);
      if (!e.shiftKey) anchor = k;
      paint();
    };
    return el_;
  }

  function hostCard(h) {
    const d = h.data, f = filter.value.trim().toLowerCase();
    const match = m => (!f || [m.name, m.os, m.ip].some(x => x.toLowerCase().includes(f)));
    const vms = (d?.vms || []).filter(m => match(m) && !creating.some(j => j.host === h.server.id && j.name === m.name) && (!runOnly.checked || m.state === 'running'));
    const tpls = (d?.templates || []).filter(match);
    order.push(...(h.shut ? [] : vms.map(m => key(h, m))));
    const macs = d ? d.vms.filter(m => m.os === 'macosx' && m.state === 'running').length : 0;
    const load = d && prlLoad(d);
    const chip = (text, title, level = '') => el('span', { className: `prlchip ${level}`, textContent: text, title });
    const head = el('div', { className: 'prlhead' },
      single ? null : prlBtn(h.shut ? 'chevron-right' : 'chevron-down', h.shut ? 'Expand' : 'Collapse', () => { h.shut = !h.shut; paint(); }),
      el('b', { textContent: h.server.name }), el('span', { className: 'muted mono', textContent: h.server.host }),
      d ? chip(`${d.vms.filter(m => m.state === 'running').length}/${d.vms.length} running`, 'Running virtual machines') : null,
      d ? chip(`macOS ${macs}/2`, 'Apple allows two running macOS virtual machines per Mac', macs >= 2 ? 'warn' : '') : null,
      d?.freeGB != null ? chip(`${d.freeGB} GB free`, 'Free disk in the home folder. Orange under 50 GB, red under 20 GB', load.disk.level) : null,
      d?.memGB ? chip(`Memory ${load.mem.used}/${d.memGB} GB`, 'Given to running VMs. Orange over 75%, red over 90%', load.mem.level) : null,
      d?.cpus ? chip(`CPU ${load.cpu.used}/${d.cpus}`, 'CPUs given to running VMs. Orange over the cores, red over 1.5 times', load.cpu.level) : null,
      h.loading ? el('span', { className: 'muted', textContent: d ? 'refreshing…' : 'connecting…' }) : null,
      el('span', { className: 'grow' }),
      single || !d ? null : prlBtn('plus', `New VM on ${h.server.name}`, () => createDlg(h)),
      single ? null : prlBtn('external-link', `Open ${h.server.name}`, () => openServer(h.server)));
    const jobs = creating.filter(j => j.host === h.server.id).map(j => el('div', { className: 'prlrow creating' }, el('span', { className: 'prldot' }),
      el('div', { className: 'prlname' }, el('b', { textContent: j.name }), el('span', { className: 'muted', textContent: j.step || 'Creating…' }))));
    const body = h.shut ? [] : [
      h.err ? el('div', { className: 'prlerr' }, el('span', { textContent: h.err }), prlBtn('refresh', 'Retry', () => loadHost(h))) : null,
      ...jobs,
      ...vms.flatMap(m => [row(h, m), snaps?.key === key(h, m) ? drawer(h, m) : null]),
      d && !vms.length && !jobs.length ? el('p', { className: 'prlempty', textContent: d.vms.length ? 'No virtual machine matches.' : 'No virtual machines for this user.' }) : null,
      tpls.length ? el('button', { type: 'button', className: 'prltplhead', onclick: () => { h.tpl = !h.tpl; paint(); } }, tiSvg(h.tpl ? 'chevron-down' : 'chevron-right'), `Templates (${tpls.length})`) : null,
      ...(h.tpl ? tpls.map(m => row(h, m, true)) : []),
    ];
    return el('section', { className: 'prlhost' }, head, ...body.filter(Boolean));
  }

  function paint() {
    const typing = list.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';
    if (typing) return; // a refresh must not wipe a half-typed snapshot name
    order = [];
    const cards = [...state.values()].map(hostCard);
    list.replaceChildren(...(cards.length ? cards : [el('p', { className: 'prlempty', textContent: 'No Mac with Parallels yet. Open a Mac server once and it appears here.' })]));
    bulk.replaceChildren(...(picked.size ? [el('span', { className: 'muted', textContent: `${picked.size} selected` }),
      ...['start', 'shutdown', 'suspend'].map(a => prlBtn(PRL_ACTS[a][0], `${PRL_ACTS[a][1]} selected`, () => bulkPower(a))),
      prlBtn('x', 'Clear selection', () => { picked.clear(); paint(); })] : []));
  }

  return { load, paint, stop: () => { for (const h of state.values()) clearTimeout(h.timer); } };
}

// Home → Parallels: every Mac known to have prlctl, and saved Macs not yet checked.
let prlHome;
function showPrlHome() {
  prlHome ||= initParallels($('#prlView'), { hosts: () => { const k = prlKnown(); return servers.filter(s => !s.local && (k.has(s.id) || s.os === 'macos') && featureOn('parallels')); } });
  prlHome.load();
}
function stopPrlHome() {
  prlHome?.stop();
  prlDisconnect();
}

if (typeof module !== 'undefined') module.exports = { prlLoad };
