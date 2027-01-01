import { t } from '../i18n/core';
import type { VoicePhoneCall } from '../types';

const STATUS: Record<VoicePhoneCall['status'], string> = {
  dispatching: 'Submitting', dialing: 'Dialing', connected: 'Connected', ended: 'Call ended',
  failed: 'Call failed', unknown: 'Call status unknown', canceling: 'Ending call', canceled: 'Canceled', no_answer: 'No answer',
  analyzing: 'Processing call result',
};
const OUTCOME: Record<VoicePhoneCall['outcome'], string> = {
  unconfirmed: 'Unconfirmed', confirmed: 'Confirmed', alternative: 'Alternative offered', declined: 'Declined',
};
export const isCalling = (status: VoicePhoneCall['status']): boolean => ['dispatching', 'dialing', 'connected', 'canceling'].includes(status);
/** What came of the call is still to be said. */
export const awaitsResult = (status: VoicePhoneCall['status']): boolean => isCalling(status) || status === 'analyzing';
export const callStatusText = (status: VoicePhoneCall['status']): string => t(STATUS[status] || 'Call status unknown');
export const callOutcomeText = (outcome: VoicePhoneCall['outcome']): string => t(OUTCOME[outcome] || 'Unconfirmed');
/** What came of a call, in a word: the answer once it has ended, before that how far it is. */
export const callResultText = ({ status, outcome }: Pick<VoicePhoneCall, 'status' | 'outcome'>): string => status === 'ended' ? callOutcomeText(outcome) : callStatusText(status);
