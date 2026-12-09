import assert from 'node:assert';
import {
	InvalidHeaderError,
	InvalidLicenseError,
	InvalidLicenseSignatureError,
	InvalidPayloadError,
	LicenseEncodingError,
	validateLicense,
} from '#src/pro/licensing/validation';
import { otherPrivateKey, publicKey, signLicense } from './signLicense.mjs';

const PAYLOAD = {
	id: 'license-1',
	level: 1,
	reads: 10,
	readBytes: 20,
	writes: 30,
	writeBytes: 40,
	realTimeMessages: 50,
	realTimeBytes: 60,
	cpuTime: 70,
	storage: 80,
	expiration: '2099-01-01T00:00:00.000Z',
};

describe('usage license validation', () => {
	it('returns the payload of a license the key signed', () => {
		assert.deepStrictEqual(validateLicense(signLicense(PAYLOAD), publicKey), PAYLOAD);
	});

	it('rejects a license another key signed', () => {
		const license = signLicense(PAYLOAD, { key: otherPrivateKey });
		assert.throws(() => validateLicense(license, publicKey), InvalidLicenseSignatureError);
	});

	it('rejects a license the configured key did not sign', () => {
		assert.throws(() => validateLicense(signLicense(PAYLOAD)), InvalidLicenseSignatureError);
	});

	it('rejects a payload that was changed after signing', () => {
		const [header, , signature] = signLicense(PAYLOAD).split('.');
		const payload = Buffer.from(JSON.stringify({ ...PAYLOAD, reads: -1 })).toString('base64url');
		assert.throws(() => validateLicense(`${header}.${payload}.${signature}`, publicKey), InvalidLicenseSignatureError);
	});

	it('rejects a value that is not three dot-separated parts', () => {
		assert.throws(() => validateLicense('', publicKey), InvalidLicenseError);
		assert.throws(() => validateLicense('one.two', publicKey), InvalidLicenseError);
		assert.throws(() => validateLicense(123, publicKey), LicenseEncodingError);
		assert.throws(() => validateLicense(null, publicKey), LicenseEncodingError);
	});

	it('rejects a signed license with the wrong header', () => {
		const license = signLicense(PAYLOAD, { header: { typ: 'JWT', alg: 'EdDSA' } });
		assert.throws(() => validateLicense(license, publicKey), InvalidHeaderError);
	});

	it('rejects a signed license whose payload lacks a required field', () => {
		const { reads: _reads, ...payload } = PAYLOAD;
		assert.throws(() => validateLicense(signLicense(payload), publicKey), InvalidPayloadError);
	});
});
