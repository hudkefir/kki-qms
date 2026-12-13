import { Router } from 'express';
import multer from 'multer';
import { extname, basename } from 'path';
import db from '../../database-pg.js';
import { requireAuth, requireWriteAccess, requireRole } from '../../authMiddleware.js';
import { logAudit } from '../../auditMiddleware.js';
import { sanitizeFilename } from '../../sanitize.js';
import { uploadFile, downloadFile, deleteFile } from '../../supabase.js';
import { parseSOPDocx } from '../../sopParse.js';
import { appendSignaturePage } from '../../lib/sopSignedDocx.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
  fileFilter: (req, file, cb) => {
    const allowed = ['.pdf', '.docx', '.doc'];
    const ext = extname(file.originalname).toLowerCase();
    if (allowed.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Only PDF and DOCX files are allowed'));
    }
  },
});

/**
 * Validate a user-chosen stored file name and force it to keep `ext`.
 * Accepts the name with or without the extension; returns { name } or { error }.
 */
function resolveStoredName(input, ext) {
  let name = String(input ?? '').trim();
  if (ext && name.toLowerCase().endsWith(ext.toLowerCase())) {
    name = name.slice(0, -ext.length).trim();
  }
  if (!name) return { error: 'File name cannot be empty' };
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name)) {
    return { error: 'File name cannot contain \\ / : * ? " < > | or control characters' };
  }
  if (/^\.+$/.test(name)) return { error: 'Invalid file name' };
  const full = `${name}${ext || ''}`;
  if (full.length > 255) return { error: 'File name is too long (max 255 characters)' };
  return { name: full };
}

