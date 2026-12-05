'use strict';

// Чистка названий: убираем служебные приписки сайтов, дубли, приводим исполнителей
// к одному написанию. Работает только на отображение — файлы не переименовываются.

const JUNK_PATTERNS = [
  // [vk.com_reuploads], (vk.com_reuploads TEST version), [mp3uk.net], [433141315_456240757]
  /\[\s*[^\]]*?(?:vk\.com|reuploads|mp3uk|muzish|zaycev|muzofond|sefon|zvuk|bomba|hotplayer|kbps|bitrate|lyric|official|visualizer|\d{6,}_\d{6,})\s*[^\]]*?\]/gi,
  /\(\s*[^)]*?(?:vk\.com|reuploads|mp3uk|muzish|zaycev|muzofond|sefon|kbps|bitrate|lyric|official|visualizer|test version|текст песни)\s*[^)]*?\)/gi,
];

const SEP = /[\s\-–—_.!,]+/;

function collapseRepeats(text) {
  // "Six Lines, Two Dragons Six Lines, Two Dragons" -> "Six Lines, Two Dragons"
  const value = text.trim();
  for (let i = 1; i < value.length - 4; i += 1) {
    const head = value.slice(0, i).trim();
    const tail = value.slice(i).trim();
    if (head.length < 8) continue;
    if (head === tail) return head;
  }
  return value;
}

