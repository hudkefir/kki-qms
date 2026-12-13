// SOP e-signatures with the ERP operator PIN (same credential as eBPR sign-off).
//
// Each SOP revision gets three signature blocks: author (created), reviewer
// (reviewed), approver (approved). The signer picks their name and enters their
// own PIN; the PIN is checked against operator_pins with the same lockout as the
// ERP (5 misses -> 15 min). The signature therefore names the PIN owner, never
// the logged-in browser session. Rows go to the append-only digital_signatures
// ledger (sop_id link from migration 19); an approver signature also writes an
// approval_history row, which satisfies the SOP activation gate.
import bcrypt from 'bcryptjs';
import { createHash } from 'crypto';

const MAX_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SOP_SIGN_ROLES = {
  author:   { type: 'created',  field: 'owner',    label: 'Author' },
  reviewer: { type: 'reviewed', field: 'reviewer', label: 'Reviewer' },
  approver: { type: 'approved', field: 'approver', label: 'Approver' },
};

export class SopSignError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// Stable JSON (sorted keys) so the hash can be re-computed later.
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

// "Hudson Liao, Owner / President" designates "Hudson Liao".
export function isDesignated(fieldValue, operatorName) {
  const f = String(fieldValue || '').toLowerCase().trim();
  const n = String(operatorName || '').toLowerCase().trim();
  return Boolean(f && n && (f === n || f.startsWith(n + ',') || f.startsWith(n + ' /') || f.startsWith(n + '/')));
}

export async function listSigners(pool) {
  const r = await pool.query(
    `SELECT o.operator_uid, o.name
       FROM operators o JOIN operator_pins p ON p.operator_uid = o.operator_uid
      WHERE o.active AND p.pin_hash IS NOT NULL
      ORDER BY o.name`);
  return r.rows;
}

export async function listSopSignatures(pool, sopId) {
  const r = await pool.query(
    `SELECT id, signature_type, meaning, signed_by, signed_at, payload_hash,
            signed_payload->>'version'      AS version,
            signed_payload->>'role'         AS role,
            signed_payload->>'signer_name'  AS signer_name
       FROM digital_signatures
      WHERE sop_id = $1 AND record_type = 'sop'
      ORDER BY signed_at`, [sopId]);
  return r.rows;
}

async function checkPin(client, operatorUid, pin) {
  const r = await client.query(
    `SELECT o.name, o.active, p.pin_hash, p.locked_until
       FROM operators o LEFT JOIN operator_pins p ON p.operator_uid = o.operator_uid
      WHERE o.operator_uid = $1`, [operatorUid]);
  const op = r.rows[0];
  if (!op || !op.active || !op.pin_hash) throw new SopSignError('Invalid name or PIN — signature rejected', 401);
  if (op.locked_until && new Date(op.locked_until).getTime() > Date.now()) {
    throw new SopSignError('PIN is temporarily locked. Try again later.', 429);
  }
  if (!(await bcrypt.compare(String(pin), op.pin_hash))) {
    await client.query(
      `UPDATE operator_pins
          SET failed_attempts = CASE WHEN failed_attempts + 1 >= $2 THEN 0 ELSE failed_attempts + 1 END,
              locked_until    = CASE WHEN failed_attempts + 1 >= $2
                                     THEN NOW() + make_interval(mins => $3) ELSE locked_until END
        WHERE operator_uid = $1`, [operatorUid, MAX_ATTEMPTS, LOCK_MINUTES]);
    throw new SopSignError('Invalid name or PIN — signature rejected', 401);
  }
  await client.query('UPDATE operator_pins SET failed_attempts = 0, locked_until = NULL WHERE operator_uid = $1', [operatorUid]);
  try {
    const s = await client.query('SELECT ensure_operator_signer($1::uuid) AS username', [operatorUid]);
    return { name: op.name, username: s.rows[0].username };
  } catch (err) {
    if (err.hint === 'operator_signer_needs_link' || err.hint === 'operator_signer_disabled') {
      throw new SopSignError(`${op.name} has no signing account yet — ask an admin to link one`, 409);
    }
    throw err;
  }
}