/** Strip characters that could break out of a Content-Disposition header value */
function safeHeaderFilename(name) {
  return String(name).replace(/["\r\n]/g, '');
}

/**
 * Bump the document version on a new file upload.
 * Increments the LAST numeric segment by 1 (minor bump):
 *   "1.0"   -> "1.1"
 *   "0.9.2" -> "0.9.3"
 * Falls back to "1.0" when the current value is missing/non-numeric.
 */
function bumpVersion(current) {
  const parts = String(current || '1.0').trim().split('.');
  const lastIdx = parts.length - 1;
  const n = parseInt(parts[lastIdx], 10);
  if (Number.isNaN(n)) return '1.0';
  parts[lastIdx] = String(n + 1);
  return parts.join('.');
}

/**
 * Major bump: increment the FIRST numeric segment by 1 and zero the rest.
 *   "1.0"   -> "2.0"
 *   "1.3"   -> "2.0"
 *   "0.9.2" -> "1.0.0"
 * Used when the uploader flags the revision as a procedural (major) change.
 * Falls back to "1.0" when the current value is missing/non-numeric.
 */
function bumpMajor(current) {
  const parts = String(current || '1.0').trim().split('.');
  const n = parseInt(parts[0], 10);
  if (Number.isNaN(n)) return '1.0';
  parts[0] = String(n + 1);
  for (let i = 1; i < parts.length; i++) parts[i] = '0';
  return parts.join('.');
}

/**
 * Compare two dotted version strings numerically, segment by segment.
 * Missing segments count as 0. Returns >0 if a>b, <0 if a<b, 0 if equal.
 *   compareVersions('1.1', '1.0')   ->  1
 *   compareVersions('1.0', '1.0')   ->  0
 *   compareVersions('0.9.2', '1.0') -> -1
 */
function compareVersions(a, b) {
  const pa = String(a || '0').trim().split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').trim().split('.').map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

const router = Router();

// POST /api/sops/parse — Tier A preview: parse a dropped .docx into tagged
// pre-fill fields. Does NOT persist anything; the UI confirms before save.
router.post('/sops/parse', requireAuth, requireWriteAccess, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    if (req.file.size === 0) return res.status(400).json({ error: 'Uploaded file is empty' });

    const ext = extname(req.file.originalname).toLowerCase();
    if (ext !== '.docx') {
      return res.status(415).json({ error: 'Parse-on-upload supports .docx only (Tier A)' });
    }

    const result = await parseSOPDocx(req.file.buffer, req.file.originalname);
    if (!result.ok) return res.status(422).json({ error: result.error });

    res.json({
      fields: result.fields,
      warnings: result.warnings,
      filename: req.file.originalname,
    });
  } catch (err) {
    console.error('SOP parse error:', err);
    res.status(500).json({ error: 'SOP parse failed' });
  }
});

// POST /api/sops/:id/upload
router.post('/sops/:id/upload', requireAuth, requireWriteAccess, upload.single('file'), async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid SOP ID' });
    }

    const sop = await db.get('SELECT * FROM sops WHERE id = ?', [req.params.id]);
    if (!sop) return res.status(404).json({ error: 'SOP not found' });

    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    if (req.file.size === 0) {
      return res.status(400).json({ error: 'Uploaded file is empty' });
    }

    // Determine version
    const lastFile = await db.get(
      'SELECT MAX(version) as maxVersion FROM sop_files WHERE sop_id = ?',
      [req.params.id]
    );
    const version = (lastFile?.maxVersion || 0) + 1;

    const ext = extname(req.file.originalname).toLowerCase();
    const fileType = ext === '.pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

    // Optional caller-chosen stored name (form field "filename"); the uploaded
    // file's extension is always kept. Defaults to the uploaded file's own name.
    let storedName = req.file.originalname;
    if (req.body?.filename !== undefined && String(req.body.filename).trim() !== '') {
      const resolved = resolveStoredName(req.body.filename, extname(req.file.originalname));
      if (resolved.error) return res.status(400).json({ error: resolved.error });
      storedName = resolved.name;
    }

    // Build storage filename and path
    const base = basename(sanitizeFilename(req.file.originalname), ext);
    const diskFilename = `${base}_${Date.now()}${ext}`;
    const storagePath = `sops/${req.params.id}/${diskFilename}`;

    // Upload to Supabase Storage
    await uploadFile(storagePath, req.file.buffer, fileType);

    // Demote ALL previous controlled files for this SOP to archived. The
    // controlled document is one lineage per SOP regardless of filename — files
    // are named with the version embedded (..._v1_0.docx), so scoping the demote
    // to the same name would leave the prior version still flagged current and
    // render two "Controlled" cards.
    await db.run(
      'UPDATE sop_files SET is_current = FALSE WHERE sop_id = ?',
      [req.params.id]
    );

    const info = await db.run(`
      INSERT INTO sop_files (sop_id, filename, original_name, file_type, file_size, version, uploaded_by, is_current)
      VALUES (?, ?, ?, ?, ?, ?, ?, TRUE)
    `, [
      req.params.id,
      storagePath,
      storedName,
      fileType,
      req.file.size,
      version,
      req.session.user.username
    ]);

    const created = await db.get('SELECT * FROM sop_files WHERE id = ?', [info.lastInsertRowid]);

    // Update the controlled-document version on upload.
    // Precedence: (1) a version encoded in the filename (..._v2.0.docx) is a
    // manual override, but ONLY when it is strictly HIGHER than the current
    // version — otherwise the static "_v1_0" that every SOP file is named with
    // would pin the version forever and defeat the auto-bump; (2) a "major"
    // revision flag bumps the whole number (1.x -> 2.0); (3) else minor bump.
    const versionMatch = req.file.originalname.match(/_v(\d+(?:[._]\d+)+)/i);
    const filenameVersion = versionMatch ? versionMatch[1].replace(/_/g, '.') : null;
    const bumpType = String(req.body?.bump || 'minor').toLowerCase() === 'major' ? 'major' : 'minor';
    const previousDocVersion = sop.version;
    let versionSource;
    let newDocVersion;
    if (filenameVersion && compareVersions(filenameVersion, sop.version) > 0) {
      newDocVersion = filenameVersion;
      versionSource = 'filename';
    } else if (bumpType === 'major') {
      newDocVersion = bumpMajor(sop.version);
      versionSource = 'major_bump';
    } else {
      newDocVersion = bumpVersion(sop.version);
      versionSource = 'minor_bump';
    }
    await db.run(
      "UPDATE sops SET version = ?, updated_at = datetime('now') WHERE id = ?",
      [newDocVersion, req.params.id]
    );

    logAudit(req, 'upload_file', 'sops', req.params.id, sop.sop_number, {
      filename: storedName,
      uploaded_filename: req.file.originalname,
      version,
      size: req.file.size,
      doc_version_from: previousDocVersion,
      doc_version_to: newDocVersion,
      version_source: versionSource,
    });

    res.status(201).json(created);
  } catch (err) {
    console.error('File upload error:', err);
    res.status(500).json({ error: 'File upload failed' });
  }
});

