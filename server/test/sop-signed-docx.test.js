import test from 'node:test';
import assert from 'node:assert/strict';
import { Document, Packer, Paragraph } from 'docx';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { appendSignaturePage } from '../src/lib/sopSignedDocx.js';

const mk = async () => Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('SOP body text')] }] }));
const info = (signatures) => ({ sop: { sop_number: 'KK-SOP-T1', title: 'Test <&> SOP' },
  file: { original_name: 'KK-SOP-T1_v1_0.docx', version: '1.0' }, signatures, generatedAt: new Date('2026-12-13T16:00:00Z') });

test('appends signature manifest after body, keeps sectPr last', async () => {
  const out = await appendSignaturePage(await mk(), info([{ id: 7, signature_type: 'created', role: 'author',
    signer_name: 'Hudson Liao', signed_by: 'hudson', signed_at: '2026-12-13T15:00:00Z', meaning: 'Author signature', payload_hash: 'abcdef0123456789ffff' }]));
  const xml = await (await JSZip.loadAsync(out)).file('word/document.xml').async('string');
  assert.ok(xml.indexOf('SOP body text') < xml.indexOf('Electronic Signature Manifest'));
  assert.ok(xml.lastIndexOf('<w:sectPr') > xml.indexOf('Electronic Signature Manifest'));
  const text = (await mammoth.extractRawText({ buffer: out })).value;
  for (const t of ['Hudson Liao (hudson)', 'Author signature', '#7', 'abcdef0123456789', 'Test <&> SOP', 'Dec']) assert.ok(text.includes(t), t);
});

test('unsigned copy says UNSIGNED', async () => {
  const text = (await mammoth.extractRawText({ buffer: await appendSignaturePage(await mk(), info([])) })).value;
  assert.match(text, /UNSIGNED/);
});
