import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client, Connection, ScheduleOverlapPolicy } from '@temporalio/client';

const execute = promisify(execFile);
const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
const TIMEOUT = 45_000;
type Example = 'end-time' | 'limited-actions';
type Description = Awaited<ReturnType<Client['workflowService']['describeSchedule']>>;

function timestampMs(value: { seconds?: unknown; nanos?: number | null } | null | undefined): number {
  assert.ok(value, 'Server must return a timestamp');
  return Number(value.seconds ?? 0) * 1000 + Number(value.nanos ?? 0) / 1_000_000;
}

async function describe(client: Client, scheduleId: string): Promise<Description | undefined> {
  try {
    return await client.workflowService.describeSchedule({
      namespace: client.options.namespace, scheduleId,
    });
  } catch (error) {
    if ((error as { code?: number }).code === 5) return undefined; // gRPC NOT_FOUND
    throw error;
  }
}

// Check the actual ListSchedules RPC, including every page, rather than treating
// a failed DescribeSchedule as proof that visibility has removed the Schedule.
async function isListed(client: Client, scheduleId: string): Promise<boolean> {
  let nextPageToken: Uint8Array | undefined;
  do {
    const page = await client.workflowService.listSchedules({
      namespace: client.options.namespace, maximumPageSize: 100, nextPageToken,
    });
    if (page.schedules?.some(schedule => schedule.scheduleId === scheduleId)) return true;
    nextPageToken = page.nextPageToken ?? undefined;
  } while (nextPageToken?.length);
  return false;
}

