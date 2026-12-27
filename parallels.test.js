const test = require('node:test');
const assert = require('node:assert');
const { SEP, commands, identityScript, identityCmd, actionCmd, parseList, parseHost, parseSnapshots, parseMacInfo, parseGuestInfo } = require('./parallels');
const { prlLoad, prlCloneNames } = require('./prlpanel');
const { prlSnapName } = require('./prlpanel');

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

test('parseHost: snapshot counts are matched to each VM by its home folder', () => {
  const vm = JSON.stringify([{ ID, Name: 'a', State: 'stopped', Home: '/Users/u/Parallels/a b.pvm/' }]);
  const out = [vm, '[]', '', '', '2 /Users/u/Parallels/a b.pvm/\n'].join(`\n${SEP}\n`);
  assert.strictEqual(parseHost(out).vms[0].snaps, 2);
  assert.strictEqual(parseHost([vm, '[]'].join(SEP)).vms[0].snaps, 0);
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

test('clone names: one keeps the name; several get a number and / or the time, all different', () => {
  const at = new Date(2026, 0, 1, 9, 5, 59);
  assert.deepStrictEqual(prlCloneNames('web', 1, { num: true, time: true }, at), ['web']);
  assert.deepStrictEqual(prlCloneNames('web', 2, { num: true }, at), ['web-1', 'web-2']);
  assert.deepStrictEqual(prlCloneNames('web', 2, { time: true }, at), ['web-09-05-59', 'web-09-06-00']);
  assert.deepStrictEqual(prlCloneNames('web', 2, { num: true, time: true }, at), ['web-1-09-05-59', 'web-2-09-06-00']);
});

test('description is one safely quoted argument', () => {
  const [cmd] = commands('describe', { id: ID, text: "it's $(rm -rf x)\x07\nline 2" });
  assert.ok(cmd.includes(`--description 'it'\\''s $(rm -rf x) line 2'`), cmd);
  assert.ok(commands('describe', { id: ID, text: '  ' })[0].includes("--description ' '"));
});

test('server info: Mac facts and guest version', () => {
  const mac = parseMacInfo('      Model Name: Mac Studio\n      Chip: Apple M1 Ultra\nProductVersion:\t\t27.3\nBuildVersion:\t\t26C62\nHost name: m.local\n');
  assert.deepStrictEqual([mac.model, mac.chip, mac.macos, mac.build, mac.hostName], ['Mac Studio', 'Apple M1 Ultra', '27.3', '26C62', 'm.local']);
  assert.deepStrictEqual(parseGuestInfo('26.6\n25G5\nvm1\n', 'macosx'), { version: 'macOS 26.6 (25G5)', hostName: 'vm1' });
  assert.deepStrictEqual(parseGuestInfo('', 'debian'), { version: '', hostName: '' });
});

test('default snapshot name is accepted as one quoted argument', () => {
  const n = prlSnapName(new Date(2026, 11, 27, 18, 47, 46));
  assert.strictEqual(n, 'snapshot 12/27/2026, 18:47:46');
  assert.ok(commands('snapTake', { id: ID, name: n })[0].includes(`--name '${n}'`));
  assert.throws(() => commands('snapTake', { id: ID, name: '-x' }));
});
