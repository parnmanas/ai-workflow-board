import React from 'react';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { modelChoices } from '../../cli/hostModels';
import { tokens } from '../../tokens';
import { Select, fieldLabelStyle } from '../common/Select';

/**
 * All execution surfaces preserve the host's model IDs, labels and order. With a `label` it is a form field drawn
 * like the CLI and Effort pickers beside it; without one it is the compact control of a session's settings bar.
 */
export default function RuntimeModelSelect({ models, labels, value, onChange, label, defaultDisabled = false, ...props }: {
  models: readonly string[];
  labels: Record<string, string>;
  value: string | null;
  onChange(value: string): void;
  label?: string;
  /** A live ACP session only accepts options reported by its adapter. */
  defaultDisabled?: boolean;
} & Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'value' | 'onChange'>) {
  useLocale();
  const choices = modelChoices(models, labels, value);
  const selected = value || (models.includes('default') ? 'default' : '');
  const offered = (choice: { value: string }) => !(defaultDisabled && (!choice.value || !models.includes(choice.value)));
  const typed = !models.length && !defaultDisabled;
  if (label && !typed) {
    const { style: _style, ...rest } = props;
    return <Select aria-label={translate('Model')} data-config-category="model" {...rest} label={label} value={selected}
      onChange={(e: React.ChangeEvent<HTMLSelectElement>) => onChange(e.target.value)}
      options={choices.map((choice) => ({ value: choice.value, label: choice.label, disabled: !offered(choice) }))} />;
  }
  const style: React.CSSProperties = label
    ? { width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: tokens.radii.md, border: `1px solid ${tokens.colors.border}`,
      background: tokens.colors.surface, color: tokens.colors.textStrong, fontSize: tokens.typography.fontSizeMd, fontFamily: 'inherit', ...props.style }
    : { minWidth: 0, maxWidth: '100%', padding: '8px 10px', borderRadius: tokens.radii.md,
      border: `1px solid ${tokens.colors.border}`, background: tokens.colors.surface,
      color: tokens.colors.textPrimary, fontSize: 12, ...props.style };
  const control = typed ? (
    <input {...Object.fromEntries(Object.entries(props).filter(([key]) => key.startsWith('data-')))} id={props.id} aria-label={props['aria-label'] || translate('Model')} data-config-category="model"
      disabled={props.disabled} title={props.title} style={style} value={value || ''}
      placeholder={translate('CLI default')} onChange={(e) => onChange(e.target.value)} />
  ) : (
    <select aria-label={translate('Model')} data-config-category="model" {...props}
      value={selected} style={style}
      onChange={(e) => onChange(e.target.value)}>
      {choices.map((choice) => <option key={choice.value} value={choice.value}
        disabled={!offered(choice)}>{choice.label}</option>)}
    </select>
  );
  return label
    ? <label style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}><span style={fieldLabelStyle}>{label}</span>{control}</label>
    : control;
}
