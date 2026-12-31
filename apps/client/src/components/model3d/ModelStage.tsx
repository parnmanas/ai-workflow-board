import React, { useState } from 'react';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { APART_MOST, PLAIN_LOOK, type Look } from './look';
import ModelView from './ModelView';
import type { ModelFormat } from './modelFormat';
import type { Model } from './readModel';

type Side = NonNullable<Look['cut']>['side'];
const SIDES: Array<{ side: Side; name: () => string }> = [
  { side: 'width', name: () => translate('Width') },
  { side: 'depth', name: () => translate('Front to back') },
  { side: 'height', name: () => translate('Height') },
];

/** A 3D model on the whole screen: leave parts out, cut it open, take it apart. */
export default function ModelStage({ src, format, label, onError }: { src: string; format: ModelFormat; label: string; onError: (message: string) => void }) {
  useLocale();
  const [model, setModel] = useState<Model | null>(null);
  const [look, setLook] = useState<Look>(PLAIN_LOOK);
  const [listed, setListed] = useState(false);
  const parts = model?.parts ?? [];
  const { hidden, apart, cut } = look;
  const change = (part: Partial<Look>) => setLook((now) => ({ ...now, ...part }));
  // Eight equal nuts are one line of the list.
  const kinds = new Map<string, { name: string; color: string; numbers: number[] }>();
  parts.forEach(({ name, color }, i) => {
    const key = name ? `${name} ${color}` : String(i);
    const kind = kinds.get(key) ?? { name: name || translate('Part {0}', { 0: i + 1 }), color, numbers: [] };
    kind.numbers.push(i);
    kinds.set(key, kind);
  });
  const show = (numbers: number[], shown: boolean) => {
    const next = new Set(hidden);
    for (const number of numbers) if (shown) next.delete(number); else next.add(number);
    change({ hidden: next });
  };
  const slider = (name: string, value: number, onChange: (value: number) => void) => (
    <input type="range" min={0} max={100} value={Math.round(value * 100)} aria-label={name} onChange={(event) => onChange(Number(event.target.value) / 100)} />
  );

  return (
    <div className="awb-model-stage" onClick={(event) => event.stopPropagation()}>
      <div><ModelView src={src} format={format} label={label} look={look} full onModel={setModel} onError={onError} /></div>
      {model && (
        <div className="awb-model-panel">
          {listed && (
            <ul aria-label={translate('Parts')}>
              {[...kinds].map(([key, { name, color, numbers }]) => (
                <li key={key}>
                  <label title={name}>
                    <input type="checkbox" checked={!hidden.has(numbers[0])} onChange={(event) => show(numbers, event.target.checked)} />
                    <span className="awb-model-color" style={{ background: color }} />
                    <span className="awb-model-part">{name}</span>
                    {numbers.length > 1 && <span>× {numbers.length}</span>}
                  </label>
                </li>
              ))}
            </ul>
          )}
          {cut && (
            <div className="awb-model-row">
              <span role="group" aria-label={translate('Cut open')} className="awb-model-sides">
                {SIDES.map(({ side, name }) => (
                  <button key={side} type="button" aria-pressed={cut.side === side} onClick={() => change({ cut: { ...cut, side } })}>{name()}</button>
                ))}
              </span>
              {slider(translate('How deep the cut is'), cut.depth, (depth) => change({ cut: { ...cut, depth } }))}
            </div>
          )}
          {apart > 0 && <div className="awb-model-row">{slider(translate('How far the parts are apart'), apart / APART_MOST, (value) => change({ apart: Math.max(value, 0.01) * APART_MOST }))}</div>}
          <div className="awb-model-row">
            {parts.length > 1 && <button type="button" aria-pressed={listed} onClick={() => setListed(!listed)}>{translate('Parts')} {parts.length}</button>}
            {parts.length > 1 && <button type="button" aria-pressed={apart > 0} onClick={() => change({ apart: apart > 0 ? 0 : 1 })}>{translate('Take apart')}</button>}
            <button type="button" aria-pressed={Boolean(cut)} onClick={() => change({ cut: cut ? null : { side: 'width', depth: 0.5 } })}>{translate('Cut open')}</button>
          </div>
        </div>
      )}
    </div>
  );
}
