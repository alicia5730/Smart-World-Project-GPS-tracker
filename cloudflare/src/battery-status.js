// Ruwe ADC van Heltec V1.1 is geen geijkte batterijmeter.
// Geef nooit een exact percentage of resterende levensduur op basis hiervan.
export function batteryStatus(voltage) {
  if (voltage === null || voltage === undefined || voltage === '') return 'Onbekend';
  const v = Number(voltage);
  if (!Number.isFinite(v) || v < 2.5 || v > 4.4) return 'Onbekend';
  if (v < 3.45) return 'Lage spanningsmeting — controleren (ongekalibreerd)';
  return 'Spanning gemeten (ongekalibreerd)';
}
