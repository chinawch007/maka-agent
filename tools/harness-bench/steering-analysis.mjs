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

import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const arms = ['A', 'B'];
const validTime = (n) => Number.isFinite(n) && n >= 0;
const bytes = (n) => Number.isSafeInteger(n) && n > 0;
const round = (n) => Math.round(n * 1e3) / 1e3;
const rate = (n, d) => (d ? round(n / d) : null);
function median(xs) {
  const a = xs.filter(Number.isFinite).sort((a, b) => a - b);
  const i = Math.floor(a.length / 2);
  return a.length ? round((a[i] + a[a.length - 1 - i]) / 2) : null;
}
const med = (rows, f) => median(rows.map(f));
const count = (rows, test) => rows.filter(test).length;
const counts = (rows) =>
  Object.fromEntries([...new Set(rows)].sort().map((k) => [k, count(rows, (x) => x === k)]));
const settings = [
  'padding',
  'inputDigest',
  'steeringDigest',
  'inputTextBytes',
  'steeringTextBytes',
  'model',
  'provider',
  'thinking',
  'serviceTier',
];
const modes = new Set(['ok', 'failed']);
const digest = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

function identify(r, planned) {
  if (
    r == null ||
    !['short', 'long'].includes(r.size) ||
    !Number.isSafeInteger(r.trigger) ||
    r.trigger < 0 ||
    typeof r.seed !== 'string' ||
    !/^[a-zA-Z0-9._-]{1,96}$/.test(r.seed) ||
    (!arms.includes(r.arm) && !(planned && r.arm === undefined))
  )
    return null;
  return r.size + '/' + r.trigger;
}
function mismatch(a, b) {
  if (!a || !b) return [];
  return settings.filter((k) => Object.hasOwn(a, k) && Object.hasOwn(b, k) && a[k] !== b[k]);
}

