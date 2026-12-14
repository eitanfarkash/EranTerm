// Environment from a cluster YAML (the file a cluster is installed from): one server per entry of cnodes, dnodes and clients.
// One more server is the cluster itself, reached by its name (v100).
// Names are <cluster><cn|dn|lg><number>, e.g. v100cn1, v100dn2, v100lg1 for the cluster vast100. Only names, addresses and the box /
// id labels leave this module: the file may also hold settings nobody needs to see here.
const path = require('path');
const net = require('net');
const yaml = require('js-yaml');

const KINDS = [
  { tag: 'cn', label: 'cnode', keys: ['cnodes', 'cnode'], box: 'cbox' },
  { tag: 'dn', label: 'dnode', keys: ['dnodes', 'dnode'], box: 'dbox' },
  { tag: 'lg', label: 'client', keys: ['clients', 'client'], box: '' },
];
const okHost = h => net.isIP(h) > 0 || /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i.test(h);

// "/x/vast100.yaml" or "https://h/x/vast100.yml?raw=1" -> "vast100"
function envNameOf(src) {
  let p = String(src);
  if (/^https?:/i.test(p)) { p = new URL(p).pathname; try { p = decodeURIComponent(p); } catch { /* keep it encoded */ } }
  return path.basename(p).replace(/\.ya?ml$/i, '').trim();
}

// Server names start with the cluster alone, without what follows its number and with "v" for "vast": "vast100-kfs" -> "v100".
// A name with no number ("prod-east") has nothing to tell the suffix by, so it stays whole.
const clusterOf = name => name.replace(/^([a-z].*?\d)[-_. ]+[a-z].*$/i, '$1').replace(/^vast[-_. ]*(?=\d)/i, 'v');

// The file's own "order" when every entry has a different one, otherwise the place in the list.
function numbers(list) {
  const own = list.map(n => Number(n?.order));
  return own.every(n => Number.isInteger(n) && n > 0) && new Set(own).size === own.length ? own : list.map((_, i) => i + 1);
}

function clusterPlan(text, src) {
  let doc;
  try { doc = yaml.load(text); } catch (e) { throw new Error(`Not a valid YAML file: ${e.reason || 'cannot be read'}${e.mark ? ` (line ${e.mark.line + 1})` : ''}`); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('This is not a cluster YAML file (no cnodes, dnodes or clients).');
  const env = envNameOf(src);
  const nodes = [], skipped = [];
  for (const k of KINDS) {
    const list = k.keys.map(x => doc[x]).find(Array.isArray) || [];
    const nums = numbers(list);
    list.forEach((n, i) => {
      const suffix = k.tag + nums[i], host = String(n?.mgmt || n?.ip || '').trim();
      if (!okHost(host)) return skipped.push(`${suffix}: ${host ? 'bad address' : 'no address'}`);
      nodes.push({ suffix, host, details: [
        `${k.label}${n.id != null ? ` id ${n.id}` : ''}`, k.box && n[k.box], n.position, n.os_name, n.server_type, String(n.enabled) === 'false' && 'disabled in the YAML',
      ].filter(Boolean).join(' · ') });
    });
  }
  if (!nodes.length) throw new Error(skipped.length ? `No usable address in the file (${skipped.join(', ')}).` : 'No cnodes, dnodes or clients in this file.');
  nodes.unshift({ suffix: '', host: '', details: 'cluster' }); // the cluster itself: no address here = its name is the address
  return { env, cluster: clusterOf(String(doc.name || '').trim() || env), nodes, skipped };
}

module.exports = { clusterPlan, envNameOf, clusterOf, okHost };
