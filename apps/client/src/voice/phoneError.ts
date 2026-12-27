import { t } from '../i18n/core';

export function phoneErrorMessage(error: unknown, fallback = 'The phone service returned an error. Check its call log for details.'): string {
  const code = (error instanceof Error ? error.message : typeof error === 'string' ? error : '').trim();
  switch (code) {
    case 'invalid_destination':
      return t('Enter a valid phone number with a country code, or a Korean domestic number.');
    case 'kat_unsupported_number':
      return t('KAT Cloud supports Korean mobile (010), internet (070) and geographic numbers. Choose another provider for other numbers.');
    case 'phone_provider_not_configured':
      return t('Select a configured phone provider in Voice settings.');
    case 'phone_monthly_call_limit_reached':
      return t('This account has reached its monthly call limit. Check the limit in Voice settings.');
    case 'phone_account_required':
    case 'phone_account_not_owned':
      return t('Choose an account you own to access phone calls.');
    case 'eleven_realtime_max_agent_required':
      return t('Set the ElevenLabs Korean phone agent to Eleven Realtime v1 Max.');
    case 'elevenlabs_voice_override_not_allowed':
      return t('The ElevenLabs phone agent does not allow a per-call voice. Turn on the Voice ID override in the agent’s Security tab, or clear the phone voice in Voice settings.');
    case 'kat_outbound_gemini_agent_required':
      return t('Set the KAT Cloud agent to outbound calling with Gemini 3.8 Live.');
    case 'elevenlabs_agent_unavailable':
    case 'kat_agent_unavailable':
      return t('Check the agent ID and API key permissions in Voice settings.');
    case 'kat_plan_required':
      return t('Your KAT Cloud trial or plan cannot place this call. Check your plan and remaining minutes in the KAT Cloud console.');
    case 'kat_outbound_stopped':
      return t('KAT Cloud has stopped outbound calls for this project. Contact KAT Cloud support.');
    case 'kat_budget_stopped':
      return t('The KAT Cloud project reached its budget, so calls are paused. Raise the budget in the KAT Cloud console.');
    case 'kat_number_blocked':
      return t('KAT Cloud does not place calls to this number. It is blocked or has refused your calls.');
    case 'kat_lines_busy':
      return t('All KAT Cloud lines are in use. Try again when another call ends.');
    case 'kat_stream_unavailable':
      return t('KAT Cloud is not accepting calls right now. Try again later.');
    case 'kat_caller_number_invalid':
    case 'kat_caller_number_required':
      return t('Choose a caller number that belongs to your KAT Cloud project in Voice settings.');
    case 'kat_group_not_found':
    case 'kat_group_required':
      return t('AWB could not tell which KAT Cloud project to use. Check the KAT group ID in Voice settings.');
    case 'kat_signing_secret_unavailable':
      return t('AWB could not read the key KAT Cloud signs calls with. Check the permissions of the KAT Cloud API key.');
    case 'kat_stream_connect_failed':
    case 'kat_stream_format_unsupported':
      return t('The recipient answered, but the call audio did not reach AWB. Check that the AWB server address is reachable from the internet.');
    case 'phone_public_url_required':
      return t('AWB needs an HTTPS address on the internet to receive call audio. Set the server address in Settings.');
    case 'phone_bridge_interrupted':
      return t('The call was cut off because the AWB server restarted.');
    case 'openai_live_key_rejected':
      return t('OpenAI rejected the key. Check the GPT-Live key in Voice settings.');
    case 'openai_live_model_unavailable':
      return t('This OpenAI key cannot use GPT-Live. Check the model access of the project.');
    case 'openai_live_quota':
      return t('The OpenAI usage limit was reached or the credit ran out. Check billing on the OpenAI platform.');
    case 'openai_live_unavailable':
      return t('Could not start GPT-Live. Try again later.');
    case 'openai_live_disconnected':
      return t('GPT-Live disconnected during the call, so the call ended.');
    case 'provider_connection_unknown':
    case 'invalid_provider_response':
    case 'missing_provider_call_id':
    case 'provider_call_id_unknown':
    case 'provider_monitor_interrupted':
      return t('AWB could not confirm the call status. Check your provider’s call log before dialing again.');
    case 'provider_rejected_hangup':
    case 'elevenlabs_monitor_required':
      return t('Check the provider’s call log and end the call there if it is still active.');
    case 'provider_rejected_call':
      return t('The provider rejected the call. Check the caller number and destination in the provider dashboard.');
    case 'provider_http_401':
    case 'provider_http_403':
      return t('The provider declined the credentials. Check the API key and its permissions in Voice settings.');
    case 'provider_http_429':
      return t('The provider rate limit was reached. Check the provider dashboard.');
    case 'invalid_phone_request':
    case 'invalid_phone_objective':
    case 'invalid_phone_conditions':
    case 'phone_request_id_reused':
      return t('The call request is incomplete. Check the provider, objective and conditions.');
    case 'phone_call_not_found':
      return t('Could not find this call in the selected account.');
  }
  if (error instanceof TypeError) return t('AWB could not reach the phone service. Refresh call history before retrying.');
  if (/^provider_http_(5\d\d|408)$/.test(code)) return t('AWB could not confirm the call status. Check your provider’s call log before dialing again.');
  return t(fallback);
}
