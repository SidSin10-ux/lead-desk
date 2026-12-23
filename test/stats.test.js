import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    async request(path, { method = 'GET', body } = {}) {
      const res = await fetch(base + path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

test('leadsToday is shared across independent app instances backed by the same DB', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createMailer(db, { delayMs: 0 });

  // Simulate two separate Lambda instances hitting the same database.
  const instanceA = await listen(createApp({ db, mailer }));
  const instanceB = await listen(createApp({ db, mailer }));

  try {
    const createRes = await instanceA.request('/api/leads', {
      method: 'POST',
      body: { name: 'Aarav', email: 'aarav@mail.example', message: 'Need quote' },
    });
    assert.equal(createRes.status, 201);

    const statsA = await instanceA.request('/api/stats');
    const statsB = await instanceB.request('/api/stats');
    assert.equal(statsA.body.leadsToday, 1);
    assert.equal(statsB.body.leadsToday, 1);
  } finally {
    await instanceA.close();
    await instanceB.close();
  }
});

test('leadsToday reflects persisted leads after a cold start / restart', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const now = new Date('2025-05-02T04:00:00.000Z'); // 2025-05-02 09:30 IST

  const insert = db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');
  insert.run('Yesterday', 'y@mail.example', 'Hi', '2025-05-01T18:29:59.999Z');   // May 01 23:59:59.999 IST
  insert.run('Early today', 'e@mail.example', 'Hi', '2025-05-01T18:30:00.000Z'); // May 02 00:00:00.000 IST
  insert.run('Morning', 'm@mail.example', 'Hi', '2025-05-02T03:00:00.000Z');     // May 02 08:30:00.000 IST

  // Brand-new instance simulating a cold start after existing leads were stored.
  const freshInstance = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: () => now }));
  try {
    const stats = await freshInstance.request('/api/stats');
    assert.equal(stats.status, 200);
    assert.equal(stats.body.leadsToday, 2);
  } finally {
    await freshInstance.close();
  }
});

test('leadsToday resets to zero when the IST day rolls over without new submissions', async () => {
  const db = openDb(':memory:');
  migrate(db);
  let now = new Date('2025-05-01T18:00:00.000Z'); // 2025-05-01 23:30 IST

  db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run(
    'Late May 1',
    'late@mail.example',
    'Hi',
    '2025-05-01T17:59:00.000Z', // 2025-05-01 23:29 IST
  );

  const instance = await listen(createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: () => now }));
  try {
    assert.equal((await instance.request('/api/stats')).body.leadsToday, 1);

    // Advance past IST midnight (2025-05-02 00:00 IST === 2025-05-01T18:30:00.000Z).
    now = new Date('2025-05-01T18:30:00.000Z');
    assert.equal((await instance.request('/api/stats')).body.leadsToday, 0);
  } finally {
    await instance.close();
  }
});
