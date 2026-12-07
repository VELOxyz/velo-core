import { lookup } from 'dns/promises';
import { BlockList, isIP } from 'net';

const blocked = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::1', 128], ['::', 128], ['fc00::', 7], ['fe80::', 10]] as const) blocked.addSubnet(net, bits, 'ipv6');

export function isPrivateIp(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip); // IPv4-mapped IPv6
  if (mapped) ip = mapped[1];
  const fam = isIP(ip);
  return fam === 0 || blocked.check(ip, fam === 4 ? 'ipv4' : 'ipv6');
}

/** Throws unless every resolved address of the URL's host is public.
 * shortcut: check-then-fetch leaves a DNS-rebinding window; pin the resolved IP in the agent if this becomes a target. */
export async function assertPublicUrl(url: string): Promise<void> {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error('webhook URL must be https');
  const addrs = await lookup(u.hostname, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('webhook URL resolves to a private address');
}
