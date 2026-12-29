// AnalogGauge — canvas-based analog dial in LibreTune's dark style.
// Reuses the visual language from LibreTune's TsGauge (metallic bezel, dark
// face, gradient needle, colored warning zones).

import { useEffect, useRef } from 'react';

export interface GaugeSpec {
  name?: string;
  label: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  digits?: number;
  color?: string;
  redline?: number;           // draw a redline zone between redline..max
  warningLow?: number;        // warn zone below this
  warningHigh?: number;       // warn zone above this
  size?: number;              // px
  big?: boolean;              // larger variant (RPM)
}

const START = 135;   // degrees (start angle of sweep)
const SWEEP = 270;   // degrees of sweep

function toRad(d: number) { return (d * Math.PI) / 180; }

function polar(cx: number, cy: number, r: number, angDeg: number) {
  // angDeg measured clockwise from 12 o'clock (like a gauge)
  const a = toRad(angDeg - 90);
  return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
}

function valueToAngle(v: number, min: number, max: number): number {
  const t = Math.max(0, Math.min(1, (v - min) / (max - min)));
  return START + t * SWEEP;
}

export default function AnalogGauge({
  label, value, min, max, unit, digits = 0, color = '#58a6ff',
  redline, warningLow, warningHigh, size = 120, big = false,
}: GaugeSpec) {
  const cvs = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cv = cvs.current!;
    const dpr = window.devicePixelRatio || 1;
    const px = size * dpr;
    cv.width = px;
    cv.height = px;
    const ctx = cv.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const c = size / 2;
    const rOuter = size / 2 - 2;
    const rBezel = rOuter - 4;
    const rFace = rBezel - 4;
    const rTick = rFace - 10;
    const majorEvery = 5;

    ctx.clearRect(0, 0, size, size);

    // Bezell (metallic)
    const g = ctx.createLinearGradient(0, 0, size, size);
    g.addColorStop(0, '#3a3f47');
    g.addColorStop(0.5, '#17191e');
    g.addColorStop(1, '#24272e');
    ctx.beginPath();
    ctx.arc(c, c, rOuter, 0, Math.PI * 2);
    ctx.fillStyle = g;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#0b0d10';
    ctx.stroke();

    // Face
    ctx.beginPath();
    ctx.arc(c, c, rFace, 0, Math.PI * 2);
    const fg = ctx.createRadialGradient(c - rFace * 0.25, c - rFace * 0.25, rFace * 0.1, c, c, rFace);
    fg.addColorStop(0, '#101318');
    fg.addColorStop(1, '#05070a');
    ctx.fillStyle = fg;
    ctx.fill();
    ctx.strokeStyle = '#2c3138';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Zone arcs (redline / warning)
    const drawZone = (from: number, to: number, zoneColor: string) => {
      ctx.beginPath();
      ctx.arc(c, c, rTick - 2, toRad(valueToAngle(from, min, max) - 90), toRad(valueToAngle(to, min, max) - 90));
      ctx.strokeStyle = zoneColor;
      ctx.lineWidth = 5;
      ctx.stroke();
    };
    if (redline !== undefined && redline > min) drawZone(redline, max, '#f8514944');
    if (warningLow !== undefined) drawZone(min, warningLow, '#d2992244');
    if (warningHigh !== undefined && warningHigh < max) drawZone(warningHigh, max, '#d2992244');

    // Ticks + labels
    ctx.lineWidth = 1;
    const nMaj = Math.min(11, Math.max(5, Math.round((max - min) / Math.abs(max - min || 1) * 5)));
    const nTicks = nMaj * (majorEvery === 5 ? 2 : 4);
    for (let i = 0; i <= nTicks; i++) {
      const ang = valueToAngle(min + ((max - min) * i) / nTicks, min, max);
      const major = i % majorEvery === 0;
      const r0 = major ? rTick - 6 : rTick - 3;
      const p1 = polar(c, c, r0, ang);
      const p2 = polar(c, c, rTick, ang);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.strokeStyle = major ? '#cdd5df' : '#4c535d';
      ctx.lineWidth = major ? 2 : 1;
      ctx.stroke();

      if (major) {
        const v = min + ((max - min) * i) / nTicks;
        const labelVal = Math.round(v * (digits > 0 ? 10 ** digits : 1)) / (digits > 0 ? 10 ** digits : 1);
        const lp = polar(c, c, rTick - 16, ang);
        ctx.fillStyle = '#b6c0cc';
        ctx.font = `600 ${big ? 8 : 7}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(labelVal), lp.x, lp.y);
      }
    }

    // Needle
    const aVal = valueToAngle(value, min, max);
    const np = polar(c, c, rTick - 22, aVal);
    ctx.beginPath();
    ctx.moveTo(c, c);
    ctx.lineTo(np.x, np.y);
    const ng = ctx.createLinearGradient(c, c, np.x, np.y);
    ng.addColorStop(0, '#e0524d');
    ng.addColorStop(0.6, '#ff6a5e');
    ng.addColorStop(1, '#ffb3ad');
    ctx.strokeStyle = ng;
    ctx.lineWidth = 3.5;
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.beginPath();
    ctx.moveTo(c, c);
    ctx.lineTo(np.x, np.y);
    ctx.stroke();

    // Center cap (with gradient)
    ctx.beginPath();
    ctx.arc(c, c, 7, 0, Math.PI * 2);
    const cg = ctx.createRadialGradient(c - 2, c - 2, 1, c, c, 7);
    cg.addColorStop(0, '#7a828c');
    cg.addColorStop(1, '#30343a');
    ctx.fillStyle = cg;
    ctx.fill();
    ctx.strokeStyle = '#0b0d10';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Big digital readout at bottom
    const rv = Number.isInteger(value) ? value : Number(value.toFixed(digits));
    ctx.fillStyle = color;
    ctx.font = `700 ${big ? 20 : 15}px ui-monospace, Consolas, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(rv), c, c + rFace * 0.32);
    ctx.fillStyle = '#8b949e';
    ctx.font = `600 ${big ? 8 : 7}px system-ui, sans-serif`;
    ctx.fillText(unit, c, c + rFace * 0.32 + (big ? 12 : 10));

    // Label (name)
    ctx.fillStyle = '#b6c0cc';
    ctx.font = `600 ${big ? 9 : 8}px system-ui, sans-serif`;
    ctx.fillText(label, c, rTick + 16);
  }, [value, min, max, size, color, unit, digits, big, label, redline, warningLow, warningHigh]);

  return (
    <div className="gauge" style={{ width: size, height: size }}>
      <canvas ref={cvs} style={{ width: size, height: size }} />
    </div>
  );
}
