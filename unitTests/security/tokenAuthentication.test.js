'use strict';

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();
const fs = require('fs-extra');
const jwt = require('jsonwebtoken');
const path = require('path');
const assert = require('assert');
const sinon = require('sinon');
const sandbox = sinon.createSandbox();
const rewire = require('rewire');
const password_function = require('#js/utility/password');
let token_auth = rewire('#js/security/tokenAuthentication');
const user = require('#src/security/user');
const insert = require('#src/dataLayer/insert');
const env = require('#src/utility/environment/environmentManager');
const { databases } = require('#src/resources/databases');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');

function setTokenTimeout(param, value) {
	const original = env.get(param);
	env.setProperty(param, value);
	return () => env.setProperty(param, original);
}

// a resolved user also carries the record versions it was built from, under a symbol key
const recordFields = (resolved) => Object.fromEntries(Object.entries(resolved));

const PASSPHRASE_VALUE = '6340b357-55b2-4fc8-b359-cae7d90c8c01';
const PRIVATE_KEY_VALUE =
	'-----BEGIN ENCRYPTED PRIVATE KEY-----\n' +
	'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\n' +
	'-----END ENCRYPTED PRIVATE KEY-----';
const PUBLIC_KEY_VALUE =
	'-----BEGIN PUBLIC KEY-----\n' +
	'MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAyt3aWGKRiAY0gmCjPDTo\n' +
	'5Q2x6+IuHj7PQrNwGiAA/cgve9v2UCRGN/PSwLtT2mJPdW3jdEX2AgZcVEhA4N16\n' +
	'cJm/Bm6NdPSUr+4nn4bYpApbUIc5aCEk67swzWC+MMcK47MOAc0CqrN/50ZwsaB2\n' +
	'ij+JaW7foDS8fNX+i1ytvHFTNj1zNsAicqdKRGRt4EtXRfU/A5AUjIJ95LxOGSmg\n' +
	'ri+rmBZRh1olw+EWoHX/QWFFxKSEmCgmD2RYID0jedQnf7ABSrmXPBm2t2+08CrP\n' +
	'SHc+0lK7TC2KDUggGs3t+932HwXCBJ1ZxvX6kZ9TMhXenxU67lFXLOQlxnH7uDOH\n' +
	'xUPkOKHxJq+Bpgpmw30HyhCMPdHhjbNND94TTzrBy+V6OYKgI9wYXwAL4viXuSyN\n' +
	'oAn67PXvC3OhA08cmZlN6q7UWK5+WkKy7Adw++iTqH/ERRfXrx6XQ09b97cMN28d\n' +
	'SUbT4WgurLkfCDeUXKI3buIFzNvlmnrYI1PP5/K5NK8qbBQkE0ejVWg4igvdD4mf\n' +
	'oNjL5EflpeS3+wDywCyuhfPimygitufTI5ttUF+NkHmQNGOK4vCp89L8NUGaWL12\n' +
	'Xbe/Q0MHiGt7hvhB51+C08m+qxIDk2l8Icg77mS4WuxBbWBxN/FF18ttp4GfHJWw\n' +
	'brlmQxVf0PFY+0tM8fCkpccCAwEAAQ==\n' +
	'-----END PUBLIC KEY-----';
class JWTRSAKeys {
	/**
	 * @param {string} public_key
	 * @param {string} private_key
	 * @param {string} passphrase
	 */
	constructor(public_key, private_key, passphrase) {
		this.publicKey = public_key;
		this.privateKey = private_key;
		this.passphrase = passphrase;
	}
}

let keysPath;
let passphrasePath;
let privateKeyPath;
let publicKeyPath;