function evaluate(r) {
  const failures = new Set();
  const require = (ok, reason) => {
    if (!ok) failures.add(reason);
  };
  const B = r.arm === 'B';
  const es = Array.isArray(r.events) ? r.events.filter((e) => typeof e?.event === 'string') : [];
  const of = (name) => es.filter((e) => e.event === name);
  const [d0, d1] = of('dispatch');
  const [initial, replay] = of('create');
  const [parent] = of('created');
  const [steer] = of('steer');
  const [accepted] = of('accepted');
  const [ended] = of('parent_end');
  const [next] = of(B ? 'successor' : 'replay_created');
  const [end] = of('end');
  const sent = B ? steer : replay;
  const t0 = r.injectedMs;
  const inOrder = (...events) =>
    events.every((e, i) => e && (!i || es.indexOf(e) > es.indexOf(events[i - 1])));
  const ackAndEnd = inOrder(steer, accepted, next) && inOrder(steer, ended, next);
  const nativeEnd =
    ended?.kind === 'response.completed' ||
    (ended?.kind === 'response.incomplete' && ended.reason === 'steered');
  const uniqueWire =
    of('create').length === (B ? 1 : 2) &&
    ['steer', 'accepted', 'parent_end', 'successor'].every((k) => of(k).length === Number(B)) &&
    of('replay_created').length === Number(!B) &&
    of('created').length === 1 &&
    of('rejected').length === 0 &&
    of('dispatch').length === 2;
  const settingsMatch =
    r.model === 'gpt-6.3-astra' &&
    r.thinking === 'low' &&
    typeof r.provider === 'string' &&
    r.provider.length > 0 &&
    d0?.parent === true &&
    d0.correction === false &&
    d1?.parent === false &&
    d1.correction === true &&
    [d0, d1].every(
      (d) => d.tools === 0 && d.store === false && d.model === r.model && d.effort === r.thinking,
    );
  const hit =
    uniqueWire &&
    settingsMatch &&
    inOrder(d0, initial, parent, d1, sent, next) &&
    (!B || (ackAndEnd && nativeEnd));
  require(settingsMatch, 'model_or_dispatch');
  require(hit, 'wire_evidence');
  require(of('end').length === 1 &&
    end.kind === 'response.completed' &&
    inOrder(next, end), 'terminal_evidence');
  require(Array.isArray(r.events) &&
    es.length === r.events.length &&
    es.every(
      (e, i) => validTime(e.clientMs) && (!i || e.clientMs >= es[i - 1].clientMs),
    ), 'event_clock');
  require(bytes(sent?.bytes) && bytes(initial?.bytes), 'wire_bytes');
  require(digest(r.inputDigest) &&
    digest(r.steeringDigest) &&
    bytes(r.inputTextBytes) &&
    bytes(r.steeringTextBytes) &&
    Number.isSafeInteger(r.padding) &&
    r.padding >= 0, 'fixture');
  require(r.injection === 'queued' &&
    validTime(t0) &&
    parent?.clientMs <= t0 &&
    d1?.clientMs >= t0 &&
    Number.isSafeInteger(r.parentVisibleAtSend) &&
    (r.trigger === 0
      ? r.parentVisibleAtSend === 0
      : r.parentVisibleAtSend >= r.trigger), 'injection_window');
  require([r.ackMs, r.firstCorrectMs, r.completionMs, r.totalMs].every(validTime) &&
    Math.abs(t0 + r.completionMs - r.totalMs) <= 0.025, 'timings');
  require(r.answerCorrect === true &&
    r.terminal === 'completed' &&
    r.sameRun === true &&
    r.steeringTextMatches === true &&
    r.queueEmpty === true &&
    r.originalCount === 1 &&
    r.userCount === 2 &&
    r.steerCount === 1 &&
    !r.toolObserved, 'verification');
  require(r.status === 'ok' &&
    !r.failure &&
    r.cleanup !== 'forced' &&
    (!r.hostExit || r.hostExit.code === 0 || r.hostExit.signal === 'SIGTERM'), 'trial_failed');

  const stages = () => ({
    injectionToQueueAck: r.ackMs,
    injectionToCorrectionDispatch: d1.clientMs - t0,
    ...(B
      ? {
          dispatchToSteerBeforeSend: steer.clientMs - d1.clientMs,
          steerBeforeSendToAccepted: accepted.clientMs - steer.clientMs,
          steerBeforeSendToParentEnd: ended.clientMs - steer.clientMs,
          acceptedAndParentEndToSuccessor:
            next.clientMs - Math.max(ended.clientMs, accepted.clientMs),
        }
      : {
          dispatchToCreateAfterSend: replay.clientMs - d1.clientMs,
          createAfterSendToReplayCreated: next.clientMs - replay.clientMs,
        }),
    injectionToChildCreated: next.clientMs - t0,
    childCreatedToFirstCorrect: r.firstCorrectMs - (next.clientMs - t0),
    injectionToChildEnd: end.clientMs - t0,
    childEndToRunEnd: r.completionMs - (end.clientMs - t0),
  });
  return { r, hit, failures, sent, initial, parent, next, ended, stages };
}

function armStats(slots, planned) {
  const observed = slots.filter((x) => x.r);
  const valid = observed.filter((x) => x.failures.size === 0);
  const rows = valid.map((x) => x.r);
  const stages = valid.map((x) => x.stages());
  const correct = count(observed, (x) => x.r.answerCorrect === true);
  const oldBytes = rows.map((r) => r.oldVisibleAfterSteer).filter(validTime);
  return {
    planned,
    observed: observed.length,
    missing: planned - slots.length + count(slots, (x) => x.failures.has('missing')),
    duplicates: count(slots, (x) => x.failures.has('duplicate')),
    queued: count(observed, (x) => x.r.injection === 'queued'),
    protocolHits: count(observed, (x) => x.hit),
    answerCorrect: correct,
    answerCorrectRate: rate(correct, planned),
    validSuccess: valid.length,
    successRate: rate(valid.length, planned),
    exclusionCounts: counts(
      slots.flatMap((x) => [...x.failures]).concat(Array(planned - slots.length).fill('missing')),
    ),
    failureCounts: counts(
      observed.filter((x) => x.r.status === 'failed').map((x) => x.r.failure || 'unknown'),
    ),
    firstCorrectMedianMs: med(rows, (r) => r.firstCorrectMs),
    completionMedianMs: med(rows, (r) => r.completionMs),
    totalMedianMs: med(rows, (r) => r.totalMs),
    initialUploadMedianBytes: med(valid, (x) => x.initial.bytes),
    extraUploadMedianBytes: med(valid, (x) => x.sent.bytes),
    oldVisibleAfterSteerMedianBytes: median(oldBytes),
    oldVisibleCount: oldBytes.length,
    stageMedianMs: Object.fromEntries(
      Object.keys(stages[0] ?? {}).map((k) => [k, med(stages, (s) => s[k])]),
    ),
    parentEnds: counts(valid.filter((x) => x.ended).map((x) => x.ended.reason ?? x.ended.kind)),
    firstCorrectSources: counts(rows.map((r) => r.firstCorrectSource ?? 'unspecified')),
    reportedModels: counts(valid.map((x) => x.next.model ?? 'unspecified')),
    completeTurnUsage: count(rows, (r) => r.turnUsage != null),
  };
}

