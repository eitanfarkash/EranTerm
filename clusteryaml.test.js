const test = require('node:test');
const assert = require('node:assert');
const { clusterPlan, envNameOf, clusterOf } = require('./clusteryaml');

const YAML = `
name: "vast100"
install_flags: "--password hunter2"
cnodes:
  - { id: "13", enabled: "true", mgmt: "10.0.0.13", cbox: "AC17", order: "2" }
  - { id: "14", enabled: "false", mgmt: "10.0.0.14", cbox: "AC18", order: "1" }
dnodes:
  - { id: "109", mgmt: "10.0.1.1", dbox: "D14", position: "right" }
  - { id: "110", mgmt: "10.0.1.2", dbox: "D14", position: "left" }
clients:
  - { ip: "10.0.2.1", bond: "10.9.9.9", os_name: "Rocky96" }
switches:
  - { ip: "10.0.3.1" }
`;

test('cluster YAML: a server per cnode, dnode and client', () => {
  const p = clusterPlan(YAML, '/tmp/vast100-kfs.yaml');
  assert.strictEqual(p.env, 'vast100-kfs');
  assert.strictEqual(p.cluster, 'v100');
  assert.deepStrictEqual(p.nodes.map(n => [p.cluster + n.suffix, n.host]), [
    ['v100', ''],                                             // the cluster itself: its name is the address
    ['v100cn2', '10.0.0.13'], ['v100cn1', '10.0.0.14'], // numbered by "order"
    ['v100dn1', '10.0.1.1'], ['v100dn2', '10.0.1.2'],   // no order: place in the list
    ['v100lg1', '10.0.2.1'],                               // the client's ip, not its bond
  ]);
  assert.strictEqual(p.nodes[1].details, 'cnode id 13 · AC17');
  assert.match(p.nodes[2].details, /disabled in the YAML/);
  assert.ok(!JSON.stringify(p).includes('hunter2')); // nothing else of the file comes along
});

test('cluster YAML: repeated order falls back to the place in the list; bad entries are reported', () => {
  const p = clusterPlan('cnode:\n  - {mgmt: a.lab, order: 1}\n  - {mgmt: b.lab, order: 1}\n  - {order: 3}\n  - {mgmt: "x; rm -rf /"}', 'c9.yml');
  assert.strictEqual(p.cluster, 'c9'); // no name: the file's
  assert.deepStrictEqual(p.nodes.map(n => n.suffix), ['', 'cn1', 'cn2']);
  assert.deepStrictEqual(p.skipped, ['cn3: no address', 'cn4: bad address']);
});

test('cluster YAML: other files are refused with a reason', () => {
  assert.throws(() => clusterPlan('<html>\n<body>log in</body>', 'x.yaml'), /not a cluster YAML/); // a login page behind the link
  assert.throws(() => clusterPlan('a: [1, 2', 'x.yaml'), /Not a valid YAML file/);
  assert.throws(() => clusterPlan('name: x', 'x.yaml'), /No cnodes/);
  assert.throws(() => clusterPlan('', 'x.yaml'), /not a cluster YAML/);
});

test('cluster name: v for vast, no suffix after the number', () => {
  for (const [name, want] of [['vast100-kfs', 'v100'], ['vast100_kfs-2', 'v100'], ['vast-100-kfs', 'v100'],
    ['vast100', 'v100'], ['vastlab-x', 'vastlab-x'], ['v5.6', 'v5.6'], ['prod-east', 'prod-east']]) assert.strictEqual(clusterOf(name), want);
  const p = clusterPlan('name: vast100-kfs\ncnodes: [{mgmt: 10.0.0.1}]', 'vast100-kfs.yml');
  assert.deepStrictEqual([p.env, p.cluster], ['vast100-kfs', 'v100']); // the environment keeps the file's name
});

test('environment name: the file name without its extension, from a path or a link', () => {
  assert.strictEqual(envNameOf('/a/b/vast1.yaml'), 'vast1');
  assert.strictEqual(envNameOf('https://h.lab/x/my%20cl.yml?raw=1'), 'my cl');
  assert.strictEqual(envNameOf('v5.6.yaml'), 'v5.6');
});
