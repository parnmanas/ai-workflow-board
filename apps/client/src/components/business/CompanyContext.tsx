import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../../api';
import type { BusinessCompany } from '../../business.types';
import { useAuth } from '../../contexts/AuthContext';
import { t } from '../../i18n/core';
import { useLocale } from '../../i18n/react';

export function companyPath(path: string, id?: string) {
  return id ? `${path}${path.includes('?') ? '&' : '?'}company=${encodeURIComponent(id)}` : path;
}

interface Selection {
  companies: BusinessCompany[] | null;
  company?: BusinessCompany;
  error: string;
  reloadCompanies(): Promise<BusinessCompany[]>;
  switchCompany(id: string): void;
}

const CompanyContext = createContext<Selection | null>(null);
export const useBusinessCompany = () => useContext(CompanyContext);

/** AppLayout owns the selection so the sidebar and the active route always see the same company. */
export function CompanyProvider({ children }: { children: React.ReactNode }) {
  const { user, hasPermission } = useAuth();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const active = hasPermission('business.manage') && /^\/(business|marketing)(\/|$)/.test(pathname);
  const [companies, setCompanies] = useState<BusinessCompany[] | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const version = useRef(0);
  const pending = useRef(Promise.resolve());
  const lastRequested = useRef('');
  const key = `business.company.${user?.id}`;
  const reloadCompanies = useCallback(async () => {
    const request = ++version.current;
    const [rows, preference] = await Promise.all([api.listBusinessCompanies(), api.getBusinessSelection()]);
    if (request !== version.current) return rows;
    setCompanies(rows);
    setError('');
    setSaved(preference?.company_id || '');
    return rows;
  }, []);
  useEffect(() => {
    if (!active) return;
    let live = true;
    void reloadCompanies().catch(e => { if (live) setError(e.message); });
    return () => { live = false; ++version.current; setCompanies(null); setSaved(''); setError(''); };
  }, [active, key, reloadCompanies]);

  const params = new URLSearchParams(search);
  const requested = params.get('company') || params.get('company_id');
  const explicit = companies?.find(c => c.id === requested);
  const company = explicit || companies?.find(c => c.id === saved) || companies?.[0];
  const id = company?.id;
  const switchCompany = (next: string) => {
    // Never carry a resource id, a draft, OAuth parameters or a mailbox filter across companies.
    const path = pathname.startsWith('/marketing') ? '/marketing' : pathname;
    navigate(companyPath(path, next));
  };
  useEffect(() => {
    if (!active || !companies) return;
    const next = new URLSearchParams(search);
    if (requested && requested !== id) {
      navigate(companyPath(pathname.startsWith('/marketing') ? '/marketing' : pathname, id), { replace: true });
    } else if (id && (next.get('company') !== id || next.has('company_id'))) {
      next.delete('company_id');
      next.set('company', id);
      navigate({ pathname, search: next.toString() }, { replace: true });
    }
    try {
      if (id) sessionStorage.setItem(key, id);
      else sessionStorage.removeItem(key);
    } catch { /* Browser storage is optional. */ }
  }, [active, companies, id, key, navigate, pathname, requested, search]);

  useEffect(() => {
    if (!active || !id) { lastRequested.current = ''; return; }
    if (lastRequested.current === id) return;
    const previous = lastRequested.current;
    lastRequested.current = id;
    if (!previous && saved === id) return;
    // Keep rapid switches ordered, even while a previous write is still in flight.
    pending.current = pending.current.then(async () => {
      if (lastRequested.current !== id) return;
      try {
        await api.selectBusinessCompany(id);
        if (lastRequested.current === id) { setSaved(id); setError(''); }
      } catch (e) {
        if (lastRequested.current === id) {
          lastRequested.current = '';
          setError((e as Error).message);
        }
      }
    });
  }, [id, active, saved, companies]);

  // Hold the outlet while a removed company and its resource parameters are being replaced.
  const resolving = requested && companies && !explicit;
  return <CompanyContext.Provider value={{ companies: resolving ? null : companies, company: resolving ? undefined : company, error, reloadCompanies, switchCompany }}>{children}</CompanyContext.Provider>;
}

export function CompanyPicker({ sidebar, onPick }: { sidebar?: boolean; onPick?(): void }) {
  useLocale();
  const selection = useBusinessCompany();
  if (!selection?.companies?.length) return null;
  return <select className={sidebar ? 'business-sidebar-picker' : 'business-company-picker'}
    aria-label={sidebar ? t('사이드바 회사 선택') : t('관리할 회사')} title={selection.company?.name}
    value={selection.company?.id || ''} onChange={event => { selection.switchCompany(event.target.value); onPick?.(); }}>
    {selection.companies.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
  </select>;
}