function stripJunk(value) {
  let text = String(value || '');
  for (const pattern of JUNK_PATTERNS) text = text.replace(pattern, ' ');
  return text
    .replace(/[\[(]\s*[\])]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s\-–—_.!,]+/, '')
    .replace(/[\s\-–—_.!,]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// "Suicideboy$ Were Better In 2015" у исполнителя $uicideboy$ — это $uicideboy$, а не Suicideboy$.
// Повтор исполнителя в начале названия убираем, чтобы не было "Suicideboy$ — Suicideboy$ ...".
function dropLeadingArtist(title, artist) {
  const value = String(title || '').trim();
  const names = String(artist || '')
    .split(/\s*(?:,|&|feat\.?|ft\.?|\bx\b|\bх\b)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
  for (const name of names) {
    if (!name) continue;
    const key = partKey(name);
    if (key.length < 3) continue;
    const head = value.slice(0, name.length);
    const headKey = partKey(head);
    if (!headKey) continue;
    const rest = value.slice(name.length);
    // совпадение по нормализованному ключу и граница слова после имени
    if (headKey === key && /^[\s\-–—_:|,.]/.test(rest)) {
      let trimmed = rest.replace(/^[\s\-–—_:|,.]+/, '').trim();
      // "… - $UICIDEBOY$ x GERM - Название": убираем ещё и фит перед тире
      trimmed = trimmed.replace(/^(?:x|х|feat\.?|ft\.?)\s+[^-–—]{1,40}?[-–—]\s*/i, '').trim();
      trimmed = trimmed.replace(/^(?:x|х|feat\.?|ft\.?)\s+/i, '').trim();
      if (trimmed.length >= 3) return trimmed;
    }
  }
  return value;
}

const FEAT = /^(feat\.?|ft\.?|при уч\.?)\s+/i;
// «feat.» оканчивается точкой, а \b между точкой и пробелом не срабатывает:
// разделитель съедал только «feat», и точка оставалась в начале следующего
// исполнителя (". FEDUK"). Точку в разделителе больше не оставляем.
// «x» — разделитель только отдельным словом: \bx\b ловил «x» внутри «x.x»,
// и от исполнителя оставалась одна точка.
const ARTIST_SPLIT = /\s*(&|\+|(?<=\s)[xх](?=\s)|,|\bfeat\.?(?=\s|$)|\bft\.?(?=\s|$))\s*/i;

function partKey(part) {
  return part
    .toLowerCase()
    // Диакритика: «cafuné» и «cafune» — один исполнитель. Раскладываем в NFD и
    // выбрасываем комбинирующие знаки, иначе «é» выпадала из ключа целиком
    // (латиница с ударением не проходит фильтр ниже).
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ё/g, 'е')
    .replace(/\$/g, 's')
    .replace(/[^0-9a-zа-я\u3040-\u30ff\u4e00-\u9fff]+/g, '');
}

function splitArtistParts(artist) {
  const parts = [];
  const separators = [];
  let cursor = 0;
  const value = String(artist || '').trim();
  const re = new RegExp(ARTIST_SPLIT.source, 'gi');
  let match = re.exec(value);
  while (match) {
    const before = value.slice(cursor, match.index).trim();
    if (before) {
      parts.push(before);
      separators.push(match[1]);
    } else if (parts.length) {
      // разделитель вплотную к предыдущему: "A, B" уже обработан, тут "A ,B"
      separators[separators.length - 1] = separators[separators.length - 1] || match[1];
    }
    cursor = match.index + match[0].length;
    match = re.exec(value);
  }
  const tail = value.slice(cursor).trim();
  if (tail) parts.push(tail);
  return { parts, separators };
}

function joinArtistParts(parts, separators) {
  let result = '';
  for (let i = 0; i < parts.length; i += 1) {
    const part = String(parts[i] || '').trim();
    if (!part) continue;
    if (!result) {
      result = part;
      continue;
    }
    const rawSep = separators[i - 1] || ',';
    const sep = /^x$/i.test(rawSep) || /^х$/i.test(rawSep) ? 'x' : rawSep;
    if (sep === ',') {
      result = `${result.replace(/\s*[,&+]\s*$/, '')}, ${part}`;
    } else {
      result = `${result.replace(/\s*[,&+]\s*$/, '')} ${sep} ${part}`;
    }
    result = result.replace(/\s+/g, ' ');
  }
  return result.trim();
}

function splitArtists(artist) {
  const { parts } = splitArtistParts(artist);
  return parts.filter(Boolean);
}

function score(spelling) {
  let value = 0;
  if (spelling !== spelling.toLowerCase()) value += 1;
  if (spelling !== spelling.toUpperCase()) value += 1;
  if (spelling.includes('$')) value += 0.5;
  return value;
}

// Собирает карту «ключ -> каноничное написание» по всем исполнителям библиотеки.
// Побеждает самое частое написание; при равенстве — более «смешанный» регистр.
function buildArtistMap(artists) {
  const groups = new Map();
  for (const raw of artists) {
    for (const part of splitArtists(raw)) {
      const bare = part.replace(FEAT, '').trim();
      if (!bare) continue;
      const key = partKey(bare);
      if (!key) continue;
      let entry = groups.get(key);
      if (!entry) {
        entry = { forms: new Map() };
        groups.set(key, entry);
      }
      entry.forms.set(bare, (entry.forms.get(bare) || 0) + 1);
    }
  }
  const map = new Map();
  for (const [key, entry] of groups) {
    let best = null;
    let bestRank = -1;
    for (const [form, count] of entry.forms) {
      const rank = count * 10 + score(form);
      if (rank > bestRank) {
        bestRank = rank;
        best = form;
      }
    }
    map.set(key, best);
  }
  return map;
}

function canonicalArtist(artist, map) {
  const { parts, separators } = splitArtistParts(stripJunk(artist));
  const out = [];
  for (const part of parts) {
    // "feat. X" — исполнитель, а не продолжение списка, но разделитель уже съеден.
    const featMatch = part.match(FEAT);
    const tail = featMatch ? part.slice(featMatch[0].length).trim() : part.trim();
    if (!tail) { out.push(part); continue; }
    const canon = map.get(partKey(tail)) || tail;
    out.push((featMatch ? 'feat. ' : '') + canon);
  }
  const joined = joinArtistParts(out, separators);
  return joined || 'Неизвестный исполнитель';
}

// Файлы вида "lil peep - Hate My Life" и "Lil Peep - hate my life" — это один трек.
function displayKey(artist, title) {
  return partKey(artist) + '\u0000' + partKey(title);
}

// Ключ трека для базы плейлистов: тот же вид, что у сканера библиотеки.
// Считается из «сырых» исполнителя и названия (из имени файла или записи ВК)
// и не зависит от того, какое написание исполнителя выбрала библиотека:
// partKey выбрасывает регистр и знаки, stripJunk убирает приписки сайтов.
// artistMap намеренно не используется: иначе ключ менялся бы от состава
// библиотеки, и подборка «теряла» бы треки после пересканирования.
function songKey(artist, title) {
  const rawArtist = stripJunk(artist) || 'Неизвестный исполнитель';
  const canonical = canonicalArtist(rawArtist, new Map());
  const clean = cleanTitle(stripJunk(title), canonical) || stripJunk(title);
  return displayKey(canonical, clean);
}

function cleanText(value) {
  return collapseRepeats(stripJunk(value));
}

function cleanTitle(title, artist) {
  return dropLeadingArtist(cleanText(title), artist);
}

module.exports = {
  buildArtistMap,
  canonicalArtist,
  cleanText,
  cleanTitle,
  collapseRepeats,
  displayKey,
  dropLeadingArtist,
  partKey,
  songKey,
  splitArtists,
  stripJunk,
};

