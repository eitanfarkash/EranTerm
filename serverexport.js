// What a server export file holds. Only the fields listed here are written, so a login can't slip in with a new field:
// no username, domain, password, key path or saved user. groupPath: the groups its group is in, top first (nested groups only).
const FIELDS = ['name', 'type', 'host', 'port', 'sshPort', 'tags', 'starred', 'details', 'group', 'groupPath', 'noProbe', 'logPaths'];
const exportServer = s => Object.fromEntries(FIELDS.filter(k => s[k] !== undefined).map(k => [k, s[k]]));
// One of your environments: { environment: { name, color }, servers }, so import can put them back in it (its parameters
// may hold secrets: not written). Everything, Local and Team: a plain list.
const exportData = (list, env) => (env ? { environment: { name: env.name, color: env.color || '' }, servers: list.map(exportServer) } : list.map(exportServer));
const exportFileName = name => `eranterm-servers${name ? '-' + (String(name).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '') || 'environment') : ''}.json`;

module.exports = { exportServer, exportData, exportFileName };
