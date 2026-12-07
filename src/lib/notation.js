// ---------------------------------------------------------------------------
// notation.js — turns a route's vertices/edges into copy-ready graph-theory
// notation: the path sequence P_k = (V1, e1, V2, e2, ..., Vn), the total
// weight sum, and full Markdown/LaTeX report tables across all routes.
// ---------------------------------------------------------------------------

function vertexLabel(vertex, index) {
  const name = (vertex.name || '').trim();
  return name ? `V${index + 1} (${name})` : `V${index + 1}`;
}

function latexText(value) {
  const replacements = {
    '\\': '\\textbackslash{}', '&': '\\&', '%': '\\%', '$': '\\$',
    '#': '\\#', '_': '\\_', '{': '\\{', '}': '\\}', '~': '\\textasciitilde{}',
    '^': '\\textasciicircum{}',
  };
  return String(value || '-').replace(/[\\&%$#_{}~^]/g, (character) => replacements[character]);
}

/** Plain-text path sequence, e.g. "P1 = (V1, e1, V2, e2, V3)" */
export function pathSequence(route) {
  const parts = [];
  route.vertices.forEach((v, i) => {
    parts.push(`V${i + 1}`);
    if (i < route.edges.length) parts.push(`e${i + 1}`);
  });
  return `${route.shortName} = (${parts.join(', ')})`;
}

export function totalWeightKm(route) {
  return route.edges.reduce((sum, e) => sum + (e.distanceKm || 0), 0);
}

/** "sum w(e_i) = 2.54 + 1.80 + 3.12 = 7.46 km" */
export function weightSumFormula(route) {
  if (!route.edges.length) return 'Σ w(e_i) = 0.00 km';
  const terms = route.edges.map((e) => e.distanceKm.toFixed(2)).join(' + ');
  const total = totalWeightKm(route).toFixed(2);
  return `Σ w(e_i) = ${terms} = ${total} km`;
}

/** Full Markdown block for a single route: vertex table + edge table + notation. */
export function routeMarkdown(route) {
  const lines = [];
  lines.push(`### ${route.shortName} — ${route.name}`);
  lines.push('');
  lines.push(`**Lintasan:** \`${pathSequence(route)}\``);
  lines.push('');
  lines.push(`**Total bobot:** \`${weightSumFormula(route)}\``);
  lines.push('');
  lines.push('| Simpul | Keterangan Lokasi | Koordinat |');
  lines.push('|---|---|---|');
  route.vertices.forEach((v, i) => {
    const coord = `${v.lat.toFixed(5)}, ${v.lng.toFixed(5)}`;
    lines.push(`| V${i + 1} | ${v.name || '-'} | ${coord} |`);
  });
  lines.push('');
  lines.push('| Sisi | Dari | Ke | Nama Jalan | Jarak w(e) (km) | Sumber |');
  lines.push('|---|---|---|---|---|---|');
  route.edges.forEach((e, i) => {
    lines.push(
      `| e${i + 1} | V${i + 1} | V${i + 2} | ${(e.streetName || 'Jalan Penghubung').replace(/\|/g, '\\|')} | ${e.distanceKm.toFixed(2)} | ${e.fallback ? 'Haversine (fallback)' : 'OSRM'} |`
    );
  });
  return lines.join('\n');
}

/** Full LaTeX block for a single route. */
export function routeLatex(route) {
  const lines = [];
  lines.push(`% ${route.shortName} — ${route.name}`);
  lines.push(`\\[ ${route.shortName} = (${route.vertices
    .map((v, i) => (i < route.edges.length ? `V_{${i + 1}}, e_{${i + 1}}` : `V_{${i + 1}}`))
    .join(', ')}) \\]`);
  lines.push('');
  lines.push('\\begin{table}[h]');
  lines.push('\\centering');
  lines.push(`\\caption{Simpul dan sisi pada ${route.shortName}}`);
  lines.push('\\begin{tabular}{|c|l|l|c|}');
  lines.push('\\hline');
  lines.push('\\textbf{Sisi} & \\textbf{Segmen} & \\textbf{Nama Jalan} & \\textbf{Jarak $w(e)$ (km)} \\\\');
  lines.push('\\hline');
  route.edges.forEach((e, i) => {
    lines.push(`$e_{${i + 1}}$ & $V_{${i + 1}} \\to V_{${i + 2}}$ & ${latexText(e.streetName || 'Jalan Penghubung')} & ${e.distanceKm.toFixed(2)} \\\\`);
  });
  lines.push('\\hline');
  lines.push('\\end{tabular}');
  lines.push('\\end{table}');
  lines.push('');
  const terms = route.edges.map((e, i) => `w(e_{${i + 1}})`).join(' + ');
  const values = route.edges.map((e) => e.distanceKm.toFixed(2)).join(' + ');
  lines.push(
    `\\[ \\sum_{i=1}^{${Math.max(route.edges.length, 1)}} w(e_i) = ${values || '0.00'} = ${totalWeightKm(route).toFixed(2)} \\text{ km} \\]`
  );
  return lines.join('\n');
}

/** Comparison table across every route — "Markdown" report footer. */
export function comparisonMarkdown(routes) {
  const lines = [];
  lines.push('## Perbandingan Rute');
  lines.push('');
  lines.push('| Rute | Jumlah Simpul | Jumlah Sisi | Total Jarak (km) |');
  lines.push('|---|---|---|---|');
  routes.forEach((r) => {
    lines.push(`| ${r.shortName} — ${r.name} | ${r.vertices.length} | ${r.edges.length} | ${totalWeightKm(r).toFixed(2)} |`);
  });
  const withDistance = routes.filter((r) => r.edges.length > 0);
  if (withDistance.length) {
    const shortest = withDistance.reduce((a, b) => (totalWeightKm(a) <= totalWeightKm(b) ? a : b));
    lines.push('');
    lines.push(`**Kesimpulan:** Rute dengan total jarak terpendek adalah **${shortest.shortName} (${shortest.name})** sejauh **${totalWeightKm(shortest).toFixed(2)} km**.`);
  }
  return lines.join('\n');
}

/** Full copy-ready Markdown for ALL routes (used by the "Copy Semua" button). */
export function fullReportMarkdown(routes) {
  const blocks = routes.filter((r) => r.vertices.length > 0).map(routeMarkdown);
  return [...blocks, '', comparisonMarkdown(routes)].join('\n\n');
}

/** Full copy-ready LaTeX for ALL routes. */
export function fullReportLatex(routes) {
  const blocks = routes.filter((r) => r.vertices.length > 0).map(routeLatex);
  return blocks.join('\n\n');
}
