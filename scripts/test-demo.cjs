const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { mkdtempSync, readFileSync, openSync, closeSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { Client, Connection } = require('@temporalio/client');

const execute = promisify(execFile);
const root = path.resolve(__dirname, '..');
const cli = process.env.TEMPORAL_CLI_BIN ?? '/tmp/temporal-ts';
const state = mkdtempSync(path.join(tmpdir(), 'timeskipping-schedules-test-'));
const children = [];
let connection;
let env;

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function start(command, args, logName) {
  const output = openSync(path.join(state, logName), 'a');
  const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', output, output] });
  closeSync(output);
  child.on('error', error => { child.startError = error; });
  children.push(child);
  return child;
}

async function waitFor(label, check, timeout = 45_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const child of children) {
      if (child.startError) throw child.startError;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Demo process exited during ${label}; inspect ${state}`);
      }
    }
    const result = await check();
    if (result) return result;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}; inspect ${state}`);
}

async function temporal(...args) {
  return execute(cli, [...args, '--command-timeout', '30s'], {
    cwd: root, env, timeout: 40_000, maxBuffer: 4 * 1024 * 1024,
  });
}

async function runNode(script, ...args) {
  return execute(process.execPath, [path.join(root, 'lib', script), ...args], {
    cwd: root, env, timeout: 40_000,
  });
}

async function enableSchedule(id, duration, disablePropagation = false) {
  const fastForward = `${id}-forward`;
  await temporal('schedule', 'time-skipping', 'enable', '--schedule-id', id,
    '--fast-forward-duration', duration, '--fast-forward-id', fastForward,
    ...(disablePropagation ? ['--disable-propagation'] : []));
  await temporal('schedule', 'time-skipping', 'poll', '--schedule-id', id,
    '--fast-forward-id', fastForward);
  await temporal('schedule', 'toggle', '--schedule-id', id, '--pause');
}

async function createSchedule(id, type, overlap) {
  await temporal('schedule', 'create', '--schedule-id', id, '--interval', '7d',
    '--overlap-policy', overlap, '--workflow-id', id, '--type', type,
    '--task-queue', env.TEMPORAL_TASK_QUEUE);
}

async function workflowsFor(client, schedule) {
  const workflows = [];
  for await (const workflow of client.workflow.list({ query: `TemporalScheduledById = '${schedule}'` })) {
    workflows.push(workflow);
  }
  return workflows;
}

async function requests(workflow) {
  const { stdout } = await runNode('requests.js', workflow);
  return JSON.parse(stdout);
}

