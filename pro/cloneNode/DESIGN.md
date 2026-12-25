# cloneNode design notes

## A clone copies filesystem-only applications as the leader packaged them

**Invariant.** A clone marked `cloned` and `Available` holds every filesystem-only application of its
leader — one without a config `package`, so nothing reinstalls it on start. An application it could not
copy stops clone setup: the node stays running, Unavailable and uncloned, and the next start replays setup.
A dot-prefixed directory (`.git`) is not an application: the loader never loads one and
`package_component` refuses its name, so the clone skips it. Any other name outside `PROJECT_NAME_PATTERN`
stops setup without a request: `package_component` would refuse it, or cut `app.v2` to `app` and return a
different application.

**`node_modules` only from a leader that streams it.** Over HTTP from a leader on 5.2.3 or later, the
clone requests each application with its `node_modules` and streams it, so the leader holds no
archive-sized buffer. Rebuilding with `npm install` loses whatever npm cannot reproduce: a `file:`
dependency into `node_modules`, a bundler's private workspace packages, and a payload deploy's
request-scoped install options and registry credentials (harper-pro#1047). A leader that cannot stream —
v4, v5 before 5.2.3, or any leader under cert auth, whose replication socket carries one buffered message —
gets the request without `node_modules` and npm rebuilds it, with a log line saying packages that exist only
there will be missing. Buffering `node_modules` would cost the serving leader about 4.7× the archive, and
before 5.3.0 the archive also carries the leader's own install through the loader's link
(`node_modules/harper`, or `node_modules/harperdb` on v4): 80 MB of base64 for a two-file app on a v4.7
leader. From 5.2.3 to 5.2.x that install still streams with each application; the clone's loader replaces
it with its own link. A leader whose version the clone cannot read stops the clone (retryable) rather than
risk the rebuild.

**Where.** `applicationClone.ts` (`cloneFilesystemOnlyApplications`, `streamsPackages`);
`cloneNode.ts` `chooseTransfer` and `leaderVersion` (`registration_info`); `leaderHTTP.ts` streams the
archive. Tests: `unitTests/cloneNode/applicationClone.test.mjs`, `integrationTests/cloneNode/cloneNode.test.mjs`,
`integrationTests/cluster/cloneFromLegacy.test.mjs`.

**Limits.** The copy is core's package of the leader's tree: links dereferenced, core's exclusions
applied. Until HarperFast/harper#3207 ships, the leader still packs its install through the loader link
inside every npm sub-component; the clone's loader replaces each copy with its own link. Copying assumes
leader and clone share a platform, as any payload deploy that carries `node_modules` already does. Over a
buffered transfer, an application whose own files compress past about 384 MiB exceeds V8's string limit on
the leader and stops the clone. Success means the application was prepared, not that its workers loaded
it.

## A clone chooses its shard, and takes a sharded database's tables from the cluster

**Invariant.** A clone holds the shard it chose, never its leader's, and resolves it before writing config or
joining. In a database the leader reports as sharded, a clone never creates a table: each arrives with its policy
from its `@sharded` declaration or the cluster's `DB_SCHEMA`, after the leader's exact map is installed.

**Why.** `describe_all` carries no policy. A plain table refuses first activation (`prepareResidencyDeclaration`),
then every `DB_SCHEMA` frame for it throws, on the `system` stream too, so the map that would unblock activation
never arrives, and the leader holds its database over the disagreement. Core's refusal is correct: an empty table
is not evidence of no history. The map goes first, before config or applications reach disk, because a restart
with those on disk activates `@sharded` during boot and installs a default map that conflicts with a custom one.

**Readiness.** `Available` needs each sharded database's own status at `available`, since the leader's watermark
says nothing about the owned copy from a same-shard peer. `waitingOrigins` does not count: it includes any peer
that is down. A marker that is not `shardAware`
came from an older binary: setup replays, and a shard only in its config file is refused as possibly inherited.

**Choice.** `auto` and `replica` read slot ownership from the same map rows the clone installs, not from
`cluster_status`, so the choice and the installed map cannot disagree and an older leader still answers.

**Where.** `cloneShard.ts` (`chooseCloneShard`), `cloneNode.ts` (`readLeaderShardMaps`, `cloneSchemas`),
`syncMonitor.ts` (`checkSyncStatus`). Test: `integrationTests/cluster/cloneShardedLeader.test.mjs`.

## A clone writes non-section root entries whole, in the same write as its flat params

**Invariant.** A root of the leader's config that is not Harper's own (`isHarperConfigRoot`) reaches the
clone verbatim: components, payload routing entries, plugin settings (`rest`, `static`), `models`, `studio`.
Only Harper's own roots (a registered param's path or a leading part of it, such as `http` or
`operationsApi_network`) and roots holding params in `CONFIG_TO_EXCLUDE_FROM_CLONE` (a v4 leader's `clustering`) go
through flat params, where the exclusions apply. This node's own entry is laid over the leader's key by key;
`models` replaces it whole. The leader's `rollbackVersion` is the exception: it is never copied.

**Why.** Flat params cannot carry an entry: `flattenConfig` lowercases names and nested keys (`urlPath`), `_` is
ambiguous in a name, and `composeInstallConfig` keeps only registered params and `<component>_package`/`_port`,
so every other key was dropped on every clone (harper#5109). Both go into one `createConfigFile` call because it
also sets the in-memory config Harper starts on in this process; a second write would leave that stale.

**Where.** `configEntries.ts` (`cloneRootEntries`, `flatCopiedRoots`), `cloneNode.ts` `cloneConfig`; core
`createConfigFile` refuses one of Harper's own roots as a root entry. Tests: `unitTests/cloneNode/configEntries.test.mjs`,
`integrationTests/cloneNode/cloneNode.test.mjs`.

## A clone restores the leader's snapshot only where a copy would have brought the same database

**Invariant.** `cloneSnapshots` restores a `get_backup` archive of a database before `cloneSchemas` would
create it empty, and only when the snapshot holds exactly what a base copy would deliver: every table
replicates, the database is not sharded and does not exist here, and no route or node row limits what
replicates (`routesRestrictReplication`). The restored database keeps the leader's
node ids and takes a new one for this node (`stampSnapshotJoin`), so this node resumes from the leader below
the leader's origin-closed floor instead of copying. The stamp writes a plain position and no certification
mark; a route earns those by receiving. A refusal under 500 leaves the database to the base copy, except 401, which stops setup, and 408 and 429; anything else
(a source still receiving a base copy, a fault, a lost connection) takes a later snapshot until
`SNAPSHOT_WAIT_LIMIT_MS`, then stops setup (`snapshotRestoreRetries`). A failure that leaves the destination
reserved (`SnapshotJoinBlocked`) also stops setup before `setNode`, so the next start finishes that restore.

The source takes a joining node's snapshot only while no base copy it receives is live, since the rows such a
copy applies afterwards carry no log entry and would never reach the clone. Each pass holds
`copyPassLockKey` from `COPY_START` until the pass has ended (settled, closed or retired) and core's apply loop has
settled every frame of it: `onSettled` on every `end_txn` or `abort_txn` exit, a held replay included, `onDropped` when the
queue drops a frame's first row unread, and `onAbandoned` once a frame left open when the queue closed is aborted (a source
apply is never aborted for its age, so an orphaned frame would commit later). It commits its own reservation row
before any of its rows, so a pass the source cannot find by its row has nothing in the snapshot. `createBackupStream`
reads the reservations on the tick that starts the snapshot: a live one refuses with 503, and the dead ones go in
the manifest (`dead_copy_reservations`). The join keeps a listed one, which still voids certification below its
bound, and refuses one not listed as a pass that began during the snapshot (retryable). A pass writes its cursor
only after its rows commit, so with the list a cursor belongs to a dead pass: the join keeps it, and this node
resumes that copy as the source would. Without the list a reservation or cursor refuses, as the copy may be live.

Those guards end with the snapshot. A node replays its log from a position only if the log holds every row it
gained after that position, and a pass the source begins receiving afterwards writes rows its log never holds. A start
earned by receiving cannot show which passes the requester holds; a snapshot can. Each pass writes its token as the
database's latest (`[copyPass]`, read as `receivedCopiesMark`) in the commit that reserves it, so the snapshot holds
the row as it stood, and `stampSnapshotJoin` keeps its mark in the join record (`sourceCopies`), since this node's own
passes rewrite the row. The row also names the pass's sender and the latest pass before it from any other node, and
the mark a node is given leaves out the passes that node sent: it holds every row it copied to the source, and a clone
that sends its source a copy would otherwise be copied back to. The clone presents that mark (`snapshotCopiesToPresent`)
until the source itself has answered with entries past its join start, outside a copy, which it records
(`[snapshotCompared, id]`). The position alone cannot show that: with `replication.failover`, a relay standing in for an
unreachable source moves it, and compares nothing. The source sends a base copy instead of a replay when the mark
differs from its own or cannot be read (`snapshotCopyGap`), after any pass it is still receiving has ended
(`awaitNoLiveCopyPass`), because a copy walked during one misses the rows applied behind the walk. A copy ends at the
source's last entry and the clone keeps the higher position, so behind a source idle since the snapshot the row stays on
the join start: the clone records that a copy from the source finished (`[baseCopyComplete, id]`, written before the
copy cursor is removed) and presents nothing from then on. A stamp the clone cannot read presents a mark that matches
nothing, until that record exists. The copy stands in for the replay of the source's deletes too: a row the source
deleted after the snapshot, itself or by the copy it received, goes as a `delete` from its tombstone (harper-pro#1331),
so the clone drops it. Not covered: a pass that begins after the source has answered, or during the copy (harper#5173,
harper#5032); a clone whose join a 5.5.0-beta.1 build stamped, with no mark, once a relay has moved it: asking until the
source answered would copy to every such clone; a delete whose tombstone the source has already removed, once it is
older than `logging.auditRetention` (harper#4860); a source on a build before the mark (5.5.0-beta.1), which records no
pass and ignores the mark, so it replays (harper#5650); and a clone put back to an earlier state of its database after
it copied rows to the source, outside Harper or by a restore once its peers were removed: its own passes are left out of
its mark, so the source replays. Clone such a node again.

A node that joined this way owes no base copy to a requester holding no position for it
(`logAnswerRefusal` in `replication/replicationConnection.ts`): it resumes that requester from just below the
join floor. That holds only while its own log is its whole history, which three things establish. The stamp
raises the issuance ceiling to the floor, so it mints nothing at or below it. The restore proof refuses a copy
whose rows or retained history carry this node's id or an id with no name (`joinedOriginIdCheck`). And
`proveOwnLogWhole` records, in process memory only, that every table was audited at the join; building an
unaudited table class revokes it (`revokeOwnLogWhole`), and a restart loses it, since an older build could have
written in between; only a retried clone setup, which restored the database itself, records it again. While that holds, an inbound copy reserves its start for every origin but this node's own (`reserveCopyStartBounds`): the stamp refused unless the source held no row of this node's name, so a row of its origin that a copy brings is a write its log holds. Rows of an earlier node of the same name that a peer holds and the source never received are not covered; a replication name carrying the instance id rules them out. Every other origin the node holds must reach the requester directly (the request's
exclusion list) or by replay from the requester's own cursor for it, which a removed node has. The requester's own
writes are left out only on positive evidence (`requesterHoldsOwnWrites`): the one generation route rows name for
it is the one it asks under, or none is named and this node holds none of its writes (no history in its log of it,
no copy bound naming it). A requester whose database was recreated may have lost writes this node holds. That cursor counts
only for an origin the requester says it holds whole (`originsHeldWhole`), since a cursor alone says nothing about rows
below it; otherwise the copy runs as before. Whole is either a route certified from the origin's first entry, or a
direct route that began with every row the origin had of itself (`wholeByCopy`, naming that generation): a completed
copy the origin anchored on its own log's boundary, granted only once a clean scan of the tail behind the anchor
certifies a floor (`ROUTE_WHOLE`), or the snapshot join's source. The sender withdraws it when that tail falls back
to a timestamp or a scan fails. Any other completed copy over that route clears it, and a hole, partial pass or
revocation voids it; it is state, not history, so it never sets `certifiedFrom`. The mark holds the row's `seqId`
from its last write (`wholeByCopyCurrent`): an earlier build moves the row, and can copy over it, without touching a
field it does not know. Joiners inherit it with the route rows. Each claim names the origin's generation, and the
sender counts it only when its own rows name that one generation, so another incarnation's rows are never skipped.
Only a log answer certifies a route from that first entry: the sender announces it (`LOG_ANSWER`) before replaying,
and the requester marks the route certified from zero unless a copy has started. A peer can ask while the clone is
still between its restore and the proof, so the sender waits for the proof first (`awaitOwnLogProof`).

Nothing else creates a user database on the clone before that decision. `CLONE_SNAPSHOT_HOLD_ENV` is set
before `main()` starts any worker and cleared right before the worker restart; while a thread holds it the
`DB_SCHEMA` handler creates no new database (`cloneHoldsNewDatabases`). `restoreJoinSnapshot` also holds the
database's restore lock from its existence check to the publish, which refuses a database that exists.

**Why.** A base copy sends each row through replication, which for a large database takes hours
(harper#5119). A snapshot carries `replicate: false` tables and the leader's own state as a node, which a
copy never sends, so those refuse or are cleared (`LEADER_OWN_KEYS`, `SHARDING_KEYS`). A base copy of the
new node would resend every origin's rows to nodes that already hold them, mark their routes partial, and
would carry a delete only while the source still holds its tombstone (harper#4860); its log carries every delete it
still retains. A cluster can name a joining node to it before it clones (Fabric does), and its
workers then replicate at once: a row copy that created the database first would have the restore replace
it under open sessions.

**Where.** `snapshotClone.ts` (`snapshotCloneRefusal`, `snapshotJoinIdentity`), `cloneNode.ts`
`cloneSnapshots`, `cloneAttempt.ts` (`cloneHoldsNewDatabases`); core `restoreJoinSnapshot` and
`stampSnapshotJoin`, which no operation reaches, `copyReservations` and `receivedCopiesMark`. Tests:
`unitTests/cloneNode/snapshotClone.test.mjs`, `integrationTests/cloneNode/cloneSnapshot.test.mjs` and
`cloneCopyAfterSnapshot.test.mjs`; core `unitTests/resources/snapshotJoin.test.js`,
`unitTests/dataLayer/restoreJoinSnapshot.test.js`; `unitTests/replication/logAnswer.test.mjs` and
`snapshotCopyGap.test.mjs`.

## The clone status record is a report, never an input

`cloneStatus.ts` publishes the `clone` record in `system.hdb_status` for `get_status`. Nothing in the
clone, replication or readiness reads it back to decide anything: resume and recovery come from the
sync marker, the attempt marker and the snapshot-join stamp. So a write that fails, stalls or is lost in
a crash costs only the report. `createCloneStatus` keeps one write in flight and coalesces the rest, so a
slow store cannot queue work or let an older state land after a newer one, and every URL in a reason or
message passes `safeStatusText`, because `stopUnfinishedClone`'s reasons interpolate the leader URL, which
can carry credentials. A resumed attempt reuses the per-database entries of a `Cloning` record for the
same leader; `settleFinishedCloneStatus` closes one left `Cloning` by a stop after the node was marked
cloned. Tests: `unitTests/cloneNode/cloneStatus.test.mjs`.

## Every leader session a clone opens stays recorded until the leader confirms it closed

A leader session authenticates as the leader's admin user, and the leader's sessions do not expire by
default, so one the clone forgets stays valid. `adoptLeaderSession` saves a session before the clone
uses it, and closes one it cannot save instead of using it. A session the clone stops using (a
renewal's predecessor, a forced re-clone's or a changed leader's saved session, a late renewal, a final
logout that failed) goes on the list `noteUnclosedSession` keeps on disk and in memory; it leaves only
when `closeUnclosedSessions` gets the leader's logout, at completion and on later starts, off the path
that publishes completion. Tests: `unitTests/cloneNode/leaderSession.test.mjs`,
`integrationTests/cloneNode/cloneSession.test.mjs`.
