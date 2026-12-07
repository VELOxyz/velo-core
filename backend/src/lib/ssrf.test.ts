import { isPrivateIp } from './ssrf';
test.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1', 'nonsense'])('%s is private', (ip) => expect(isPrivateIp(ip)).toBe(true));
test.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'])('%s is public', (ip) => expect(isPrivateIp(ip)).toBe(false));
