# PI WEB Automations

Durable, machine-local event watches and scheduled Pi jobs with a workspace panel, SQLite history, and a bundled Pi companion extension.

**Cooperative scheduler, built on upstream's user-owned session contract.** The current checkout requires Node.js **22.19+**, PI WEB **`^1.202612.4`** (browser and server API v5), and Pi coding agent **`^1.4.0`**. Older hosts and Pi 0.x/2.x are unsupported.

## 0.7.0: find saved jobs and see why scheduling stopped

Ask **“List my saved automations”** (`scope: "saved"`) to avoid scanning unrelated empty projects. The panel and chat now show recorded schedule changes and unresolved runs, even outside the latest run history. [Release notes and recovery procedure](docs/releases/0.7.0.md).

**Upgrade:** Back up the stopped plugin’s data first. Opening the store migrates it to schema **v4**. Older versions cannot open v4; rollback requires restoring the pre-upgrade backup. Upgrade browser, backend and companion together. Upgrading does not reconcile unknown work or resume paused jobs. On startup, queued work and overdue enabled schedules can run immediately; a recurring schedule coalesces missed occurrences instead of replaying the full backlog.

## 0.6.2: quieter Windows watches

Command watches no longer flash a terminal window on every check in Windows. See the [0.6.2 release notes](docs/releases/0.6.2.md).

## 0.6.1: hosted ACP workspace fix

The companion now adds its discovery hint as a named prompt section, preserving Pi's structured workspace for hosted ACP requests. See the [0.6.1 release notes](docs/releases/0.6.1.md).

## 0.6.0: generic watches and optional tests

Ask **“When the export finishes, tell me in this session”** or **“Whenever the stable release changes, start a new session to check compatibility.”** The agent configures a trusted executable probe or public HTTPS JSON check. Only a match dispatches the saved prompt. No inbound listener, model turn or automation session is needed to check. See [Watch setup, examples and security](docs/watches.md).

Chat can now activate schedules and watches in the same save. **Run now / test is optional** and actually runs the action. Existing paused jobs stay paused. The workspace panel can inspect, enable, pause and archive watches; configure them in chat. Use **All / Scheduled / Watches / Manual** to filter Current or Archived. The eye, clock and play badges identify the trigger type. **Triggered** means a one-shot match queued its action, not that the action succeeded. See Runs for the outcome. **Check failed** means the last probe failed; the overview shows the next retry.

Version 0.6.0 introduced the `session-state@1` host requirement and schema **v3**. See the [0.6.0 release notes](docs/releases/0.6.0.md) for upgrade instructions.

## 0.5.0: share an automation view

On PI WEB hosts with `navigation.patch` (including 1.202612.4), select an automation and open **Runs** or **Configuration**, then copy the browser address. Reload, Back and Forward restore panel selections, including **Archived** and **Workspace activity**. Selecting a specific automation links its ID; switching lists alone opens the list’s default selection. A linked automation follows moves between Current and Archived. If it’s missing from the workspace, the panel shows an unavailable message instead of opening a different automation.

The panel adds only the automation ID, list, trigger filter and tab to the host’s scoped URL state, never prompts, editor contents, confirmations or commands. Links don’t grant access or run anything. Older hosts retain in-memory navigation. No database or backend changes are required.

### Local browser review

With Playwright available locally or via `NODE_PATH` and Chromium installed (optional `CHROMIUM_PATH` override), run `npm run build && node scripts/browser-review.mjs [output-directory]`. The default output is `node_modules/.browser-review`. The script renders the built panel in Chromium at 1280 and 390 CSS pixels, checks deep links, reload, Back/Forward, activity, archived selection and missing-ID recovery, and saves Overview, Configuration and watch filter screenshots. It intercepts requests locally and uses synthetic snapshots, theme tokens and a mock navigation adapter backed by browser history. Append `--panel-qa` after the output directory to include keyboard, long-name consent, expired-watch, history, and archive/restore checks. This does not exercise PI WEB routing, permissions or a running daemon.

For an optional post-build Linux integration check, run `qa=$(mktemp -d); env -i HOME="$qa" TMPDIR="$qa" PATH="$PATH" node --test scripts/origin-delivery.mjs` in the checkout. This uses real Pi SDK sessions and synthetic model streams with a simulated host; it never needs live API credentials.

## Updated in 0.4.0: optional session archiving

