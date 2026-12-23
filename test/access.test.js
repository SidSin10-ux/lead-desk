import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';
import { leadScope } from '../server/lib/access.js';

function setupFixtures(db) {
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'manager', team: 'sales' });
  addUser(db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(db, { id: 4, role: 'member', team: 'sales' });
  addUser(db, { id: 5, role: 'member', team: 'accounts' });

  const insert = db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  const salesOwnedByMgr = Number(insert.run('Sales Mgr Lead', 'sm@mail.example', 'Hi', 'sales', 2).lastInsertRowid);
  const salesOwnedByMember = Number(insert.run('Sales Kabir Lead', 'sk@mail.example', 'Hi', 'sales', 4).lastInsertRowid);
  const salesUnassigned = Number(insert.run('Sales Unassigned', 'su@mail.example', 'Hi', 'sales', null).lastInsertRowid);
  const accountsLead = Number(insert.run('Accounts Secret', 'acc@mail.example', 'Billing', 'accounts', 3).lastInsertRowid);

  return { salesOwnedByMgr, salesOwnedByMember, salesUnassigned, accountsLead };
}

test('sales manager only lists sales leads and accounts manager only lists accounts leads', async () => {
  const t = await startTestServer();
  try {
    const ids = setupFixtures(t.db);

    const adminList = await t.request('/api/leads', { userId: 1 });
    assert.equal(adminList.status, 200);
    assert.equal(adminList.body.length, 4);

    const salesMgrList = await t.request('/api/leads', { userId: 2 });
    assert.equal(salesMgrList.status, 200);
    assert.deepEqual(
      salesMgrList.body.map((l) => l.id).sort((a, b) => a - b),
      [ids.salesOwnedByMgr, ids.salesOwnedByMember, ids.salesUnassigned],
    );
    assert.ok(salesMgrList.body.every((l) => l.team === 'sales'));

    const accountsMgrList = await t.request('/api/leads', { userId: 3 });
    assert.equal(accountsMgrList.status, 200);
    assert.deepEqual(
      accountsMgrList.body.map((l) => l.id),
      [ids.accountsLead],
    );
  } finally {
    await t.close();
  }
});

test('sales manager cannot fetch an accounts lead or add a note to it directly by id', async () => {
  const t = await startTestServer();
  try {
    const ids = setupFixtures(t.db);

    const getRes = await t.request(`/api/leads/${ids.accountsLead}`, { userId: 2 });
    assert.equal(getRes.status, 404);
    assert.equal(getRes.body?.email, undefined);

    const noteRes = await t.request(`/api/leads/${ids.accountsLead}/notes`, {
      method: 'POST',
      userId: 2,
      body: { text: 'Unauthorized note' },
    });
    assert.equal(noteRes.status, 404);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(ids.accountsLead).n, 0);

    // Accounts manager CAN access and note their own team's lead.
    const okGet = await t.request(`/api/leads/${ids.accountsLead}`, { userId: 3 });
    assert.equal(okGet.status, 200);
    assert.equal(okGet.body.name, 'Accounts Secret');
  } finally {
    await t.close();
  }
});

test('member cannot fetch or note another owner lead or another team lead by id', async () => {
  const t = await startTestServer();
  try {
    const ids = setupFixtures(t.db);

    const memberList = await t.request('/api/leads', { userId: 4 });
    assert.deepEqual(
      memberList.body.map((l) => l.id).sort((a, b) => a - b),
      [ids.salesOwnedByMember, ids.salesUnassigned],
    );

    // Cannot view manager-owned sales lead or accounts lead.
    assert.equal((await t.request(`/api/leads/${ids.salesOwnedByMgr}`, { userId: 4 })).status, 404);
    assert.equal((await t.request(`/api/leads/${ids.accountsLead}`, { userId: 4 })).status, 404);

    // Cannot post notes to manager-owned sales lead or accounts lead.
    assert.equal(
      (await t.request(`/api/leads/${ids.salesOwnedByMgr}/notes`, { method: 'POST', userId: 4, body: { text: 'Nope' } })).status,
      404,
    );
    assert.equal(
      (await t.request(`/api/leads/${ids.accountsLead}/notes`, { method: 'POST', userId: 4, body: { text: 'Nope' } })).status,
      404,
    );

    // Can view own assigned lead and unassigned lead in same team.
    assert.equal((await t.request(`/api/leads/${ids.salesOwnedByMember}`, { userId: 4 })).status, 200);
    assert.equal((await t.request(`/api/leads/${ids.salesUnassigned}`, { userId: 4 })).status, 200);
  } finally {
    await t.close();
  }
});

test('leadScope fails closed for unknown roles', () => {
  assert.deepEqual(leadScope({ id: 99, role: 'intern', team: 'sales' }), { where: '1 = 0', params: [] });
});

test('unauthenticated requests to leads endpoints return 401', async () => {
  const t = await startTestServer();
  try {
    assert.equal((await t.request('/api/leads')).status, 401);
    assert.equal((await t.request('/api/leads/1')).status, 401);
    assert.equal((await t.request('/api/leads/1/notes', { method: 'POST', body: { text: 'Hi' } })).status, 401);
  } finally {
    await t.close();
  }
});
