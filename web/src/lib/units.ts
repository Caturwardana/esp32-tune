// Unit conversion layer — port of libretune-core/src/unit_conversion.rs.
// Pure functions; no I/O. Use for the unit-preference selector and any place a
// channel can be displayed in an alternate unit (temp, pressure, AFR, speed).

export type UnitPref = 'metric' | 'imperial';

export interface Units {
  celsiusToFahrenheit(c: number): number;
  fahrenheitToCelsius(f: number): number;
  kpaToPsi(k: number): number;
  psiToKpa(p: number): number;
  // lambda <-> afr with a stoich ratio
  lambdaToAfr(lambda: number, fuelType?: string): number;
  afrToLambda(afr: number, fuelType?: string): number;
  afrToLambdaValue(afr: number, stoich: number): number;
  kmhToMph(k: number): number;
  mphToKmh(m: number): number;
}

export function stoichAfr(fuelType?: string): number {
  switch (String(fuelType || '').toLowerCase()) {
    case 'gasoline': case 'petrol': return 14.7;
    case 'e85': return 9.8;
    case 'methanol': return 6.4;
    case 'ethanol': return 9.0;
    case 'lpg': case 'propane': return 15.5;
    case 'cng': case 'natural_gas': return 17.2;
    case 'diesel': return 14.5;
    default: return 14.7;
  }
}

export const UNITS: Units = {
  celsiusToFahrenheit: (c) => (c * 9) / 5 + 32,
  fahrenheitToCelsius: (f) => ((f - 32) * 5) / 9,
  kpaToPsi: (k) => k * 0.14503773773020923,
  psiToKpa: (p) => p / 0.14503773773020923,
  lambdaToAfr: (lambda, fuelType) => lambda * stoichAfr(fuelType),
  afrToLambda: (afr, fuelType) => afr / stoichAfr(fuelType),
  afrToLambdaValue: (afr, stoich) => afr / stoich,
  kmhToMph: (k) => k * 0.62137119223733,
  mphToKmh: (m) => m / 0.62137119223733,
};

export function litersToGallonsUS(l: number): number { return l * 0.26417205235815; }
export function gallonsUSToLiters(g: number): number { return g / 0.26417205235815; }
export function litersToGallonsImperial(l: number): number { return l * 0.21996924829909; }
export function gallonsImperialToLiters(g: number): number { return g / 0.21996924829909; }

// Format a value for the active unit preference. Channels are classified by
// their INI output-channel name (coolant, iat, map, afr, …); ordering matters
// (temperature before pressure so "oil temp" isn't treated as pressure).
// Everything unrecognised passes through unchanged.
export function displayChannel(name: string, value: number, unitPref: UnitPref): { v: number; unit?: string } {
  const n = String(name).toLowerCase();
  // Order matters: check temperature before pressure so "oil temp" isn't
  // treated as pressure. Speeduino names: coolant, iat, mat, clt, map,
  // oilp (pressure). Keep the set generous but precise on the common ones.
  const isTemp = /temp|coolant|clt|iat|mat|matraw|ect|cht/i.test(n) && !/map/.test(n);
  const isPress = /map|boost|baro|kpa|psi|bar|oilp|fuelp|press/i.test(n) && !/temp/.test(n);
  const isAfr = /afr|lambda|wideband|ego|o2/i.test(n) && !/temp/.test(n);
  if (isTemp && !isPress) {
    return unitPref === 'imperial' ? { v: UNITS.celsiusToFahrenheit(value), unit: '°F' } : { v: value, unit: '°C' };
  }
  if (isPress && !isTemp) {
    return unitPref === 'imperial' ? { v: UNITS.kpaToPsi(value), unit: 'psi' } : { v: value, unit: 'kPa' };
  }
  if (isAfr) {
    // AFR in metric, λ in imperial by default (matches LibreTune unit prefs)
    return unitPref === 'imperial' ? { v: UNITS.afrToLambda(value), unit: 'λ' } : { v: value, unit: 'AFR' };
  }
  return { v: value };
}
