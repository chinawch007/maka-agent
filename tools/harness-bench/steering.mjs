/*
 * Licensed to the Apache Software Foundation (ASF) under one
 * or more contributor license agreements.  See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership.  The ASF licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    ...Object.fromEntries(
      [
        'cli',
        'ipc',
        'root',
        'model',
        'thinking',
        'arm',
        'size',
        'seed',
        'trigger',
        'timeout-ms',
        'workspace-parent',
        'padding-bytes',
      ].map((k) => [k, { type: 'string' }]),
    ),
    preflight: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    help: { type: 'boolean' },
  },
});
if (args.help) {
  console.log(
    'node steering.mjs --cli <maka> --root <test-root> --model <slug-or-id>/<model> --arm A|B [--thinking lowest] [--size short|long] [--seed <pair>] [--trigger 0|256] [--padding-bytes N] [--timeout-ms 120000] [--workspace-parent <dir>] [--preflight|--dry-run]',
  );
  process.exit(0);
}

class BenchFailure extends Error {}
function check(valid, reason) {
  if (!valid) throw new BenchFailure(reason);
}
const now = () => performance.now();
const ms = (elapsed) => Number(elapsed.toFixed(2));
const bytes = (text) => Buffer.byteLength(text);
const digest = (value) => createHash('sha256').update(value).digest('hex');
const arm = args.arm?.toUpperCase();
const trigger = Number(args.trigger ?? '256');
const timeout = Number(args['timeout-ms'] ?? '120000');
const size = args.size ?? 'short';
const padding = Number(args['padding-bytes'] ?? (size === 'long' ? 96 * 1024 : 0));
const seed = args.seed ?? randomBytes(12).toString('hex');
const result = {
  arm,
  size,
  seed,
  trigger,
  padding,
  status: 'failed',
  events: [],
};
let stage = 'options';
check(/^[a-zA-Z0-9._-]{1,96}$/.test(seed), 'Expected an alphanumeric pair id');
check(['short', 'long'].includes(size), 'Invalid --size');
check(
  Number.isSafeInteger(padding) && padding >= 0 && padding <= 1024 * 1024,
  'Invalid --padding-bytes',
);
check(Number.isSafeInteger(trigger) && trigger >= 0, 'Invalid --trigger');
check(
  Number.isSafeInteger(timeout) && timeout >= 1000 && timeout <= 600000,
  'Invalid --timeout-ms',
);

function fixture() {
  const marker =
    'K' +
    digest('steer/' + seed)
      .slice(0, 7)
      .toUpperCase();
  const changes = new Map([
    [9, 62],
    [21, 79],
    [37, 94],
  ]);
  const rows = Array.from({ length: 48 }, (_, i) => ({
    id: 'M' + String(i + 1).padStart(2, '0'),
    incompatible: changes.has(i + 1),
    risk: changes.get(i + 1) ?? 1 + ((i * 13 + 9) % 53),
  }));
  const expected = rows
    .filter((r) => r.incompatible)
    .sort((a, b) => b.risk - a.risk)
    .map((r) => [marker, r.id, r.risk].join(' '));
  const note =
    ' Archived release note: public interfaces were reviewed in staging. The test suite was rerun.\n';
  const background = note.repeat(Math.ceil(padding / note.length)).slice(0, padding);
  const prompt = [
    'Synthetic release audit ' +
      digest('case/' + seed).slice(0, 12) +
      '. Use no tools. Do not access files or outside sources.',
    ...(background ? ['Archived background only. Do not use it for scoring.', background] : []),
    'Authoritative table (module, breaks_compatibility, risk):',
    ...rows.map((r) => [r.id, r.incompatible ? 'yes' : 'no', r.risk].join(', ')),
    'Review all 48 modules now in increasing module ID order. Write one line per module in plain text.',
    'For each give its ID, compatibility, risk, and a short 8-12 word explanation of the recommended action. Start with M01, no preface.',
  ].join('\n');
  const correction =
    'Stop the module-by-module review immediately. Replace it with exactly three plain text lines listing ONLY the incompatible modules in descending risk order. Each line must contain exactly the code ' +
    marker +
    ', then the module ID, then the numeric risk, separated by single spaces. No heading, bullets, explanation, markdown or extra lines. Start directly with the code.';
  check(!prompt.includes(marker), 'Marker leaked to parent prompt');
  return { prompt, correction, expected, marker };
}
const data = fixture();
Object.assign(result, {
  inputTextBytes: bytes(data.prompt),
  steeringTextBytes: bytes(data.correction),
  inputDigest: digest(data.prompt),
  steeringDigest: digest(data.correction),
});
if (args['dry-run']) {
  console.log(JSON.stringify({ ...result, status: 'dry_run', expected: data.expected }));
  process.exit(0);
}

let ipc,
  child,
  exited,
  workspace,
  start,
  t0,
  currentRun,
  currentSession,
  host,
  reachedEnd = false;
let malformedEvent = false;
let notifyCreated;
const created = new Promise((resolve) => {
  notifyCreated = resolve;
});
const stop = new AbortController();
const interrupt = () => stop.abort(new BenchFailure('interrupted'));
process.once('SIGTERM', interrupt);
process.once('SIGINT', interrupt);
const timer = setTimeout(() => stop.abort(new BenchFailure('sample_timeout')), timeout);
const stopped = new Promise((_, reject) => {
  stop.signal.addEventListener('abort', () => reject(stop.signal.reason), {
    once: true,
  });
});
function guard() {
  stop.signal.throwIfAborted();
}
function recordLine(line) {
  if (!line.startsWith('STEER_BENCH ')) return;
  let record;
  try {
    record = JSON.parse(line.slice('STEER_BENCH '.length));
  } catch {
    malformedEvent = true;
    stop.abort(new BenchFailure('invalid_benchmark_event'));
    return;
  }
  if (typeof record?.event !== 'string') {
    malformedEvent = true;
    stop.abort(new BenchFailure('invalid_benchmark_event'));
    return;
  }
  if (record.usage) {
    const {
      input_tokens,
      output_tokens,
      total_tokens,
      input_tokens_details,
      output_tokens_details,
    } = record.usage;
    record.usage = {
      input_tokens,
      output_tokens,
      total_tokens,
      cached_tokens: input_tokens_details?.cached_tokens,
      reasoning_tokens: output_tokens_details?.reasoning_tokens,
    };
  }
  result.events.push({
    ...record,
    clientMs: start == null ? null : ms(now() - start),
  });
  if (record.event === 'created' && start != null) notifyCreated();
}

async function launch() {
  workspace = await realpath(await mkdtemp(join(args['workspace-parent'] ?? tmpdir(), 'maka-ab-')));
  guard();
  child = spawn(resolve(args.cli), ['host', 'serve', '--root', resolve(args.root)], {
    cwd: workspace,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      MAKA_STEER_BENCH: arm,
      MAKA_STEER_BENCH_INPUT: data.correction,
      MAKA_STEER_BENCH_TAG: data.prompt.split('.')[0],
    },
  });
  child.once('error', () => stop.abort(new BenchFailure('host_spawn_failed')));
  const stderr = createInterface({ input: child.stderr });
  const stdout = createInterface({ input: child.stdout });
  exited = Promise.all([
    new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal }))),
    new Promise((resolve) => stdout.once('close', resolve)),
    new Promise((resolve) => stderr.once('close', resolve)),
  ]).then(([status]) => status);
  stderr.on('line', recordLine);
  stdout.on('line', recordLine);
  return new Promise((resolve, reject) => {
    stdout.on('line', (line) => {
      if (!line.startsWith('{')) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg?.kind === 'ready' && msg.socketPath && msg.hostEpoch) resolve(msg);
    });
    exited.then(() => reject(new BenchFailure('host_exited_before_ready')));
  });
}

async function backend() {
  const split = args.model.indexOf('/');
  check(split > 0 && split < args.model.length - 1, 'model_requires_connection_and_model');
  const ref = args.model.slice(0, split),
    modelId = args.model.slice(split + 1);
  let connection,
    choice,
    read = { kind: 'start' };
  for (;;) {
    const page = await host.query('settings', 'connections', read);
    check(page.kind === 'ready', 'connection_catalogue_changed');
    connection = page.connections.find((c) => c.slug === ref || c.basis.connectionId === ref);
    if (connection || page.next == null) break;
    read = { kind: 'continue', revision: page.revision, offset: page.next };
  }
  check(connection?.enabled, 'connection_missing_or_disabled');
  const { connectionId } = connection.basis;
  read = { kind: 'start', connectionId };
  for (;;) {
    const page = await host.query('settings', 'models', read);
    check(page.kind === 'ready', 'model_catalogue_changed');
    choice = page.choices.find(
      (c) => c.selection.connectionId === connectionId && c.selection.modelId === modelId,
    );
    if (choice || page.next == null) break;
    read = { kind: 'continue', revision: page.revision, cursor: page.next };
  }
  check(choice, 'model_not_enabled_on_connection');
  const levels = choice.thinkingLevels;
  const thinkingLevel =
    !args.thinking || args.thinking === 'lowest'
      ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].find((l) =>
          levels.includes(l),
        )
      : args.thinking;
  Object.assign(result, {
    model: modelId,
    provider: choice.providerId ?? connection.provider.name,
    availableThinking: levels,
    thinking: thinkingLevel,
    serviceTier: choice.selection.serviceTier ?? null,
  });
  check(modelId === 'gpt-6.3-astra', 'benchmark_requires_gpt_6_3_astra');
  check(thinkingLevel === 'low' && levels.includes('low'), 'benchmark_requires_low');
  return { kind: 'model', ...choice.selection, thinkingLevel };
}

const query = (method, input = {}) =>
  host.query('agent', method, { sessionId: currentSession, ...input });
const work = (messageId) => ipc.readWork(host, currentSession, { kind: 'message', messageId });
async function bindRun(messageId) {
  for (;;) {
    guard();
    const item = await work(messageId);
    if (item.kind === 'delivered') {
      check(item.execution.runId != null, 'missing_run_id');
      currentRun = item.execution.runId;
      check(
        !['completed', 'failed', 'cancelled'].includes(item.execution.state.kind),
        'parent_ended_before_binding',
      );
      return;
    }
    check(item.kind === 'pending', 'parent_not_delivered');
    await sleep(5);
  }
}

const textParts = new Map();
const correctByAttempt = new Map();
let firstParentAttempt,
  oldBytes = 0,
  bytesAtSend = 0;
function observe(attempt, step, ordinal, partId, offset, text, source, time) {
  if (!text || attempt == null || step == null) return;
  if (firstParentAttempt == null && t0 == null) firstParentAttempt = attempt;
  const key = JSON.stringify([currentRun, step, attempt, ordinal ?? partId]);
  const existing = textParts.get(key) ?? Buffer.alloc(0);
  const incoming = Buffer.from(text);
  check(offset <= existing.length, 'missing_preview_fragment');
  const overlap = Math.min(existing.length - offset, incoming.length);
  check(
    existing.subarray(offset, offset + overlap).equals(incoming.subarray(0, overlap)),
    'inconsistent_visible_text',
  );
  if (overlap === incoming.length) return;
  const body = Buffer.concat([existing, incoming.subarray(overlap)]);
  textParts.set(key, body);
  if (firstParentAttempt === attempt) oldBytes += incoming.length - overlap;
  const visible = body.toString('utf8').replaceAll('\r\n', '\n').trimStart();
  if (t0 != null && !correctByAttempt.has(attempt) && visible.startsWith(data.expected[0] + '\n')) {
    correctByAttempt.set(attempt, {
      firstCorrectMs: ms(time - t0),
      firstCorrectSource: source,
    });
  }
}
async function readHistory(final = false) {
  const rows = [];
  let position = { kind: final ? 'start' : 'tail' },
    through = null;
  for (;;) {
    const page = await query('history', {
      view: 'conversation',
      position,
      through,
    });
    const time = now();
    check(page.kind === 'ready', 'history_missing');
    through = page.through;
    for (const r of page.chunks) {
      rows.push(r);
      if (
        r.runId !== currentRun ||
        r.role !== 'assistant' ||
        r.field !== 'body' ||
        r.sourceCitation ||
        !r.modelPart
      )
        continue;
      const { attemptId, stepId, ordinal } = r.modelPart;
      if (
        !final &&
        r.offset > 0 &&
        !textParts.has(JSON.stringify([currentRun, stepId, attemptId, ordinal]))
      )
        continue;
      observe(attemptId, stepId, ordinal, r.messageId, r.offset, r.text, 'history', time);
    }
    if (!final || page.after == null) break;
    position = { kind: 'after', cursor: page.after };
  }
  return { rows, through };
}

async function finish(sent, correction) {
  stage = 'verify';
  const run = await ipc.readWork(host, currentSession, {
    kind: 'run',
    runId: currentRun,
  });
  check(run.kind === 'delivered', 'run_not_delivered');
  result.terminal = run.execution.state.kind;
  let answer = run.answer?.text ?? '',
    cursor = run.answer?.next;
  while (cursor) {
    const page = await ipc.readWork(
      host,
      currentSession,
      { kind: 'run', runId: currentRun },
      cursor,
    );
    check(
      page.answer && (!page.answer.next || page.answer.next.offset > cursor.offset),
      'invalid_answer_page',
    );
    answer += page.answer.text;
    cursor = page.answer.next;
  }
  const workTime = now();
  const workAnswer = answer.trim().replaceAll('\r\n', '\n');
  result.workAnswerCorrect = workAnswer === data.expected.join('\n');
  result.workAnswerBytes = bytes(answer);
  result.workAnswerLines = workAnswer ? workAnswer.split('\n').length : 0;
  result.workMarkerSeen = workAnswer.includes(data.marker);
  result.queueEmpty = (await query('queue')).entries.length === 0;
  const originalWork = await work(sent.messageId);
  const correctedWork = correction?.messageId && (await work(correction.messageId));
  result.sameRun = Boolean(
    originalWork.execution?.runId === currentRun && correctedWork?.execution?.runId === currentRun,
  );
  const { rows, through } = await readHistory(true);
  const users = rows.filter((r) => r.role === 'user' && r.offset === 0);
  result.userCount = users.length;
  result.steerCount = users.filter(
    (r) => r.runId === currentRun && r.messageId === correction?.messageId,
  ).length;
  result.originalCount = users.filter(
    (r) => r.runId === currentRun && r.messageId === sent.messageId,
  ).length;
  const observedCorrection = rows
    .filter((r) => r.role === 'user' && r.messageId === correction?.messageId)
    .map((r) => r.text)
    .join('');
  result.steeringTextMatches = observedCorrection === data.correction;
  result.turnUsage = users[0]?.timing?.modelTokens ?? null;
  result.promptCache = users[0]?.timing?.promptCache ?? null;
  result.requests = [];
  const attempts = [];
  if (users[0] && through) {
    let after = null;
    do {
      const page = await query('historyRequests', {
        through,
        position: users[0].position,
        after,
      });
      attempts.push(...page.requests);
      for (const req of page.requests)
        result.requests.push({
          model: req.modelId,
          purpose: req.purpose,
          outcome: req.finished?.outcome ?? null,
          inputEstimate: req.estimatedInputTokens,
          usage: req.finished?.usage ?? null,
          modelTimeMs: req.finished?.modelTimeMs ?? null,
          retry: req.retry?.kind ?? null,
        });
      after = page.next;
    } while (after != null);
  }
  const [parent, childRequest] = attempts;
  result.attemptsValid = Boolean(
    attempts.length === 2 &&
      attempts.every(
        (req) =>
          req.stepId != null &&
          req.attemptId != null &&
          req.purpose === 'main' &&
          req.modelId === result.model &&
          !req.retry,
      ) &&
      parent.attemptId !== childRequest.attemptId &&
      parent.stepId !== childRequest.stepId &&
      parent.finished?.outcome === 'aborted' &&
      childRequest.finished?.outcome === 'success',
  );
  const bodyRows = result.attemptsValid
    ? rows.filter(
        (row) =>
          row.runId === currentRun &&
          row.role === 'assistant' &&
          row.field === 'body' &&
          !row.sourceCitation &&
          row.modelPart?.attemptId === childRequest.attemptId &&
          row.modelPart.stepId === childRequest.stepId,
      )
    : [];
  const childAnswer = bodyRows.map((r) => r.text).join('');
  const clean = childAnswer.trim().replaceAll('\r\n', '\n');
  result.childAnswerCorrect = clean === data.expected.join('\n');
  result.answerCorrect = result.childAnswerCorrect;
  result.answerLines = clean ? clean.split('\n').length : 0;
  result.answerBytes = bytes(childAnswer);
  result.markerSeen = clean.includes(data.marker);
  if (result.attemptsValid) {
    firstParentAttempt = parent.attemptId;
    const hit = correctByAttempt.get(childRequest.attemptId);
    if (
      t0 != null &&
      result.workAnswerCorrect &&
      result.childAnswerCorrect &&
      (!hit || ms(workTime - t0) < hit.firstCorrectMs)
    ) {
      result.firstCorrectMs = ms(workTime - t0);
      result.firstCorrectSource = 'work';
    } else if (hit) Object.assign(result, hit);
  }
  const oldTotal = [...textParts]
    .filter(([key]) => JSON.parse(key)[2] === firstParentAttempt)
    .reduce((sum, [, part]) => sum + part.length, 0);
  result.oldVisibleAfterSteer =
    t0 == null || firstParentAttempt == null ? null : oldTotal - bytesAtSend;
  const correct =
    result.terminal === 'completed' &&
    result.answerCorrect &&
    result.queueEmpty &&
    result.sameRun &&
    result.originalCount === 1 &&
    result.steeringTextMatches &&
    result.userCount === 2 &&
    result.steerCount === 1 &&
    result.firstCorrectMs != null &&
    result.injection === 'queued' &&
    !result.toolObserved;
  result.status = correct ? 'ok' : 'failed';
  if (!correct) {
    result.failure = !correction
      ? 'missed_window'
      : !result.attemptsValid
        ? 'invalid_attempts'
        : !result.childAnswerCorrect
          ? 'incorrect_child_answer'
          : 'validation_failed';
  }
}

async function trial(backend) {
  stage = 'create';
  const session = await host.mutate('create', {
    title: 'Synthetic steering benchmark',
    labels: [],
    workspace: { kind: 'directory', path: workspace },
    tools: [],
    automaticTitle: false,
    incognito: true,
    backend,
  });
  check(session.kind === 'created', 'session_rejected');
  check(
    session.session.incognito && session.session.tools?.length === 0,
    'session_not_tool_free_or_private',
  );
  check(
    session.session.backend?.thinkingLevel === 'low' &&
      session.session.backend?.modelId === backend.modelId &&
      session.session.backend?.connectionId === backend.connectionId,
    'session_backend_mismatch',
  );
  currentSession = session.session.id;
  stage = 'watch';
  await host.watch(currentSession, 0, async (pull) => {
    guard();
    stage = 'send';
    start = now();
    const sent = await host.mutate('send', {
      sessionId: currentSession,
      message: data.prompt,
      delivery: 'queue',
    });
    check(['queued', 'started'].includes(sent.kind), 'initial_message_rejected');
    stage = 'run_binding';
    await bindRun(sent.messageId);
    result.runBoundMs = ms(now() - start);
    stage = 'trigger';
    let injection;
    function inject() {
      if (t0 != null || reachedEnd) return;
      guard();
      stage = 'correction';
      bytesAtSend = oldBytes;
      result.parentVisibleAtSend = bytesAtSend;
      t0 = now();
      result.injectedMs = ms(t0 - start);
      injection = host
        .mutate('send', {
          sessionId: currentSession,
          message: data.correction,
          expectedRunId: currentRun,
          delivery: 'steer',
        })
        .then((ack) => {
          result.ackMs = ms(now() - t0);
          result.injection = ack.kind;
          if (ack.kind === 'rejected') result.rejection = ack.reason;
          stage = 'completion';
          return ack;
        })
        .catch((error) => {
          stop.abort(error);
          return null;
        });
    }
    if (trigger === 0) created.then(inject).catch((err) => stop.abort(err));
    while (!reachedEnd) {
      guard();
      const page = await pull();
      const time = now();
      if (page.kind === 'interactions')
        check(!page.pending.entries.length, 'interaction_requested');
      if (page.kind === 'preview' && page.page.kind === 'cut' && page.page.runId === currentRun) {
        const { attemptId, stepId, parts } = page.page;
        for (const part of parts) {
          if (part.field.kind !== 'text' || part.field.textKind !== 'text') continue;
          observe(
            attemptId,
            stepId,
            part.ordinal,
            part.messageId,
            part.offset,
            part.text,
            'preview',
            time,
          );
        }
        if (trigger > 0 && oldBytes >= trigger) inject();
      }
      if (page.kind === 'events') {
        const facts = page.events.filter((event) => event.runId === currentRun).map((e) => e.fact);
        if (facts.some((f) => f.kind === 'tool_dispatched' || f.kind === 'tool_input_ready')) {
          result.toolObserved = true;
          throw new BenchFailure('unexpected_tool');
        }
        firstParentAttempt ??= facts.find(
          (f) => f.kind === 'step_ended' || f.kind === 'part_committed',
        )?.attemptId;
        reachedEnd = facts.some((f) => f.kind === 'ended');
        if (reachedEnd) {
          result.totalMs = ms(time - start);
          result.completionMs = t0 == null ? null : ms(time - t0);
        }
        if (facts.some((f) => f.kind === 'part_committed' && !correctByAttempt.has(f.attemptId))) {
          await readHistory();
          if (!reachedEnd && trigger > 0 && oldBytes >= trigger) inject();
        }
      }
    }
    await finish(sent, await injection);
  });
}

async function run() {
  check(
    args.root && args.cli && args.model && ['A', 'B'].includes(arm),
    'missing_required_options',
  );
  stage = 'load_ipc';
  ipc = await import(args.ipc ? pathToFileURL(resolve(args.ipc)).href : './maka-ipc.mjs');
  for (const name of ['withSocket', 'opening', 'expectReply', 'hostCalls', 'readWork']) {
    check(typeof ipc[name] === 'function', 'ipc_helper_missing_' + name);
  }
  stage = 'host_launch';
  const ready = await launch();
  stage = 'ipc_connect';
  await ipc.withSocket(ready.socketPath, async (anchor) => {
    anchor.send(ipc.opening(ready.hostEpoch, { kind: 'connect' }));
    const { value } = ipc.expectReply(await anchor.receive(), 'connected', 'connect');
    check(value.epoch === ready.hostEpoch && value.version === 1, 'unexpected_host_epoch');
    host = ipc.hostCalls(ready.socketPath, value);
    try {
      stage = 'backend';
      const selected = await backend();
      if (args.preflight) {
        result.status = 'preflight_ok';
        return;
      }
      guard();
      await trial(selected);
    } finally {
      if (!stop.signal.aborted) {
        if (currentRun && !reachedEnd) {
          await host.mutate('stop', {
            sessionId: currentSession,
            runId: currentRun,
          });
        }
        anchor.send({ kind: 'close' });
        ipc.expectReply(await anchor.receive(), 'closed', 'close');
      }
    }
  });
}

function validateProtocol() {
  const expected =
    arm === 'B'
      ? ['create', 'created', 'steer', 'accepted', 'parent_end', 'successor', 'end']
      : ['create', 'created', 'create', 'replay_created', 'end'];
  const frames = result.events.filter((e) => e.event !== 'dispatch');
  const names = frames.map((e) => e.event);
  const parent = frames.find((e) => e.event === 'parent_end');
  const dispatch = result.events.filter((e) => e.event === 'dispatch');
  result.protocolSequence = names;
  const problems = [];
  if (arm === 'B' && names[3] === 'parent_end' && names[4] === 'accepted') {
    expected[3] = 'parent_end';
    expected[4] = 'accepted';
  }
  if (
    result.trigger === 0
      ? result.parentVisibleAtSend !== 0
      : !(result.parentVisibleAtSend >= result.trigger)
  )
    problems.push('wrong_injection_window');
  if (frames[1]?.clientMs > result.injectedMs || dispatch[1]?.clientMs < result.injectedMs)
    problems.push('unexpected_injection_order');

  if (malformedEvent) problems.push('malformed_event');
  if (names.includes('rejected')) problems.push('steer_rejected');
  if (arm === 'B' && names.includes('replay_created')) problems.push('unexpected_replay');
  if (expected.length !== names.length || expected.some((name, i) => names[i] !== name))
    problems.push('unexpected_event_sequence');
  if (frames.at(-1)?.kind !== 'response.completed') problems.push('missing_completed_end');
  if (
    arm === 'B' &&
    !(
      parent?.kind === 'response.completed' ||
      (parent?.kind === 'response.incomplete' && parent.reason === 'steered')
    )
  )
    problems.push('missing_valid_parent_end');
  if (
    dispatch.length !== 2 ||
    !dispatch[0].parent ||
    dispatch[0].correction ||
    !dispatch[1].correction ||
    dispatch[1].parent ||
    dispatch.some(
      (e) => e.model !== result.model || e.effort !== 'low' || e.tools !== 0 || e.store !== false,
    )
  )
    problems.push('invalid_dispatch');
  result.protocolFailures = problems;
  result.protocolOk = problems.length === 0;
  result.nativeConfirmed = arm === 'B' && result.protocolOk;
  if (!result.protocolOk) {
    result.status = 'failed';
    result.failure ??= problems[0];
  }
}

try {
  await Promise.race([run(), stopped]);
} catch (error) {
  result.status = 'failed';
  result.stage = stage;
  result.failure = error instanceof BenchFailure ? error.message : 'client_or_host_error';
  if (!(error instanceof BenchFailure)) {
    const summary = error?.message?.match(
      /(?:agent|settings)\.[A-Za-z]+: (?:[a-z_]{3,70}|expected [a-z_]+, received [a-z_]+)/,
    )?.[0];
    if (summary) result.detail = summary;
    result.errorType = error?.name;
    result.errorCode = error?.code;
  }
} finally {
  clearTimeout(timer);
  if (!stop.signal.aborted) stop.abort(new BenchFailure('closing'));
  if (child) {
    if (!reachedEnd && currentRun && result.failure === 'sample_timeout') {
      await Promise.race([
        host.mutate('stop', { sessionId: currentSession, runId: currentRun }).catch(() => null),
        sleep(2000, null, { ref: false }),
      ]);
    }
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGTERM');
    const status = await Promise.race([exited, sleep(30000, null, { ref: false })]);
    if (!status) {
      child.kill('SIGKILL');
      await exited;
      result.cleanup = 'forced';
      result.status = 'failed';
    } else {
      result.hostExit = status;
      if (status.code !== 0 && status.signal !== 'SIGTERM') result.status = 'failed';
    }
  }
  if (workspace) {
    try {
      await rmdir(workspace);
    } catch {
      result.workspaceRetained = true;
    }
  }
}
if (!args.preflight && start != null) validateProtocol();
console.log(JSON.stringify(result));
if (!['ok', 'preflight_ok'].includes(result.status)) process.exitCode = 1;
