import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb, migrate } from '../server/db.js';
import { runDigest } from '../server/lib/digest.js';
import { createMailer } from '../server/lib/mailer.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('digestWindow uses IST midnight regardless of server timezone (UTC)', () => {
  // Run in a child process with TZ=UTC to match AWS Lambda's runtime timezone.
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { digestWindow } from './server/lib/digest.js';
       const w = digestWindow(new Date('2025-05-02T03:30:00.000Z')); // 2025-05-02 09:00 IST
       console.log(JSON.stringify({ ymd: w.ymd, start: w.start.toISOString(), end: w.end.toISOString() }));`,
    ],
    { cwd: ROOT, env: { ...process.env, TZ: 'UTC' }, encoding: 'utf8' },
  ).trim();

  const w = JSON.parse(out);
  assert.equal(w.ymd, '2025-05-01');
  // 2025-05-01 00:00:00.000 IST === 2025-04-30T18:30:00.000Z
  assert.equal(w.start, '2025-04-30T18:30:00.000Z');
  // 2025-05-01 23:59:59.999 IST === 2025-05-01T18:29:59.999Z
  assert.equal(w.end, '2025-05-01T18:29:59.999Z');
});

test('runDigest includes late-night IST leads and excludes adjacent days under TZ=UTC', () => {
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { openDb, migrate } from './server/db.js';
       import { runDigest } from './server/lib/digest.js';
       import { createMailer } from './server/lib/mailer.js';

       const db = openDb(':memory:');
       migrate(db);
       const insert = db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');
       // Boundary timestamps around 2025-05-01 IST (2025-04-30T18:30:00Z .. 2025-05-01T18:29:59.999Z)
       insert.run('Too early', 'early@mail.example', 'Hi', '2025-04-30T18:29:59.999Z');       // Apr 30 23:59:59.999 IST
       insert.run('Midnight IST', 'mid@mail.example', 'Hi', '2025-04-30T18:30:00.000Z');      // May 01 00:00:00.000 IST
       insert.run('Late night 2am', 'late@mail.example', 'Hi', '2025-04-30T20:45:00.000Z');   // May 01 02:15:00.000 IST
       insert.run('Before UTC mid', 'preutc@mail.example', 'Hi', '2025-04-30T23:59:59.999Z'); // May 01 05:29:59.999 IST
       insert.run('Daytime IST', 'day@mail.example', 'Hi', '2025-05-01T06:30:00.000Z');       // May 01 12:00:00.000 IST
       insert.run('End of day IST', 'eod@mail.example', 'Hi', '2025-05-01T18:29:59.999Z');    // May 01 23:59:59.999 IST
       insert.run('Next day IST', 'next@mail.example', 'Hi', '2025-05-01T18:30:00.000Z');     // May 02 00:00:00.000 IST

       const res = await runDigest(db, createMailer(db, { delayMs: 0 }), new Date('2025-05-02T03:30:00.000Z'));
       console.log(JSON.stringify({ date: res.date, count: res.count, names: res.leads.map(l => l.name) }));`,
    ],
    { cwd: ROOT, env: { ...process.env, TZ: 'UTC' }, encoding: 'utf8' },
  ).trim();

  const res = JSON.parse(out);
  assert.equal(res.date, '2025-05-01');
  assert.equal(res.count, 5);
  assert.deepEqual(res.names, [
    'Midnight IST',
    'Late night 2am',
    'Before UTC mid',
    'Daytime IST',
    'End of day IST',
  ]);
});

test('runDigest handles month and year rollover in IST', async () => {
  const db = openDb(':memory:');
  migrate(db);
  db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run(
    'New Year Eve Night',
    'nye@mail.example',
    'Hi',
    '2024-12-30T20:00:00.000Z', // 2024-12-31 01:30 IST
  );
  // 2025-01-01 09:00 IST
  const res = await runDigest(db, createMailer(db, { delayMs: 0 }), new Date('2025-01-01T03:30:00.000Z'));
  assert.equal(res.date, '2024-12-31');
  assert.equal(res.count, 1);
  assert.equal(res.leads[0].name, 'New Year Eve Night');
});
