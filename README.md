## Workflow and Schedules Prepared For Testing

Two example workflows are provided in the demo project written in TypeScript:

- **Workflow 1 — `workflowWithActivityAndTimer`** is a simple workflow with activities and user timers. Simply enabling time skipping allows it to advance through its timers and run to completion.
- **Workflow 2 — `workflowWaitOnSignalAndTimer`** represents a more complex Workflow that includes user timers, activities, and signals. It waits for a Signal with a timeout implemented as a user timer. We assume that the business flow requires the Signal to be sent only after the preceding user timers and Activities have completed.

These two Workflows are expected to be started by Schedules: 

- one weekly Schedule runs Workflow 1 with the **Skip** overlap policy
- and another weekly Schedule runs Workflow 2 with the **AllowAll** overlap policy.

## A Step-by-Step Guideline to Use Time Skipping

#### **Step1: build the pinned CLI, start local server and worker**

All CLI examples below use `/tmp/temporal-ts`, built from commit
[`e8ea04b90e75ddcef0f53fca97e20edb00d1778b`](https://github.com/temporalio/cli/commit/e8ea04b90e75ddcef0f53fca97e20edb00d1778b)
on `fx/time-skipping-cli`. The exact commit is recorded in
[`.temporal-cli-version`](.temporal-cli-version); setup does not follow the branch
as it changes.

This build embeds Server `v1.33.0-168.3`, API `v1.64.4`, Go SDK main commit
`20e9cbc2994f` (`v1.52.1-0.20261202231524-20e9cbc2994f`), and UI Server
`v2.56.4`. The demo Worker uses the TypeScript SDK versions in `package-lock.json`.

Use this binary for both server and client commands. Your installed `temporal`
command stays unchanged. Setup requires Git and Go 1.27.3 or later; with the
default `GOTOOLCHAIN=auto`, Go can download the required toolchain.

```bash
cd /path/to/demo-timeskipping-schedules
npm run setup-cli
```

Setup fetches the exact CLI commit into a temporary checkout and builds
`/tmp/temporal-ts`. To reuse a clean local CLI checkout already at the pinned
commit:

```bash
TEMPORAL_CLI_SOURCE_DIR="$HOME/projects/cli" npm run setup-cli
```

Repeat setup after a reboot if `/tmp` was cleared. To update the CLI later, change
`.temporal-cli-version`, update the versions above, rebuild, and run `npm test`.

**Start the local server and the Worker**

```bash
# start local server with time skipping
/tmp/temporal-ts server start-dev \
  --namespace timeskipping-test \
  --enable-time-skipping
```

Open **http://localhost:8233**, select the namespace of **timeskipping-test**, and leave the server
running. Its address is `127.0.0.1:7233`. If those ports are already in use, or CLI commands fail
with an `oauth2` error, see [Troubleshooting](#troubleshooting).

```bash
cd /path/to/demo-timeskipping-schedules
npm ci
npm run worker
```

#### **Step2: use time skipping on schedules (overlap-policy=skip) with workflow-1**

```bash
# create the weekly schedule and check upcoming runs in the UI

SCHEDULE_ID=weekly-skip

/tmp/temporal-ts schedule create \
  --namespace timeskipping-test \
  --schedule-id "$SCHEDULE_ID" \
  --interval 7d \
  --overlap-policy Skip \
  --workflow-id weekly-activity-month \
  --type workflowWithActivityAndTimer \
  --task-queue timeskipping-schedules
```

```bash
# fast-forward by 30days
/tmp/temporal-ts schedule time-skipping enable \
  --namespace timeskipping-test \
  --schedule-id "$SCHEDULE_ID" \
  --fast-forward-duration 30d \
  --fast-forward-id "${SCHEDULE_ID}-30d"
  
# check in UI
 
# optional: poll until time skipping completes
/tmp/temporal-ts schedule time-skipping poll \
  --namespace timeskipping-test \
  --schedule-id "$SCHEDULE_ID" \
  --fast-forward-id "${SCHEDULE_ID}-30d" \
  --command-timeout 30s
  
# optional: inspect time skipping status
/tmp/temporal-ts schedule describe \
  --namespace timeskipping-test \
  --schedule-id "$SCHEDULE_ID" \
  --time-format iso
```

Expected runs to be found in UI, workflows started by default also have time-skipping enabled and completes fast

![Weekly Schedule after a 30-day fast-forward, showing recent and upcoming runs](images/schedule-time-skipping-30d.png)

#### **Step3: use time skipping on schedules (overlap-policy=allow-all) with workflow-2**

```bash
# fast-forward 15 days to start 2 workflows with a weekly schedule
# and disable time-skipping propagation 
# with "allow-all", the second workflow can be started with the first one still running

SCHEDULE_ID="weekly-allow-all"
SCHEDULE_FAST_FORWARD_ID="${SCHEDULE_ID}-15d"

/tmp/temporal-ts schedule create \
  --namespace timeskipping-test \
  --schedule-id "$SCHEDULE_ID" \
  --interval 7d \
  --overlap-policy AllowAll \
  --workflow-id weekly-approval \
  --type workflowWaitOnSignalAndTimer \
  --task-queue timeskipping-schedules

/tmp/temporal-ts schedule time-skipping enable \
  --namespace timeskipping-test \
  --schedule-id "$SCHEDULE_ID" \
  --fast-forward-duration 15d \
  --fast-forward-id "$SCHEDULE_FAST_FORWARD_ID" \
  --disable-propagation

# wait for the fast-forward to finish, so that both workflows have started
/tmp/temporal-ts schedule time-skipping poll \
  --namespace timeskipping-test \
  --schedule-id "$SCHEDULE_ID" \
  --fast-forward-id "$SCHEDULE_FAST_FORWARD_ID" \
  --command-timeout 30s

# list the running workflows; pick one of these IDs in the next block
/tmp/temporal-ts workflow list \
  --namespace timeskipping-test \
  --query "TemporalScheduledById = 'weekly-allow-all' AND ExecutionStatus = 'Running'"
```

How to use time skipping on workflows:

```bash
# If we don't want the signal to time out and send an approval just when 
# the workflow is waiting on the signal.

# set WORKFLOW_ID to one of the IDs listed above (your dates will differ), for example:
WORKFLOW_ID="weekly-approval-2026-11-05T00:00:00Z"

# 1) we skip the timer before the signal:
/tmp/temporal-ts workflow time-skipping enable \
  --namespace timeskipping-test \
  --workflow-id "$WORKFLOW_ID" \
  --fast-forward-duration 2h \
  --fast-forward-id "${WORKFLOW_ID}-before-signal"

# Optionally poll the fast-forward result
/tmp/temporal-ts workflow time-skipping poll \
  --namespace timeskipping-test \
  --workflow-id "$WORKFLOW_ID" \
  --fast-forward-id "${WORKFLOW_ID}-before-signal"

# 2) send an approve signal to the workflow
# Run this command from the same demo directory used to start the Worker.
cd /path/to/demo-timeskipping-schedules
npm run approve -- "$WORKFLOW_ID"

# 3) enable time skipping for the workflow to run to completion
/tmp/temporal-ts workflow time-skipping enable \
  --namespace timeskipping-test \
  --workflow-id "$WORKFLOW_ID"
  
# check the workflow in webUI to see the final result
# alternatively:
# if we don't do 1)2) and just perform 3) or just 
# use time skipping propagation from schedules, the signal will time out and 
# this workflow will end in a state that no one "approves" it.

```

## Schedule retention examples

Keep the local server and Worker from Step 1 running. These examples use the
same **weekly (`7d`) interval**, **Skip** overlap policy, task queue, and
`workflowWithActivityAndTimer` as Step 2. Each uses a unique Schedule ID and runs
two weekly Workflows with time skipping propagated to their one-hour timers.
The pinned Server's default Schedule idle retention is **seven days**; these
examples do not shorten it.

### End-time Schedule (`spec.end_time`)

```bash
npm run retention -- end-time
```

The example sets `spec.end_time` to one hour after the second upcoming weekly
boundary (`spec.endAt` in the TypeScript SDK). The weekly interval itself is
unchanged. After creating the Schedule, it:

1. Fast-forwards to **one day after `end_time`**. Both Workflows must have
   completed, and the Schedule must still appear in `ListSchedules`.
2. Requests a fast-forward to **30 days after that same `end_time`**, then checks
   that the Schedule has disappeared from `ListSchedules` and that
   `DescribeSchedule` returns `NOT_FOUND`.

### Action-limited Schedule (`state.limited_actions`)

```bash
npm run retention -- limited-actions
```

This example leaves `spec.end_time` unset and starts with
`state.limited_actions=true` and `state.remaining_actions=2`. In the TypeScript
SDK, setting `state.remainingActions: 2` enables the limit automatically. It:

1. Fast-forwards to **one day after the second and final weekly action**.
   `remaining_actions` must have reached zero, both Workflows must have
   completed, and the Schedule must still appear in `ListSchedules`.
2. Requests a fast-forward to **30 days after that same final action**, then
   checks for absence from `ListSchedules` and `NOT_FOUND` from
   `DescribeSchedule`.

Both examples read every page of the actual `ListSchedules` RPC and allow for
visibility indexing to catch up. They never delete or pause the Schedule to
produce the expected result. After the one-day checkpoint, the second
fast-forward advances **to** the original 30-day checkpoint; it does not add
another 30 days to the already-advanced virtual clock.

The Server may automatically delete the Schedule at its idle deadline before
its clock reaches the requested 30-day target. This is an expected outcome:
there is no live Schedule left to finish or poll that fast-forward. The runner
reports that distinction instead of claiming its clock reached 30 days. Updates
can also move the idle deadline, so these checks verify the requested one-day
and 30-day visibility outcomes rather than an exact deletion instant.

Source: [`src/retention.ts`](src/retention.ts). Both cases are also included in
`npm test`, using the isolated test server and Worker.

## Schedule overlap policies and time skipping

- **AllowAll:** The Schedule can continue skipping time after starting a Workflow, without waiting for it to complete. A successful Schedule fast-forward poll does not mean that the Workflows it started have completed.
- **All other overlap policies, including Skip:** The Schedule waits for in-flight Workflows to complete before continuing to skip time.

## Troubleshooting

**Ports 7233 or 8233 are already in use** (for example, by another Temporal dev server).
Start this server on other ports, and point every later command at it with `TEMPORAL_ADDRESS`.
The CLI, the Worker and `npm run approve` all read it.

```bash
/tmp/temporal-ts server start-dev \
  --namespace timeskipping-test \
  --enable-time-skipping \
  --port 7243 --ui-port 8243 --metrics-port 8043

# run this in every terminal you use for the steps above; the UI is then at http://localhost:8243
export TEMPORAL_ADDRESS=127.0.0.1:7243
```

**CLI commands fail with `oauth2: "invalid_grant"`**, even against `127.0.0.1`.
If you once ran `temporal cloud login` without `--profile`, its OAuth token was saved in your
`default` CLI profile, and the CLI sends it to every server, including this local one.
Either run `temporal cloud logout`, or run this demo in a terminal where you first
`export TEMPORAL_CONFIG_FILE=/dev/null`.

## Verify the demo

```bash
npm ci
npm run setup-cli
npm test
```

The integration test builds the TypeScript project and uses the pinned CLI to
start an isolated in-memory server and Worker on temporary ports. It runs the
weekly Skip Schedule with a 30-day fast-forward, the weekly AllowAll Schedule
with propagation disabled, the approval Signal flow, and the no-approval timeout
flow. It also checks that approval fails before the request exists and runs
both Schedule retention examples above. The test stops its server and Worker afterward; it does not use your running demo server
or its approval database. Logs and the test database remain in the temporary
path printed by the runner for diagnosis.