async function main() {
  console.log(`Integration test logs and database: ${state}`);
  const commit = readFileSync(path.join(root, '.temporal-cli-version'), 'utf8').trim();
  const { stdout: build } = await execute('go', ['version', '-m', cli]);
  assert.ok(build.includes(`vcs.revision=${commit}`), `Build the pinned CLI first: npm run setup-cli (${commit})`);
  assert.ok(build.includes('go.temporal.io/server\tv1.33.0-168.3'));
  const { stdout: version } = await execute(cli, ['--version']);
  console.log(version.trim());

  const port = await freePort();
  const uiPort = await freePort();
  env = {
    ...process.env,
    TEMPORAL_CONFIG_FILE: '/dev/null',
    TEMPORAL_ADDRESS: `127.0.0.1:${port}`,
    TEMPORAL_NAMESPACE: 'timeskipping-test',
    TEMPORAL_TASK_QUEUE: 'timeskipping-schedules',
    DEMO_DB_PATH: path.join(state, 'approvals.sqlite'),
  };
  const serverStarted = Date.now();
  start(cli, ['server', 'start-dev', '--ip', '127.0.0.1', '--port', String(port),
    '--ui-port', String(uiPort), '--namespace', env.TEMPORAL_NAMESPACE,
    '--enable-time-skipping', '--log-level', 'warn'], 'server.log');
  await waitFor('server startup', async () => {
    try { connection = await Connection.connect({ address: env.TEMPORAL_ADDRESS, connectTimeout: 1000 }); return true; }
    catch { return false; }
  });
  const response = await fetch(`http://127.0.0.1:${uiPort}`);
  assert.equal(response.status, 200, 'Web UI should be available');
  start(process.execPath, ['lib/worker.js'], 'worker.log');
  await waitFor('worker startup', () => readFileSync(path.join(state, 'worker.log'), 'utf8').includes('state: \'RUNNING\''));
  console.log(`PASS server, Web UI, and TypeScript Worker startup (${Date.now() - serverStarted}ms)`);
  const client = new Client({ connection, namespace: env.TEMPORAL_NAMESPACE });

  const skip = 'weekly-skip';
  const skippingStarted = Date.now();
  await createSchedule(skip, 'workflowWithActivityAndTimer', 'Skip');
  await enableSchedule(skip, '30d');
  const skipped = await waitFor('weekly Skip workflows to complete', async () => {
    const runs = await workflowsFor(client, skip);
    return runs.length >= 4 && runs.every(run => run.status.name === 'COMPLETED') ? runs : false;
  });
  assert.ok(skipped.length <= 5, '30 days should contain four or five weekly runs');
  for (const run of skipped) {
    assert.equal(await client.workflow.getHandle(run.workflowId, run.runId).result(),
      'Both user timers and the Activity completed');
  }
  console.log(`PASS weekly Skip + 30d: ${skipped.length} workflows completed (${Date.now() - skippingStarted}ms)`);

  const allowAll = 'weekly-allow-all';
  await createSchedule(allowAll, 'workflowWaitOnSignalAndTimer', 'AllowAll');
  await enableSchedule(allowAll, '15d', true);
  const pending = await waitFor('weekly AllowAll workflows', async () => {
    const runs = await workflowsFor(client, allowAll);
    return runs.length >= 2 ? runs : false;
  });
  assert.ok(pending.length <= 3, '15 days should contain two or three weekly runs');
  for (const run of pending) {
    assert.equal(run.status.name, 'RUNNING');
    assert.equal((await requests(run.workflowId)).length, 0,
      'Propagation disabled: initial one-hour timer must still be waiting');
  }
  console.log(`PASS weekly AllowAll + 15d: ${pending.length} workflows running with propagation disabled`);

  const approved = pending[0];
  await assert.rejects(runNode('approve.js', approved.workflowId), /Approval request is not ready/);
  console.log('PASS approval is rejected before the first timer and request Activity');
  const beforeSignal = 'before-signal';
  await temporal('workflow', 'time-skipping', 'enable', '--workflow-id', approved.workflowId,
    '--fast-forward-duration', '2h', '--fast-forward-id', beforeSignal);
  await temporal('workflow', 'time-skipping', 'poll', '--workflow-id', approved.workflowId,
    '--fast-forward-id', beforeSignal);
  await waitFor('pending approval request', async () => (await requests(approved.workflowId)).some(row => row.status === 'PENDING'));
  const approval = await runNode('approve.js', approved.workflowId);
  assert.match(approval.stdout, /APPROVED:/);
  await temporal('workflow', 'time-skipping', 'enable', '--workflow-id', approved.workflowId);
  const approvedHandle = client.workflow.getHandle(approved.workflowId, approved.runId);
  await waitFor('approved workflow completion', async () => (await approvedHandle.describe()).status.name === 'COMPLETED');
  assert.match(await approvedHandle.result(), /recorded and final timer completed/);
  assert.equal((await requests(approved.workflowId))[0].status, 'APPROVED');
  console.log('PASS bounded 2h fast-forward, approval Signal, and final timer completion');

  const timedOut = pending[1];
  await temporal('workflow', 'time-skipping', 'enable', '--workflow-id', timedOut.workflowId);
  const timeoutHandle = client.workflow.getHandle(timedOut.workflowId, timedOut.runId);
  await waitFor('unapproved workflow timeout', async () => (await timeoutHandle.describe()).status.name === 'FAILED');
  await assert.rejects(timeoutHandle.result(), error => error.cause?.type === 'ApprovalTimedOut');
  assert.equal((await requests(timedOut.workflowId))[0].status, 'TIMED_OUT');
  console.log('PASS no approval: business timer expires and records TIMED_OUT');
  for (const example of ['end-time', 'limited-actions']) {
    console.log(`Running ${example} retention example...`);
    const result = await execute(process.execPath, [path.join(root, 'lib', 'retention.js'), example], {
      cwd: root, env, timeout: 180_000,
    });
    process.stdout.write(result.stdout);
  }
  console.log('All demo integration checks passed.');
}

async function cleanup() {
  for (const child of children.reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill('SIGINT');
    for (let attempt = 0; attempt < 50 && child.exitCode === null && child.signalCode === null; attempt++) {
      await delay(100);
    }
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  if (connection) await connection.close();
}

main().catch(error => {
  console.error(error);
  console.error(`Inspect server.log and worker.log in ${state}`);
  process.exitCode = 1;
}).finally(cleanup);
