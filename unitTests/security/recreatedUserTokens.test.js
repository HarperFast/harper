'use strict';

const assert = require('assert');
const jwt = require('jsonwebtoken');
const testUtils = require('../testUtils.js');
const { databases } = require('#src/resources/databases');
const token_auth = require('#src/security/tokenAuthentication');
const user = require('#src/security/user');
const password = require('#src/utility/password');

describe('a token without iat_ms is judged by whole-second iat (harper#1564)', () => {
	let keys;
	let removeTestJwtKeys;
	const USERNAME = 'legacy_iat_user';
	let createdTime;
	const legacyToken = (iat) =>
		jwt.sign(
			{ username: USERNAME, super_user: false, iat },
			{ key: keys.privateKey, passphrase: keys.passphrase },
			{ algorithm: 'RS256', subject: 'operation', expiresIn: '1h' }
		);

	before(async () => {
		testUtils.preTestPrep();
		testUtils.setupTestDBPath();
		await testUtils.ensureSystemTables();
		removeTestJwtKeys = testUtils.installTestJwtKeys();
		token_auth.clearJWTRSAKeysCache();
		keys = await token_auth.getJWTRSAKeys();
		createdTime = Date.now();
		await testUtils.seedUsers([{ username: USERNAME, active: true, credentials_since: createdTime }]);
	});

	after(async () => {
		removeTestJwtKeys?.();
		token_auth.clearJWTRSAKeysCache();
		await testUtils.seedUsers();
	});

	it('refuses one whose iat second ends at or before the record was created', async () => {
		const iat = Math.floor(createdTime / 1000) - 1;
		await assert.rejects(token_auth.validateOperationToken(legacyToken(iat)), { message: 'invalid token' });
	});

	it('refuses a self-mint for a user recreated after the request authenticated', async () => {
		const authenticated = await user.findAndValidateUser(USERNAME, undefined, false);
		await databases.system.hdb_user.delete(USERNAME);
		createdTime += 1000;
		await databases.system.hdb_user.put({ username: USERNAME, active: true, credentials_since: createdTime });
		await assert.rejects(token_auth.createTokens({ hdb_user: authenticated }), {
			message: 'invalid credentials',
		});
	});

	it('orders a token with iat_ms by the millisecond within the creation second', async () => {
		const iat = Math.floor(createdTime / 1000);
		const sign = (iatMs) =>
			jwt.sign(
				{ username: USERNAME, super_user: false, iat, iat_ms: iatMs },
				{ key: keys.privateKey, passphrase: keys.passphrase },
				{ algorithm: 'RS256', subject: 'operation', expiresIn: '1h' }
			);
		await assert.rejects(token_auth.validateOperationToken(sign(createdTime - 1)), { message: 'invalid token' });
		assert.strictEqual((await token_auth.validateOperationToken(sign(createdTime))).username, USERNAME);
	});

	it('does not check a user whose record has no credentials_since, as an install creates on every node', async () => {
		await testUtils.seedUsers([{ username: 'bootstrap_user', active: true }]);
		const token = jwt.sign(
			{ username: 'bootstrap_user', super_user: false, iat_ms: 1 },
			{ key: keys.privateKey, passphrase: keys.passphrase },
			{ algorithm: 'RS256', subject: 'operation', expiresIn: '1h' }
		);
		assert.strictEqual((await token_auth.validateOperationToken(token)).username, 'bootstrap_user');
		await testUtils.seedUsers([{ username: USERNAME, active: true, credentials_since: createdTime }]);
	});

	it('refuses a refresh token issued before credentials_since even when its hash is stored', async () => {
		const refresh = jwt.sign(
			{ username: USERNAME, super_user: false, iat_ms: createdTime - 1 },
			{ key: keys.privateKey, passphrase: keys.passphrase },
			{ algorithm: 'RS256', subject: 'refresh', expiresIn: '1h' }
		);
		await databases.system.hdb_user.patch(USERNAME, {
			refresh_token: password.hash(refresh, password.HASH_FUNCTION.SHA256),
		});
		await assert.rejects(token_auth.validateRefreshToken(refresh), { message: 'invalid token' });
	});

	it('accepts one issued in the second the record was created', async () => {
		const user = await token_auth.validateOperationToken(legacyToken(Math.floor(createdTime / 1000)));
		assert.strictEqual(user.username, USERNAME);
	});
});
