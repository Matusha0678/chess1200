#!/usr/bin/env node
// Импорт выборки задач из Lichess puzzle dump в таблицу puzzles.
// Входной файл: lichess_db_puzzle.csv (распакованный из .zst).
// Выход: ~TARGET задач, сбалансированно по 10 бакетам рейтинга 500-2500.
//
// Запуск: node scripts/import-lichess-puzzles.mjs
// Опции (env): TARGET (default 500000), BATCH (default 500), DRY=1 (не писать в БД).

import fs from 'node:fs';
import readline from 'node:readline';
import { createClient } from '@supabase/supabase-js';
import { Chess } from 'chess.js';

// ── env ─────────────────────────────────────────────────────────────────────
function loadEnv(file) {
  const t = fs.readFileSync(file, 'utf8');
  const env = {};
  for (const line of t.split('\n')) {
    const m = /^([A-Z0-9_]+)=(.+)$/.exec(line.trim());
    if (m) env[m[1]] = m[2].replace(/^"|"$/g, '');
  }
  return env;
}
const env = loadEnv('.env.local');
const SUPABASE_URL = env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_KEY = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('Нет SUPABASE_URL / ANON_KEY в .env.local');
  process.exit(1);
}

const TARGET = parseInt(process.env.TARGET ?? '500000', 10);
const BATCH  = parseInt(process.env.BATCH ?? '500', 10);
const DRY    = process.env.DRY === '1';
const CSV    = 'lichess_db_puzzle.csv';

// ── Фильтр: сбалансированный по рейтингу ──────────────────────────────────
// 10 бакетов 500-2500 (с шагом 200). Каждому — TARGET/10 задач,
// отсортированных по популярности (NbPlays desc).
const BUCKETS = [
  [500, 700], [700, 900], [900, 1100], [1100, 1300], [1300, 1500],
  [1500, 1700], [1700, 1900], [1900, 2100], [2100, 2300], [2300, 2500],
];
const PER_BUCKET = Math.ceil(TARGET / BUCKETS.length);

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false },
});

// ── 1. Первый проход — собираем задачи по бакетам (храним только нужное) ──
console.log(`[1/3] Читаю ${CSV}, фильтрую по рейтингу 500-2500, баккетирую…`);
const buckets = BUCKETS.map(() => []);
const t0 = Date.now();
let rowsRead = 0, kept = 0;

const rl = readline.createInterface({ input: fs.createReadStream(CSV), crlfDelay: Infinity });
let header = true;

for await (const line of rl) {
  if (header) { header = false; continue; }
  rowsRead++;
  if (rowsRead % 500000 === 0) console.log(`   прочитано ${rowsRead.toLocaleString('ru')}`);
  if (!line) continue;
  // CSV без кавычек в этих полях: PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags
  const parts = line.split(',');
  if (parts.length < 8) continue;
  const rating = parseInt(parts[3], 10);
  if (!Number.isFinite(rating) || rating < 500 || rating > 2500) continue;
  const bi = Math.min(BUCKETS.length - 1, Math.floor((rating - 500) / 200));
  const nbPlays = parseInt(parts[6], 10) || 0;
  const bucket = buckets[bi];
  if (bucket.length < PER_BUCKET) {
    bucket.push({ id: parts[0], fen: parts[1], moves: parts[2], rating, nbPlays, themes: parts[7] });
    kept++;
  } else {
    // Простая замена наименее популярного, если текущий популярнее
    let minIdx = 0;
    for (let i = 1; i < bucket.length; i++) if (bucket[i].nbPlays < bucket[minIdx].nbPlays) minIdx = i;
    if (nbPlays > bucket[minIdx].nbPlays) {
      bucket[minIdx] = { id: parts[0], fen: parts[1], moves: parts[2], rating, nbPlays, themes: parts[7] };
    }
  }
}
console.log(`   всего строк: ${rowsRead.toLocaleString('ru')}, отобрано: ${kept.toLocaleString('ru')}, время: ${((Date.now()-t0)/1000).toFixed(1)}s`);
for (let i = 0; i < BUCKETS.length; i++) {
  console.log(`   bucket ${BUCKETS[i][0]}-${BUCKETS[i][1]}: ${buckets[i].length.toLocaleString('ru')}`);
}

// ── 2. Конвертация: применить первый ход ──────────────────────────────────
console.log(`\n[2/3] Конвертирую позиции (применяю ход соперника)…`);
const selected = buckets.flat();
const rows = [];
let converted = 0, skippedBad = 0;
const tConv = Date.now();
for (const p of selected) {
  try {
    const moves = p.moves.split(' ').filter(Boolean);
    if (moves.length < 2) { skippedBad++; continue; }
    const ch = new Chess(p.fen);
    const first = moves[0];
    const mv = ch.move({ from: first.slice(0, 2), to: first.slice(2, 4), promotion: first[4] || undefined });
    if (!mv) { skippedBad++; continue; }
    const fenAfter = ch.fen();
    rows.push({
      id: p.id,
      fen_start: p.fen,
      last_move: first,
      fen: fenAfter,
      solution: moves.slice(1),
      themes: p.themes.split(' ').filter(Boolean),
      rating: p.rating,
      plays: p.nbPlays,
    });
    converted++;
    if (converted % 50000 === 0) console.log(`   сконвертировано ${converted.toLocaleString('ru')}`);
  } catch { skippedBad++; }
}
console.log(`   готово: ${converted.toLocaleString('ru')}, пропущено: ${skippedBad.toLocaleString('ru')}, время: ${((Date.now()-tConv)/1000).toFixed(1)}s`);

if (DRY) {
  console.log('\n[DRY] не пишу в БД. Пример первой задачи:');
  console.log(JSON.stringify(rows[0], null, 2));
  process.exit(0);
}

// ── 3. Заливка в Supabase батчами с retry ─────────────────────────────────
console.log(`\n[3/3] Заливаю ${rows.length.toLocaleString('ru')} задач в Supabase батчами по ${BATCH}…`);
const tUp = Date.now();
let uploaded = 0, failedBatches = 0;
for (let i = 0; i < rows.length; i += BATCH) {
  const batch = rows.slice(i, i + BATCH);
  let ok = false;
  for (let attempt = 0; attempt < 3 && !ok; attempt++) {
    const { error } = await supabase.from('puzzles').upsert(batch, {
      onConflict: 'id', ignoreDuplicates: true,
    });
    if (!error) { ok = true; break; }
    const delay = (attempt + 1) * 2000;
    console.warn(`   batch ${i}-${i+batch.length}: ${error.message} (retry in ${delay}ms)`);
    await new Promise(r => setTimeout(r, delay));
  }
  if (ok) uploaded += batch.length;
  else failedBatches++;
  if ((i / BATCH) % 20 === 0 || i + BATCH >= rows.length) {
    const sec = (Date.now() - tUp) / 1000;
    const rate = uploaded / Math.max(1, sec);
    const eta = (rows.length - uploaded) / Math.max(1, rate);
    console.log(`   ${uploaded.toLocaleString('ru')}/${rows.length.toLocaleString('ru')} · ${rate.toFixed(0)} rows/s · ETA ${(eta/60).toFixed(1)} min`);
  }
}
console.log(`\nГотово. Загружено: ${uploaded.toLocaleString('ru')}. Падающих батчей: ${failedBatches}. Время: ${((Date.now()-tUp)/60000).toFixed(1)} min.`);