describe('test getJWTRSAKeys function', () => {
	let path_join_spy;
	let fs_readfile_spy;
	let get_jwt_keys_func;

	before(() => {
		const testPath = testUtils.getMockTestPath();
		keysPath = path.join(testPath, 'keys');
		passphrasePath = path.join(keysPath, '.jwtPass');
		privateKeyPath = path.join(keysPath, '.jwtPrivate.key');
		publicKeyPath = path.join(keysPath, '.jwtPublic.key');
		get_jwt_keys_func = token_auth.__get__('getJWTRSAKeys');
		fs_readfile_spy = sandbox.spy(fs, 'readFile');
		path_join_spy = sandbox.spy(path, 'join');
	});

	beforeEach(() => {
		fs.mkdirpSync(keysPath);
		fs.writeFileSync(passphrasePath, PASSPHRASE_VALUE);
		fs.writeFileSync(privateKeyPath, PRIVATE_KEY_VALUE);
		fs.writeFileSync(publicKeyPath, PUBLIC_KEY_VALUE);
	});

	afterEach(() => {
		fs.removeSync(keysPath);
		path_join_spy.resetHistory();
		fs_readfile_spy.resetHistory();
	});

	after(() => {
		sandbox.restore();
	});

	it('test rsa_keys is undefined, happy path', async () => {
		let rw_rsa_keys = token_auth.__set__('rsaKeys', undefined);
		let results = await get_jwt_keys_func();
		assert.notDeepStrictEqual(results, new JWTRSAKeys(PUBLIC_KEY_VALUE, PRIVATE_KEY_VALUE, PASSPHRASE_VALUE));
		assert(fs_readfile_spy.callCount >= 2);
		assert(fs_readfile_spy.threw() === false);
		assert(path_join_spy.threw() === false);
		rw_rsa_keys();
	});

	it('test rsa_keys is undefined, passphrase file does not exist', async () => {
		let rw_rsa_keys = token_auth.__set__('rsaKeys', undefined);
		fs.unlinkSync(passphrasePath);

		let results = undefined;
		let error = undefined;
		try {
			results = await get_jwt_keys_func();
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(results, undefined);
		assert.deepStrictEqual(
			error.message,
			'unable to generate JWT as there are no encryption keys.  please contact your administrator'
		);

		let fs_error;
		try {
			await fs_readfile_spy.lastCall.returnValue;
		} catch (e) {
			fs_error = e;
		}
		assert.deepStrictEqual(fs_error.code, 'ENOENT');

		rw_rsa_keys();
	});

	it('test rsa_keys is undefined, private key file does not exist', async () => {
		let rw_rsa_keys = token_auth.__set__('rsaKeys', undefined);
		fs.unlinkSync(privateKeyPath);

		let results = undefined;
		let error = undefined;
		try {
			results = await get_jwt_keys_func();
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(results, undefined);
		assert.deepStrictEqual(
			error.message,
			'unable to generate JWT as there are no encryption keys.  please contact your administrator'
		);

		let fs_error;
		try {
			await fs_readfile_spy.lastCall.returnValue;
		} catch (e) {
			fs_error = e;
		}
		assert.deepStrictEqual(fs_error.code, 'ENOENT');

		rw_rsa_keys();
	});

	it('test rsa_keys is undefined, public key file does not exist', async () => {
		let rw_rsa_keys = token_auth.__set__('rsaKeys', undefined);
		fs.unlinkSync(publicKeyPath);

		let results = undefined;
		let error = undefined;
		try {
			results = await get_jwt_keys_func();
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(results, undefined);
		assert.deepStrictEqual(
			error.message,
			'unable to generate JWT as there are no encryption keys.  please contact your administrator'
		);

		assert(path_join_spy.callCount >= 2);
		assert(fs_readfile_spy.callCount === 3);

		let fs_error;
		try {
			await fs_readfile_spy.lastCall.returnValue;
		} catch (e) {
			fs_error = e;
		}
		assert.deepStrictEqual(fs_error.code, 'ENOENT');

		rw_rsa_keys();
	});

	it('test rsa_keys is defined', async () => {
		let rw_rsa_keys = token_auth.__set__(
			'rsaKeys',
			new JWTRSAKeys(PUBLIC_KEY_VALUE, PRIVATE_KEY_VALUE, PASSPHRASE_VALUE)
		);

		let results = await get_jwt_keys_func();

		assert.deepStrictEqual(results, new JWTRSAKeys(PUBLIC_KEY_VALUE, PRIVATE_KEY_VALUE, PASSPHRASE_VALUE));

		// Cache hit: no key files are read, so no path is built either.
		assert(fs_readfile_spy.callCount === 0);

		rw_rsa_keys();
	});
});

describe('test clearJWTRSAKeysCache function', () => {
	let get_jwt_keys_func;
	let clear_cache_func;

	before(() => {
		const testPath = testUtils.getMockTestPath();
		keysPath = path.join(testPath, 'keys');
		passphrasePath = path.join(keysPath, '.jwtPass');
		privateKeyPath = path.join(keysPath, '.jwtPrivate.key');
		publicKeyPath = path.join(keysPath, '.jwtPublic.key');
		get_jwt_keys_func = token_auth.__get__('getJWTRSAKeys');
		clear_cache_func = token_auth.__get__('clearJWTRSAKeysCache');
	});

	beforeEach(() => {
		fs.mkdirpSync(keysPath);
		fs.writeFileSync(passphrasePath, PASSPHRASE_VALUE);
		fs.writeFileSync(privateKeyPath, PRIVATE_KEY_VALUE);
		fs.writeFileSync(publicKeyPath, PUBLIC_KEY_VALUE);
	});

	afterEach(() => {
		fs.removeSync(keysPath);
		token_auth.__set__('rsaKeys', undefined);
	});

	// Models the node-clone race: an early Bearer-auth request caches the install-generated keys, then
	// the clone overwrites the key files on disk. Without invalidation, getJWTRSAKeys keeps returning the
	// stale cached set. clearJWTRSAKeysCache must drop the cache so the next read picks up the new files.
	it('forces the next getJWTRSAKeys to re-read replaced key files from disk', async () => {
		const stale = { publicKey: 'stale-public', privateKey: 'stale-private', passphrase: 'stale-pass' };
		token_auth.__set__('rsaKeys', stale);

		// Sanity: while cached, the stale set is returned regardless of what is on disk.
		assert.deepStrictEqual(await get_jwt_keys_func(), stale);

		clear_cache_func();

		const reloaded = await get_jwt_keys_func();
		assert.deepStrictEqual(reloaded, {
			publicKey: PUBLIC_KEY_VALUE,
			privateKey: PRIVATE_KEY_VALUE,
			passphrase: PASSPHRASE_VALUE,
		});
	});

	it('is a no-op when the cache is already empty', async () => {
		token_auth.__set__('rsaKeys', undefined);
		assert.doesNotThrow(() => clear_cache_func());
		// Still reads cleanly from disk afterward.
		const reloaded = await get_jwt_keys_func();
		assert.deepStrictEqual(reloaded.passphrase, PASSPHRASE_VALUE);
	});

	// A clear that lands while a getJWTRSAKeys() read is in flight must not let that read repopulate the
	// cache with the pre-clear keys — otherwise the very clone race we are fixing could resurrect the stale
	// set. The in-flight read still returns its own result, but the cache is left empty so the next read
	// picks up the replaced files.
	it('does not let a read in flight when the cache is cleared repopulate it', async () => {
		token_auth.__set__('rsaKeys', undefined);
		const readFileStub = sandbox.stub(fs, 'readFile');
		try {
			let cleared = false;
			readFileStub.callsFake(async (...args) => {
				// Simulate the clone overwriting the files + clearing the cache partway through this read.
				if (!cleared) {
					cleared = true;
					clear_cache_func();
				}
				return readFileStub.wrappedMethod.apply(fs, args);
			});

			const result = await get_jwt_keys_func();
			// The in-flight call still resolves with what it read...
			assert.deepStrictEqual(result.passphrase, PASSPHRASE_VALUE);
			// ...but it must not have committed to the cache, since a clear happened mid-read.
			assert.deepStrictEqual(token_auth.__get__('rsaKeys'), undefined);
		} finally {
			readFileStub.restore();
		}
	});
});

describe('test createTokens', () => {
	let validate_user_stub;
	let update_stub;
	beforeEach(() => {
		validate_user_stub = sandbox.stub(user, 'findAndValidateUser').callsFake(async (u, _pw) => {
			return { username: u, role: { permission: { super_user: true } } };
		});
		update_stub = sandbox.stub(insert, 'update').callsFake(async (_update_object) => {
			return { message: 'updated 1 of 1', update_hashes: ['1'], skipped_hashes: [] };
		});
	});

	afterEach(() => {
		validate_user_stub.restore();
		update_stub.restore();
	});

	it('test validation', async () => {
		let error;
		let result;
		//test null
		try {
			result = await token_auth.createTokens();
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(result, undefined);
		assert.deepStrictEqual(error.message, 'invalid credentials');

		//test not object arg
		try {
			result = await token_auth.createTokens('bad');
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(result, undefined);
		assert.deepStrictEqual(error.message, "'value' must be of type object");

		//test no username
		try {
			result = await token_auth.createTokens({ username: '' });
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(result, undefined);
		assert.deepStrictEqual(error.message, "'username' is not allowed to be empty");

		//test no password
		try {
			result = await token_auth.createTokens({ password: '' });
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(result, undefined);
		assert.deepStrictEqual(error.message, "'password' is not allowed to be empty");

		//test bad credentials
		validate_user_stub.callsFake(async (_u, _pw) => {
			throw new Error('bad credentials');
		});

		try {
			result = await token_auth.createTokens({ username: 'BAD_USER', password: 'blerrrrg' });
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(result, undefined);
		assert.deepStrictEqual(error.message, 'invalid credentials');

		//test good credentials, no RSA keys
		validate_user_stub.callsFake(async (u, _pw) => ({ username: u }));
		try {
			result = await token_auth.createTokens({ username: 'HDB_USER', password: 'pass' });
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(result, undefined);
		assert.deepStrictEqual(
			error.message,
			'unable to generate JWT as there are no encryption keys.  please contact your administrator'
		);
	});

	it('test happy path', async () => {
		let rw_get_tokens = token_auth.__set__(
			'getJWTRSAKeys',
			async () => new JWTRSAKeys(PUBLIC_KEY_VALUE, PRIVATE_KEY_VALUE, PASSPHRASE_VALUE)
		);
		let result = await token_auth.createTokens({ username: 'HDB_USER', password: 'pass' });
		let refresh_payload = jwt.decode(result.refresh_token);
		let operation_payload = jwt.decode(result.operation_token);
		assert.notDeepStrictEqual(result, undefined);
		assert.notDeepStrictEqual(result.operation_token, undefined);
		assert.notDeepStrictEqual(result.refresh_token, undefined);

		let expected_payload_attributes = ['username', 'super_user'];
		expected_payload_attributes.forEach((attr) => {
			assert.deepStrictEqual(refresh_payload.hasOwnProperty(attr), true);
			assert.deepStrictEqual(operation_payload.hasOwnProperty(attr), true);
		});

		rw_get_tokens();
	});

	it('test update failed', async () => {
		update_stub.callsFake(async (_update_object) => {
			throw Error('update failed');
		});

		token_auth.__set__(
			'getJWTRSAKeys',
			async () => new JWTRSAKeys(PUBLIC_KEY_VALUE, PRIVATE_KEY_VALUE, PASSPHRASE_VALUE)
		);
		let result;
		let error;
		try {
			result = await token_auth.createTokens({ username: 'HDB_USER', password: 'pass' });
		} catch (e) {
			error = e;
		}

		assert.deepStrictEqual(result, undefined);
		assert.deepStrictEqual(error.message, 'update failed');
	});

	it('test update skipped the record', async () => {
		update_stub.callsFake(async (_update_object) => {
			return { message: 'updated 0 of 1', update_hashes: [], skipped_hashes: ['1'] };
		});

		token_auth.__set__(
			'getJWTRSAKeys',
			async () => new JWTRSAKeys(PUBLIC_KEY_VALUE, PRIVATE_KEY_VALUE, PASSPHRASE_VALUE)
		);
		let result;
		let error;
		try {
			result = await token_auth.createTokens({ username: 'HDB_USER', password: 'pass' });
		} catch (e) {
			error = e;
		}

		assert.deepStrictEqual(result, undefined);
		assert.deepStrictEqual(error.message, 'unable to store refresh_token');
	});

	it("test purpose: 'login' mints a login-only token and skips refresh-token bookkeeping", async () => {
		let rw_get_tokens = token_auth.__set__(
			'getJWTRSAKeys',
			async () => new JWTRSAKeys(PUBLIC_KEY_VALUE, PRIVATE_KEY_VALUE, PASSPHRASE_VALUE)
		);
		let result = await token_auth.createTokens({ username: 'HDB_USER', password: 'pass', purpose: 'login' });
		rw_get_tokens();

		assert.notDeepStrictEqual(result.operation_token, undefined);
		assert.deepStrictEqual(result.refresh_token, undefined);

		const payload = jwt.decode(result.operation_token);
		assert.deepStrictEqual(payload.username, 'HDB_USER');
		assert.deepStrictEqual(payload.sub, 'login');
		// no operation-token side effects: nothing persisted
		assert(update_stub.called === false);
	});
});

describe('test validateOperationToken function', () => {
	let rw_get_tokens;
	let validate_user_stub;
	let jwt_spy;
	let hdb_admin_tokens;
	let old_user_tokens;
	let non_user_tokens;
	before(async () => {
		sandbox.restore();

		rw_get_tokens = token_auth.__set__(
			'getJWTRSAKeys',
			async () => new JWTRSAKeys(PUBLIC_KEY_VALUE, PRIVATE_KEY_VALUE, PASSPHRASE_VALUE)
		);

		let update_stub = sandbox.stub(insert, 'update').callsFake(async (_update_object) => {
			return { message: 'updated 1 of 1', update_hashes: ['1'], skipped_hashes: [] };
		});

		validate_user_stub = sandbox.stub(user, 'findAndValidateUser').callsFake(async (u, _pw) => ({ username: u }));

		await testUtils.seedUsers(
			new Map([
				['HDB_ADMIN', { username: 'HDB_ADMIN', active: true }],
				['old_user', { username: 'old_user', active: false }],
			])
		);

		token_timeout = setTokenTimeout(CONFIG_PARAMS.AUTHENTICATION_OPERATIONTOKENTIMEOUT, '-1');
		expired_user_tokens = await token_auth.createTokens({ username: 'EXPIRED', password: 'cool' });
		token_timeout();

		hdb_admin_tokens = await token_auth.createTokens({ username: 'HDB_ADMIN', password: 'cool' });
		old_user_tokens = await token_auth.createTokens({ username: 'old_user', password: 'notcool' });
		non_user_tokens = await token_auth.createTokens({ username: 'non_user', password: 'notcool' });
		validate_user_stub.restore();
		jwt_spy = sandbox.spy(jwt, 'verify');
		validate_user_stub = sandbox.spy(user, 'findAndValidateUser');

		update_stub.restore();
	});
	let token_timeout;
	let expired_user_tokens;

	afterEach(() => {
		jwt_spy.resetHistory();
		validate_user_stub.resetHistory();
	});

	after(async () => {
		rw_get_tokens();
		sandbox.restore();
		await testUtils.seedUsers();
	});

	it('test hdb_admin token', async () => {
		let error;
		let user;
		try {
			user = await token_auth.validateOperationToken(hdb_admin_tokens.operation_token);
		} catch (e) {
			error = e;
		}

		assert.deepStrictEqual(error, undefined);
		assert.deepStrictEqual(recordFields(user), { active: true, username: 'HDB_ADMIN' });
		assert(jwt_spy.callCount === 1);
		assert(jwt_spy.threw() === false);
		assert(validate_user_stub.callCount === 1);
		assert(validate_user_stub.threw() === false);
	});

	it('test old_user token', async () => {
		let error;
		let user;
		try {
			user = await token_auth.validateOperationToken(old_user_tokens.operation_token);
		} catch (e) {
			error = e;
		}

		assert.deepStrictEqual(error.message, 'invalid token');
		assert.deepStrictEqual(user, undefined);
		assert(jwt_spy.callCount === 1);
		assert(jwt_spy.threw() === false);
		assert(validate_user_stub.callCount === 1);
		let validate_error;
		try {
			await validate_user_stub.firstCall.returnValue;
		} catch (e) {
			validate_error = e;
		}
		assert(validate_error !== undefined);
		assert.deepStrictEqual(validate_error.message, 'Cannot complete request: User is inactive');
	});

	it('test non-existent user', async () => {
		let user;
		try {
			user = await token_auth.validateOperationToken(non_user_tokens.operation_token);
		} catch {}

		assert.deepStrictEqual(recordFields(user), { username: 'non_user' });
		assert(jwt_spy.callCount === 1);
		assert(jwt_spy.threw() === false);
		assert(validate_user_stub.callCount === 1);
		let validate_error;
		try {
			await validate_user_stub.firstCall.returnValue;
		} catch (e) {
			validate_error = e;
		}
		assert(validate_error === undefined);
	});

	it('test bad token', async () => {
		let error;
		try {
			await token_auth.validateOperationToken('BAD_TOKEN');
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.message, 'invalid token');
		assert(jwt_spy.callCount === 1);
		assert(jwt_spy.threw() === true);
		assert(validate_user_stub.callCount === 0);
	});

	it('test expired token', async () => {
		let error;
		try {
			await token_auth.validateOperationToken(expired_user_tokens.operation_token);
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.message, 'token expired');
		assert.deepStrictEqual(error.statusCode, 403);
		assert(jwt_spy.callCount === 1);
		assert(jwt_spy.threw() === true);
		assert(validate_user_stub.callCount === 0);
	});
});

describe('test scoped tokens (inline role object)', () => {
	const token_auth_plain = require('#src/security/tokenAuthentication');
	const SU_MINTER = {
		username: 'admin_minter',
		active: true,
		role: { role: 'super_user', id: 'su-id', permission: { super_user: true } },
	};
	const NON_SU_MINTER = {
		username: 'basic_minter',
		active: true,
		role: { role: 'basic', id: 'basic-id', permission: { super_user: false } },
	};
	let scopedKeysPath;

	before(async () => {
		scopedKeysPath = path.join(testUtils.getMockTestPath(), 'keys');
		fs.mkdirpSync(scopedKeysPath);
		fs.writeFileSync(path.join(scopedKeysPath, '.jwtPass'), PASSPHRASE_VALUE);
		fs.writeFileSync(path.join(scopedKeysPath, '.jwtPrivate.key'), PRIVATE_KEY_VALUE);
		fs.writeFileSync(path.join(scopedKeysPath, '.jwtPublic.key'), PUBLIC_KEY_VALUE);
		token_auth_plain.clearJWTRSAKeysCache();
		await testUtils.seedUsers(new Map([['existing_user', { username: 'existing_user', active: true }]]));
	});

	after(async () => {
		fs.removeSync(scopedKeysPath);
		token_auth_plain.clearJWTRSAKeysCache();
		await testUtils.seedUsers();
	});

	function mint(overrides = {}) {
		return token_auth_plain.createTokens({
			hdb_user: SU_MINTER,
			role: { permission: { operations: ['read_only'] } },
			...overrides,
		});
	}

	it('non-super_user minter is rejected with 403', async () => {
		let error;
		try {
			await mint({ hdb_user: NON_SU_MINTER });
		} catch (e) {
			error = e;
		}
		assert.match(error.message, /super_user/);
		assert.deepStrictEqual(error.statusCode, 403);
	});

	it('unauthenticated mint is rejected with 403', async () => {
		let error;
		try {
			await mint({ hdb_user: undefined });
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.statusCode, 403);
	});

	it('happy path: single token, no refresh token, scoped-prefixed default attribution', async () => {
		const result = await mint();
		assert.notDeepStrictEqual(result.operation_token, undefined);
		assert.deepStrictEqual(result.refresh_token, undefined);

		const payload = jwt.decode(result.operation_token);
		assert.deepStrictEqual(payload.sub, 'scoped-operation');
		assert.deepStrictEqual(payload.username, 'scoped:admin_minter');
		assert.deepStrictEqual(payload.minted_by, 'admin_minter');
		assert.deepStrictEqual(payload.super_user, false);
		assert.deepStrictEqual(payload.role.permission.operations, ['read_only']);
	});

	it('username is arbitrary attribution and need not exist', async () => {
		const result = await mint({ username: 'reporting-service' });
		const payload = jwt.decode(result.operation_token);
		assert.deepStrictEqual(payload.username, 'reporting-service');
		assert.deepStrictEqual(payload.minted_by, 'admin_minter');
	});

	it('an attribution username naming an existing user is rejected', async () => {
		let error;
		try {
			await mint({ username: 'existing_user' });
		} catch (e) {
			error = e;
		}
		assert.match(error.message, /must not name an existing user/);
	});

	it('embedded super_user/cluster_user are downgraded at mint', async () => {
		const result = await mint({
			role: { permission: { super_user: true, cluster_user: true, operations: ['read_only'] } },
		});
		const payload = jwt.decode(result.operation_token);
		assert.deepStrictEqual(payload.role.permission.super_user, false);
		assert.deepStrictEqual(payload.role.permission.cluster_user, false);
	});

	it('password cannot be combined with an inline role', async () => {
		let error;
		try {
			await mint({ password: 'pass' });
		} catch (e) {
			error = e;
		}
		assert.match(error.message, /password/);
	});

	it('purpose cannot be combined with an inline role', async () => {
		let error;
		try {
			await mint({ purpose: 'login' });
		} catch (e) {
			error = e;
		}
		assert.match(error.message, /purpose/);
	});

	it('unknown operation names are rejected at mint', async () => {
		let error;
		try {
			await mint({ role: { permission: { operations: ['totally_fake_op'] } } });
		} catch (e) {
			error = e;
		}
		assert.match(error.message, /totally_fake_op/);
	});

	it('array permission is rejected at mint', async () => {
		let error;
		try {
			await mint({ role: { permission: ['not-an-object'] } });
		} catch (e) {
			error = e;
		}
		assert.notDeepStrictEqual(error, undefined);
	});

	it('malformed structure_user type is rejected at mint', async () => {
		let error;
		try {
			await mint({ role: { permission: { structure_user: 'yes' } } });
		} catch (e) {
			error = e;
		}
		assert.notDeepStrictEqual(error, undefined);
	});

	it('a permission object producing an oversized token is rejected at mint', async () => {
		let error;
		try {
			// valid but huge: duplicate operation entries are legal, so only the size gate rejects this
			await mint({ role: { permission: { operations: new Array(800).fill('search_by_value') } } });
		} catch (e) {
			error = e;
		}
		assert.match(error.message, /exceeds/);
	});

	it('validateOperationToken accepts a scoped token and builds a synthetic user', async () => {
		const { operation_token } = await mint({ username: 'svc' });
		const scopedUser = await token_auth_plain.validateOperationToken(operation_token);
		assert.deepStrictEqual(scopedUser.username, 'svc');
		assert.deepStrictEqual(scopedUser.active, true);
		assert.deepStrictEqual(scopedUser._scopedToken, true);
		assert.deepStrictEqual(scopedUser._mintedBy, 'admin_minter');
		assert.match(scopedUser.role.role, /^_scoped_token_[0-9a-f]{24}$/);
		assert.deepStrictEqual(scopedUser.role.permission.super_user, false);
		assert.deepStrictEqual(scopedUser.role.permission.cluster_user, false);
		assert(scopedUser.role.permission._expandedOperations instanceof Set);
		assert(scopedUser.role.permission._expandedOperations.has('search_by_hash'));
		assert(!scopedUser.role.permission._expandedOperations.has('insert'));
	});

	it('rejects system grants when minting a new scoped token', async () => {
		await assert.rejects(
			mint({ role: { permission: { system: { tables: { hdb_user: { read: true } } } } } }),
			(error) => error.statusCode === 400
		);
	});

	it('legacy scoped tokens cannot retain declared system grants', async () => {
		const permission = {
			operations: ['read_only'],
			system: { tables: { hdb_user: { read: true, insert: true, attribute_permissions: [] } } },
		};
		const sign = (permission) =>
			jwt.sign(
				{ username: 'legacy_scoped', role: { permission }, minted_by: 'admin_minter' },
				{ key: PRIVATE_KEY_VALUE, passphrase: PASSPHRASE_VALUE },
				{ algorithm: 'RS256', subject: 'scoped-operation', expiresIn: '1d' }
			);
		const legacyUser = await token_auth_plain.validateOperationToken(sign(permission));
		const ordinaryUser = await token_auth_plain.validateOperationToken(sign({ operations: ['read_only'] }));
		assert.strictEqual(legacyUser.role.permission.system, undefined);
		const denial = require('#src/utility/operation_authorization').verifyPerms(
			{
				hdb_user: legacyUser,
				operation: 'search_by_value',
				schema: 'system',
				table: 'hdb_user',
				search_attribute: 'username',
				search_value: 'admin',
				get_attributes: ['*'],
			},
			'searchByValue'
		);
		assert.ok(denial, 'legacy scoped system access must be denied');
		assert.strictEqual(legacyUser.role.role, ordinaryUser.role.role);
	});

	it('distinct permission sets get distinct synthetic role identities; identical sets share', async () => {
		const tokenA = (await mint({ role: { permission: { operations: ['read_only'] } } })).operation_token;
		const tokenB = (await mint({ role: { permission: { operations: ['standard_user'] } } })).operation_token;
		const tokenC = (await mint({ role: { permission: { operations: ['read_only'] } }, username: 'other' }))
			.operation_token;
		const userA = await token_auth_plain.validateOperationToken(tokenA);
		const userB = await token_auth_plain.validateOperationToken(tokenB);
		const userC = await token_auth_plain.validateOperationToken(tokenC);
		assert.notDeepStrictEqual(userA.role.role, userB.role.role);
		assert.deepStrictEqual(userA.role.role, userC.role.role);
	});

	it('expired scoped token is rejected with 403', async () => {
		const { operation_token } = await mint({ expires_in: '-1' });
		let error;
		try {
			await token_auth_plain.validateOperationToken(operation_token);
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.message, 'token expired');
		assert.deepStrictEqual(error.statusCode, 403);
	});

	it('tampered scoped token is rejected', async () => {
		const { operation_token } = await mint();
		const parts = operation_token.split('.');
		const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
		payload.role.permission.operations = ['standard_user'];
		parts[1] = Buffer.from(JSON.stringify(payload)).toString('base64url');
		let error;
		try {
			await token_auth_plain.validateOperationToken(parts.join('.'));
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.statusCode, 401);
	});

	it('scoped token is not accepted as a refresh or login token', async () => {
		const { operation_token } = await mint();
		for (const validator of [token_auth_plain.validateRefreshToken, token_auth_plain.validateLoginToken]) {
			let error;
			try {
				await validator(operation_token);
			} catch (e) {
				error = e;
			}
			assert.deepStrictEqual(error.statusCode, 401);
		}
	});

	it('legacy string-role tokens are still rejected by validateOperationToken', async () => {
		const legacyToken = jwt.sign(
			{ username: 'existing_user', role: 'component_role' },
			{ key: PRIVATE_KEY_VALUE, passphrase: PASSPHRASE_VALUE },
			{ algorithm: 'RS256', subject: 'operation', expiresIn: '1d' }
		);
		let error;
		try {
			await token_auth_plain.validateOperationToken(legacyToken);
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.statusCode, 401);
	});

	it('a scoped-token bearer cannot self-mint standing tokens for its attribution name', async () => {
		// the escalation this guards: attribution 'existing_user' does not exist at mint, a real
		// user with that name is created later, and the passwordless self-mint path would otherwise
		// resolve to that real user and hand out full operation/refresh tokens.
		const scopedBearer = {
			username: 'existing_user',
			active: true,
			_scopedToken: true,
			role: { role: '_scoped_token_x', id: '_scoped_token_x', permission: { operations: ['read_only'] } },
		};
		let error;
		try {
			await token_auth_plain.createTokens({ hdb_user: scopedBearer });
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.statusCode, 401);
	});
});

describe('test validateLoginToken function', () => {
	let rw_get_tokens;
	let jwt_spy;
	let validate_user_stub;
	let hdb_admin_login_token;
	let old_user_login_token;
	let non_user_login_token;
	let expired_login_token;
	let hdb_admin_operation_token;

	before(async () => {
		sandbox.restore();

		rw_get_tokens = token_auth.__set__(
			'getJWTRSAKeys',
			async () => new JWTRSAKeys(PUBLIC_KEY_VALUE, PRIVATE_KEY_VALUE, PASSPHRASE_VALUE)
		);

		let update_stub = sandbox.stub(insert, 'update').callsFake(async (_update_object) => {
			return { message: 'updated 1 of 1', update_hashes: ['1'], skipped_hashes: [] };
		});
		validate_user_stub = sandbox.stub(user, 'findAndValidateUser').callsFake(async (u, _pw) => ({ username: u }));

		await testUtils.seedUsers(
			new Map([
				['HDB_ADMIN', { username: 'HDB_ADMIN', active: true }],
				['old_user', { username: 'old_user', active: false }],
			])
		);

		const expiry_timeout = token_auth.__set__('LOGIN_TOKEN_TIMEOUT', '-1');
		expired_login_token = (await token_auth.createTokens({ username: 'EXPIRED', password: 'cool', purpose: 'login' }))
			.operation_token;
		expiry_timeout();

		hdb_admin_login_token = (
			await token_auth.createTokens({ username: 'HDB_ADMIN', password: 'cool', purpose: 'login' })
		).operation_token;
		old_user_login_token = (
			await token_auth.createTokens({ username: 'old_user', password: 'notcool', purpose: 'login' })
		).operation_token;
		non_user_login_token = (
			await token_auth.createTokens({ username: 'non_user', password: 'notcool', purpose: 'login' })
		).operation_token;
		hdb_admin_operation_token = (await token_auth.createTokens({ username: 'HDB_ADMIN', password: 'cool' }))
			.operation_token;

		validate_user_stub.restore();
		jwt_spy = sandbox.spy(jwt, 'verify');
		validate_user_stub = sandbox.spy(user, 'findAndValidateUser');

		update_stub.restore();
	});

	afterEach(() => {
		jwt_spy.resetHistory();
		validate_user_stub.resetHistory();
	});

	after(async () => {
		rw_get_tokens();
		sandbox.restore();
		await testUtils.seedUsers();
	});

	it('test hdb_admin login token', async () => {
		const result_user = await token_auth.validateLoginToken(hdb_admin_login_token);
		assert.deepStrictEqual(recordFields(result_user), { active: true, username: 'HDB_ADMIN' });
	});

	it('test old_user login token', async () => {
		let error;
		try {
			await token_auth.validateLoginToken(old_user_login_token);
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.message, 'invalid token');
	});

	it('test non-existent user login token', async () => {
		const result_user = await token_auth.validateLoginToken(non_user_login_token);
		assert.deepStrictEqual(recordFields(result_user), { username: 'non_user' });
	});

	it('test bad login token', async () => {
		let error;
		try {
			await token_auth.validateLoginToken('BAD_TOKEN');
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.message, 'invalid token');
	});

	it('test expired login token', async () => {
		let error;
		try {
			await token_auth.validateLoginToken(expired_login_token);
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.message, 'token expired');
		assert.deepStrictEqual(error.statusCode, 403);
	});

	it('rejects an operation token — a login token is not a substitute Bearer credential', async () => {
		let error;
		try {
			await token_auth.validateLoginToken(hdb_admin_operation_token);
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.message, 'invalid token');
	});

	it('validateOperationToken rejects a login token — cannot be replayed as a Bearer credential', async () => {
		let error;
		try {
			await token_auth.validateOperationToken(hdb_admin_login_token);
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.message, 'invalid token');
	});
});

describe('a token without iat_ms is judged by whole-second iat (harper#1564)', () => {
	let rw_get_tokens;
	const USERNAME = 'legacy_iat_user';
	let createdTime;
	const legacyToken = (iat) =>
		jwt.sign(
			{ username: USERNAME, super_user: false, iat },
			{ key: PRIVATE_KEY_VALUE, passphrase: PASSPHRASE_VALUE },
			{ algorithm: 'RS256', subject: 'operation', expiresIn: '1h' }
		);

	before(async () => {
		rw_get_tokens = token_auth.__set__(
			'getJWTRSAKeys',
			async () => new JWTRSAKeys(PUBLIC_KEY_VALUE, PRIVATE_KEY_VALUE, PASSPHRASE_VALUE)
		);
		createdTime = Date.now();
		await testUtils.seedUsers([{ username: USERNAME, active: true, credentials_since: createdTime }]);
	});

	after(async () => {
		rw_get_tokens?.();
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
				{ key: PRIVATE_KEY_VALUE, passphrase: PASSPHRASE_VALUE },
				{ algorithm: 'RS256', subject: 'operation', expiresIn: '1h' }
			);
		await assert.rejects(token_auth.validateOperationToken(sign(createdTime - 1)), { message: 'invalid token' });
		assert.strictEqual((await token_auth.validateOperationToken(sign(createdTime))).username, USERNAME);
	});

	it('does not check a user whose record has no credentials_since, as an install creates on every node', async () => {
		await testUtils.seedUsers([{ username: 'bootstrap_user', active: true }]);
		const token = jwt.sign(
			{ username: 'bootstrap_user', super_user: false, iat_ms: 1 },
			{ key: PRIVATE_KEY_VALUE, passphrase: PASSPHRASE_VALUE },
			{ algorithm: 'RS256', subject: 'operation', expiresIn: '1h' }
		);
		assert.strictEqual((await token_auth.validateOperationToken(token)).username, 'bootstrap_user');
		await testUtils.seedUsers([{ username: USERNAME, active: true, credentials_since: createdTime }]);
	});

	it('accepts one issued in the second the record was created', async () => {
		const user = await token_auth.validateOperationToken(legacyToken(Math.floor(createdTime / 1000)));
		assert.strictEqual(user.username, USERNAME);
	});
});

describe('test validateRefreshToken function', () => {
	let rw_get_tokens;
	let jwt_spy;
	let validate_user_spy;
	let hdb_admin_tokens;
	let old_user_tokens;
	let non_user_tokens;
	let validate_refresh_token;
	let token_timeout;
	let expired_user_tokens;

	before(async () => {
		validate_refresh_token = token_auth.__get__('validateRefreshToken');
		rw_get_tokens = token_auth.__set__(
			'getJWTRSAKeys',
			async () => new JWTRSAKeys(PUBLIC_KEY_VALUE, PRIVATE_KEY_VALUE, PASSPHRASE_VALUE)
		);

		let update_stub = sandbox.stub(insert, 'update').callsFake(async (_update_object) => {
			return { message: 'updated 1 of 1', update_hashes: ['1'], skipped_hashes: [] };
		});

		const validate_user_stub = sandbox.stub(user, 'findAndValidateUser').callsFake(async (u, _pw) => ({ username: u }));

		token_timeout = setTokenTimeout(CONFIG_PARAMS.AUTHENTICATION_REFRESHTOKENTIMEOUT, '-1');
		expired_user_tokens = await token_auth.createTokens({ username: 'EXPIRED', password: 'cool' });
		token_timeout();

		hdb_admin_tokens = await token_auth.createTokens({ username: 'HDB_ADMIN', password: 'cool' });
		old_user_tokens = await token_auth.createTokens({ username: 'old_user', password: 'notcool' });
		non_user_tokens = await token_auth.createTokens({ username: 'non_user', password: 'notcool' });
		const user_map = new Map([
			[
				'HDB_ADMIN',
				{
					username: 'HDB_ADMIN',
					active: true,
					refresh_token: password_function.hash(hdb_admin_tokens.refresh_token, password_function.HASH_FUNCTION.SHA256),
				},
			],
			['old_user', { username: 'old_user', active: false }],
		]);
		await testUtils.seedUsers(user_map);

		validate_user_stub.restore();
		jwt_spy = sandbox.spy(jwt, 'verify');
		validate_user_spy = sandbox.spy(user, 'findAndValidateUser');
		update_stub.restore();
	});

	afterEach(() => {
		jwt_spy.resetHistory();
		validate_user_spy.resetHistory();
	});

	after(async () => {
		rw_get_tokens();
		sandbox.restore();
		await testUtils.seedUsers();
	});

	it('test hdb_admin token', async () => {
		let error;
		let user_data;
		try {
			user_data = await validate_refresh_token(hdb_admin_tokens.refresh_token);
		} catch (e) {
			error = e;
		}

		assert.deepStrictEqual(error, undefined);
		assert.deepStrictEqual(recordFields(user_data), {
			active: true,
			username: 'HDB_ADMIN',
			refresh_token: user.getUserWithRole('HDB_ADMIN').refresh_token,
		});
		assert(jwt_spy.callCount === 1);
		assert(jwt_spy.threw() === false);
		assert(validate_user_spy.callCount === 1);
		assert(validate_user_spy.threw() === false);
	});

	it('test old_user token', async () => {
		let error;
		let user;
		try {
			user = await validate_refresh_token(old_user_tokens.refresh_token);
		} catch (e) {
			error = e;
		}

		assert.deepStrictEqual(error.message, 'invalid token');
		assert.deepStrictEqual(error.statusCode, 401);
		assert.deepStrictEqual(user, undefined);
		assert(jwt_spy.callCount === 1);
		assert(jwt_spy.threw() === false);
		assert(validate_user_spy.callCount === 1);
		let validate_error;
		try {
			await validate_user_spy.firstCall.returnValue;
		} catch (e) {
			validate_error = e;
		}
		assert(validate_error !== undefined);
		assert.deepStrictEqual(validate_error.message, 'Cannot complete request: User is inactive');
	});

	it('test non-existent user', async () => {
		let error;
		let user;
		try {
			user = await validate_refresh_token(non_user_tokens.refresh_token);
		} catch (e) {
			error = e;
		}

		assert.deepStrictEqual(error.message, 'invalid token');
		assert.deepStrictEqual(user, undefined);
		assert(jwt_spy.callCount === 1);
		assert(jwt_spy.threw() === false);
		assert(validate_user_spy.callCount === 1);
		let validate_error;
		try {
			await validate_user_spy.firstCall.returnValue;
		} catch (e) {
			validate_error = e;
		}
		assert(validate_error === undefined);
	});

	it('test bad token', async () => {
		let error;
		try {
			await validate_refresh_token('BAD_TOKEN');
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.message, 'invalid token');
		assert(jwt_spy.callCount === 1);
		assert(jwt_spy.threw() === true);
		assert(validate_user_spy.callCount === 0);
	});

	it('test expired token', async () => {
		let error;
		try {
			await validate_refresh_token(expired_user_tokens.refresh_token);
		} catch (e) {
			error = e;
		}
		assert.deepStrictEqual(error.message, 'token expired');
		assert.deepStrictEqual(error.statusCode, 403);
		assert(jwt_spy.callCount === 1);
		assert(jwt_spy.threw() === true);
		assert(validate_user_spy.callCount === 0);
	});
});

describe('test refreshOperationToken function', () => {
	let rw_get_tokens;
	let jwt_spy;
	let validate_user_spy;

	let hdb_admin_tokens;
	let old_user_tokens;
	let non_user_tokens;
	before(async () => {
		rw_get_tokens = token_auth.__set__(
			'getJWTRSAKeys',
			async () => new JWTRSAKeys(PUBLIC_KEY_VALUE, PRIVATE_KEY_VALUE, PASSPHRASE_VALUE)
		);

		let update_stub = sandbox.stub(insert, 'update').callsFake(async (_update_object) => {
			return { message: 'updated 1 of 1', update_hashes: ['1'], skipped_hashes: [] };
		});

		let validate_user_stub = sandbox.stub(user, 'findAndValidateUser').callsFake(async (u, _pw) => ({ username: u }));

		hdb_admin_tokens = await token_auth.createTokens({ username: 'HDB_ADMIN', password: 'cool' });
		old_user_tokens = await token_auth.createTokens({ username: 'old_user', password: 'notcool' });
		non_user_tokens = await token_auth.createTokens({ username: 'non_user', password: 'notcool' });
		validate_user_stub.restore();

		await testUtils.seedUsers(
			new Map([
				[
					'HDB_ADMIN',
					{
						username: 'HDB_ADMIN',
						active: true,
						role: { permission: { super_user: true } },
						refresh_token: password_function.hash(
							hdb_admin_tokens.refresh_token,
							password_function.HASH_FUNCTION.SHA256
						),
					},
				],
				['old_user', { username: 'old_user', active: false }],
			])
		);

		jwt_spy = sandbox.spy(jwt, 'verify');
		validate_user_spy = sandbox.spy(user, 'findAndValidateUser');

		update_stub.restore();
	});

	afterEach(() => {
		jwt_spy.resetHistory();
		validate_user_spy.resetHistory();
	});

	after(async () => {
		rw_get_tokens();
		sandbox.restore();
		await testUtils.seedUsers();
	});

	it('test no body', async () => {
		let error;
		let token;
		try {
			token = await token_auth.refreshOperationToken();
		} catch (e) {
			error = e;
		}

		assert.deepStrictEqual(error.message, "'value' is required");
		assert.deepStrictEqual(token, undefined);

		assert.deepStrictEqual(jwt_spy.callCount, 0);
		assert.deepStrictEqual(jwt_spy.threw(), false);
		assert.deepStrictEqual(validate_user_spy.callCount, 0);
		assert.deepStrictEqual(validate_user_spy.threw(), false);
	});

	it('test no token', async () => {
		let error;
		let token;
		try {
			token = await token_auth.refreshOperationToken({});
		} catch (e) {
			error = e;
		}

		assert.deepStrictEqual(error.message, "'refresh_token' is required");
		assert.deepStrictEqual(token, undefined);

		assert.deepStrictEqual(jwt_spy.callCount, 0);
		assert.deepStrictEqual(jwt_spy.threw(), false);
		assert.deepStrictEqual(validate_user_spy.callCount, 0);
		assert.deepStrictEqual(validate_user_spy.threw(), false);
	});

	it('test hdb_admin token', async () => {
		let error;
		let token;
		try {
			token = await token_auth.refreshOperationToken({ refresh_token: hdb_admin_tokens.refresh_token });
		} catch (e) {
			error = e;
		}

		assert.deepStrictEqual(error, undefined);
		assert.notDeepStrictEqual(token, undefined);
		assert.notDeepStrictEqual(token.operation_token, undefined);

		assert.deepStrictEqual(jwt_spy.callCount, 1);
		assert.deepStrictEqual(jwt_spy.threw(), false);
		assert.deepStrictEqual(validate_user_spy.callCount, 1);
		assert.deepStrictEqual(validate_user_spy.threw(), false);

		let operation_payload = jwt.decode(token.operation_token);
		let expected_payload_attributes = ['username', 'super_user'];
		expected_payload_attributes.forEach((attr) => {
			assert.deepStrictEqual(operation_payload.hasOwnProperty(attr), true);
		});
	});

	it('test old_user token', async () => {
		let error;

		let token;
		try {
			token = await token_auth.refreshOperationToken({ refresh_token: old_user_tokens.refresh_token });
		} catch (e) {
			error = e;
		}

		assert.deepStrictEqual(error.message, 'invalid token');
		assert.deepStrictEqual(token, undefined);

		assert.deepStrictEqual(jwt_spy.callCount, 1);
		assert.deepStrictEqual(jwt_spy.threw(), false);
		assert.deepStrictEqual(validate_user_spy.callCount, 1);

		let validate_error;
		try {
			await validate_user_spy.firstCall.returnValue;
		} catch (e) {
			validate_error = e;
		}
		assert(validate_error !== undefined);
		assert.deepStrictEqual(validate_error.message, 'Cannot complete request: User is inactive');
	});

	it('test non-existent user', async () => {
		let error;
		let token;
		try {
			token = await token_auth.refreshOperationToken({ refresh_token: non_user_tokens.refresh_token });
		} catch (e) {
			error = e;
		}

		assert.deepStrictEqual(error.message, 'invalid token');
		assert.deepStrictEqual(token, undefined);
		assert.deepStrictEqual(jwt_spy.callCount, 1);
		assert.deepStrictEqual(jwt_spy.threw(), false);
		assert.deepStrictEqual(validate_user_spy.callCount, 1);
		let validate_error;
		try {
			await validate_user_spy.firstCall.returnValue;
		} catch (e) {
			validate_error = e;
		}
		assert(validate_error === undefined);
	});
});

describe('isJWTExpired', () => {
	const createToken = (exp) => {
		const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64');
		const payload = Buffer.from(JSON.stringify({ exp })).toString('base64');
		return `${header}.${payload}.signature`;
	};

	it('should return true for invalid token', () => {
		assert.strictEqual(token_auth.isJWTExpired('invalid'), true);
	});

	it('should return true for expired token', () => {
		const expiredTime = Math.floor(Date.now() / 1000) - 60;
		const token = createToken(expiredTime);
		assert.strictEqual(token_auth.isJWTExpired(token), true);
	});

	it('should return true for token expiring soon (within buffer)', () => {
		const soonExpTime = Math.floor(Date.now() / 1000) + 60; // 1 minute from now
		const token = createToken(soonExpTime);
		assert.strictEqual(token_auth.isJWTExpired(token, 300), true); // 5 minute buffer
	});

	it('should return false for long-lived token', () => {
		const farExpTime = Math.floor(Date.now() / 1000) + 3600; // 1 hour from now
		const token = createToken(farExpTime);
		assert.strictEqual(token_auth.isJWTExpired(token, 300), false);
	});
});
