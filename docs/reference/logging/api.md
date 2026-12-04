---
id: api
title: Logging API
sidebar_position: 30
sidebar_label: 'API'
---

<!-- Source: versioned_docs/version-4.7/reference/globals.md (logger global - primary) -->
<!-- Source: versioned_docs/version-4.7/administration/logging/standard-logging.md (log levels, thread context) -->
<!-- Source: release-notes/v4-tucker/4.6.0.md (confirmed logger based on Node.js Console API) -->

## `logger`

The `logger` global is available in all JavaScript components without any imports. It writes structured log entries to the standard Harper log file (`hdb.log`) at the configured `logging.external` level and path. See [Logging Configuration](./configuration#loggingexternal) for per-component log configuration.

The `logger` global is a `MainLogger`. Calling `logger.withTag(tag)` returns a `TaggedLogger` scoped to that tag.

### `MainLogger`

`MainLogger` always has all log-level methods defined. It also exposes `withTag()` to create a `TaggedLogger`.

```typescript
interface MainLogger {
	trace(...messages: any[]): void;
	debug(...messages: any[]): void;
	info(...messages: any[]): void;
	warn(...messages: any[]): void;
	error(...messages: any[]): void;
	fatal(...messages: any[]): void;
	notify(...messages: any[]): void;
	withTag(tag: string): TaggedLogger;
	status(options: StatusOptions): StatusLogger;
}
```

Each method corresponds to a log level. Only entries at or above the configured `logging.level` (or `logging.external.level`) are written. See [Log Levels](./overview#log-levels) for the full hierarchy.

### `TaggedLogger`

`TaggedLogger` is returned by `logger.withTag(tag)`. It prefixes every log entry with the given tag, making it easy to filter log output by component or context.

Because `TaggedLogger` is bound to the configured log level at creation time, methods for levels that are currently disabled are `null`. Always use optional chaining (`?.`) when calling methods on a `TaggedLogger`.

```typescript
interface TaggedLogger {
	trace: ((...messages: any[]) => void) | null;
	debug: ((...messages: any[]) => void) | null;
	info: ((...messages: any[]) => void) | null;
	warn: ((...messages: any[]) => void) | null;
	error: ((...messages: any[]) => void) | null;
	fatal: ((...messages: any[]) => void) | null;
	notify: ((...messages: any[]) => void) | null;
	status(options: StatusOptions): StatusLogger;
}
```

`TaggedLogger` does not have a `withTag()` method.

### `status()`

<VersionBadge version="v5.4.0" />

`status()` records the current state of a part of your application, so that monitoring can read it from [`get_status`](../operations-api/operations.md#component-status) instead of searching the log. It is available on `logger`, on every `TaggedLogger`, and on `scope.logger`. The exported TypeScript `Logger` type declares `status` optional, so under `strictNullChecks` call it as `logger.status!(...)`.

```typescript
interface StatusOptions {
	problem?: string; // the status key to report a problem on
	resolves?: string; // the status key to set back to healthy
	expires?: number; // seconds until a `problem` report returns to healthy
	level?: string; // log level that sets the status when no log method is chained; default 'error'
}

interface StatusLogger {
	trace(...messages: any[]): void;
	debug(...messages: any[]): void;
	info(...messages: any[]): void;
	warn(...messages: any[]): void;
	error(...messages: any[]): void;
	fatal(...messages: any[]): void;
	notify(...messages: any[]): void;
}
```

Chain a log method to write the log entry and set the status in one call. The log method's level sets the status, and the message becomes the status message:

```javascript
const log = logger.withTag('orders');
let upstreamFailing = false;

export async function submitOrder(order) {
	try {
		await submitToUpstream(order);
		if (upstreamFailing) {
			upstreamFailing = false;
			log.status({ resolves: 'orders.upstream' }).info('Upstream accepting orders again');
		}
	} catch (error) {
		log.warn?.('Upstream order submission failed', error);
		if (!upstreamFailing) {
			upstreamFailing = true;
			log.status({ problem: 'orders.upstream' }).error('Upstream rejecting orders');
		}
		throw error;
	}
}
```

Report the status only when the state changes, as above, rather than on every request: each call writes to the status registry and, with a chained method, the log. The upstream error goes to the log alone, since its message may not be safe to show in `get_status`.

| Log method                                 | Status set |
| ------------------------------------------ | ---------- |
| `fatal`, `error`                           | `error`    |
| `warn`, `notify`, `info`, `debug`, `trace` | `warning`  |
| any method, with `resolves`                | `healthy`  |

The methods on a `StatusLogger` are never `null`, even on a `TaggedLogger`. The status is recorded whether or not the log entry is written: when the log level for application code ([`logging.external`](./configuration.md#loggingexternal)) is `warn`, `log.status({ problem: 'orders.slow' }).debug('...')` drops the log entry and still sets `orders.slow` to `warning`.

To set a status without writing a log entry, call `status()` and chain nothing:

```javascript
logger.status({ problem: 'orders.backlog', level: 'warn', expires: 60 });
```

- With `problem`, the status is `error` when `level` is omitted, empty, `error` or `fatal`, and `warning` for any other log level name.
- With `resolves`, the status is `healthy`.

A call with nothing chained is recorded at the end of the current synchronous code, so that a log method chained to it in the same expression replaces it. Chain the log method directly: if you keep the returned `StatusLogger` and call a method on it after an `await`, the key is first set from the options alone, without your message.

#### Status keys

The `problem` or `resolves` key names the entry, and it is the same key on every component and thread: two components reporting `queue` write the same entry. Start the key with your component's name, such as `my-app.queue`, so that the [component tree](../operations-api/operations.md#component-tree) shows it under your component. Each dot in the key adds a level to the tree.

A report replaces the key's previous status, message and error. The message is the log arguments joined with spaces: strings as written, an `Error` as its `message`, a `Proxy` as `[Proxy]`, and any other object as `[Object]`. It is cut to 500 characters. Pass an `Error` to also record it as the status `error`: its message, prefixed with its class name when that is not plain `Error`. In both, the user and password part of a URL (`https://user:token@host`) is replaced with `[REDACTED]`. The replacement runs to the last `@` in the URL, so an `@` later in it hides the host and path too; nothing else is redacted, including tokens in a query string. The `error` is not cut to 500 characters. Anyone who can call `get_status` reads both, so pass only text and errors that are safe to show there, and never tokens, passwords or record contents.

#### Expiry

With `expires`, a `problem` report returns to `healthy` after that many seconds, unless the key was reported again in the meantime. Reporting the key again with the same `expires` restarts the countdown. Without `expires`, or with a value that does not convert to a positive finite number, the status stays until a `resolves` call or a later report replaces it, or the thread that reported it exits (see [Threads](#threads)). Use `expires` for events that recover on their own, such as a rejected request, and `resolves` for conditions your code can see end, such as a lost connection.

An entry's `latestMessage` in `get_status` never comes from a `healthy` report, so the message of a `resolves` call and the `Auto-expired` message an expiry sets do not show there. They can show under `abnormalities` while another thread still reports the problem. An expiry writes no log entry. It is a timer, not a check: the `healthy` it sets means only that the key was not reported again in time, not that anything confirmed the recovery.

#### Threads

Each thread keeps its own status for a key. `get_status` reports the worst status across the threads that answer it, and lists the threads that differ under `abnormalities`. A `resolves` call clears the key only on the thread that makes it, so a problem reported on several workers stays until each of them resolves it or it expires. Statuses are held in memory: a worker that exits takes its statuses with it, and its replacement starts with none, so a problem it reported drops out of `get_status` until something reports it again.

Job workers, the threads that run operations API jobs such as CSV imports and exports, are [not asked](../operations-api/operations.md#component-status) by `get_status`, so a status set on one, including Harper's own `database.*` keys, does not appear there. Application code does not run on job workers; a status your code sets on the main thread or a worker thread, a scheduled task included, does appear.

Harper keeps an entry for each part of an application it loads, named `<application>.<plugin>` such as `my-app.rest`, set to `loading` and then `healthy`. Any status your code reports on that key while it loads is kept instead of being replaced by `healthy`.

### Console Capture

When `logging.console: true` is set, writes to `process.stdout` and `process.stderr` from component code are also written verbatim to the Harper log file. This includes anything written via `console.log`, `console.warn`, `console.error`, etc. Captured lines do not pass through `logger`'s level filter — they are appended as-is.

Prefer `logger` directly in production code so that level filtering and tagging apply. Console capture is intended as a convenience for porting existing code and for debugging.

### Usage

#### Basic logging with `logger`

```javascript
export class MyResource extends Resource {
	async get(id) {
		logger.debug('Fetching record', { id });
		const record = await super.get(id);
		if (!record) {
			logger.warn('Record not found', { id });
		}
		return record;
	}

	async put(record) {
		logger.info('Updating record', { id: record.id });
		try {
			return await super.put(record);
		} catch (err) {
			logger.error('Failed to update record', err);
			throw err;
		}
	}
}
```

#### Tagged logging with `withTag()`

Create a tagged logger once per module or class and reuse it. Always use `?.` when calling methods since a given level may be `null` if it is below the configured log level.

```javascript
const log = logger.withTag('my-resource');

export class MyResource extends Resource {
	async get(id) {
		log.debug?.('Fetching record', { id });
		const record = await super.get(id);
		if (!record) {
			log.warn?.('Record not found', { id });
		}
		return record;
	}

	async put(record) {
		log.info?.('Updating record', { id: record.id });
		try {
			return await super.put(record);
		} catch (err) {
			log.error?.('Failed to update record', err);
			throw err;
		}
	}
}
```

Tagged entries appear in the log with the tag included in the entry header:

```
2023-03-09T14:25:05.269Z [info] [my-resource]: Updating record
```

### Log Entry Format

Entries written via `logger` appear in `hdb.log` with the standard format:

```
<timestamp> [<level>] [<thread>/<id>]: <message>
```

Entries written via a `TaggedLogger` include the tag:

```
<timestamp> [<level>] [<tag>]: <message>
```

For external components, the thread context is set automatically based on which worker thread executes the code.

<!--
Fake news (for now)
### TypeScript / Module Import

The `logger` global is also exported from the `harper` package for better TypeScript support:

```typescript
import { logger } from 'harper';
import type { MainLogger, TaggedLogger } from 'harper';

logger.info('Component started');

const log: TaggedLogger = logger.withTag('my-component');
log.info?.('Tagged message');
``` -->

## Related

- [Logging Overview](./overview)
- [Logging Configuration](./configuration)
- [Logging Operations](./operations)