export async function signSop(pool, { sopId, role, operatorUid, pin, meaning, ip, userAgent, sessionUser }) {
  const spec = SOP_SIGN_ROLES[role];
  if (!spec) throw new SopSignError('Role must be author, reviewer or approver', 400);
  if (typeof operatorUid !== 'string' || !UUID_RE.test(operatorUid) || !/^\d{4,12}$/.test(String(pin ?? ''))) {
    throw new SopSignError('Select your name and enter your PIN', 400);
  }

  // PIN check (and its failed-attempt counter) commits on its own, so a wrong
  // PIN is still counted when the signature itself is rejected.
  const pinClient = await pool.connect();
  let signer;
  try { signer = await checkPin(pinClient, operatorUid, pin); } finally { pinClient.release(); }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sop = (await client.query('SELECT * FROM sops WHERE id = $1 FOR UPDATE', [sopId])).rows[0];
    if (!sop) throw new SopSignError('SOP not found', 404);
    if (sop.status === 'archived') throw new SopSignError('Archived SOPs cannot be signed', 409);
    if (!isDesignated(sop[spec.field], signer.name)) {
      throw new SopSignError(`${signer.name} is not the designated ${spec.label} for ${sop.sop_number} (set ${spec.field} first)`, 403);
    }
    const version = String(sop.version || '');
    const existing = (await client.query(
      `SELECT signature_type FROM digital_signatures
        WHERE sop_id = $1 AND record_type = 'sop' AND signed_payload->>'version' = $2`, [sopId, version])).rows
      .map(r => r.signature_type);
    if (existing.includes(spec.type)) throw new SopSignError(`${spec.label} already signed v${version}`, 409);
    if (role === 'reviewer' && !existing.includes('created')) throw new SopSignError('Author must sign before review', 409);
    if (role === 'approver' && !(existing.includes('created') && existing.includes('reviewed'))) {
      throw new SopSignError('Author and Reviewer must sign before approval', 409);
    }

    const file = (await client.query(
      `SELECT id, original_name, version FROM sop_files
        WHERE sop_id = $1 AND is_current ORDER BY id DESC LIMIT 1`, [sopId])).rows[0] || null;
    const signedAt = new Date().toISOString();
    const finalMeaning = String(meaning || '').trim() ||
      `${spec.label} signature: ${sop.sop_number} v${version} ${role === 'approver' ? 'approved for use' : role === 'reviewer' ? 'reviewed' : 'authored'}`;
    const payload = {
      recordType: 'sop', sopId: sop.id, sop_number: sop.sop_number, title: sop.title, version, role,
      meaning: finalMeaning, signedBy: signer.username, signer_name: signer.name, signedAt,
      auth_method: 'operator_pin', session_user: sessionUser || null,
      document: file ? { sop_file_id: file.id, name: file.original_name, file_version: file.version } : null,
    };
    const canonical = canonicalJson(payload);
    const hash = createHash('sha256').update(canonical).digest('hex');
    const sig = (await client.query(
      `INSERT INTO digital_signatures
         (record_type, record_id, sop_id, signature_type, meaning, signed_by, signed_at,
          ip_address, user_agent, signature_hash, signed_payload, payload_hash)
       VALUES ('sop', gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $8)
       RETURNING id, record_id, signed_at`,
      [sop.id, spec.type, finalMeaning, signer.username, signedAt, ip || null, userAgent || null, hash, canonical])).rows[0];

    if (role === 'approver') {
      await client.query(
        `INSERT INTO approval_history
           (record_type, record_id, sop_id, action, from_status, to_status, requested_by, decided_by, decided_at, comments, signature_id)
         VALUES ('sop', $1, $2, 'approved', $3, $3, $4, $4, $5, $6, $7)`,
        [sig.record_id, sop.id, sop.status, signer.username, signedAt,
         `PIN e-signature approval of ${sop.sop_number} v${version}`, sig.id]);
    }
    await client.query('COMMIT');
    return { id: sig.id, role, signature_type: spec.type, signer_name: signer.name, signed_by: signer.username,
             signed_at: signedAt, version, meaning: finalMeaning, payload_hash: hash };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
