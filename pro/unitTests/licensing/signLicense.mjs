import { generateKeyPairSync, sign } from 'node:crypto';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
export { publicKey };
export const otherPrivateKey = generateKeyPairSync('ed25519').privateKey;

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function signLicense(payload, { key = privateKey, header = { typ: 'Harper-License', alg: 'EdDSA' } } = {}) {
	const signed = `${encode(header)}.${encode(payload)}`;
	return `${signed}.${sign(null, Buffer.from(signed, 'utf8'), key).toString('base64url')}`;
}