function paired(rows, f) {
  const diff = rows.map(({ A, B }) => round(f(A) - f(B)));
  const wins = count(diff, (d) => d > 0);
  return {
    n: rows.length,
    medianA: med(rows, (x) => f(x.A)),
    medianB: med(rows, (x) => f(x.B)),
    medianAMinusB: median(diff),
    B_wins: wins,
    ties: count(diff, (d) => d === 0),
    B_winRate: rate(wins, rows.length),
  };
}

function analyze(records, plan, perCell) {
  const cells = new Map();
  const warnings = [];
  const add = (r, planned, line) => {
    const key = identify(r, planned);
    if (!key) {
      if (planned) throw new Error('Invalid plan at ' + line);
      warnings.push({ line, reason: 'invalid_identity' });
      return;
    }
    if (plan && !planned && !cells.get(key)?.pairs.has(r.seed)) {
      warnings.push({ line, reason: 'not_in_plan' });
      return;
    }
    if (!cells.has(key)) cells.set(key, { size: r.size, trigger: r.trigger, pairs: new Map() });
    const cell = cells.get(key);
    if (!cell.pairs.has(r.seed)) cell.pairs.set(r.seed, { A: [], B: [], plan: new Map() });
    const pair = cell.pairs.get(r.seed);
    if (planned) {
      for (const arm of r.arm ? [r.arm] : arms) {
        if (pair.plan.has(arm)) throw new Error('Duplicate plan at ' + line);
        pair.plan.set(arm, r);
      }
    } else pair[r.arm].push(r);
  };
  if (plan) for (const { row, line } of plan) add(row, true, line);
  for (const { row, line } of records) {
    if (!modes.has(row?.status)) {
      if (['dry_run', 'preflight_ok'].includes(row?.status)) {
        warnings.push({ line, reason: 'not_trial' });
        continue;
      }
      warnings.push({ line, reason: 'invalid_status_or_json' });
    }
    add(row, false, line);
  }
  const groups = [];
  const sorted = [...cells.values()].sort((a, b) =>
    a.size === b.size ? a.trigger - b.trigger : a.size === 'short' ? -1 : 1,
  );
  for (const { size, trigger, pairs } of sorted) {
    const planned = perCell ?? pairs.size;
    if (pairs.size > planned)
      throw new Error('More unique seeds than planned for ' + size + '/' + trigger);
    const all = [];
    const excluded = [];
    for (const [seed, p] of pairs) {
      const row = {};
      for (const arm of arms) {
        const rr = p[arm];
        row[arm] =
          rr.length === 1
            ? evaluate(rr[0])
            : { failures: new Set([rr.length ? 'duplicate' : 'missing']) };
        if (rr.length === 1 && mismatch(rr[0], p.plan.get(arm)).length)
          row[arm].failures.add('plan_mismatch');
      }
      const { A, B } = row;
      const differences = mismatch(A.r, B.r);
      for (const k of ['parent', 'next']) {
        if (A[k]?.model && B[k]?.model && A[k].model !== B[k].model) differences.push(k + 'Model');
      }
      if (differences.length) for (const x of [A, B]) x.failures.add('pair_mismatch');
      if (A.failures.size || B.failures.size)
        excluded.push({
          seed,
          A: [...A.failures],
          B: [...B.failures],
          differences,
        });
      all.push(row);
    }
    const valid = all.filter(({ A, B }) => !A.failures.size && !B.failures.size);
    groups.push({
      size,
      trigger,
      plannedPairs: planned,
      unobservedSeeds: planned - pairs.size,
      A: armStats(
        all.map((x) => x.A),
        planned,
      ),
      B: armStats(
        all.map((x) => x.B),
        planned,
      ),
      paired: {
        valid: valid.length,
        excluded: planned - valid.length,
        firstCorrectMs: paired(valid, (x) => x.r.firstCorrectMs),
        completionMs: paired(valid, (x) => x.r.completionMs),
        extraUploadBytes: paired(valid, (x) => x.sent.bytes),
      },
      excluded,
    });
  }
  return {
    denominator: plan ? 'plan' : perCell ? 'pairs-per-observed-cell' : 'union-of-observed-seeds',
    units:
      'Rates 0..1. Positive A minus B favors B. Latencies use validated trials. Stages are client observations. A create follows write, B steer precedes write.',
    warnings,
    cells: groups,
  };
}

