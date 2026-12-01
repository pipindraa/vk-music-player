// Проверка порядка «Моя музыка» как в ВК: открываем вкладку и читаем первые строки.
const script = `
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rows = () => document.querySelectorAll('#track-list .track-row');
  for (let i = 0; i < 160 && rows().length === 0; i += 1) await sleep(500);

  const out = { initialRows: rows().length };
  const tab = [...document.querySelectorAll('.tab')].find((t) => t.dataset.filter === 'myMusic');
  if (!tab) return JSON.stringify({ error: 'no myMusic tab' });
  tab.click();
  await sleep(1500);

  out.sortSelect = document.querySelector('#sort-select')?.value;
  out.listTitle = document.querySelector('#list-title')?.textContent;
  out.rows = rows().length;
  out.top = [...rows()].slice(0, 12).map((r) => ({
    title: r.querySelector('.track-title')?.textContent,
    artist: r.querySelector('.track-artist')?.textContent,
  }));
  out.errors = (window.__errors || []).length;
  return JSON.stringify(out);
})()
`;
module.exports = { script };
