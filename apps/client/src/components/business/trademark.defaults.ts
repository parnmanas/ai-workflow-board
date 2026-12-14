import type { TrademarkInput } from '../../business.types';

export function emptyTrademark(owner: string): TrademarkInput {
  return { mark: '', mark_type: 'word', owner_name: owner, domicile_country: '', goods_services: '', classes: [], filing_basis: 'undecided',
    evidence_notes: '', phase: 'preparing', attorney_name: '', attorney_email: '', attorney_notes: '', engagement_url: '', serial_number: '',
    registration_number: '', next_due_on: '', deadline_source: '', notes: '' };
}