async function waitFor(label: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + TIMEOUT;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// The pinned TypeScript SDK predates ScheduleInfo.time_skipping_info. Read
// that field through the pinned CLI's raw protobuf JSON output instead.
async function clockInfo(client: Client, scheduleId: string): Promise<{
  currentTime?: string;
  fastForwardInfo?: { hasCompleted?: boolean };
} | undefined> {
  const { stdout } = await execute(process.env.TEMPORAL_CLI_BIN ?? '/tmp/temporal-ts', [
    'schedule', 'describe', '--schedule-id', scheduleId,
    '--address', process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
    '--namespace', client.options.namespace, '--output', 'json', '--command-timeout', '30s',
  ], { timeout: 40_000 });
  return JSON.parse(stdout).info?.timeSkippingInfo;
}

async function fastForwardTo(
  client: Client, scheduleId: string, target: number, allowExpiry: boolean,
): Promise<Description | undefined> {
  const before = await describe(client, scheduleId);
  assert.ok(before, 'Schedule must exist before fast-forward');
  const current = (await clockInfo(client, scheduleId))?.currentTime;
  const virtualNow = current ? Date.parse(current) : Date.now();
  const durationSeconds = Math.ceil((target - virtualNow) / 1000);
  assert.ok(durationSeconds > 0, 'Target must be after the current virtual time');
  const fastForwardId = randomUUID();
  await execute(process.env.TEMPORAL_CLI_BIN ?? '/tmp/temporal-ts', [
    'schedule', 'time-skipping', 'enable',
    '--address', process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
    '--namespace', client.options.namespace,
    '--schedule-id', scheduleId,
    '--fast-forward-duration', `${durationSeconds}s`,
    '--fast-forward-id', fastForwardId,
    '--command-timeout', '30s',
  ], { timeout: 40_000 });
  console.log(`Fast-forward requested: ${new Date(target).toISOString()} (${durationSeconds}s from current virtual time)`);
  let result: Description | undefined;
  await waitFor('fast-forward completion or automatic Schedule expiry', async () => {
    result = await describe(client, scheduleId);
    if (!result) {
      assert.ok(allowExpiry, 'Schedule expired before the one-day checkpoint');
      return true;
    }
    let info;
    try {
      info = await clockInfo(client, scheduleId);
    } catch (error) {
      // Expiry can race between the native Describe RPC and the CLI's one.
      // Accept only confirmed deletion at the 30-day target, not other errors.
      if (allowExpiry && !(await describe(client, scheduleId))) {
        result = undefined;
        return true;
      }
      throw error;
    }
    if (info?.fastForwardInfo?.hasCompleted) {
      assert.ok(info.currentTime && Date.parse(info.currentTime) >= target, 'Virtual clock must reach the requested checkpoint');
      return true;
    }
    return false;
  });
  return result;
}

export async function runRetentionExample(client: Client, example: Example): Promise<void> {
  const scheduleId = `weekly-${example}-${randomUUID()}`;
  // Keep the original weekly interval and Skip overlap policy. The second
  // upcoming weekly boundary will be the final scheduled action in both cases.
  const firstAction = (Math.floor(Date.now() / WEEK) + 1) * WEEK;
  const lastAction = firstAction + WEEK;
  const endTime = lastAction + 60 * 60 * 1000;
  const boundary = example === 'end-time' ? endTime : lastAction;
  await client.schedule.create({
    scheduleId,
    spec: {
      intervals: [{ every: '7 days' }],
      // SDK endAt maps to spec.end_time in the wire API.
      ...(example === 'end-time' ? { endAt: new Date(endTime) } : {}),
    },
    action: {
      type: 'startWorkflow', workflowType: 'workflowWithActivityAndTimer',
      workflowId: scheduleId,
      taskQueue: process.env.TEMPORAL_TASK_QUEUE ?? 'timeskipping-schedules',
    },
    policies: { overlap: ScheduleOverlapPolicy.SKIP },
    // Supplying remainingActions sets state.limited_actions=true in the API.
    ...(example === 'limited-actions' ? { state: { remainingActions: 2 } } : {}),
  });
  console.log(`\n${example}: ${scheduleId}`);
  console.log(`Final action: ${new Date(lastAction).toISOString()}`);
  if (example === 'end-time') console.log(`spec.end_time: ${new Date(endTime).toISOString()}`);
  console.log('Schedule retention: default 7 days; not overridden by this example');

  await waitFor('new Schedule in ListSchedules', () => isListed(client, scheduleId));
  const initial = await describe(client, scheduleId);
  assert.ok(initial);
  if (example === 'end-time') {
    assert.equal(timestampMs(initial.schedule?.spec?.endTime), endTime);
  } else {
    assert.equal(initial.schedule?.state?.limitedActions, true);
    assert.equal(Number(initial.schedule?.state?.remainingActions), 2);
  }

  const dayOne = await fastForwardTo(client, scheduleId, boundary + DAY, false);
  assert.ok(dayOne);
  assert.equal(Number(dayOne.info?.actionCount), 2, 'Exactly two weekly actions must have run');
  const actions = dayOne.info?.recentActions ?? [];
  assert.equal(Math.max(...actions.map(action => timestampMs(action.scheduleTime))), lastAction);
  if (example === 'limited-actions') {
    assert.equal(dayOne.schedule?.state?.limitedActions, true);
    assert.equal(Number(dayOne.schedule?.state?.remainingActions), 0);
    console.log('state.limited_actions=true; state.remaining_actions=0');
  }
  // Skip policy waits for the propagated Workflow timers to complete. Verify
  // both scheduled Workflows closed rather than measuring an empty Schedule.
  let completed = 0;
  await waitFor('two completed scheduled Workflows', async () => {
    completed = 0;
    for await (const workflow of client.workflow.list({ query: `TemporalScheduledById = '${scheduleId}'` })) {
      if (workflow.status.name === 'COMPLETED') completed++;
    }
    return completed === 2;
  });
  assert.equal(await isListed(client, scheduleId), true);
  console.log('PASS +1 day: present in ListSchedules; both weekly Workflows completed');

  const dayThirty = await fastForwardTo(client, scheduleId, boundary + 30 * DAY, true);
  await waitFor('expired Schedule to leave ListSchedules', async () => !(await isListed(client, scheduleId)));
  assert.equal(await describe(client, scheduleId), undefined, 'Expired Schedule must also return NOT_FOUND');
  console.log('PASS +30-day target: absent from ListSchedules; DescribeSchedule returns NOT_FOUND');
  if (!dayThirty) console.log('The idle timer deleted the Schedule before the +30-day target; its clock does not continue after deletion.');
}

async function main(): Promise<void> {
  const example = process.argv[2];
  if (example !== 'end-time' && example !== 'limited-actions') {
    throw new Error('Usage: npm run retention -- <end-time|limited-actions>');
  }
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233' });
  try {
    const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? 'timeskipping-test' });
    await runRetentionExample(client, example);
  } finally {
    await connection.close();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