async function jsonl(files) {
  const rows = [];
  for (const file of files) {
    const input = file === '-' ? process.stdin : createReadStream(file);
    let i = 0;
    for await (const raw of createInterface({ input, crlfDelay: Infinity })) {
      ++i;
      if (!raw.trim()) continue;
      let row;
      try {
        row = JSON.parse(raw);
      } catch {
        row = null;
      }
      rows.push({ row, line: file + '#' + i });
    }
  }
  return rows;
}

function selfTest() {
  const sample = (arm, seed = 'case1') => {
    const B = arm === 'B';
    const model = 'gpt-6.3-astra';
    const dispatch = {
      event: 'dispatch',
      tools: 0,
      store: false,
      effort: 'low',
      model,
    };
    const events = [
      { ...dispatch, parent: true, correction: false, clientMs: 2 },
      { event: 'create', bytes: 5000, clientMs: 3 },
      { event: 'created', model, clientMs: 10 },
      { ...dispatch, parent: false, correction: true, clientMs: 24 },
      ...(B
        ? [
            { event: 'steer', bytes: 420, clientMs: 25 },
            { event: 'accepted', clientMs: 26 },
            {
              event: 'parent_end',
              kind: 'response.incomplete',
              reason: 'steered',
              clientMs: 28,
            },
            { event: 'successor', model, clientMs: 29 },
          ]
        : [
            { event: 'create', bytes: 5420, clientMs: 35 },
            { event: 'replay_created', model, clientMs: 40 },
          ]),
      { event: 'end', kind: 'response.completed', clientMs: B ? 60 : 80 },
    ];
    return {
      arm,
      size: 'short',
      trigger: 0,
      padding: 0,
      seed,
      events,
      model,
      thinking: 'low',
      provider: 'openai',
      status: 'ok',
      inputDigest: 'a'.repeat(64),
      steeringDigest: 'b'.repeat(64),
      inputTextBytes: 1200,
      steeringTextBytes: 350,
      terminal: 'completed',
      firstCorrectMs: B ? 20 : 30,
      injectedMs: 20,
      completionMs: B ? 45 : 65,
      totalMs: B ? 65 : 85,
      ackMs: 2,
      injection: 'queued',
      parentVisibleAtSend: 0,
      originalCount: 1,
      userCount: 2,
      steerCount: 1,
      answerCorrect: true,
      sameRun: true,
      queueEmpty: true,
      steeringTextMatches: true,
      firstCorrectSource: 'preview',
      hostExit: { code: 0, signal: null },
    };
  };
  const input = (rows) => rows.map((row, i) => ({ row, line: String(i + 1) }));
  const a = sample('A'),
    b = sample('B');
  const cell = (rows, n) => analyze(input(rows), null, n).cells[0];
  const c = cell([a, b]);
  assert.equal(c.A.validSuccess, 1);
  assert.equal(c.B.validSuccess, 1);
  assert.equal(c.paired.firstCorrectMs.medianAMinusB, 10);
  assert.equal(c.paired.firstCorrectMs.B_winRate, 1);
  assert.equal(c.paired.extraUploadBytes.medianAMinusB, 5000);
  assert.equal(c.B.stageMedianMs.acceptedAndParentEndToSuccessor, 1);
  assert.equal(c.A.oldVisibleAfterSteerMedianBytes, null);
  const failed = {
    ...sample('B', 'case2'),
    status: 'failed',
    failure: 'validation_failed',
    answerCorrect: false,
  };
  const c2 = cell([a, b, sample('A', 'case2'), failed, sample('A', 'case3')], 4);
  assert.equal(c2.paired.valid, 1);
  assert.equal(c2.B.missing, 2);
  assert.equal(c2.B.protocolHits, 2);
  assert.equal(c2.B.successRate, 0.25);
  assert.equal(c2.A.answerCorrectRate, 0.75);
  assert.equal(cell([a, b, b]).paired.valid, 0);
  assert.equal(cell([a, b, b]).B.validSuccess, 0);
  assert.equal(cell([a, { ...b, steeringDigest: 'c'.repeat(64) }]).paired.valid, 0);
  assert.equal(cell([a, { ...b, serviceTier: 'other' }, { ...a, seed: 'case2' }]).B.missing, 1);
  assert.equal(cell([a, { ...b, ackMs: null }]).B.validSuccess, 0);
  for (const e of b.events) {
    const bad = { ...b, events: b.events.filter((x) => x !== e) };
    assert.equal(cell([a, bad]).paired.valid, 0, e.event);
  }
  for (const e of a.events)
    assert.equal(cell([{ ...a, events: a.events.filter((x) => x !== e) }, b]).paired.valid, 0);
  assert.equal(cell([a, { ...b, events: [...b.events, b.events[4]] }]).B.protocolHits, 0);
  assert.equal(cell([a, { ...b, events: [...b.events, b.events[1]] }]).B.protocolHits, 0);
  const late = sample('B');
  late.events[5].clientMs = 28;
  late.events[6].clientMs = 26;
  late.events[6].kind = 'response.completed';
  late.events[6].reason = null;
  [late.events[5], late.events[6]] = [late.events[6], late.events[5]];
  assert.equal(cell([a, late]).paired.valid, 1);
  const p = input([
    { seed: 'case1', size: 'short', trigger: 0 },
    { seed: 'case1', size: 'long', trigger: 256 },
  ]);
  const empty = analyze(input([b, a, failed, null]), p);
  assert.equal(empty.cells.length, 2);
  assert.equal(empty.cells[1].A.missing, 1);
  assert.equal(empty.cells[1].paired.firstCorrectMs.B_winRate, null);
  assert.equal(empty.warnings[0].reason, 'not_in_plan');
  assert.throws(() => analyze([], p.concat(p)), /Duplicate plan/);
  assert.throws(() => cell([a, sample('A', 'case2')], 1), /More unique/);
  assert.equal(median([2, 10, 4, 3]), 3.5);
  assert.equal(median([]), null);
  console.log('Synthetic checks passed.');
}

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    plan: { type: 'string' },
    'pairs-per-cell': { type: 'string' },
    'self-test': { type: 'boolean' },
    help: { type: 'boolean' },
  },
});
if (options.help) {
  console.log(
    'node tools/harness-bench/steering-analysis.mjs [--plan pairs.jsonl] [--pairs-per-cell N] [results.jsonl ... | -]\nEach plan row requires size, trigger and seed. Omit arm for both. Results default to stdin. Use --self-test for synthetic validation.',
  );
} else if (options['self-test']) selfTest();
else {
  const n = options['pairs-per-cell'] === undefined ? undefined : Number(options['pairs-per-cell']);
  if (n !== undefined && (!bytes(n) || n > 1_000_000)) throw new Error('Invalid pairs per cell');
  const files = positionals.length ? positionals : ['-'];
  if (files.concat(options.plan).filter((f) => f === '-').length > 1)
    throw new Error('Cannot read stdin twice');
  const plan = options.plan ? await jsonl([options.plan]) : null;
  if (plan && !plan.length) throw new Error('Empty plan');
  const report = analyze(await jsonl(files), plan, n);
  console.log(JSON.stringify(report, null, 2));
  if (!report.cells.length) process.exitCode = 1;
}
