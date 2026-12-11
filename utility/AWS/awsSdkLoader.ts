'use strict';

import { createRequire } from 'node:module';
import * as path from 'node:path';
import { loadNativePackage, resolveNativePackage } from '../packageUtils.js';
import { ServerError } from '../errors/hdbError.ts';
import { getHdbBasePath } from '../environment/environmentManager.ts';

type RequireLike = ((id: string) => any) & { resolve?: (id: string) => string };

const OPTIONAL_S3_PACKAGES = new Set(['@aws-sdk/client-s3', '@aws-sdk/lib-storage']);

export class MissingAwsSdkError extends ServerError {
	constructor(message: string) {
		super(message, 501);
		this.name = 'MissingAwsSdkError';
	}
}

function missingModuleName(err: any): string | undefined {
	if (err?.code !== 'MODULE_NOT_FOUND') return undefined;
	const match = /^Cannot find module '([^']+)'/.exec(String(err?.message));
	return match ? match[1] : undefined;
}

function missingSdkMessage(missing: string, rootPath: string | null | undefined): string {
	const where = rootPath ? `in the Harper instance root (${rootPath})` : 'in the Harper instance root';
	return `S3 access requires the optional AWS SDK, and ${missing} is not installed — npm install @aws-sdk/client-s3 @aws-sdk/lib-storage ${where}, or alongside Harper globally`;
}

function defaultResolveRootRequire(rootPath: string): RequireLike {
	return createRequire(path.join(rootPath, 'package.json'));
}

/** Tries Harper's own resolution, then the instance root's; anything but the SDK itself missing propagates. */
function fromSdkRoots<T>(
	packageName: string,
	fromHarper: () => T,
	fromRoot: (rootRequire: RequireLike) => T,
	rootPath: string | null | undefined,
	resolveRootRequire: (rootPath: string) => RequireLike
): T {
	try {
		return fromHarper();
	} catch (err: any) {
		const missing = missingModuleName(err);
		if (!missing || !OPTIONAL_S3_PACKAGES.has(missing)) throw err;
		if (rootPath) {
			try {
				return fromRoot(resolveRootRequire(rootPath));
			} catch (rootErr: any) {
				const rootMissing = missingModuleName(rootErr);
				if (!rootMissing || !OPTIONAL_S3_PACKAGES.has(rootMissing)) throw rootErr;
			}
		}
		throw new MissingAwsSdkError(missingSdkMessage(missing, rootPath));
	}
}

export function requireAwsSdk(
	packageName: string,
	requireFn: RequireLike = loadNativePackage,
	rootPath: string | null | undefined = getHdbBasePath(),
	resolveRootRequire: (rootPath: string) => RequireLike = defaultResolveRootRequire
): any {
	return fromSdkRoots(
		packageName,
		() => requireFn(packageName),
		(rootRequire) => rootRequire(packageName),
		rootPath,
		resolveRootRequire
	);
}

/** Throws what `requireAwsSdk` would for a missing SDK, without loading it on a thread that never uses it. */
export function assertAwsSdkInstalled(
	packageName: string,
	resolveFn: (id: string) => string = resolveNativePackage,
	rootPath: string | null | undefined = getHdbBasePath(),
	resolveRootRequire: (rootPath: string) => RequireLike = defaultResolveRootRequire
): void {
	fromSdkRoots(
		packageName,
		() => resolveFn(packageName),
		(rootRequire) => rootRequire.resolve!(packageName),
		rootPath,
		resolveRootRequire
	);
}
