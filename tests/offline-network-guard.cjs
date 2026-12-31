// Test-only: fail immediately if the server attempts a non-loopback connection.
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    const options = typeof args[0] === 'object' ? args[0] : { host: args[1] };
    const host = options.host || options.hostname || 'localhost';
    if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
        throw new Error(`Offline test blocked external connection: ${host}`);
    }
    return connect.apply(this, args);
};
const dns = require('node:dns');
for (const name of ['lookup', 'resolve', 'resolveSrv', 'resolveTxt']) {
    const original = dns[name];
    dns[name] = function (host, ...args) {
        if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
            throw new Error(`Offline test blocked DNS: ${host}`);
        }
        return original.call(this, host, ...args);
    };
}
