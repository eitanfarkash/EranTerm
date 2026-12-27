const test = require('node:test');
const assert = require('node:assert');
const { findViewer, vncCommand } = require('./vncviewer');

test('vnc viewer: command per platform, no option injection, Windows detection', () => {
  assert.deepStrictEqual(vncCommand('/Applications/VNC Viewer.app', '10.0.0.1', 'darwin'), ['open', ['-na', '/Applications/VNC Viewer.app', '--args', '10.0.0.1']]);
  assert.deepStrictEqual(vncCommand('C:\\v\\vncviewer.exe', '[::1]', 'win32'), ['C:\\v\\vncviewer.exe', ['[::1]']]);
  assert.throws(() => vncCommand('x.exe', '-listen', 'win32'));
  const env = { ProgramFiles: 'C:\\PF' };
  assert.strictEqual(findViewer(env, p => p.includes('RealVNC')), 'C:\\PF\\RealVNC\\VNC Viewer\\vncviewer.exe');
  assert.strictEqual(findViewer(env, () => false), '');
});
