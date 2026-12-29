// PresetDashboard — port of LibreTune's default dashboard templates
// (crates/libretune-core/src/dash/templates.rs): the Basic, Racing and Tuning
// layouts composed from realtime channels. Uses AnalogGauge for dials plus
// lightweight bar/readout cells, all driven by the same live values.
//
// Presets are chosen by a selector in App; the layout is simplified for the
// mobile viewport (wrap + relative ordering preserved as much as practical).

import AnalogGauge from './AnalogGauge';
import type { UnitPref } from '../lib/units';
import { displayChannel } from '../lib/units';

export type RealtimeMap = Record<string, number | boolean | number[] | string>;
export type PresetId = 'basic' | 'racing' | 'tuning';

const num = (r: RealtimeMap, k: string): number => {
  const v = r[k];
  return typeof v === 'number' && isFinite(v) ? v : 0;
};

function BarGauge({ label, value, min, max, unit, color, digits = 0 }: {
  label: string; value: number; min: number; max: number; unit: string;
  color: string; digits?: number;
}) {
  const pct = max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0;
  return (
    <div className="barGauge">
      <div className="bgLabel">{label} <span className="bgVal">{value.toFixed(digits)}{unit}</span></div>
      <div className="bgTrack">
        <div className="bgFill" style={{ width: `${pct * 100}%`, background: color }} />
      </div>
    </div>
  );
}

function Readout({ label, value, unit, color, digits = 0 }: {
  label: string; value: number | string; unit: string; color: string; digits?: number;
}) {
  const v = typeof value === 'number' ? value.toFixed(digits) : String(value);
  return (
    <div className="roCell" style={{ borderColor: color }}>
      <span className="roLabel">{label}</span>
      <span className="roVal" style={{ color }}>{v}<small>{unit}</small></span>
    </div>
  );
}

export default function PresetDashboard({ preset, rt, unitPref, setPreset }: {
  preset: PresetId;
  rt: RealtimeMap;
  unitPref: UnitPref;
  setPreset: (p: PresetId) => void;
}) {
  const cool = displayChannel('coolant', num(rt, 'coolant'), unitPref);
  const iat = displayChannel('iat', num(rt, 'iat'), unitPref);
  const map = displayChannel('map', num(rt, 'map'), unitPref);
  const afr = displayChannel('afr', num(rt, 'afr'), unitPref);
  const rpm = num(rt, 'rpm');
  // second fuel table etc. won't always exist; default 0

  const sel = (p: PresetId) => (
    <button className={`presetTab ${preset === p ? 'on' : ''}`} onClick={() => setPreset(p)}>
      {p}
    </button>
  );

  if (preset === 'racing') {
    return (
      <div className="presetDash">
        <div className="presetTabs">{sel('basic')}{sel('racing')}{sel('tuning')}</div>
        <div className="pdWrap pdRacing">
          <AnalogGauge label="RPM" value={rpm} min={0} max={9000} unit="rpm"
            color="#ff6a5e" redline={7200} size={190} big digits={0} />
          <div className="pdCol">
            <BarGauge label="OIL PRESS" value={num(rt, 'oilp')} min={0} max={300} unit="kPa" color="#58a6ff" />
            <BarGauge label="WATER" value={num(rt, 'coolant')} min={0} max={130} unit="°C" color="#3fb950" />
          </div>
          <div className="pdGrid">
            <Readout label="SPEED" value={num(rt, 'speed')} unit="kph" color="#d29922" digits={0} />
            <Readout label="AFR" value={afr.v} unit={afr.unit || 'AFR'} color="#bc8cff" digits={2} />
            <Readout label="BOOST" value={map.v} unit={map.unit || 'kPa'} color="#58a6ff" digits={0} />
            <Readout label="FUEL" value={num(rt, 'fuel') || 0} unit="%" color="#3fb950" digits={0} />
          </div>
        </div>
      </div>
    );
  }

  if (preset === 'tuning') {
    return (
      <div className="presetDash">
        <div className="presetTabs">{sel('basic')}{sel('racing')}{sel('tuning')}</div>
        <div className="pdWrap pdTuning">
          <AnalogGauge label="AFR" value={afr.v} min={afr.unit === 'λ' ? 0.55 : 8}
            max={afr.unit === 'λ' ? 1.36 : 20} unit={afr.unit || 'AFR'}
            color="#bc8cff" warningLow={afr.unit === 'λ' ? 0.78 : 11.5}
            warningHigh={afr.unit === 'λ' ? 1.09 : 16} size={150} digits={2} />
          <AnalogGauge label="MAP" value={map.v} min={0} max={250} unit={map.unit || 'kPa'}
            color="#58a6ff" warningHigh={200} size={130} digits={0} />
          <div className="pdCol">
            <BarGauge label="VE EST" value={num(rt, 've1') || 0} min={0} max={120} unit="%" color="#3fb950" digits={1} />
            <BarGauge label="DUTY" value={num(rt, 'duty') || 0} min={0} max={100} unit="%" color="#d29922" digits={1} />
          </div>
          <div className="pdGrid">
            <Readout label="LAMBDA" value={afr.unit === 'λ' ? afr.v : (num(rt, 'afr') / 14.7)} unit="λ" color="#3fb950" digits={3} />
            <Readout label="ADV" value={num(rt, 'advance') || 0} unit="°" color="#58a6ff" digits={1} />
            <Readout label="PW" value={num(rt, 'pw') || 0} unit="ms" color="#f78166" digits={2} />
            <Readout label="CLT" value={cool.v} unit={cool.unit || '°C'} color="#d29922" digits={0} />
          </div>
        </div>
      </div>
    );
  }

  // basic
  return (
    <div className="presetDash">
      <div className="presetTabs">{sel('basic')}{sel('racing')}{sel('tuning')}</div>
      <div className="pdWrap pdBasic">
        <AnalogGauge label="ENGINE RPM" value={rpm} min={0} max={9000} unit="rpm"
          color="#ff6a5e" warningHigh={6500} redline={7200} size={190} big digits={0} />
        <AnalogGauge label="AFR" value={afr.v} min={afr.unit === 'λ' ? 0.55 : 8}
          max={afr.unit === 'λ' ? 1.36 : 20} unit={afr.unit || 'AFR'}
          color="#3fb950" warningLow={afr.unit === 'λ' ? 0.78 : 11.5}
          warningHigh={afr.unit === 'λ' ? 1.09 : 16} size={190} digits={1} />
        <div className="pdCol pdBars">
          <BarGauge label="COOLANT" value={cool.v} min={-40} max={120} unit={cool.unit || '°C'} color="#58a6ff" />
          <BarGauge label="IAT" value={iat.v} min={-40} max={120} unit={iat.unit || '°C'} color="#3fb950" />
          <BarGauge label="MAP" value={map.v} min={0} max={250} unit={map.unit || 'kPa'} color="#58a6ff" />
        </div>
        <div className="pdGrid">
          <Readout label="BAT" value={num(rt, 'battery') || num(rt, 'batt')} unit="V" color="#3fb950" digits={2} />
          <Readout label="ADV" value={num(rt, 'advance') || 0} unit="°" color="#58a6ff" digits={1} />
          <Readout label="VE" value={num(rt, 've1') || 0} unit="%" color="#d29922" digits={0} />
          <Readout label="PW" value={num(rt, 'pw') || 0} unit="ms" color="#f78166" digits={2} />
        </div>
      </div>
    </div>
  );
}
