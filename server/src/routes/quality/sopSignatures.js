// SOP PIN e-signature routes (author / reviewer / approver blocks).
import { Router } from 'express';
import db from '../../database-pg.js';
import { requireWriteAccess } from '../../authMiddleware.js';
import { logAudit } from '../../auditMiddleware.js';
import { signSop, listSigners, listSopSignatures, SopSignError } from '../../lib/sopSign.js';

const router = Router();

// GET /api/sop-signers — people who can sign with an ERP PIN (name only, no secrets)
router.get('/sop-signers', async (req, res) => {
  try {
    res.json(await listSigners(db.pool));
  } catch (err) {
    console.error('GET /sop-signers:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/sops/:id/signatures
router.get('/sops/:id/signatures', async (req, res) => {
  try {
    res.json(await listSopSignatures(db.pool, Number(req.params.id)));
  } catch (err) {
    console.error('GET /sops/:id/signatures:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/sops/:id/signatures  { role, operator_uid, pin, meaning? }
router.post('/sops/:id/signatures', requireWriteAccess, async (req, res) => {
  const { role, operator_uid, pin, meaning } = req.body || {};
  try {
    const sig = await signSop(db.pool, {
      sopId: Number(req.params.id), role, operatorUid: operator_uid, pin, meaning,
      ip: req.ip, userAgent: req.get('user-agent'), sessionUser: req.session?.user?.username,
    });
    await logAudit(req, 'sop_signed', 'sop', req.params.id, `${sig.role} ${sig.signer_name}`,
      { new_values: { role: sig.role, signer: sig.signed_by, version: sig.version, signature_id: sig.id } });
    res.status(201).json(sig);
  } catch (err) {
    if (err instanceof SopSignError) {
      await logAudit(req, 'sop_sign_rejected', 'sop', req.params.id, String(role || ''), { reason: err.message });
      return res.status(err.status).json({ error: err.message });
    }
    console.error('POST /sops/:id/signatures:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