**Archive** offers an unchecked **Also archive this automation’s sessions** checkbox. By default sessions are unchanged. Opting in archives the automation first, then automatically processes **all exact recorded sessions in bounded batches**, using the public host `session-lifecycle@1` capability. All retained runs and attempts are included, not just loaded history. Descendants and unrelated sessions are excluded; sessions observed as pinned or busy are skipped, pins stay unchanged, and missing/inaccessible identities are reported. Pin eligibility is snapshot-based: a concurrent pin after the check cannot atomically prevent this explicit archive operation. Sessions remain saved—not deleted. **Restore paused** never restores sessions. Definition deletion still retains sessions; permanent session deletion is outside this plugin’s scope.

One checked confirmation starts the whole pass: the panel automatically requests subsequent batches and shows aggregate counts and per-session results separately from the committed automation archive. **Stop session archive**, leaving the panel, or changing workspace cancels further work. Traversal completion is not all-success: skipped, failed, deferred or uncertain results need attention. In **Archived**, **Archive sessions / retry** reopens the unchecked opt-in confirmation and starts a fresh reconciliation pass. After a timeout/lost reply inspect/refresh first; no automatic destructive retry or background completion is promised. Aggregate results are browser-memory-only, not a durable operation ledger; reloading loses them, but explicit retry rechecks current host state. A timeout, cancellation, guard failure or non-advancing cursor stops automatic continuation; **Continue remaining sessions** resumes only after inspection. No identity is automatically retried after a failed/uncertain result.

Browser and chat use the same management path. Only `archive` accepts `archiveSessions: true` (default false) and optional `archiveSessionAfter`. Both browser and chat process multiple sessions automatically per request, up to 50 identities and the eight-second management budget (with reply headroom). Normal fast chat operations complete all recorded sessions in one invocation. Exceptionally large/slow chat operations return honest partial results and a `stopReason` when applicable: report them, then use `sessionArchive.continuationAfter` and the returned definition revision to continue when safe. The browser automatically continues size/budget-limited batches only while the cursor advances, keeping the same archived revision fence. Omit the cursor to retry/reconcile from the beginning, including an already-archived automation. An uncertain result may already have archived its session; retry reads the host before deciding whether another archive is needed. Active/unconfirmed automation runs and stale revisions prevent session mutations. Cancellation prevents new work, not an admitted mutation.

Requires published PI WEB **1.202611.0 or compatible later**, including updated gateway/target hosts. Follow the host’s pin-storage cutover: update/restart web/API **before** the updated session daemon, then reload the browser. Only restart when safe, from outside hosted work. See [0.4.0 release notes](docs/releases/0.4.0.md). No live host was changed by this implementation.

## Updated in 0.3.0

The workspace panel uses a list + detail layout: select an automation, then switch between **Overview**, **Runs**, and **Configuration**. **Current** and **Archived** views separate reversible archives from deletion. **Workspace activity** retains the cross-automation timeline and recent run table.

**Archive** pauses scheduling and preserves the definition. **Restore paused** returns it to Current without scheduling new work; attempting to restore a non-archived automation is rejected. Archived automations cannot run, be edited, or be enabled until restored. Active or unconfirmed work blocks archive/restore. Lifecycle changes advance the revision to fence stale clients; an existing successful test is preserved because execution requirements have not changed. Archived names remain reserved within their workspace. **Delete** removes the definition from management permanently, while retaining run history. Previous deletions are not converted into reversible archives. The database is automatically upgraded from schema v1 to v2 on open; older plugin versions cannot open v2 databases.

Static design options are in [the design preview](docs/design/automation-panel-options.html); option B is implemented. See the [0.3.0 release notes](docs/releases/0.3.0.md) for its historical upgrade and rollback guidance.

## Updated in 0.2.2

Chat can list one exact project/workspace without scanning unrelated providers. Supply both `projectId` and `workspaceId` to `list`; fresh requested-target authorization remains required. This fixes #3's discovery blocker, not the underlying provider stall or cross-machine routing. See the [0.2.2 release notes](docs/releases/0.2.2.md).

## Updated in 0.2.0

Browser and chat management share the host's scoped backend transport; chat no longer needs an open browser or a browser-established binding. Registered-project/workspace discovery includes empty targets, with exact-ID selection for new drafts. The management tool is deferred and discoverable through tool search. SQLite now comes from Node (`node:sqlite`), with no native addon; existing schema-v1 definitions and history remain readable in place. The correlated execution runner and its safety checks are retained—see the [host-runner assessment](docs/migration.md#host-runner-decision).

