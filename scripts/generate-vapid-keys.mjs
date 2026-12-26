// Generates a P-256 VAPID keypair in URL-safe Base64 format using WebCrypto.
// Compatible with @block65/webcrypto-web-push and Cloudflare Workers.
// Run: node scripts/generate-vapid-keys.mjs

function bytesToBase64Url(bytes) {
  return Buffer.from(bytes)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

const keyPair = await crypto.subtle.generateKey(
  { name: 'ECDSA', namedCurve: 'P-256' },
  true,
  ['sign', 'verify'],
);

const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
const privateKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);

if (!privateKeyJwk.d) {
  throw new Error('Failed to export private key scalar.');
}

const publicKey = bytesToBase64Url(publicKeyRaw);
const privateKey = privateKeyJwk.d;

console.log('VAPID_PUBLIC_KEY=' + publicKey);
console.log('VAPID_PRIVATE_KEY=' + privateKey);
console.log('');
console.log('Keep VAPID_PRIVATE_KEY secret (use .dev.vars locally and `wrangler secret put VAPID_PRIVATE_KEY` in production).');
