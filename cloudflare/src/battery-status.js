// Indicatieve 1S Li-ion/LiPo curve, gelijk aan de Heltec firmware.
// Ruwe ADC is ongekalibreerd; dit is geen gemeten laadpercentage.
const curve = [[3300,0],[3500,5],[3600,10],[3700,20],[3750,30],[3800,40],[3850,50],[3900,60],[4000,75],[4100,90],[4200,100]];
export function batteryPercentage(voltage) {
  if (voltage === null || voltage === undefined || voltage === '' ||
      (typeof voltage !== 'number' && typeof voltage !== 'string')) return null;
  const v = Number(voltage);
  if (!Number.isFinite(v) || v < 2.5 || v > 4.4) return null;
  const mv = Math.round(v * 1000);
  if (mv <= curve[0][0]) return 0;
  if (mv >= curve.at(-1)[0]) return 100;
  for (let i = 1; i < curve.length; i++) {
    const [v1,p1] = curve[i-1], [v2,p2] = curve[i];
    if (mv <= v2) return Math.round(p1 + (mv-v1)/(v2-v1)*(p2-p1));
  }
  return null;
}
export function batteryStatus(voltage) {
  const pct = batteryPercentage(voltage);
  if (pct === null) return 'Onbekend';
  const label = pct <= 10 ? 'Kritiek' : pct <= 20 ? 'Laag' : pct <= 50 ? 'Matig' : 'Goed';
  return label + ' (' + pct + '% geschat; ongekalibreerd)';
}
