import React from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { t } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { useAuth } from '../../contexts/AuthContext';
import { BusinessIcon } from './BusinessIcon';
import { CompanyProvider, companyPath, useBusinessCompany } from './CompanyContext';

export default function BusinessLayout() {
  return useBusinessCompany() ? <BusinessShell /> : <CompanyProvider><BusinessShell /></CompanyProvider>;
}

function BusinessShell() {
  useLocale();
  const { hasPermission } = useAuth();
  const { pathname } = useLocation();
  const { company, companies, error, reloadCompanies } = useBusinessCompany()!;
  const business = hasPermission('business.manage');
  const marketing = hasPermission('marketing.manage') || hasPermission('marketing.approve_spend');
  const link = (path: string, icon: string, label: string) => <NavLink to={companyPath(path, company?.id)} end={path !== '/marketing'}>
    <BusinessIcon name={icon} size={17} /><span>{label}</span>
  </NavLink>;
  const needsCompany = business && pathname.startsWith('/business/') && !company;
  return <div className="business-shell">
    <div className="business-topbar">
      <nav className="business-nav" aria-label={t('Business 메뉴')}>
        {(business || marketing) && link('/business/home', 'home', t('Home'))}
        {business && <>
          {link('/business/operations', 'workflow', t('업무'))}
          {link('/business/mail', 'mail', t('메일'))}
          {link('/business/connectors', 'connector', t('커넥터'))}
          {link('/business', 'formation', t('회사'))}
        </>}
        {marketing && link('/marketing', 'growth', t('마케팅'))}
      </nav>
    </div>
    <div className="business-content">
      {error && <div role="alert" className="business-error">{error} <button onClick={() => void reloadCompanies().catch(() => {})}>{t('다시 불러오기')}</button></div>}
      {needsCompany ? companies ? <section className="business-page business-welcome">
        <h2>{t('먼저 AWB에 관리할 회사를 등록하세요.')}</h2>
        <Link className="ui-btn ui-btn-primary" to="/business">{t('회사 추가')}</Link>
      </section> : !error && <div role="status" className="business-loading">{t('비즈니스를 불러오는 중…')}</div>
        : <Outlet key={pathname === '/business' ? 'profile' : company?.id} />}
    </div>
  </div>;
}