See the [0.2.0 release notes](docs/releases/0.2.0.md) for compatibility, verification and upgrade guidance. The minor version marks the raised host baseline and removed legacy management transport, not a database schema break. Publication uses [GitHub Actions and npm trusted publishing](docs/publishing.md); a prepared checkout is not proof that a version is public.

## Earlier releases

The companion now handles Pi 1.2's user/custom-message startup event types. An unrelated custom-message run ends automation attribution as `unknown`; it must not be cancelled or counted as successful automation work. Development dependencies, compatibility peers, and browser test fixtures have been updated for current PI WEB. No storage migration or change to cooperative cancellation is required.

Version `0.1.2` introduced the chat-management tool: list and inspect automations, save disabled drafts and edits, run/test, enable/pause, delete, and cancel by exact ID. See [Manage automations from chat](#manage-automations-from-chat) and the [0.1.2 release notes](docs/releases/0.1.2.md).

## Fixed in 0.1.1

The published `0.1.0` server entry can fail with `Cannot find package '@jmfederico/pi-web'`. Pi-managed installs intentionally skip automatic peer installation, and the running host's installation is not necessarily visible to Node from the plugin directory. Rebooting does not fix that package-resolution error.

Version `0.1.1` fixed the packaging by bundling the public host capability helpers into the server entry. That fix is retained in `0.2.0` for server and companion helpers; Croner is now the only runtime dependency and SQLite is runtime-provided. The managed-install check verifies imports without either host peer installed. Updating the package does not activate server changes until a safe, operator-controlled daemon restart; do not interrupt active sessions to apply it. This issue is separate from a web-to-daemon connection failure.

## Try it safely

1. Use Node.js 22.19+ and a compatible PI WEB installation.
2. In the target machine's **Settings → Pi packages**, install the npm package `@compn3rd/pi-web-automations` for released features or the built directory for this checkout. Install it as a **Pi package**, so both the PI WEB entries and `dist/companion.js` are discovered. Trust/enable its Pi extension and enable the `automations` PI WEB plugin. A plugin-only symlink is insufficient for companion discovery.
3. When safe, restart the target session daemon and reload the browser. Do not restart a daemon hosting work you need to keep running.
4. Open **Automations**, save a draft and enable it when ready. **Run now / test** is optional in this checkout.

For source development, run `npm ci && npm run verify` in a checkout, then install the built directory as a local Pi package instead of the npm package. See the [0.5.0 release notes](docs/releases/0.5.0.md) for navigation and the [0.4.1 release notes](docs/releases/0.4.1.md) for current compatibility, theme/region fixes, and update guidance, the [0.1.1 release notes](docs/releases/0.1.1.md) for the retained packaging fix, and the [0.1.0 release notes](docs/releases/0.1.0.md) for initial features and operating limitations.

Fixed provider/model IDs are entered manually and validated by the companion at test/run. No silent fallback is used. Sessions are visible, user-owned conversations—not exclusively leased background runtimes. Unconfirmed execution blocks the definition, including after edits and restarts; inspect Sessions before creating a replacement.

In the Automations editor, **Target workspace** lists registered projects/workspaces on the selected machine, including workspaces with no saved automations. New drafts default to the currently selected workspace; choosing another target sends both exact IDs and the backend revalidates them before saving. After creating elsewhere, open that workspace's Automations panel to enable it. Editing a saved automation preserves its original target. Catalog failures are shown explicitly and never substitute gateway projects or guessed paths.

The Automations panel includes session links in each automation's overview (latest session in loaded history) and run rows. Its Runs view and Workspace activity include a continuous duration-block timeline with time flowing top to bottom and one column per automation across the horizontal axis. Runs on different days stay in the same column, and concurrent jobs align on the shared time axis. Colors are stable per automation; overlapping runs within one automation appear side by side, and very short runs retain a minimum visible size. Hover or focus blocks for details, or click linked blocks to open their sessions. The workspace preview covers up to 200 runs. Open a definition’s Runs tab to load older history in pages of 50. Run summaries omit historical prompts and trigger inputs, and long error text is abbreviated. Each definition's estimated total and average cost cover **all retained runs**, independently of that limit; averages exclude runs without cost data and include known zero-cost runs. Coverage counts are shown because usage can be missing or partial, not a complete billing total.

## Manage automations from chat

With the bundled companion trusted/enabled and the Automations server plugin active on the session’s **hosting machine**, ask **“List my automations across registered workspaces”**, **“Inspect this automation’s saved requirements”**, **“Save a disabled automation in this workspace to review changes every hour”**, or **“Change automation `<id>`’s saved prompt to …”**. Concise prompt guidance directs the agent to discover the deferred `automations` tool with tool search; its full management schema is loaded on demand. No skill loading or database discovery is needed. List results include empty registered workspaces and exact project/workspace IDs, with the unambiguous current workspace first; inspection by automation ID returns the full saved definition and latest 20 runs.

Chat calls the public host `createCompanionBackend` transport directly. No browser label, heartbeat, open tab, or browser-established session binding is needed. The host captures the concrete hosted session and backend revision, validates scoped IDs and revokes stale access. Each management query re-resolves target workspace authority. Machine-wide listing omits inaccessible targets with a count rather than exposing their definitions; exact-scope listing fails explicitly if its requested target cannot be authorized. Exact-ID actions authorize only the stored target, independent of the chat’s original workspace. A remote hosted session uses its own daemon, never the gateway’s database. Machine attribution comes from that backend: `id: "local"` is relative to the hosting daemon, `name` is its OS hostname, and `scope` is `"backend machine"`—not a browser-selected gateway machine ID. Missing/disabled backends or non-hosted Pi usage fail explicitly, with no fallback. Retained backend facades are not cached across tool calls.

The tool exposes all input fields to codemode and validates required fields for the selected action before calling the backend. Choose the discovery scope explicitly:

- `{"action":"list","scope":"saved"}` finds existing automations without enumerating empty projects. Stored scopes are routing hints only. Access is resolved anew for every group.
- `{"action":"list","scope":"current"}` uses a host-scoped selection when available. Machine-scoped chat only has a cwd hint: it returns **read-only candidates** for saved, freshly authorized workspaces matching that path. These do not prove uniqueness. Missing, moved or unavailable matches can require both exact IDs; no broad fallback.
- `{"action":"list"}` (or `scope: "all"`) includes empty creation targets. Check `complete` and `stopReason`, not just `unavailableWorkspaces`. A time, capacity, coverage or size limit can leave only partial results, even zero groups. Never infer absence or a unique creation target from incomplete results. A host may omit unknown empty targets without reporting degradation.
- `{"action":"list","projectId":"<exact-project-id>","workspaceId":"<exact-workspace-id>"}` lists **only that workspace**, including an empty definitions array when authorized but empty. It does not enumerate projects, catalog workspaces, or unrelated authorities—not even to infer the current workspace from cwd. Supply both IDs from a trusted selection such as the workspace panel URL or prior list result; never guess from a path. This also works for the current workspace when its exact IDs are known. It returns the same `workspaces` array shape with one group and `unavailableWorkspaces: 0`; denial, missing/mismatched IDs, or requested-target provider failure is an error, never a successful empty list. `currentWorkspace` is not inferred from cwd for exact-scope lists.

Non-exact discovery limits parallel lookups to four per request with a 1.5-second dependency deadline inside the eight-second management budget. It caps inventories at 256 targets, 500 definitions total and 100 per workspace, with a 512 KiB summary budget. Prefer exact IDs for slow providers or large inventories. If an exact list returns `nextAfterId`, repeat the same paired-ID request with `afterId` set to that value. Do not mix `scope` with paired IDs. For older runs, pass `inspect` the same automation ID and `beforeRunId` from `nextBeforeRunId`. Cursors do not grant access or freeze a changing inventory. See the [issue #3 scoped discovery notes](docs/issue-3.md) and [issue #2 investigation and validation limits](docs/issue-2.md).

The tool supports `list`, `inspect`, `create`, `update`, `run`, `enable`, `pause`, `archive`, `restore`, `delete`, `cancel`, and `reconcile`. List/inspect include archived definitions and their `archivedAt` timestamp. Ordinary unambiguous requests need no preview. **Reconciliation requires separate explicit human verification.** If the workspace, automation, or requested change is ambiguous, the agent should ask instead of guessing. Creation defaults to the current workspace only when the session cwd uniquely matches one registered catalog workspace. A path is merely a discovery hint, never execution authority. Aliased or missing matches require both exact `projectId` and `workspaceId`, obtained from `list` or a trusted workspace selection; both IDs are re-resolved by the host before saving. Explicit targets can include previously empty workspaces. Duplicate automation names across workspaces are not interchangeable.

`create` takes a `draft` with name, prompt, trigger, model and thinking policies, optional description and timeoutMs. Use `{mode:"default"}` for machine defaults, or fixed model `{mode:"fixed",provider:"…",id:"…"}` and thinking `{mode:"fixed",level:"high"}`. Triggers include [watches](docs/watches.md), `{type:"manual"}`, `{type:"once",at:"<future ISO timestamp>"}`, `{type:"interval",intervalMs:3600000}`, or `{type:"cron",expression:"0 0 9 * * *",timeZone:"Europe/Berlin"}`. Timeout is 1 minute–24 hours, default 60 minutes. Pass top-level `activate: true` for explicit scheduling and watch requests. Omission saves a disabled draft. `update` takes the exact automationId, the expectedRevision observed in list/inspect, and a nonempty `patch` of saved requirements (name, description, prompt, trigger, model, thinking, timeoutMs); an empty description clears it. Updates preserve omitted settings and clear the successful-test marker. They pause unless `activate: true` is supplied. A revision conflict is an error: re-inspect and reconcile, never silently overwrite. Both saves report the full saved definition with machine/project/workspace attribution, or an error. Timeout, cancellation, or a lost reply can mean the save occurred; inspect/list before retrying, especially before creating a duplicate draft.

Ask **“Run/test automation `<id>`”**, **“Enable (or pause) its schedule”**, **“Delete automation `<id>`”**, or **“Cancel run `<runId>` of automation `<id>`”**. `run`, `enable`, `pause`, `archive`, `restore`, and `delete` require exact automationId and caller-observed expectedRevision. `cancel` requires both automationId and exact runId from inspection, not a guessed latest run. Actions re-resolve target workspace authority immediately before mutation and report machine/project/workspace attribution; errors are surfaced without fallback. As with saves, a timeout/cancelled tool call/lost reply may mean an action already happened; inspect/list before retrying. Aborting the chat tool does **not** cancel an automation run.

`run` queues an existing manual run/test and returns its run record, not completed execution. Inspect again for status and the visible sessionId once created; sessions remain visible in Sessions and the tab. Testing is optional; edits do not unblock unconfirmed work. `pause` disables future scheduling without cancelling existing runs. `archive` pauses and moves the definition to Archived; `restore` returns it paused. Both require active and unconfirmed work to settle. `delete` permanently hides the definition from management and retains run history and session IDs; active, queued or unconfirmed work prevents deletion. `cancel` uses existing cooperative cancellation: queued work can settle immediately without submission, but running work reports cancellation intent until companion-confirmed settlement. Inspect its run/session for the outcome; unknown is not stopped, and forceStopped remains false. Queries, saves, and scheduling changes do not create test sessions; only `run` (or an enabled schedule) starts execution. An actual operator enable or pause advances the revision. Use the returned revision for subsequent changes.

### Recovering an unconfirmed run

Inspect `definition.diagnostics.blocker`, not just the recent runs. An `unknown` record means execution could not be confirmed, not that it stopped. Verify the exact session, external processes and side effects independently. If uncertain, **stay paused**. An idle session alone is not evidence that external work stopped. Never create a replacement to bypass a blocker.

Only after an operator confirms this exact run has stopped, use the panel’s reconciliation confirmation or `reconcile` with `automationId`, `expectedRevision`, the exact blocking `runId` and `confirmStopped: true`. This records an attestation, not a force-stop or a successful result. Conflicting identities, an unavailable or busy known session, stale requests or active work prevent recovery. Inspect again: other blockers may remain. Scheduling stays paused; enabling or running again is a separate decision. See the [recovery checklist](docs/releases/0.7.0.md).

Read the [migration and compatibility report](docs/migration.md) **before moving existing state**. It covers storage relocation, cancellation limits, partial usage, installation, operation and validation gaps. No daemon or live-state migration is performed by the build.

Plugins and prompts execute with the target machine's account permissions. Review sources and prompts; cancellation cannot undo completed effects.

MIT; see [LICENSE](LICENSE).

## Community discovery

This package declares `piWeb.plugins` and the `pi-web.dev-plugin`, `pi-package`,
and `pi-web-plugin` npm keywords required by the
[PI WEB community directory](https://pi-web.dev/community-plugins). No separate
registration or submission is needed. Discovery requires publishing a new public
npm version containing this metadata; npm search indexing may take time. Source
changes alone do not update the directory. The compatibility and installation
requirements above still apply.
