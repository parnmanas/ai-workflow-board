import { t as translate } from '../../i18n/core';
import type { AgentSessionConfigOption } from '../../types';
import { runtimeLabel } from '../sessions/sessionTranscript.logic';

/** A Runtime Host describes its launch options in English. What is known here is shown in the reader's language. */
export function launchOptionText(option: AgentSessionConfigOption): AgentSessionConfigOption {
  if (option.category !== 'launch') return option;
  return {
    ...option,
    name: translate(option.name),
    description: option.description && translate(option.description),
    options: option.options.map((choice) => ({ ...choice, name: translate(choice.name), description: choice.description && translate(choice.description) })),
  };
}

/** What it means to choose nothing: a launch option that has a choice of its own names it, everything else is up to the CLI. */
export function defaultOptionLabel(option: AgentSessionConfigOption, cli: string): string {
  if (option.config_id === '__git_workflow') return translate('Main / master (default)');
  const own = option.category === 'launch' && option.options.find((choice) => choice.value === option.current_value);
  return own ? translate('{0} (default)', { 0: own.name }) : translate('{0} default', { 0: runtimeLabel(cli) });
}
