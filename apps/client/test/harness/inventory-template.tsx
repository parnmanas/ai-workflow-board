// Dev-only preview of the Inventory workspace template for review screenshots
// (docs/app-modes.md "물품 관리 연결"). `?theme=dark` previews the dark theme.
import React from 'react';
import ReactDOM from 'react-dom/client';
import '../../src/design/ui.css';
import { applyWorkspaceAttribute, initializeTheme, setThemePreference } from '../../src/design/theme';
import { initializeLocale } from '../../src/i18n/core';
import InventoryHomeTemplate, { type InventoryRow } from '../../src/components/workspace/InventoryHomeTemplate';

// Stand-in product photos (small SVG drawings) so the preview shows the photo column the
// way real items will; the last item has no photo to show the empty placeholder.
const photo = (body: string, bg: string) => `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" fill="${bg}"/>${body}</svg>`,
)}`;
const PHOTOS = {
  motor: photo('<circle cx="48" cy="50" r="28" fill="#3f4652"/><circle cx="48" cy="50" r="20" fill="#b87333"/><circle cx="48" cy="50" r="8" fill="#d8dde3"/><rect x="45" y="12" width="6" height="16" rx="2" fill="#9aa3ad"/>', '#e9edf2'),
  esc: photo('<rect x="18" y="30" width="60" height="36" rx="4" fill="#1d4ed8"/><rect x="26" y="38" width="20" height="20" rx="2" fill="#0f172a"/><path d="M78 40h12M78 48h12M78 56h12" stroke="#b42318" stroke-width="4"/><path d="M6 44h12M6 54h12" stroke="#111827" stroke-width="4"/>', '#eef2f7'),
  battery: photo('<rect x="16" y="26" width="64" height="44" rx="6" fill="#f2c230"/><rect x="16" y="40" width="64" height="12" fill="#1f2937"/><text x="48" y="50" font-family="sans-serif" font-size="9" font-weight="700" fill="#f9fafb" text-anchor="middle">4S 1500</text><path d="M80 34h8M80 40h8" stroke="#b42318" stroke-width="3"/>', '#f4f1e8'),
  frame: photo('<path d="M20 20 76 76M76 20 20 76" stroke="#1f2937" stroke-width="9" stroke-linecap="round"/><rect x="38" y="38" width="20" height="20" rx="3" fill="#374151"/><circle cx="20" cy="20" r="7" fill="#6b7280"/><circle cx="76" cy="20" r="7" fill="#6b7280"/><circle cx="20" cy="76" r="7" fill="#6b7280"/><circle cx="76" cy="76" r="7" fill="#6b7280"/>', '#e7ebf0'),
};

const items: InventoryRow[] = [
  { id: 'm1', name: 'BLDC motor 2212 920KV', location: 'Shelf A · Bin 3', quantity: 42, reserved: 4, photoUrl: PHOTOS.motor },
  { id: 'm2', name: 'ESC 30A (BLHeli)', location: 'Shelf A · Bin 4', quantity: 3, low: true, photoUrl: PHOTOS.esc },
  { id: 'm3', name: 'LiPo battery 4S 1500mAh', location: 'Cabinet C · Fireproof bag', quantity: 12, reserved: 2, photoUrl: PHOTOS.battery },
  { id: 'm4', name: 'Carbon frame 250mm', location: 'Rack B · Top', quantity: 7, photoUrl: PHOTOS.frame },
  { id: 'm5', name: 'M3 × 8 hex screws', location: 'Drawer D · Small parts', quantity: 1250, unit: 'pcs' },
];

initializeTheme();
const theme = new URLSearchParams(location.search).get('theme');
if (theme === 'dark' || theme === 'light') setThemePreference(theme);
applyWorkspaceAttribute('inventory');
document.body.style.background = 'var(--awb-surface)';
document.body.style.fontFamily = 'var(--awb-font-sans)';

void initializeLocale().then(() => ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <InventoryHomeTemplate items={items} />
  </React.StrictMode>,
));
