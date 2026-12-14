const test = require('node:test');
const assert = require('node:assert');
const { exportData, exportFileName } = require('./serverexport');

const full = { id: 'i1', name: 'web', type: 'rdp', host: '10.0.0.1', port: 3389, sshPort: 22, tags: ['t'], starred: true, details: 'd', group: 'g', noProbe: false, logPaths: ['/var/log/x'],
  username: 'SECRETuser', domain: 'SECRETdom', keyPath: '/SECRET/id_rsa', passwordEnc: 'SECRETpw', userId: 'SECRETid', env: 'e1', lastSeen: 1, onConnect: { scriptId: 'SECRETs' } };

test('export: no login of any kind, in both formats', () => {
  for (const env of [null, { id: 'e1', name: 'lab', color: '#8fc9a8', vars: { token: 'SECRETvar' } }]) {
    const out = exportData([full], env), s = (env ? out.servers : out)[0];
    assert.doesNotMatch(JSON.stringify(out), /SECRET/);
    assert.deepStrictEqual(Object.keys(s), ['name', 'type', 'host', 'port', 'sshPort', 'tags', 'starred', 'details', 'group', 'noProbe', 'logPaths']);
    assert.strictEqual(s.host, '10.0.0.1');
  }
});

test('export: one environment carries its name and color', () => {
  assert.deepStrictEqual(exportData([], { name: 'lab', color: '#8fc9a8' }), { environment: { name: 'lab', color: '#8fc9a8' }, servers: [] });
});

test('export: file name', () => {
  assert.strictEqual(exportFileName(''), 'eranterm-servers.json');
  assert.strictEqual(exportFileName('lab a/../b'), 'eranterm-servers-lab-a-..-b.json');
  assert.strictEqual(exportFileName('מעבדה 1'), 'eranterm-servers-מעבדה-1.json');
  assert.strictEqual(exportFileName('../'), 'eranterm-servers-environment.json');
});
