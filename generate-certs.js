/**
 * 자체 서명(Self-Signed) 인증서 생성 스크립트
 *
 * 브라우저(Chrome/Edge)는 인증서의 CN(Common Name)을 무시하고
 * SAN(Subject Alternative Name)만 검사합니다.
 * 따라서 localhost / 127.0.0.1 / 로컬 IP 가 SAN 에 반드시 포함되어야 하며,
 * SHA-1 + 1024bit 키는 최신 브라우저에서 거부됩니다.
 *
 * 실행: node generate-certs.js
 * 산출물: private-key.pem, certificate.pem
 */
const selfsigned = require('selfsigned');
const fs = require('fs');
const os = require('os');

// ---- SAN 에 넣을 호스트/IP 수집 ----
const altNames = [
    { type: 2, value: 'localhost' },          // DNS
    { type: 2, value: '*.localhost' },        // DNS (하위 도메인)
    { type: 7, ip: '127.0.0.1' },             // IPv4
    { type: 7, ip: '::1' }                    // IPv6
];

// 머신 호스트명
try {
    const host = os.hostname();
    if (host) altNames.push({ type: 2, value: host });
} catch (e) { /* ignore */ }

// 로컬 네트워크 IP (사내망에서 http://192.168.x.x:3443 로 접속하는 경우 대비)
Object.keys(os.networkInterfaces()).forEach((name) => {
    (os.networkInterfaces()[name] || []).forEach((addr) => {
        if (addr.family === 'IPv4' && !addr.internal) {
            altNames.push({ type: 7, ip: addr.address });
        }
    });
});

const attrs = [
    { name: 'commonName', value: 'localhost' },
    { name: 'organizationName', value: 'JWONIT' },
    { name: 'organizationalUnitName', value: 'PMS' }
];

const pems = selfsigned.generate(attrs, {
    keySize: 2048,
    algorithm: 'sha256',
    days: 3650,
    extensions: [
        { name: 'basicConstraints', cA: true },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, keyCertSign: true },
        { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
        { name: 'subjectAltName', altNames: altNames }
    ]
});

fs.writeFileSync('private-key.pem', pems.private);
fs.writeFileSync('certificate.pem', pems.cert);

console.log('Successfully generated private-key.pem and certificate.pem');
console.log('SAN:', altNames.map((a) => (a.ip ? a.ip : a.value)).join(', '));
