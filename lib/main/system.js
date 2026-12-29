'use strict';
const os = require('os');
const dns = require('dns');

function createSystemModule() {
    return {
        getInterfaces: () => {
            const results = [];
            const interfaces = os.networkInterfaces();
            for (const [name, list] of Object.entries(interfaces)) {
                if (!list) continue;
                const ipv6Entry = list.find(i => i.family === 'IPv6' && !i.internal);
                for (const iface of list) {
                    if (iface.family === 'IPv4' && !iface.internal) {
                        results.push({
                            name,
                            ip: iface.address,
                            netmask: iface.netmask,
                            cidr: iface.cidr || `${iface.address}/24`,
                            mac: iface.mac,
                            ipv6: ipv6Entry ? ipv6Entry.address : ''
                        });
                    }
                }
            }
            return results;
        },

        getHostInfo: () => {
            let dnsServers = [];
            try { dnsServers = dns.getServers() || []; } catch (e) {}
            return {
                hostname: os.hostname(),
                platform: process.platform,
                release: os.release(),
                arch: os.arch(),
                dnsServers
            };
        }
    };
}

module.exports = { createSystemModule };
