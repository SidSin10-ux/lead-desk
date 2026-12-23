import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { addUser } from './helpers.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

test('existing lead notes survive upgrade from 002 -> 003 -> latest migrations without overwriting new content', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-'));
  try {
    // Stage migrations 001 and 002 to simulate a pre-003 database.
    copyFileSync(join(MIGRATIONS_DIR, '001_init.sql'), join(tempDir, '001_init.sql'));
    copyFileSync(join(MIGRATIONS_DIR, '002_notes.sql'), join(tempDir, '002_notes.sql'));

    const db = openDb(':memory:');
    migrate(db, tempDir);

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      db.prepare('INSERT INTO leads (name, email, message) VALUES (?, ?, ?)').run('Aarav', 'a@mail.example', 'Hi').lastInsertRowid,
    );
    const oldNoteId = Number(
      db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(leadId, 1, 'Called customer, send proposal').lastInsertRowid,
    );

    // Apply 003 (as already happened in production).
    copyFileSync(join(MIGRATIONS_DIR, '003_notes_content.sql'), join(tempDir, '003_notes_content.sql'));
    migrate(db, tempDir);

    // Confirm the bug exists right after 003 (old note has NULL content).
    assert.equal(db.prepare('SELECT content FROM notes WHERE id = ?').get(oldNoteId).content, null);

    // Add a post-003 note whose content differs from body to ensure backfill does not overwrite it.
    const newNoteId = Number(
      db
        .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
        .run(leadId, 1, 'legacy body', 'Updated formatted content').lastInsertRowid,
    );

    // Now run all pending migrations from the real repository migrations directory.
    migrate(db, MIGRATIONS_DIR);

    assert.equal(
      db.prepare('SELECT content FROM notes WHERE id = ?').get(oldNoteId).content,
      'Called customer, send proposal',
    );
    assert.equal(
      db.prepare('SELECT body FROM notes WHERE id = ?').get(oldNoteId).body,
      'Called customer, send proposal',
    );
    assert.equal(
      db.prepare('SELECT content FROM notes WHERE id = ?').get(newNoteId).content,
      'Updated formatted content',
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('GET /api/leads/:id returns preserved note text after corrective migration', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-api-'));
  const { createApp } = await import('../server/app.js');
  const { createMailer } = await import('../server/lib/mailer.js');
  let server;
  try {
    for (const file of ['001_init.sql', '002_notes.sql']) {
      copyFileSync(join(MIGRATIONS_DIR, file), join(tempDir, file));
    }
    const db = openDb(':memory:');
    migrate(db, tempDir);
    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const leadId = Number(
      db.prepare('INSERT INTO leads (name, email, message) VALUES (?, ?, ?)').run('Diya', 'd@mail.example', 'Quote').lastInsertRowid,
    );
    db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(leadId, 1, 'Important historical note');

    // Simulate production upgrading through 003, then running latest migrations.
    copyFileSync(join(MIGRATIONS_DIR, '003_notes_content.sql'), join(tempDir, '003_notes_content.sql'));
    migrate(db, tempDir);
    migrate(db, MIGRATIONS_DIR);

    const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
    server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads/${leadId}`, {
      headers: { 'x-user-id': '1' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.notes.length, 1);
    assert.equal(body.notes[0].text, 'Important historical note');
  } finally {
    if (server) await new Promise((r) => server.close(r));
    rmSync(tempDir, { recursive: true, force: true });
  }
});
