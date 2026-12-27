// Parallels module: a Mac server's Parallels Desktop VMs over SSH, with prlctl (Pro / Business editions). No agent.
// Non-interactive SSH shells miss /usr/local/bin, where prlctl lives.
const PATH_FIX = 'PATH="$PATH:/usr/local/bin"; ';
const HAS_CMD = PATH_FIX + 'command -v prlctl';
// One round trip for a whole host: VMs, templates, free disk (KB) of the home volume, CPU count and RAM bytes.
const SEP = '@@eranterm@@';
const HOST_CMD = `${PATH_FIX}prlctl list -a -i -j && echo ${SEP} && prlctl list -a -t -i -j && echo ${SEP} && df -k "$HOME" | tail -1; echo ${SEP}; sysctl -n hw.ncpu hw.memsize`;

const ID_RE = /^\{?[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\}?$/i;
// VM and snapshot names go on a command line inside single quotes: no quotes or slashes, and never read as an option.
const NAME_RE = /^[A-Za-z0-9_(][A-Za-z0-9 ._()+-]{0,79}$/;
const ACTIONS = { start: 'start', shutdown: 'stop', restart: 'restart', suspend: 'suspend', resume: 'resume', kill: 'stop' };
const BY_STATE = { running: ['shutdown', 'restart', 'suspend', 'kill'], stopped: ['start'], suspended: ['resume'], paused: ['resume', 'kill'] };

const id = v => { if (!ID_RE.test(v)) throw new Error(`Unexpected VM id: ${v}`); return `'${v}'`; };
const name = v => { if (!NAME_RE.test(v)) throw new Error(`Use letters, digits, spaces and . _ ( ) + - in a name (80 at most): ${v}`); return `'${v}'`; };
const int = (v, min, max, what) => { const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${what}: ${min} to ${max}`); return n; };
// prlctl writes some failures to stdout: all of it goes to stderr, which is what a failed command reports.
const prl = args => `${PATH_FIX}prlctl ${args} 1>&2`;

function actionCmd(action, vm) {
  if (!Object.hasOwn(ACTIONS, action)) throw new Error(`Unknown action: ${action}`);
  return prl(`${ACTIONS[action]} ${id(vm)}${action === 'kill' ? ' --kill' : ''}`); // --kill goes after the id
}

// CPU / memory / network of one VM (ref: a quoted id or name), only what was asked to change.
function setCmds(ref, { cpus, memMB, net }) {
  const out = [];
  if (cpus) out.push(prl(`set ${ref} --cpus ${int(cpus, 1, 64, 'CPUs')}`));
  if (memMB) out.push(prl(`set ${ref} --memsize ${int(memMB, 512, 524288, 'Memory in MB')}`));
  if (net) {
    if (net !== 'bridged' && net !== 'shared') throw new Error(`Unknown network: ${net}`);
    out.push(prl(`set ${ref} --device-set net0 --type ${net}${net === 'bridged' ? ' --iface default' : ''}`));
  }
  return out;
}

// What an operation runs, in order.
function commands(op, a = {}) {
  if (Object.hasOwn(ACTIONS, op)) return [actionCmd(op, a.id)];
  if (op === 'create') { // a full clone of a template or a stopped VM; the settings go on the new one
    const ref = name(a.name);
    return [prl(`clone ${id(a.source)} --name ${ref}`), ...setCmds(ref, a), ...(a.start ? [prl(`start ${ref}`)] : [])];
  }
  if (op === 'edit') return [...setCmds(id(a.id), a), ...(a.name ? [prl(`set ${id(a.id)} --name ${name(a.name)}`)] : [])];
  if (op === 'delete') return [prl(`delete ${id(a.id)}`)];
  if (op === 'template') return [prl(`set ${id(a.id)} --template ${a.on ? 'on' : 'off'}`)];
  if (op === 'snapTake') return [prl(`snapshot ${id(a.id)} --name ${name(a.name)}`)];
  if (op === 'snapRevert') return [prl(`snapshot-switch ${id(a.id)} --id ${id(a.snap)}`)];
  if (op === 'snapDelete') return [prl(`snapshot-delete ${id(a.id)} --id ${id(a.snap)}`)];
  throw new Error(`Unknown action: ${op}`);
}

// ---- unique identity: run inside a freshly cloned guest, through Parallels Tools ----
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const b64 = (s, enc = 'utf8') => Buffer.from(s, enc).toString('base64');
const KEYS = 'rm -f /etc/ssh/ssh_host_*\nssh-keygen -A';
// Computer name, SSH host keys and (Linux) machine ID. Not reset: a Mac's serial number, a Windows SID.
function identityScript(os, host) {
  if (!HOST_RE.test(host)) throw new Error(`Unexpected computer name: ${host}`);
  if (/^win/.test(os)) return `$ErrorActionPreference='Stop'; Remove-Item -Force -ErrorAction SilentlyContinue C:\\ProgramData\\ssh\\ssh_host_*; Rename-Computer -NewName '${host}' -Force`;
  if (os === 'macosx') return `set -e\nfor k in ComputerName LocalHostName HostName; do scutil --set $k '${host}'; done\n${KEYS}`;
  return `set -e\nhostnamectl set-hostname '${host}'\nsed -i 's/^127\\.0\\.1\\.1.*/127.0.1.1 ${host}/' /etc/hosts\nrm -f /etc/machine-id /var/lib/dbus/machine-id\nsystemd-machine-id-setup\n[ -d /var/lib/dbus ] && ln -sf /etc/machine-id /var/lib/dbus/machine-id\n${KEYS}`;
}
// ref: the VM's name. prlctl exec runs as root (SYSTEM on Windows); the script travels as base64, so no quoting.
const execCmd = (ref, script) => `${PATH_FIX}prlctl exec ${name(ref)} ${script} 1>&2`;
const identityCmd = (ref, os, host) => (/^win/.test(os)
  ? execCmd(ref, `powershell -NoProfile -EncodedCommand ${b64(identityScript(os, host), 'utf16le')}`)
  : execCmd(ref, `"echo ${b64(identityScript(os, host))} | base64 -d | sh"`));
const readyCmd = ref => execCmd(ref, 'whoami');
const powerCmd = (ref, what) => prl(`${what} ${name(ref)}`);

const snapListCmd = vm => `${PATH_FIX}prlctl snapshot-list ${id(vm)} -j`;

function parseVm(v) {
  const hw = v.Hardware || {}, state = String(v.State || '').toLowerCase();
  return {
    id: String(v.ID || ''), name: String(v.Name || ''), os: String(v.OS || ''), state,
    ip: (v.Network?.ipAddresses || []).filter(a => a.type === 'ipv4').map(a => a.ip).join(', '),
    net: String(hw.net0?.type || ''), cpus: Number(hw.cpu?.cpus) || null, memMB: parseInt(hw.memory?.size, 10) || null,
    tools: String(v.GuestTools?.state || ''), actions: BY_STATE[state] || [],
  };
}
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
const json = s => JSON.parse(String(s || '').trim() || '[]');
const parseList = out => json(out).map(parseVm).sort((a, b) => (a.state === 'running' ? 0 : 1) - (b.state === 'running' ? 0 : 1) || byName(a, b));

function parseHost(out) {
  const [vms, templates, df, sys] = String(out).split(SEP);
  const [cpus, mem] = String(sys || '').trim().split('\n').map(Number);
  const freeKB = Number(String(df || '').trim().split(/\s+/)[3]);
  return {
    vms: parseList(vms), templates: json(templates).map(parseVm).sort(byName),
    freeGB: freeKB ? Math.round(freeKB / 1048576) : null, cpus: cpus || null, memGB: mem ? Math.round(mem / 1073741824) : null,
  };
}

// snapshot-list -j: { "{id}": { name, date, current, parent } }, nothing at all without snapshots. Oldest first.
function parseSnapshots(out) {
  const all = JSON.parse(String(out).trim() || '{}');
  return Object.entries(all).map(([sid, s]) => ({ id: sid, name: String(s.name || ''), date: String(s.date || ''), current: !!s.current, parent: String(s.parent || '') }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

module.exports = { HAS_CMD, HOST_CMD, SEP, commands, actionCmd, identityScript, identityCmd, readyCmd, powerCmd, snapListCmd, parseList, parseHost, parseSnapshots };
