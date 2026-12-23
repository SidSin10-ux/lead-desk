import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

function seedLeads(db, count = 400) {
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, phone, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const insertNote = db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)',
  );

  const now = Date.now();
  for (let i = 0; i < count; i++) {
    const team = i % 3 === 0 ? 'accounts' : 'sales';
    const owner = i % 3 === 2 ? null : team === 'sales' ? 2 : 3;
    const created = new Date(now - i * 60_000).toISOString();
    const { lastInsertRowid } = insertLead.run(
      `Lead ${i}`,
      `lead${i}@mail.example`,
      null,
      'Enquiry message',
      team,
      owner,
      created,
    );
    for (let n = 0; n < i % 3; n++) {
      insertNote.run(lastInsertRowid, team === 'sales' ? 2 : 3, `Note ${n}`, `Note ${n}`, created);
    }
  }
}

test('GET /api/leads avoids N+1 queries and returns accurate owner_name and notes_count', async () => {
  const t = await startTestServer();
  try {
    seedLeads(t.db, 400);

    // Count every SQL statement executed during the GET /api/leads request.
    let queryCount = 0;
    const originalPrepare = t.db.prepare.bind(t.db);
    t.db.prepare = (sql) => {
      queryCount += 1;
      return originalPrepare(sql);
    };

    const res = await t.request('/api/leads', { userId: 1 });
    t.db.prepare = originalPrepare;

    assert.equal(res.status, 200);
    assert.equal(res.body.length, 400);

    // 1 query for requireUser + 1 query for the leads list with owner name and notes count.
    assert.ok(queryCount <= 2, `Expected at most 2 SQL queries for 400 leads, got ${queryCount}`);

    // Verify response shape and values are preserved.
    const newest = res.body[0]; // i = 0: accounts, owner 3, 0 notes
    assert.equal(newest.name, 'Lead 0');
    assert.equal(newest.owner_name, 'User 3');
    assert.equal(newest.notes_count, 0);

    const second = res.body[1]; // i = 1: sales, owner 2, 1 note
    assert.equal(second.name, 'Lead 1');
    assert.equal(second.owner_name, 'User 2');
    assert.equal(second.notes_count, 1);

    const third = res.body[2]; // i = 2: sales, unassigned, 2 notes
    assert.equal(third.name, 'Lead 2');
    assert.equal(third.owner_name, null);
    assert.equal(third.notes_count, 2);

    // Ensure descending chronological order is preserved.
    assert.ok(newest.created_at > second.created_at);
    assert.ok(second.created_at > third.created_at);
  } finally {
    await t.close();
  }
});

test('database has index on notes(lead_id) and leads(created_at)', async () => {
  const t = await startTestServer();
  try {
    const indexes = t.db
      .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
      .all();
    const indexNames = new Set(indexes.map((i) => i.name));
    assert.ok(indexNames.has('idx_notes_lead_id'), 'Expected idx_notes_lead_id index');
    assert.ok(indexNames.has('idx_leads_created_at'), 'Expected idx_leads_created_at index');
  } finally {
    await t.close();
  }
});
