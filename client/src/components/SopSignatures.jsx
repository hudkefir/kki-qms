import React, { useState } from 'react';
import { PenLine, ShieldCheck, Lock } from 'lucide-react';
import { useFetch, apiPost } from '../hooks/useApi';
import Modal from './Modal';

// SOP signature blocks (Author -> Reviewer -> Approver), signed with the ERP operator PIN.
const BLOCKS = [
  { role: 'author', type: 'created', label: 'Author', field: 'owner' },
  { role: 'reviewer', type: 'reviewed', label: 'Reviewer', field: 'reviewer' },
  { role: 'approver', type: 'approved', label: 'Approver', field: 'approver' },
];

function fmt(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleString('en-CA', { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export default function SopSignatures({ sop, canSign }) {
  const { data: sigs, refetch } = useFetch(`/api/sops/${sop.id}/signatures`);
  const { data: signers } = useFetch('/api/sop-signers');
  const [active, setActive] = useState(null);
  const [form, setForm] = useState({ operator_uid: '', pin: '', meaning: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const version = String(sop.version || '');
  const current = (sigs || []).filter(s => s.version === version);
  const signedFor = type => current.find(s => s.signature_type === type);
  const prior = (sigs || []).filter(s => s.version !== version);

  const canOpen = (b) => {
    if (!canSign || sop.status === 'archived' || signedFor(b.type)) return false;
    if (b.role === 'reviewer') return !!signedFor('created');
    if (b.role === 'approver') return !!signedFor('created') && !!signedFor('reviewed');
    return true;
  };

  const open = (b) => {
    setActive(b);
    setErr('');
    const match = (signers || []).find(s => String(sop[b.field] || '').toLowerCase().startsWith(s.name.toLowerCase()));
    setForm({ operator_uid: match?.operator_uid || '', pin: '', meaning: '' });
  };

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr('');
    try {
      await apiPost(`/api/sops/${sop.id}/signatures`, { role: active.role, ...form });
      setActive(null);
      refetch();
    } catch (ex) {
      setErr(ex.message);
    } finally {
      setForm(f => ({ ...f, pin: '' }));
      setBusy(false);
    }
  };

  return (
    <div>
      <h3 className="text-sm font-semibold text-gray-700 uppercase tracking-wide mb-3 pb-2 border-b border-gray-100 flex items-center gap-2">
        <ShieldCheck className="w-4 h-4" /> Signatures — v{version || '?'}
      </h3>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {BLOCKS.map(b => {
          const s = signedFor(b.type);
          return (
            <div key={b.role} className={`rounded-lg border p-3 ${s ? 'border-green-200 bg-green-50' : 'border-gray-200'}`}>
              <p className="text-[11px] text-gray-500 uppercase tracking-wide">{b.label}</p>
              <p className="text-xs text-gray-500 mb-2">Designated: {sop[b.field] || '—'}</p>
              {s ? (
                <div className="text-sm">
                  <p className="font-medium text-gray-900">{s.signer_name || s.signed_by}</p>
                  <p className="text-xs text-gray-600">{fmt(s.signed_at)}</p>
                  <p className="text-xs text-gray-600 mt-1">{s.meaning}</p>
                  <p className="text-[10px] text-gray-400 mt-1 font-mono" title={s.payload_hash}>PIN e-sig · {String(s.payload_hash || '').slice(0, 12)}</p>
                </div>
              ) : canOpen(b) ? (
                <button onClick={() => open(b)}
                  className="flex items-center gap-2 px-3 py-1.5 bg-navy-800 text-white rounded-lg hover:bg-navy-700 text-sm">
                  <PenLine className="w-4 h-4" /> Sign as {b.label}
                </button>
              ) : (
                <p className="text-xs text-gray-400 flex items-center gap-1"><Lock className="w-3 h-3" />
                  {sop.status === 'archived' ? 'Archived' : !canSign ? 'Read-only' : 'Waiting on previous signature'}
                </p>
              )}
            </div>
          );
        })}
      </div>
      {prior.length > 0 && (
        <details className="mt-3 text-xs text-gray-600">
          <summary className="cursor-pointer">Earlier revision signatures ({prior.length})</summary>
          <ul className="mt-2 space-y-1">
            {prior.map(s => (
              <li key={s.id}>v{s.version} · {s.role || s.signature_type} · {s.signer_name || s.signed_by} · {fmt(s.signed_at)}</li>
            ))}
          </ul>
        </details>
      )}

      <Modal isOpen={!!active} onClose={() => !busy && setActive(null)} title={active ? `Sign ${sop.sop_number} v${version} — ${active.label}` : ''}>
        {active && (
          <form onSubmit={submit} className="space-y-4">
            <p className="text-sm text-gray-600">
              By entering your PIN you electronically sign this SOP revision as <b>{active.label}</b>.
              This signature is the legally binding equivalent of your handwritten signature (KK-SOP-00101).
            </p>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Your name</label>
              <select required value={form.operator_uid} onChange={e => setForm({ ...form, operator_uid: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm">
                <option value="">Select…</option>
                {(signers || []).map(s => <option key={s.operator_uid} value={s.operator_uid}>{s.name}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Signature meaning (optional)</label>
              <input type="text" value={form.meaning} onChange={e => setForm({ ...form, meaning: e.target.value })}
                placeholder={`${active.label} signature for ${sop.sop_number} v${version}`}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">PIN</label>
              <input type="password" inputMode="numeric" autoComplete="off" required pattern="\d{4,12}"
                value={form.pin} onChange={e => setForm({ ...form, pin: e.target.value.replace(/\D/g, '') })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm tracking-widest" />
            </div>
            {err && <p className="text-sm text-red-600">{err}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" disabled={busy} onClick={() => setActive(null)} className="px-4 py-2 text-sm rounded-lg border">Cancel</button>
              <button type="submit" disabled={busy} className="px-4 py-2 text-sm rounded-lg bg-navy-800 text-white disabled:opacity-50">
                {busy ? 'Signing…' : 'Sign'}
              </button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
