// A provider decides which tokens become principals and which role they get, so these are super_user only,
// enforced in-handler as well as through requiredPermissions (a role's `operations` allowlist could otherwise
// delegate an SU-only operation; see utility/operation_authorization.ts).
//
// Rows reach peers through system-table replication, so these operations do not call replicateOperation. Each
// thread's registry follows the table (providerRegistry.ts), so a change applies without a restart.

import { randomUUID } from 'node:crypto';
import { databases } from '../../../resources/databases.ts';
import { ClientError, hdbErrors } from '../../../utility/errors/hdbError.ts';
import * as terms from '../../../utility/hdbTerms.ts';
import { normalizeProvider, providerRoles, roleMapRecord, type IdentityProvider } from './providerConfig.ts';
import { PROVIDER_TABLE, rowDefinition } from './providerRegistry.ts';

const { HTTP_STATUS_CODES } = hdbErrors;
const ROLE_TABLE = terms.SYSTEM_TABLE_NAMES.ROLE_TABLE_NAME;

function requireSuperUser(req: any): void {
	if (!req?.hdb_user?.role?.permission?.super_user) {
		throw new ClientError(
			`Operation '${req?.operation}' is restricted to super_user roles`,
			HTTP_STATUS_CODES.FORBIDDEN
		);
	}
}

function providerTable() {
	const table = (databases as any).system?.[PROVIDER_TABLE];
	if (!table) {
		throw new ClientError(
			`Identity providers are not initialized on this node (system.${PROVIDER_TABLE} missing). ` +
				'Run upgrade or restart the server to provision the table.'
		);
	}
	return table;
}

/** Roles a provider names that do not exist, or that a provider may never assign. */
async function roleProblems(provider: IdentityProvider): Promise<string[]> {
	const roleTable = (databases as any).system?.[ROLE_TABLE];
	const problems: string[] = [];
	for (const roleId of providerRoles(provider)) {
		const role = await roleTable?.get(roleId);
		if (!role) problems.push(`role '${roleId}' does not exist; tokens mapped to it are refused until it does`);
		else if (role.permission?.super_user || role.permission?.cluster_user) {
			problems.push(`role '${roleId}' grants super_user or cluster_user, which a provider can never assign`);
		}
	}
	return problems;
}

function toRecord(name: string, provider: IdentityProvider | undefined, row: any, problem?: string) {
	return {
		name,
		issuer: provider?.issuer ?? row?.issuer,
		audience: provider?.audience ?? row?.audience,
		algorithms: provider?.algorithms ?? row?.algorithms,
		jwksUri: provider?.jwksUri ?? row?.jwksUri ?? null,
		principal: provider ? { id: provider.idClaim, claims: provider.claims } : (row?.principal ?? null),
		roles: provider
			? {
					claim: provider.roleClaim ?? null,
					map: roleMapRecord(provider.roleMap),
					default: provider.defaultRole ?? null,
				}
			: (row?.roles ?? null),
		clockTolerance: provider?.clockTolerance ?? row?.clockTolerance ?? null,
		enabled: provider ? provider.enabled : row?.enabled !== false,
		description: row?.description ?? null,
		updatedBy: row?.updatedBy ?? null,
		...(problem ? { invalid_reason: problem } : {}),
	};
}

/**
 * Creates or replaces a provider. Replace rather than merge, as add_oidc_trust does: the definition decides who is
 * admitted, so every field in it is written deliberately.
 */
export async function addIdentityProvider(req: any) {
	requireSuperUser(req);
	const name = req.name;
	const provider = normalizeProvider(name, req);
	if (req.description != null && (typeof req.description !== 'string' || req.description.length > 1024)) {
		throw new ClientError("'description' must be a string of at most 1024 characters");
	}
	if (provider.enabled) {
		// a token both providers accept would get whichever role mapping happened to be picked
		const table = providerTable();
		for await (const row of table.search([])) {
			if (row.id === name || row.enabled === false) continue;
			let other: IdentityProvider;
			try {
				other = normalizeProvider(row.id, rowDefinition(row));
			} catch {
				continue;
			}
			const shared =
				other.issuer === provider.issuer
					? other.audience.find((value) => provider.audience.includes(value))
					: undefined;
			if (shared !== undefined) {
				throw new ClientError(
					`Identity provider '${row.id}' already accepts tokens from ${provider.issuer} for audience '${shared}'`
				);
			}
		}
	}
	// trust is restored, by an enable or by adding a provider anew, under a new epoch, so the sessions and wills the
	// provider admitted before it was disabled or dropped are not honored again; an edit while enabled keeps it
	const stored = await providerTable().get(name);
	const trustEpoch =
		provider.enabled && stored && stored.enabled !== false && typeof stored.trustEpoch === 'string'
			? stored.trustEpoch
			: randomUUID();
	await providerTable().put({
		id: name,
		issuer: provider.issuer,
		audience: provider.audience,
		algorithms: provider.algorithms,
		jwksUri: provider.jwksUri ?? null,
		principal: { id: provider.idClaim, claims: provider.claims },
		roles: {
			claim: provider.roleClaim ?? null,
			map: roleMapRecord(provider.roleMap),
			default: provider.defaultRole ?? null,
		},
		clockTolerance: provider.clockTolerance,
		enabled: provider.enabled,
		trustEpoch,
		description: req.description ?? null,
		updatedBy: req.hdb_user?.username ?? null,
	});
	const result: Record<string, unknown> = { message: `Successfully set identity provider '${name}'` };
	const problems = await roleProblems(provider);
	if (problems.length > 0) result.warning = problems.join('; ');
	return result;
}

/** Every provider, with the reason a stored definition is not in effect where one applies. */
export async function listIdentityProviders(req: any) {
	requireSuperUser(req);
	const providers: any[] = [];
	const table = (databases as any).system?.[PROVIDER_TABLE];
	if (table) {
		for await (const row of table.search([])) {
			let provider: IdentityProvider | undefined;
			let problem: string | undefined;
			try {
				provider = normalizeProvider(row.id, rowDefinition(row));
			} catch (error) {
				problem = (error as Error).message;
			}
			if (!problem && provider) problem = (await roleProblems(provider)).join('; ') || undefined;
			providers.push(toRecord(row.id, provider, row, problem));
		}
	}
	providers.sort((a, b) => a.name.localeCompare(b.name));
	return { providers };
}

export async function dropIdentityProvider(req: any) {
	requireSuperUser(req);
	if (typeof req.name !== 'string' || req.name === '') throw new ClientError("'name' is required");
	const table = providerTable();
	if (!(await table.get(req.name))) {
		throw new ClientError(`No identity provider found named '${req.name}'`, HTTP_STATUS_CODES.NOT_FOUND);
	}
	await table.delete(req.name);
	return { message: `Successfully dropped identity provider '${req.name}'` };
}
