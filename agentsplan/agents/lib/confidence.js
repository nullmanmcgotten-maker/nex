'use strict';
// Confidence comes from results after costs, never from how a message is worded.
function grade(rMultiples) {
  const n = rMultiples.length;
  if (n < 2) return { grade: 'C', n, mean: rMultiples[0] || 0, lowerBound: null };
  const mean = rMultiples.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(rMultiples.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  const lowerBound = mean - (1.645 * sd) / Math.sqrt(n);
  let g = 'C';
  if (n >= 30 && mean > 0) g = 'B';
  if (n >= 100 && lowerBound > 0) g = 'A';
  return { grade: g, n, mean, lowerBound };
}

/** Grade of one source and setup, from filled recorded outcomes (unfilled limits are not trades). */
function gradeOf(outcomes, source, setup) {
  return grade(outcomes
    .filter((o) => o.source === source && o.setup === setup && o.exit !== 'unfilled' && o.filled !== false)
    .map((o) => o.r));
}
module.exports = { grade, gradeOf };
