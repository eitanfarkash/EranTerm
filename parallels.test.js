const test = require('node:test');
const assert = require('node:assert');
const { SEP, commands, identityScript, identityCmd, actionCmd, parseList, parseHost, parseSnapshots } = require('./parallels');
const { prlLoad } = require('./prlpanel');

const ID = 'c0642b26-84a1-4639-9619-09e4d2ac0bc0';
const tail = c => c.replace(/^.*?; prlctl /, '');

test('parseList: running first, IPv4, specs and actions by state', () => {
  const vms = parseList(JSON.stringify([
    { ID: 'b', Name: 'off', State: 'stopped', OS: 'linux', Network: { ipAddresses: [] } },
    { ID, Name: 'mac', State: 'running', OS: 'macosx', Network: { ipAddresses: [{ type: 'ipv6', ip: 'fe80::1' }, { type: 'ipv4', ip: '10.0.0.5' }] },
      Hardware: { cpu: { cpus: 4 }, memory: { size: '8192Mb' }, net0: { type: 'bridged' } } },
  ]));
  assert.deepStrictEqual(vms.map(v => v.name), ['mac', 'off']);
  assert.deepStrictEqual([vms[0].ip, vms[0].cpus, vms[0].memMB, vms[0].net], ['10.0.0.5', 4, 8192, 'bridged']);
  assert.deepStrictEqual(vms[1].actions, ['start']);
  assert.deepStrictEqual(parseList(''), []);
});

test('parseHost: VMs, templates, free disk and hardware', () => {
  const h = parseHost(['[]', JSON.stringify([{ ID, Name: 't', State: 'stopped' }]), '/dev/disk3 971350180 746966060 199547476 79% /', '20\n68719476736\n'].join(`\n${SEP}\n`));
  assert.deepStrictEqual([h.vms.length, h.templates[0].name, h.freeGB, h.cpus, h.memGB], [0, 't', 190, 20, 64]);
});

test('parseSnapshots: oldest first; none is empty', () => {
  const s = parseSnapshots('{ "{b}": { "name": "two", "date": "2026-01-02", "current": true, "parent": "{a}" }, "{a}": { "name": "one", "date": "2026-01-01" } }');
  assert.deepStrictEqual(s.map(x => [x.name, x.current]), [['one', false], ['two', true]]);
  assert.deepStrictEqual(parseSnapshots('\n'), []);
});

test('actionCmd: known actions and UUIDs only', () => {
  assert.match(actionCmd('kill', `{${ID}}`), /prlctl stop '\{c0642b26.*\}' --kill 1>&2$/);
  assert.throws(() => actionCmd('delete', ID));
  assert.throws(() => actionCmd('toString', ID));
  assert.throws(() => actionCmd('start', "x'; rm -rf ~; '"));
});

test('commands: create clones, then sets and starts the new VM by name', () => {
  const c = commands('create', { source: ID, name: 'web 1', cpus: 2, memMB: 4096, net: 'bridged', start: true }).map(tail);
  assert.deepStrictEqual(c, [`clone '${ID}' --name 'web 1' 1>&2`, `set 'web 1' --cpus 2 1>&2`, `set 'web 1' --memsize 4096 1>&2`,
    `set 'web 1' --device-set net0 --type bridged --iface default 1>&2`, `start 'web 1' 1>&2`]);
  assert.strictEqual(commands('create', { source: ID, name: 'a' }).length, 1);
});

test('commands: names and numbers cannot inject', () => {
  for (const bad of ["a'b", '-x', 'a/b', 'a;`b`', '', 'x'.repeat(81)]) assert.throws(() => commands('create', { source: ID, name: bad }), bad);
  assert.throws(() => commands('edit', { id: ID, cpus: '2; reboot' }));
  assert.throws(() => commands('edit', { id: ID, net: 'host' }));
  assert.throws(() => commands('snapRevert', { id: ID, snap: '$(x)' }));
  assert.throws(() => commands('constructor', { id: ID }));
});

test('identity: per OS, name checked, sent as base64', () => {
  assert.match(identityScript('ubuntu', 'web-1'), /set-hostname 'web-1'[\s\S]*machine-id[\s\S]*ssh-keygen -A/);
  assert.match(identityScript('macosx', 'web-1'), /scutil --set/);
  assert.match(identityScript('win-11', 'web-1'), /Rename-Computer -NewName 'web-1'/);
  assert.throws(() => identityScript('ubuntu', "a'; reboot"));
  assert.match(identityCmd('web 1', 'ubuntu', 'web-1'), /prlctl exec 'web 1' "echo [A-Za-z0-9+/=]+ \| base64 -d \| sh" 1>&2$/);
});

test('resource levels: running and about-to-start VMs only', () => {
  const vm = (state, cpus, gb) => ({ state, cpus, memMB: gb * 1024 });
  const d = { memGB: 64, cpus: 20, freeGB: 190, vms: [vm('running', 8, 16), vm('suspended', 8, 32), vm('stopped', 8, 32)] };
  const levels = (x, extra) => Object.values(prlLoad(x, extra)).map(v => v.level);
  assert.deepStrictEqual(levels(d), ['', '', '']);
  assert.deepStrictEqual(levels(d, [vm('stopped', 13, 33)]), ['warn', 'warn', '']); // 49 GB (77%), 21 CPUs
  assert.deepStrictEqual(levels(d, [vm('stopped', 23, 43)]), ['bad', 'bad', '']); // 59 GB (92%), 31 CPUs
  assert.deepStrictEqual([49, 19].map(freeGB => levels({ ...d, freeGB })[2]), ['warn', 'bad']);
});
