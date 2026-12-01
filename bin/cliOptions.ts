import { SERVICE_ACTIONS_ENUM } from '../utility/hdbTerms.ts';

/**
 * Format a CLI error for the terminal. Expected, user-facing errors (a `ClientError` from an
 * operation — bad args, not found, a locked backup repo — which carry a numeric `statusCode`) get
 * just their message, not a Node stack trace. A genuinely unexpected error keeps its stack so a bug
 * is still debuggable. Mirrors the clean `error: <message>` output of a forwarded operation.
 */
export function formatCliError(error: any): string {
	const message = `error: ${error?.message ?? error}`;
	if (error?.stack && typeof error?.statusCode !== 'number') return `${message}\n${error.stack}`;
	return message;
}

/**
 * Whether a `-h`/`--help` anywhere in `argv` should print the top-level help. Returns false for the
 * subcommands that own their own `--help` — mcp and agent/chat parse `process.argv.slice(3)`
 * themselves downstream — so `harper mcp --help` reaches the mcp handler instead of this help.
 */
export function wantsTopLevelHelp(argv: readonly string[], service: string | undefined): boolean {
	const delegatesHelp =
		service === SERVICE_ACTIONS_ENUM.MCP ||
		service === SERVICE_ACTIONS_ENUM.AGENT ||
		service === SERVICE_ACTIONS_ENUM.CHAT;
	return !delegatesHelp && (argv.includes('-h') || argv.includes('--help'));
}

