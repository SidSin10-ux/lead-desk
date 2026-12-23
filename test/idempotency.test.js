import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from './helpers.js';

test('repeated submissions with the same submission_id create one lead and send one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Rohan Desai',
      email: 'rohan@mail.example',
      message: 'Need pricing',
      submission_id: 'sub-repeat-1',
    };

    const first = await t.request('/api/leads', { method: 'POST', body: payload });
    const second = await t.request('/api/leads', { method: 'POST', body: payload });

    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(second.body.duplicate, true);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});

test('concurrent submissions with the same submission_id create one lead and send one email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Sara Reddy',
      email: 'sara@mail.example',
      message: 'Website redesign',
      submission_id: 'sub-concurrent-1',
    };

    const responses = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    const created = responses.filter((r) => r.status === 201);
    const duplicates = responses.filter((r) => r.status === 200);
    assert.equal(created.length, 1);
    assert.equal(duplicates.length, 4);
    for (const dup of duplicates) {
      assert.equal(dup.body.id, created[0].body.id);
    }

    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
    assert.equal((await t.request('/api/stats')).body.leadsToday, 1);
  } finally {
    await t.close();
  }
});

test('distinct submissions (different submission_id or omitted) are still allowed', async () => {
  const t = await startTestServer();
  try {
    const base = { name: 'Vikram', email: 'vikram@mail.example', message: 'Hello' };
    const r1 = await t.request('/api/leads', { method: 'POST', body: { ...base, submission_id: 'sub-a' } });
    const r2 = await t.request('/api/leads', { method: 'POST', body: { ...base, submission_id: 'sub-b' } });
    const r3 = await t.request('/api/leads', { method: 'POST', body: base });
    const r4 = await t.request('/api/leads', { method: 'POST', body: base });

    assert.deepEqual([r1.status, r2.status, r3.status, r4.status], [201, 201, 201, 201]);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 4);
  } finally {
    await t.close();
  }
});

test('database enforces uniqueness on non-null submission_id', async () => {
  const t = await startTestServer();
  try {
    t.db.prepare('INSERT INTO leads (name, email, message, submission_id) VALUES (?, ?, ?, ?)').run(
      'One',
      'one@mail.example',
      'Msg',
      'db-unique-1',
    );
    assert.throws(() => {
      t.db.prepare('INSERT INTO leads (name, email, message, submission_id) VALUES (?, ?, ?, ?)').run(
        'Two',
        'two@mail.example',
        'Msg',
        'db-unique-1',
      );
    }, /UNIQUE constraint failed/i);
  } finally {
    await t.close();
  }
});
