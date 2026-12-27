// Parallels module: a Mac server's Parallels Desktop VMs over SSH, with prlctl (Pro / Business editions). No agent.
// Non-interactive SSH shells miss /usr/local/bin, where prlctl lives.
const PATH_FIX = 'PATH="$PATH:/usr/local/bin"; ';
const HAS_CMD = PATH_FIX + 'command -v prlctl';
// One round trip for a whole host: VMs, templates, free disk (KB) of the home volume, CPU count and RAM bytes.
const SEP = '@@eranterm@@';
// Snapshot counts come from each VM's Snapshots.xml (one line per snapshot with a guid): prlctl snapshot-list takes
// about a second per VM. Parallels' own file format, so a VM whose file can't be read just shows no number.
const SNAP_COUNTS = `sed -n 's/^[[:space:]]*"Home": *"\\(.*\\)".*/\\1/p' | sed 's#\\\\/#/#g' | while IFS= read -r h; do printf '%s %s\\n' "$(grep -c 'SavedStateItem guid="{' "\${h%/}/Snapshots.xml" 2>/dev/null)" "$h"; done`;
const HOST_CMD = `${PATH_FIX}v=$(prlctl list -a -i -j) && t=$(prlctl list -a -t -i -j) && printf '%s\\n' "$v" ${SEP} "$t" ${SEP} && df -k "$HOME" | tail -1; echo ${SEP}; sysctl -n hw.ncpu hw.memsize; echo ${SEP}; printf '%s\\n' "$v" "$t" | ${SNAP_COUNTS}`;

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

// Free text for Parallels' Description field, single-quoted for the shell. Parallels keeps one line, and ignores an
// empty value: a single space is what clears the field.
const text = v => `'${(String(v ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 1000) || ' ').replace(/'/g, "'\\''")}'`;

// Snapshot names are free text (the default has a date: / , :), so quoted rather than limited like VM names.
const snapName = v => {
  const t = String(v ?? '').trim();
  if (!t || t.length > 80 || t.startsWith('-') || /[\x00-\x1f\x7f]/.test(t)) throw new Error('A snapshot name needs 1 to 80 characters and cannot start with "-".');
  return `'${t.replace(/'/g, "'\\''")}'`;
};

// What an operation runs, in order.
function commands(op, a = {}) {
  if (Object.hasOwn(ACTIONS, op)) return [actionCmd(op, a.id)];
  if (op === 'create') { // a full clone of a template or a stopped VM; the settings go on the new one
    const ref = name(a.name);
    return [prl(`clone ${id(a.source)} --name ${ref}`), ...setCmds(ref, a), ...(a.start ? [prl(`start ${ref}`)] : [])];
  }
  if (op === 'edit') return [...setCmds(id(a.id), a), ...(a.name ? [prl(`set ${id(a.id)} --name ${name(a.name)}`)] : [])];
  if (op === 'describe') return [prl(`set ${id(a.id)} --description ${text(a.text)}`)];
  if (op === 'delete') return [prl(`delete ${id(a.id)}`)];
  if (op === 'template') return [prl(`set ${id(a.id)} --template ${a.on ? 'on' : 'off'}`)];
  if (op === 'snapTake') return [prl(`snapshot ${id(a.id)} --name ${snapName(a.name)}`)];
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

// Server info: the Mac, then (only for a running guest with Parallels Tools) the guest.
const MAC_INFO_CMD = `system_profiler SPHardwareDataType | grep -E 'Model Name|Model Identifier|Chip|Processor Name'; sw_vers; echo "Host name: $(hostname)"`;
const guestInfoCmd = (vm, os) => `${PATH_FIX}prlctl exec ${id(vm)} ${/^win/.test(os) ? 'cmd /c "ver & hostname"'
  : os === 'macosx' ? "'sw_vers -productVersion; sw_vers -buildVersion; hostname'"
    : `'. /etc/os-release; echo "$PRETTY_NAME"; uname -r; hostname'`}`;
function parseMacInfo(out) {
  const get = k => new RegExp(`^\\s*${k}:\\s*(.+?)\\s*$`, 'm').exec(String(out))?.[1] || '';
  return { model: get('Model Name'), modelId: get('Model Identifier'), chip: get('Chip') || get('Processor Name'),
    macos: get('ProductVersion'), build: get('BuildVersion'), hostName: get('Host name') };
}
function parseGuestInfo(out, os) {
  const l = String(out).split('\n').map(x => x.trim()).filter(Boolean);
  if (/^win/.test(os)) return { version: l[0] || '', hostName: l[1] || '' };
  if (os === 'macosx') return { version: l[0] ? `macOS ${l[0]} (${l[1] || ''})` : '', hostName: l[2] || '' };
  return { version: l[0] ? `${l[0]}${l[1] ? `, kernel ${l[1]}` : ''}` : '', hostName: l[2] || '' };
}

function parseVm(v) {
  const hw = v.Hardware || {}, state = String(v.State || '').toLowerCase();
  return {
    id: String(v.ID || ''), name: String(v.Name || ''), desc: String(v.Description || ''), os: String(v.OS || ''), state,
    ip: (v.Network?.ipAddresses || []).filter(a => a.type === 'ipv4').map(a => a.ip).join(', '),
    net: String(hw.net0?.type || ''), cpus: Number(hw.cpu?.cpus) || null, memMB: parseInt(hw.memory?.size, 10) || null,
    tools: String(v.GuestTools?.state || ''), actions: BY_STATE[state] || [],
  };
}
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
const json = s => JSON.parse(String(s || '').trim() || '[]');
const parseList = out => json(out).map(parseVm).sort((a, b) => (a.state === 'running' ? 0 : 1) - (b.state === 'running' ? 0 : 1) || byName(a, b));

function parseHost(out) {
  const [vms, templates, df, sys, counts] = String(out).split(SEP);
  const snaps = new Map(String(counts || '').split('\n').map(l => /^(\d+) (.+)$/.exec(l.trim())).filter(Boolean).map(x => [x[2], Number(x[1])]));
  const list = [...json(vms), ...json(templates)];
  // raw: everything Parallels reports about the VM, for the row's info section
  const withSnaps = m => { const raw = list.find(x => x.ID === m.id); return { ...m, snaps: snaps.get(raw?.Home) || 0, raw }; };
  const [cpus, mem] = String(sys || '').trim().split('\n').map(Number);
  const freeKB = Number(String(df || '').trim().split(/\s+/)[3]);
  return {
    vms: parseList(vms).map(withSnaps), templates: json(templates).map(parseVm).sort(byName).map(withSnaps),
    freeGB: freeKB ? Math.round(freeKB / 1048576) : null, cpus: cpus || null, memGB: mem ? Math.round(mem / 1073741824) : null,
  };
}

// snapshot-list -j: { "{id}": { name, date, current, parent } }, nothing at all without snapshots. Oldest first.
function parseSnapshots(out) {
  const all = JSON.parse(String(out).trim() || '{}');
  return Object.entries(all).map(([sid, s]) => ({ id: sid, name: String(s.name || ''), date: String(s.date || ''), current: !!s.current, parent: String(s.parent || '') }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

module.exports = { MAC_INFO_CMD, guestInfoCmd, parseMacInfo, parseGuestInfo, HAS_CMD, HOST_CMD, SEP, commands, actionCmd, identityScript, identityCmd, readyCmd, powerCmd, snapListCmd, parseList, parseHost, parseSnapshots };
