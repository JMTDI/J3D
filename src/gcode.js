// Facts read from the header and body of a sliced G-code file.
export function gcodeStats(text) {
  const g = re => (re.exec(text) || [])[1];
  return {
    time: g(/; estimated printing time \(normal mode\) = (.+)/),
    grams: g(/; total filament used \[g\] = ([\d.]+)/),
    mm: g(/; filament used \[mm\] = ([\d.]+)/),
    layers: g(/; total layer number: (\d+)/) || g(/; total layers count = (\d+)/),
  };
}

// Tools (filament slots) the job switches to, with the colour and type Orca recorded for each.
export function gcodeTools(text) {
  const list = re => ((re.exec(text) || [])[1] || '').split(/[;,]/).map(s => s.trim());
  const colours = list(/; filament_colour = (.+)/), types = list(/; filament_type = (.+)/);
  const used = new Set([0]);
  for (const m of text.matchAll(/^T(\d)\s*(?:;.*)?$/gm)) used.add(+m[1]);
  return [...used].sort().map(t => ({ tool: t, color: (colours[t] || '#FFFFFF').toUpperCase(), material: types[t] || 'PLA' }));
}
