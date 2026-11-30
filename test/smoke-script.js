'use strict';

// Прогон в живом окне: клики по реальному DOM, без доступа к внутренним переменным.
// Используется только при MOYA_SMOKE=1.

const script = `
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rows = () => document.querySelectorAll('#track-list .track-row');
  for (let i = 0; i < 120 && rows().length === 0; i += 1) await sleep(500);
  const out = { rows: rows().length };

  // 1. Играем первый трек из "Все треки".
  const first = rows()[0];
  out.first = first.querySelector('.track-title')?.textContent;
  first.querySelector('[data-play]').click();
  await sleep(1200);
  out.playing = document.querySelector('#current-title')?.textContent;

  // 2. Следующий трек — должен смениться, а не остаться тем же.
  document.querySelector('#next-track').click();
  await sleep(1200);
  out.afterNext = document.querySelector('#current-title')?.textContent;

  // 3. Назад — возвращаемся к первому.
  document.querySelector('#previous-track').click();
  await sleep(1200);
  out.afterPrev = document.querySelector('#current-title')?.textContent;

  // 4. Перемешивание: текущий трек остаётся, очередность меняется.
  const queueBefore = [...document.querySelectorAll('#queue-list .queue-item-text strong')].map((n) => n.textContent).join('|');
  document.querySelector('#shuffle-toggle').click();
  await sleep(500);
  const queueAfter = [...document.querySelectorAll('#queue-list .queue-item-text strong')].map((n) => n.textContent).join('|');
  out.shuffleActive = document.querySelector('#shuffle-toggle').classList.contains('active');
  out.currentKept = document.querySelector('#current-title')?.textContent;
  out.queueChanged = queueBefore !== queueAfter;
  out.queueSize = document.querySelectorAll('#queue-list .queue-item').length;

  // 5. Следующий в режиме перемешивания.
  document.querySelector('#next-track').click();
  await sleep(1200);
  out.afterShuffleNext = document.querySelector('#current-title')?.textContent;

  // 6. Выключаем перемешивание — состояние запоминается.
  document.querySelector('#shuffle-toggle').click();
  await sleep(300);
  out.shuffleStored = localStorage.getItem('shuffle');

  // 7. Громкость: предрассчитанные значения подхватились.
  out.loudnessTarget = (() => {
    const t = window.__smokeLoudness;
    return t ? 'exposed' : 'hidden';
  })();

  // 8. Ошибки рендерера.
  out.errors = (window.__errors || []).length;
  return JSON.stringify(out);
})()
`;

module.exports = { script };