// GET /api/sops/:id/files
router.get('/sops/:id/files', requireAuth, async (req, res) => {
  try {
    const files = await db.all(
      'SELECT * FROM sop_files WHERE sop_id = ? ORDER BY original_name, version DESC',
      [req.params.id]
    );
    res.json(files);
  } catch (err) {
    console.error(err); res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/files/:id/download
router.get('/files/:id/download', requireAuth, async (req, res) => {
  try {
    const file = await db.get('SELECT sf.*, s.sop_number FROM sop_files sf JOIN sops s ON sf.sop_id = s.id WHERE sf.id = ?', [req.params.id]);
    if (!file) return res.status(404).json({ error: 'File not found' });

    logAudit(req, 'download_file', 'sops', file.sop_id, file.sop_number, {
      filename: file.original_name,
      version: file.version,
    });

    const buffer = await downloadFile(file.filename);
    res.setHeader('Content-Disposition', `attachment; filename="${safeHeaderFilename(file.original_name)}"`);
    res.setHeader('Content-Type', file.file_type);
    res.send(buffer);
  } catch (err) {
    console.error('File download error:', err);
    res.status(500).json({ error: 'File download failed' });
  }
});

// GET /api/files/:id/download-signed — .docx copy with an Electronic Signature
// Manifest page appended. Lists only signatures bound to THIS file (sop_file_id
// in the signed payload). The stored master file is not modified.
router.get('/files/:id/download-signed', requireAuth, async (req, res) => {
  try {
    const file = await db.get('SELECT sf.*, s.sop_number, s.title FROM sop_files sf JOIN sops s ON sf.sop_id = s.id WHERE sf.id = ?', [req.params.id]);
    if (!file) return res.status(404).json({ error: 'File not found' });
    if (extname(file.original_name || '').toLowerCase() !== '.docx') {
      return res.status(415).json({ error: 'Signed copies are available for .docx files only' });
    }
    const sigs = (await db.pool.query(
      `SELECT id, signature_type, meaning, signed_by, signed_at, payload_hash,
              signed_payload->>'role' AS role, signed_payload->>'signer_name' AS signer_name
         FROM digital_signatures
        WHERE sop_id = $1 AND record_type = 'sop'
          AND signed_payload->'document'->>'sop_file_id' = $2::text
        ORDER BY signed_at`, [file.sop_id, String(file.id)])).rows;

    logAudit(req, 'download_signed_file', 'sops', file.sop_id, file.sop_number, {
      filename: file.original_name, version: file.version, signature_ids: sigs.map(s => s.id),
    });

    const buffer = await downloadFile(file.filename);
    const out = await appendSignaturePage(buffer, {
      sop: { sop_number: file.sop_number, title: file.title }, file, signatures: sigs, generatedAt: new Date(),
    });
    const name = file.original_name.replace(/\.docx$/i, '') + (sigs.length ? '_SIGNED.docx' : '_UNSIGNED.docx');
    res.setHeader('Content-Disposition', `attachment; filename="${safeHeaderFilename(name)}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.send(out);
  } catch (err) {
    console.error('Signed download error:', err);
    res.status(500).json({ error: 'Signed download failed' });
  }
});

// GET /api/files/:id/preview - Serve file inline for in-browser viewing
router.get('/files/:id/preview', requireAuth, async (req, res) => {
  try {
    const file = await db.get('SELECT sf.*, s.sop_number FROM sop_files sf JOIN sops s ON sf.sop_id = s.id WHERE sf.id = ?', [req.params.id]);
    if (!file) return res.status(404).json({ error: 'File not found' });

    const buffer = await downloadFile(file.filename);
    res.setHeader('Content-Disposition', `inline; filename="${safeHeaderFilename(file.original_name)}"`);
    res.setHeader('Content-Type', file.file_type);
    res.send(buffer);
  } catch (err) {
    console.error('File preview error:', err);
    res.status(500).json({ error: 'File preview failed' });
  }
});

// GET /api/files/:id/preview-html - Render DOCX as HTML for in-browser reading
router.get('/files/:id/preview-html', requireAuth, async (req, res) => {
  try {
    const file = await db.get('SELECT sf.*, s.sop_number FROM sop_files sf JOIN sops s ON sf.sop_id = s.id WHERE sf.id = ?', [req.params.id]);
    if (!file) return res.status(404).json({ error: 'File not found' });

    const ext = extname(file.original_name).toLowerCase();
    if (ext === '.docx' || ext === '.doc') {
      const buffer = await downloadFile(file.filename);
      const mammoth = (await import('mammoth')).default;
      const result = await mammoth.convertToHtml({ buffer });
      const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${file.original_name}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 800px; margin: 0 auto; padding: 32px 24px; color: #1a1a1a; line-height: 1.6; }
  h1 { font-size: 1.5em; border-bottom: 2px solid #e5e7eb; padding-bottom: 8px; }
  h2 { font-size: 1.25em; margin-top: 1.5em; color: #374151; }
  h3 { font-size: 1.1em; color: #4b5563; }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; }
  th, td { border: 1px solid #d1d5db; padding: 8px 12px; text-align: left; }
  th { background: #f9fafb; font-weight: 600; }
  ul, ol { padding-left: 1.5em; }
  p { margin: 0.5em 0; }
</style></head><body>${result.value}</body></html>`;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(html);
    } else {
      res.redirect(`/api/files/${req.params.id}/preview`);
    }
  } catch (err) {
    console.error('File preview-html error:', err);
    res.status(500).json({ error: 'File preview failed' });
  }
});

// DELETE /api/files/:id — admin only, removes file from storage + database
router.delete('/files/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid file ID' });
    }

    const file = await db.get(
      'SELECT sf.*, s.sop_number FROM sop_files sf JOIN sops s ON sf.sop_id = s.id WHERE sf.id = ?',
      [req.params.id]
    );
    if (!file) return res.status(404).json({ error: 'File not found' });

    // Remove from Supabase Storage
    try {
      await deleteFile(file.filename);
    } catch (e) {
      console.warn('Storage delete warning:', e.message);
    }

    // Remove from database
    await db.run('DELETE FROM sop_files WHERE id = ?', [req.params.id]);

    logAudit(req, 'delete_file', 'sops', file.sop_id, file.sop_number, {
      filename: file.original_name,
      version: file.version,
      file_size: file.file_size,
    });

    res.json({ success: true });
  } catch (err) {
    console.error('File delete error:', err);
    res.status(500).json({ error: 'File deletion failed' });
  }
});

