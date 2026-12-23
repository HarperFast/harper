'use strict';

const assert = require('assert');
const jwt = require('jsonwebtoken');
const testUtils = require('../testUtils.js');
const { databases } = require('#src/resources/databases');
const token_auth = require('#src/security/tokenAuthentication');
const user = require('#src/security/user');
const password = require('#src/utility/password');

describe('a token is bound to the credentials_since of the record it was issued against (harper#1564)', () => {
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

	it('accepts only the credentials_since of the current record, whatever the issue time', async () => {
		const sign = (credentialsSince) =>
			jwt.sign(
				{ username: USERNAME, super_user: false, credentials_since: credentialsSince },
				{ key: keys.privateKey, passphrase: keys.passphrase },
				{ algorithm: 'RS256', subject: 'operation', expiresIn: '1h' }
			);
		// issued now, so a time ordering would accept it: an earlier record's value is refused
		await assert.rejects(token_auth.validateOperationToken(sign(createdTime - 1)), { message: 'invalid token' });
		await assert.rejects(token_auth.validateOperationToken(sign(0)), { message: 'invalid token' });
		assert.strictEqual((await token_auth.validateOperationToken(sign(createdTime))).username, USERNAME);
	});

	it('carries the record credentials_since in the tokens it mints', async () => {
		const tokens = await token_auth.createTokens({
			hdb_user: await user.findAndValidateUser(USERNAME, undefined, false),
		});
		assert.strictEqual(jwt.decode(tokens.operation_token).credentials_since, createdTime);
		assert.strictEqual((await token_auth.validateOperationToken(tokens.operation_token)).username, USERNAME);
	});

	it('accepts a token issued against a record without credentials_since, as an install creates on every node', async () => {
		await testUtils.seedUsers([{ username: 'bootstrap_user', active: true }]);
		const sign = (claims) =>
			jwt.sign(
				{ username: 'bootstrap_user', super_user: false, ...claims },
				{ key: keys.privateKey, passphrase: keys.passphrase },
				{ algorithm: 'RS256', subject: 'operation', expiresIn: '1h' }
			);
		assert.strictEqual(
			(await token_auth.validateOperationToken(sign({ credentials_since: 0 }))).username,
			'bootstrap_user'
		);
		assert.strictEqual((await token_auth.validateOperationToken(sign({}))).username, 'bootstrap_user');
		// issued against a stamped record that an unstamped one has since replaced: refused, not revived
		await assert.rejects(token_auth.validateOperationToken(sign({ credentials_since: 5 })), {
			message: 'invalid token',
		});
		await testUtils.seedUsers([{ username: USERNAME, active: true, credentials_since: createdTime }]);
	});

	it('refuses a refresh token issued before credentials_since even when its hash is stored', async () => {
		const refresh = jwt.sign(
			{ username: USERNAME, super_user: false, credentials_since: createdTime - 1 },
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
