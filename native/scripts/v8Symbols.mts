/**
 * Whether an Itanium-mangled symbol, with or without the extra underscore Mach-O adds, names something
 * in namespace `v8` or takes a `v8` type: const and reference-qualified members, vtables and thunks
 * included. Such a symbol ties a binary to one V8 ABI.
 */
export function isV8Symbol(name: string): boolean {
	return /^_?_Z.*N[rVKRO]*2v8/.test(name);
}
