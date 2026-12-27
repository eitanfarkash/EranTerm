// Which program opens a Mac's screen (Screen Sharing / VNC). Settings → General → Mac desktop client.
const fs = require('fs');
const path = require('path');

// Windows has no built-in VNC client: the usual installs, tried when none is chosen.
const WIN_VIEWERS = ['TigerVNC\\vncviewer.exe', 'RealVNC\\VNC Viewer\\vncviewer.exe', 'TightVNC\\tvnviewer.exe'];
const findViewer = (env = process.env, exists = fs.existsSync) => [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)
  .flatMap(dir => WIN_VIEWERS.map(v => path.win32.join(dir, v))).find(p => exists(p)) || '';

// [program, args] that opens host's screen in the chosen viewer. Arguments only, never a shell.
function vncCommand(viewer, host, platform = process.platform) {
  if (!/^[\w[].*$/.test(host)) throw new Error('Invalid host name'); // a leading "-" would read as an option
  return platform === 'darwin' && viewer.endsWith('.app') ? ['open', ['-na', viewer, '--args', host]] : [viewer, [host]];
}

module.exports = { findViewer, vncCommand };