// PUT /api/files/:id/rename — change the stored file's display/download name only.
// Does not touch the file content, storage path, file version, dates, status,
// or the SOP's document version.
router.put('/files/:id/rename', requireAuth, requireWriteAccess, async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid file ID' });
    }

    const file = await db.get(
      'SELECT sf.*, s.sop_number FROM sop_files sf JOIN sops s ON sf.sop_id = s.id WHERE sf.id = ?',
      [req.params.id]
    );
    if (!file) return res.status(404).json({ error: 'File not found' });

    const resolved = resolveStoredName(req.body?.name, extname(file.original_name));
    if (resolved.error) return res.status(400).json({ error: resolved.error });
    if (resolved.name === file.original_name) {
      return res.status(400).json({ error: 'New name is the same as the current name' });
    }

    await db.run('UPDATE sop_files SET original_name = ? WHERE id = ?', [resolved.name, req.params.id]);

    logAudit(req, 'rename_file', 'sops', file.sop_id, file.sop_number, {
      file_id: file.id,
      version: file.version,
      old_name: file.original_name,
      new_name: resolved.name,
      renamed_by: req.session.user.username,
      renamed_at: new Date().toISOString(),
      old_values: { original_name: file.original_name },
      new_values: { original_name: resolved.name },
    });

    const updated = await db.get('SELECT * FROM sop_files WHERE id = ?', [req.params.id]);
    res.json(updated);
  } catch (err) {
    console.error('File rename error:', err);
    res.status(500).json({ error: 'File rename failed' });
  }
});

// POST /api/files/:id/promote — make this file the current version, archive all others
router.post('/files/:id/promote', requireAuth, requireWriteAccess, async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid file ID' });
    }

    const file = await db.get(
      'SELECT sf.*, s.sop_number FROM sop_files sf JOIN sops s ON sf.sop_id = s.id WHERE sf.id = ?',
      [req.params.id]
    );
    if (!file) return res.status(404).json({ error: 'File not found' });

    // Archive every controlled file under this SOP (one current per SOP, not per name)
    await db.run(
      'UPDATE sop_files SET is_current = FALSE WHERE sop_id = ?',
      [file.sop_id]
    );

    // Promote the selected one
    await db.run('UPDATE sop_files SET is_current = TRUE WHERE id = ?', [req.params.id]);

    logAudit(req, 'promote_file', 'sops', file.sop_id, file.sop_number, {
      filename: file.original_name,
      version: file.version,
      promoted_by: req.session.user.username,
    });

    res.json({ success: true, message: `v${file.version} promoted to current` });
  } catch (err) {
    console.error('File promote error:', err);
    res.status(500).json({ error: 'File promotion failed' });
  }
});

// POST /api/files/:id/archive — mark this file as archived (not current)
router.post('/files/:id/archive', requireAuth, requireWriteAccess, async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid file ID' });
    }

    const file = await db.get(
      'SELECT sf.*, s.sop_number FROM sop_files sf JOIN sops s ON sf.sop_id = s.id WHERE sf.id = ?',
      [req.params.id]
    );
    if (!file) return res.status(404).json({ error: 'File not found' });

    await db.run('UPDATE sop_files SET is_current = FALSE WHERE id = ?', [req.params.id]);

    logAudit(req, 'archive_file', 'sops', file.sop_id, file.sop_number, {
      filename: file.original_name,
      version: file.version,
      archived_by: req.session.user.username,
    });

    res.json({ success: true, message: `v${file.version} archived` });
  } catch (err) {
    console.error('File archive error:', err);
    res.status(500).json({ error: 'File archival failed' });
  }
});

export default router;
