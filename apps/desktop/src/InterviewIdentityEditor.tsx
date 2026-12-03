import { useEffect, useRef, useState } from "react";
import { rest, type ApplicationItem, type InterviewIdentity } from "./api";
import { useCachedCatalog } from "./Applications";
import { Button, Dialog, Field, Input, Select } from "./ui";

export function InterviewIdentityEditor({ id, initial, onSaved, onClose }: {
  id: string; initial: InterviewIdentity; onSaved: (identity: InterviewIdentity) => void; onClose: () => void;
}) {
  const [original] = useState(initial);
  const [role, setRole] = useState(original.job_title ?? "");
  const [company, setCompany] = useState(original.company ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const cached = useCachedCatalog()?.applications;
  const [applications, setApplications] = useState<ApplicationItem[]>([]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (cached) return;
    let current = true;
    void rest.applications().then(result => { if (current) setApplications(result.applications); }).catch(() => {});
    return () => { current = false; };
  }, [cached]);
  const choices = cached ?? applications;
  const fields: { role?: string | null; company?: string | null } = {};
  if ((role.trim() || null) !== original.job_title) fields.role = role.trim() || null;
  if ((company.trim() || null) !== original.company) fields.company = company.trim() || null;
  const changed = Object.keys(fields).length > 0;
  const save = async () => {
    if (busy || !changed) return;
    setBusy(true); setError("");
    try {
      const identity = await rest.saveInterviewIdentity(id, fields);
      if (mounted.current) onSaved(identity);
    } catch (e) {
      if (mounted.current) { setError(String(e)); setBusy(false); }
    }
  };
  return <Dialog open title="Interview role and company" onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <form className="ui-stack" onSubmit={event => { event.preventDefault(); void save(); }}>
      {choices.length > 0 && <Field label="Fill from an application">
        <Select value="" disabled={busy} onChange={event => {
          const application = choices.find(item => item.id === event.target.value);
          if (application) { setRole(application.role); setCompany(application.company); }
        }}>
          <option value="">Choose an application</option>
          {choices.map(item => <option key={item.id} value={item.id}>{item.company} · {item.role}</option>)}
        </Select>
      </Field>}
      <Field label="Role"><Input maxLength={200} value={role} disabled={busy} onChange={event => setRole(event.target.value)} /></Field>
      <Field label="Company"><Input maxLength={200} value={company} disabled={busy} onChange={event => setCompany(event.target.value)} /></Field>
      {error && <p className="ui-field-error" role="alert">{error}</p>}
      <div className="ui-row-inline">
        <Button type="submit" variant="primary" loading={busy} disabled={!changed}>Save</Button>
        <Button disabled={busy} onClick={onClose}>Cancel</Button>
      </div>
    </form>
  </Dialog>;
}
