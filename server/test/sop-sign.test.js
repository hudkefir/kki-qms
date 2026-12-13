// Integration test for SOP PIN e-signatures. Runs only when SOP_SIGN_TEST_PG
// points at a THROWAWAY Postgres loaded with the prod schema (never prod).
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import { signSop, listSopSignatures, isDesignated } from '../src/lib/sopSign.js';

const url = process.env.SOP_SIGN_TEST_PG;

test('isDesignated matches name with title suffix', () => {
  assert.equal(isDesignated('Hudson Liao, Owner / President', 'Hudson Liao'), true);
  assert.equal(isDesignated('Hudson Liao / Owner-President', 'Hudson Liao'), true);
  assert.equal(isDesignated('Jimmy Tran', 'Hudson Liao'), false);
  assert.equal(isDesignated('', 'Hudson Liao'), false);
});

test('PIN signing flow', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    const hash = await bcrypt.hash('1234', 4);
    const mk = async (name) => {
      const r = await pool.query(
        `INSERT INTO operators (id, name, role, active, operator_uid) VALUES (gen_random_uuid()::text, $1, 'operator', true, gen_random_uuid()) RETURNING operator_uid`, [name]);
      await pool.query('INSERT INTO operator_pins (operator_uid, pin_hash, failed_attempts) VALUES ($1, $2, 0)', [r.rows[0].operator_uid, hash]);
      return r.rows[0].operator_uid;
    };
    const tag = Date.now();
    const author = await mk(`Ann Author${tag}`);
    const rev = await mk(`Rob Review${tag}`);
    const sop = (await pool.query(
      `INSERT INTO sops (sop_number, title, category_code, category_name, version, status, owner, reviewer, approver)
       VALUES ($1, 'Test', 'TST', 'Test', '1.0', 'draft', $2, $3, $2) RETURNING id`,
      [`KK-TEST-${tag}`, `Ann Author${tag}, QA`, `Rob Review${tag}`])).rows[0].id;
    const base = { sopId: sop, ip: '127.0.0.1', userAgent: 't', sessionUser: 'tablet' };

    await assert.rejects(signSop(pool, { ...base, role: 'reviewer', operatorUid: rev, pin: '1234' }), /Author must sign/);
    await assert.rejects(signSop(pool, { ...base, role: 'author', operatorUid: author, pin: '9999' }), /Invalid name or PIN/);
    await assert.rejects(signSop(pool, { ...base, role: 'author', operatorUid: rev, pin: '1234' }), /not the designated Author/);
    const a = await signSop(pool, { ...base, role: 'author', operatorUid: author, pin: '1234' });
    assert.equal(a.signature_type, 'created');
    await assert.rejects(signSop(pool, { ...base, role: 'author', operatorUid: author, pin: '1234' }), /already signed/);
    await assert.rejects(signSop(pool, { ...base, role: 'approver', operatorUid: author, pin: '1234' }), /must sign before approval/);
    await signSop(pool, { ...base, role: 'reviewer', operatorUid: rev, pin: '1234' });
    const ap = await signSop(pool, { ...base, role: 'approver', operatorUid: author, pin: '1234' });
    assert.equal(ap.signature_type, 'approved');

    // Approval satisfies the activation gate.
    await pool.query("UPDATE sops SET status='active' WHERE id=$1", [sop]);
    const ah = await pool.query("SELECT count(*)::int n FROM approval_history WHERE sop_id=$1 AND action='approved'", [sop]);
    assert.equal(ah.rows[0].n, 1);
    const sigs = await listSopSignatures(pool, sop);
    assert.deepEqual(sigs.map(s => s.signature_type), ['created', 'reviewed', 'approved']);
    assert.ok(sigs.every(s => s.version === '1.0' && s.payload_hash.length === 64));

    // Lockout after 5 misses (the wrong-PIN above counts as 1 but was reset by the later success).
    for (let i = 0; i < 5; i++) {
      await assert.rejects(signSop(pool, { ...base, role: 'author', operatorUid: rev, pin: '0000' }), /Invalid/);
    }
    await assert.rejects(signSop(pool, { ...base, role: 'author', operatorUid: rev, pin: '1234' }), /locked/);

    // Ledger is append-only.
    await assert.rejects(pool.query('DELETE FROM digital_signatures WHERE sop_id=$1', [sop]), /append-only/);
  } finally {
    await pool.end();
  }
});
