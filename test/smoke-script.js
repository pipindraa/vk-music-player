// Проверка чистой установленной сборки: без debug-кода, перемешивание и next/prev работают.
const script = `
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rows = () => document.querySelectorAll('#track-list .track-row');
  for (let i = 0; i < 120 && rows().length === 0; i += 1) await sleep(500);
  const out = { rows: rows().length };

  const first = rows()[0];
  out.first = first.querySelector('.track-title')?.textContent;
  first.querySelector('[data-play]').click();
  await sleep(1200);
  out.playing = document.querySelector('#current-title')?.textContent;

  document.querySelector('#next-track').click();
  await sleep(1200);
  out.afterNext = document.querySelector('#current-title')?.textContent;

  document.querySelector('#previous-track').click();
  await sleep(1200);
  out.afterPrev = document.querySelector('#current-title')?.textContent;

  document.querySelector('#shuffle-toggle').click();
  await sleep(500);
  out.shuffleActive = document.querySelector('#shuffle-toggle').classList.contains('active');

  document.querySelector('#next-track').click();
  await sleep(1200);
  out.shuffleNext = document.querySelector('#current-title')?.textContent;

  out.version = document.querySelector('#app-version')?.textContent;
  out.errors = (window.__errors || []).length;
  return JSON.stringify(out);
})()
`;

module.exports = { script };
