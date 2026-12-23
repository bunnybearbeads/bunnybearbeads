/**
 * Сборка данных сайта из базы изделий в Dropbox.
 *
 * `data/` — симлинк на папку в Dropbox, в git она не попадает. Одно изделие — одна папка:
 *
 *   data/
 *     Lumi/
 *       Lumi.json ← данные изделия, имя = имя папки: данные сайта, штуки (items), privateNote, даты
 *       site/…           ← фото и видео; на сайт попадают только файлы, указанные в JSON изделия
 *       …              ← что угодно ещё: процесс, схемы, черновики
 *     _families/       ← семейства, папка на семейство: cats/cats.json, рядом — фото семейства
 *     _system/         ← служебное (папки с «_» в начале — не изделия):
 *       *.schema.json    ← подсказки для редактора (scripts/data-rules.mjs)
 *       demo/            ← демо-база той же структуры (со своей _system): примеры сложных случаев.
 *                          На сайт — только с DATA_DEMO=1 (`npm run dev:demo`), вместо настоящей базы
 *
 * На сайт уходят только изделия с `"site": true`:
 *   - src/content/products/<slug>.json — без items, privateNote, дат, maker; штуки в наличии свёрнуты в количество
 *     и цену по точкам, плюс цена в шапке и ремейк (статус и цена);
 *   - src/content/families/<id>.json;
 *   - public/images/products/<slug>/<путь из JSON изделия> — фото, сжатые в несколько размеров
 *     (JPEG, scripts/photos.mjs), и копии видео (+ постеры к ним, scripts/generate-posters.mjs).
 * Всё это генерируется и лежит в .gitignore.
 *
 * Любая проблема в базе роняет сборку со списком всего, что надо поправить:
 * битый JSON, конфликтная копия Dropbox, файл не найден или не скачан («только онлайн»),
 * дубль slug или id штуки, неизвестная точка, семейство ссылается на неизвестный товар.
 * Изделия с `"site": false` в семействах просто не показываются; семейство, где на сайте
 * меньше двух изделий, на сайт не уходит.
 *
 * Запускается сам при `astro dev` и `astro build` (интеграция в astro.config.mjs), в dev ещё и
 * следит за `data/`. Вручную: `npm run export-data`.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import ffmpegPath from 'ffmpeg-static';
import { generateMissingPosters } from './generate-posters.mjs';
import { photoFiles, photoWidths, readPhotoSize, syncPhotos } from './photos.mjs';
import {
  ADDITIONAL_BEAD_COLORS, ADDITIONAL_BEADS, ATTACH_TO, BEADS, BRACELET_PARTS, braceletOptions, CATEGORIES, CHARM_FINDING_KEYS, FINDINGS_FIELDS, LEGACY_KEYS, TAGS, COLORS_PUBLIC, CREDIT_CRAFTERS, PHOTOGRAPHERS, SIZE_FIELDS, DATE_FORMATS, DATE_OR_INTERVAL_FORMATS, DEMO_DIR, FAMILIES_DIR, familyEntries, OLD_FAMILIES_DIR, ITEM_ID_RE, LOCATION_ORDER, MAKERS, MATERIAL_FIELDS, OUT_TYPES, THREADS, PARTIAL_DATE_RE, SLUG_RE,
  THUMB_EXTENSIONS, THUMBS_DIR, schemaFiles, thumbKey,
} from './data-rules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** DATA_DEMO=1 — демо-база data/_system/demo вместо настоящей (`npm run dev:demo`) */
export const IS_DEMO = Boolean(process.env.DATA_DEMO);
const DATA_DIR = IS_DEMO ? path.join(ROOT, 'data', DEMO_DIR) : path.join(ROOT, 'data');

const OUT_PRODUCTS = path.join(ROOT, 'src/content/products');
const OUT_FAMILIES = path.join(ROOT, 'src/content/families');
const OUT_MEDIA = path.join(ROOT, 'public/images/products');
const MEDIA_URL = '/images/products';
/** Кэш сжатых фото (что и из какого оригинала уже сжато) — вне git, только на этом компьютере */
const PHOTO_CACHE = path.join(ROOT, 'node_modules/.cache/bunnybearbeads', IS_DEMO ? 'photos-demo.json' : 'photos.json');

const BLOCK_TAG_RE = /<\/?(p|div|ul|ol|li|h[1-6]|blockquote)\b/i;
const VIDEO_RE = /\.(mp4|webm|ogg|mov)$/i;
const execFileAsync = promisify(execFile);
/** Фото изделия (gallery) — строго 3:4, вертикальные: под эту пропорцию свёрстаны галерея и карточки */
const PHOTO_RATIO = { width: 3, height: 4 };
/** Превью для плашки семейства (thumb) — 40:22, то есть 20:11: 240×132 */
const THUMB_RATIO = { width: 20, height: 11 };
/** Точно, без допуска: 2213×2952 не проходит как 3:4 — кадрировать до 2211×2948 */
const isRatio = (width, height, ratio) => width * ratio.height === height * ratio.width;
/** Конфликтные копии Dropbox: «file (Tony's conflicted copy 2026-11-23).json», в русском интерфейсе — «конфликтующая копия» */
const CONFLICT_RE = /conflicted copy|конфликтующая копия/i;
/** Служебные поля, которые на сайт не попадают никогда */
// tags — пока не на сайт: выводить начнём вместе с каталогом (тогда — в content.config.ts и переводы)
// canonicalItem — только выбор штуки: на сайт идут её размер, материалы, attachTo и layers (см. toSales)
const PRIVATE_FIELDS = ['$schema', 'slug', 'site', 'needsPhoto', 'needsSizePhoto', 'canonicalItem', 'items', 'locationNotes', 'remakeNote', 'privateNote', 'tags'];
const OUT_FIELDS = ['type', 'date', 'paid', 'privateNote'];
const FLAWED_FIELDS = ['price', 'privateNote'];
/** Обязательно у изделий с "site": true (credits — отдельно, в checkCredits) */
const SITE_REQUIRED = [
  ['description', 'описание'],
  ['gallery', 'хотя бы одно фото'],
];
const REMAKE_FIELDS = ['price', 'publicNote', 'publicNoteImages', 'privateNote'];
/** Старые имена комментариев: в базе теперь видно, что попадает на сайт (public), а что нет (private) */
const RENAMED_NOTES = { note: 'publicNote', noteImages: 'publicNoteImages', memo: 'privateNote' };

/** Ищет старые имена (note, noteImages, memo) на любой глубине — по одной ошибке на путь */
function checkRenamedNotes(value, where, errors, at = '') {
  if (Array.isArray(value)) {
    value.forEach((x, i) => checkRenamedNotes(x, where, errors, `${at}[${i}]`));
  } else if (value && typeof value === 'object') {
    for (const [key, x] of Object.entries(value)) {
      const field = at ? `${at}.${key}` : key;
      if (RENAMED_NOTES[key]) errors.push(`${where}, ${field}: поле "${key}" теперь называется "${RENAMED_NOTES[key]}"`);
      checkRenamedNotes(x, where, errors, field);
    }
  }
}

/** Комментарий из базы → как его ждёт сайт: { note, noteImages } */
const toSiteNote = ({ publicNote, publicNoteImages, ...rest } = {}) => ({
  ...rest,
  ...(publicNote ? { note: publicNote } : {}),
  ...(publicNoteImages ? { noteImages: publicNoteImages } : {}),
});

const GENERATED_NOTE = 'Generated by scripts/export-data.mjs from data/. Do not edit: changes will be overwritten.';

class DataErrors extends Error {
  constructor(errors) {
    super(`В базе изделий проблем: ${errors.length}. Сайт не собран, поправьте:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  }
}

async function walkFiles(dir, onFile) {
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) await walkFiles(fullPath, onFile);
    else if (entry.isFile()) await onFile(fullPath, entry.name);
  }
}

async function readJson(file, errors) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (error) {
    errors.push(`${path.relative(DATA_DIR, file)}: ${error.message}`);
    return null;
  }
}

/**
 * Читает базу: папки изделий и семейства. Ничего не пишет.
 * Возвращает публичные данные и список файлов для копирования; ошибки копит в `errors`.
 */
async function collect(dataDir, errors, logger) {
  // Конфликтные копии — по всей базе, включая фото
  await walkFiles(dataDir, (file, name) => {
    if (CONFLICT_RE.test(name)) errors.push(`конфликтная копия Dropbox — разберитесь, какая версия правильная, лишнюю удалите: ${path.relative(dataDir, file)}`);
  });

  const products = new Map(); // slug → публичные данные (только site: true)
  const media = new Map(); // путь в public → исходный файл
  const slugOwners = new Map(); // slug → папка
  const hiddenSlugs = new Set(); // изделия с "site": false
  const titleOwners = new Map(); // название без учёта регистра → папка
  const itemOwners = new Map(); // id штуки → slug
  const photos = new Map(); // фото → копии разных размеров: путь в public без ширины и расширения → { source, widths }
  const photoReads = []; // размер фото читается в конце, все файлы разом
  // Превью thumb: ключ имени (thumbKey) → файл в _thumbs. Лишние файлы (изделий ещё нет) не мешают
  const thumbsDir = path.join(dataDir, THUMBS_DIR);
  const thumbs = new Map();
  if (fs.existsSync(thumbsDir)) {
    for (const name of (await fsp.readdir(thumbsDir)).sort()) {
      const ext = path.extname(name).toLowerCase();
      if (!THUMB_EXTENSIONS.includes(ext)) continue;
      const key = thumbKey(name.slice(0, -ext.length));
      if (thumbs.has(key)) errors.push(`${THUMBS_DIR}: два thumb для одного изделия: ${path.basename(thumbs.get(key))} и ${name}`);
      else thumbs.set(key, path.join(thumbsDir, name));
    }
  }

  const folders = (await fsp.readdir(dataDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();

  for (const folder of folders) {
    const folderPath = path.join(dataDir, folder);
    // JSON изделия называется как папка: «Lumi/Lumi.json»
    const fileName = `${folder}.json`;
    const file = path.join(folderPath, fileName);
    if (!fs.existsSync(file)) {
      const otherJson = (await fsp.readdir(folderPath)).filter((f) => f.endsWith('.json'));
      if (otherJson.length) {
        // Скорее всего, папку переименовали, а JSON — нет: молча терять изделие с сайта нельзя
        errors.push(`«${folder}»: нет ${fileName}, есть ${otherJson.join(', ')} — JSON называется как папка, переименуйте`);
      } else {
        logger.warn(`«${folder}»: нет ${fileName}, папка пропущена`);
      }
      continue;
    }
    const raw = await readJson(file, errors);
    if (!raw) continue;

    const where = `«${folder}»`;
    checkRenamedNotes(raw, where, errors);
    // Пустые поля из шаблона (npm run fill-data) — то же, что их отсутствие
    const data = withoutEmpty(raw, where, errors) ?? {};
    const before = errors.length;
    const { slug } = data;

    if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
      errors.push(`${where}: slug — латиница строчными, цифры и дефисы, а сейчас ${JSON.stringify(slug)}`);
      continue;
    }
    if (slugOwners.has(slug)) errors.push(`${where}: slug «${slug}» уже занят изделием «${slugOwners.get(slug)}»`);
    slugOwners.set(slug, folder);
    // Название тоже уникально, без учёта регистра и лишних пробелов: Wild Rose и wild  rose — одно и то же
    if (typeof data.title === 'string') {
      const titleKey = data.title.trim().replace(/\s+/g, ' ').toLowerCase();
      if (titleOwners.has(titleKey)) errors.push(`${where}: название «${data.title}» уже есть у «${titleOwners.get(titleKey)}»`);
      titleOwners.set(titleKey, folder);
    }

    if ('images' in data) errors.push(`${where}: поле "images" теперь называется "gallery"`);
    if ('thumb' in data) errors.push(`${where}: уберите поле "thumb" — thumb берётся из ${THUMBS_DIR}/${folder}.png`);
    if ('materialsHtml' in data) errors.push(`${where}: поля "materialsHtml" больше нет — HTML в "materials" каждой штуки`);
    if ('materials' in data) errors.push(`${where}: "materials" теперь у штук (items), у каждой свои — уберите из изделия`);
    if ('size' in data) errors.push(`${where}: "size" теперь у штук (items), у каждой свой — перенесите в штуки (npm run fill-data перенесёт сам)`);
    if ('designedBy' in data || 'designer' in data) {
      errors.push(`${where}: автор схемы теперь в "credits": { "crafter": "bunnybearbeads", "designer": "…", "photographer": "" }`);
    }
    if (typeof data.site !== 'boolean') errors.push(`${where}: "site" — true или false`);
    if (data.needsPhoto !== undefined && typeof data.needsPhoto !== 'boolean') errors.push(`${where}: "needsPhoto" — true или false`);
    if (data.needsSizePhoto !== undefined && typeof data.needsSizePhoto !== 'boolean') errors.push(`${where}: "needsSizePhoto" — true или false`);

    if (data.privateNote !== undefined && typeof data.privateNote !== 'string') errors.push(`${where}: "privateNote" — строка текста`);
    if (data.description !== undefined && typeof data.description !== 'string') {
      errors.push(`${where}: "description" — пока одна строка по-английски, как "title", без переводов`);
    }
    // Описание и комментарии — один абзац: обёртку (<p class="product-header__description"> и т. п.) даёт сайт
    const texts = [
      ['description', data.description],
      ['remakeNote.publicNote', data.remakeNote?.publicNote],
      ...Object.entries(data.locationNotes ?? {}).map(([loc, n]) => [`locationNotes.${loc}.publicNote`, n?.publicNote]),
    ];
    // credits обязательны у изделий на сайте; у скрытых — по желанию, но если есть, проверяются
    if (data.site === true || data.credits !== undefined) checkCredits(data.credits, where, errors, data.site === true);
    if (data.tags !== undefined) checkTags(data.tags, where, errors);
    // У изделия на сайте — хотя бы одна метка (группы по отдельности необязательны): чтобы не забыть проставить
    const tagCount = Object.values(data.tags ?? {}).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0);
    if (data.site === true && tagCount === 0) errors.push(`${where}: нет ни одной метки — проставьте в "tags" хотя бы одну (${Object.keys(TAGS).join(', ')})`);
    for (const [field, value] of texts) {
      if (value && BLOCK_TAG_RE.test(JSON.stringify(value))) errors.push(`${where}, ${field}: без <p>, <div> и других блочных тегов — один абзац, обёртку даёт сайт`);
    }

    if ('categoryId' in data) errors.push(`${where}: поле "categoryId" теперь называется "category"`);
    if (!CATEGORIES.includes(data.category)) {
      errors.push(`${where}: "category" — одно из ${CATEGORIES.join(', ')}, а сейчас ${JSON.stringify(data.category)}`);
    }
    if ('layers' in data) errors.push(`${where}: "layers" — поле штуки (items), уберите из изделия (npm run fill-data перенесёт)`);

    const { stock, price, remake, materials, size, attachTo, layers } = toSales(data, where, itemOwners, slug, errors, logger);
    if (data.site !== true) {
      hiddenSlugs.add(slug);
      continue;
    }
    // Изделию на сайте нужны описание, фото (заглушки в галерее нет), размер, вес и credits (проверены выше).
    // У скрытых ("site": false) всё это можно заполнить потом. Пустое значение — то же, что отсутствие
    for (const [field, what] of SITE_REQUIRED) {
      if (data[field] === undefined) errors.push(`${where}: изделию на сайте нужен "${field}" — ${what} (или "site": false)`);
    }
    // Размер и вес — у каноничной штуки (см. toSales). Штука не найдена — об этом уже сказано там
    const hasCanonical = (data.items ?? []).some((item) => item.id && item.id === data.canonicalItem);
    if (hasCanonical && !size) errors.push(`${where}: изделию на сайте нужен размер — "size" у каноничной штуки (или "site": false)`);
    else if (size && size.weight === undefined) errors.push(`${where}: изделию на сайте нужен вес — "size.weight" у каноничной штуки, в граммах`);

    // Пути к файлам в JSON изделия — относительно папки изделия
    const checkPath = (rel, field) => {
      if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
        errors.push(`${where}, ${field}: путь — относительно папки изделия, без «..», а сейчас ${JSON.stringify(rel)}`);
        return null;
      }
      const source = path.join(folderPath, rel);
      const stat = fs.statSync(source, { throwIfNoEntry: false });
      if (!stat?.isFile()) {
        errors.push(`${where}: ${mediaLabel(rel)} не найдено`);
      } else if (stat.size > 0 && stat.blocks === 0) {
        // Файл-заглушка Dropbox: место на диске не занято, содержимое только в облаке
        errors.push(`${where}: ${mediaLabel(rel)} только онлайн в Dropbox — сделайте папку доступной офлайн`);
      }
      return { source, target: `${slug}/${rel.split(path.sep).join('/')}` };
    };
    // Видео и постеры к ним — копируются как есть
    const toUrl = (rel, field) => {
      const file = checkPath(rel, field);
      if (!file) return rel;
      media.set(file.target, file.source);
      return `${MEDIA_URL}/${file.target}`;
    };
    // Фото — сжимаются в несколько размеров (scripts/photos.mjs). Размеры дописываются в конце, после чтения файлов.
    // ratio: точная пропорция (фото изделия — 3:4), иначе любая
    const addPhoto = (file, field, rel, { ratio, alt } = {}) => {
      const photo = { type: 'photo', base: '', widths: [], width: 0, height: 0, ...(alt ? { alt } : {}) };
      const base = file.target.replace(/\.[^./]+$/, '');
      photo.base = `${MEDIA_URL}/${base}`;
      photos.set(base, { source: file.source, widths: photo.widths });
      photoReads.push({ photo, where, field, rel, source: file.source, ratio });
      return photo;
    };
    const toPhoto = (rel, field, options) => {
      const file = checkPath(rel, field);
      return file ? addPhoto(file, field, rel, options) : { type: 'photo', base: '', widths: [], width: 0, height: 0 };
    };
    const isVideo = (item) => (typeof item === 'string' ? VIDEO_RE.test(item) : item?.type === 'video' || VIDEO_RE.test(item?.src ?? ''));
    const mapMedia = (item, field, options = {}) => {
      if (isVideo(item)) {
        const src = typeof item === 'string' ? item : item.src;
        return {
          type: 'video',
          src: toUrl(src, typeof item === 'string' ? field : `${field}.src`),
          ...(item.poster ? { poster: toUrl(item.poster, `${field}.poster`) } : {}),
        };
      }
      return typeof item === 'string'
        ? toPhoto(item, field, options)
        : toPhoto(item?.src, `${field}.src`, { ...options, alt: item?.alt });
    };

    const publicData = Object.fromEntries(Object.entries(data).filter(([key]) => !PRIVATE_FIELDS.includes(key)));
    if (materials) publicData.materials = materials;
    if (size) publicData.size = size;
    if (attachTo) publicData.attachTo = attachTo;
    if (layers) publicData.layers = layers;
    if ('weight' in data) errors.push(`${where}: "weight" теперь внутри "size" у штук: { …, "weight": 4.5 }`);
    publicData.gallery = (data.gallery ?? []).map((item, i) => mapMedia(item, `gallery[${i}]`, { ratio: PHOTO_RATIO }));
    // thumb — из _thumbs по имени папки. На сайте копия называется по slug: имя файла может быть служебным
    const thumbFile = thumbs.get(thumbKey(folder));
    if (!thumbFile) {
      errors.push(`${where}: нет thumb — изделию на сайте нужен ${THUMBS_DIR}/${folder}.png (40:22, например 240×132)`);
    } else {
      const stat = fs.statSync(thumbFile);
      const rel = `${THUMBS_DIR}/${path.basename(thumbFile)}`;
      if (stat.size > 0 && stat.blocks === 0) {
        errors.push(`${where}, thumb: файл в Dropbox «только онлайн» — сделайте ${THUMBS_DIR} доступной офлайн: ${rel}`);
      } else {
        publicData.thumb = addPhoto({ source: thumbFile, target: `${slug}/thumb${path.extname(thumbFile).toLowerCase()}` }, 'thumb', rel, { ratio: THUMB_RATIO });
      }
    }
    for (const entry of stock) {
      entry.noteImages = (entry.noteImages ?? []).map((item, i) => mapMedia(item, `locationNotes.${entry.locationId}.publicNoteImages[${i}]`));
    }
    if (remake) remake.noteImages = remake.noteImages.map((item, i) => mapMedia(item, `remakeNote.publicNoteImages[${i}]`));

    // С ошибками на сайт не берём, но файлы всё равно проверены — в отчёт попадает всё сразу
    if (errors.length === before) products.set(slug, { $comment: GENERATED_NOTE, ...publicData, price, ...(remake ? { remake } : {}), stock });
  }

  // Семейства
  const families = new Map();
  const familyOf = new Map();
  const oldFamiliesDir = path.join(dataDir, OLD_FAMILIES_DIR);
  if (fs.existsSync(oldFamiliesDir) && fs.readdirSync(oldFamiliesDir).some((f) => f.endsWith('.json'))) {
    errors.push(`${OLD_FAMILIES_DIR}: семейства теперь в ${FAMILIES_DIR}, папка на семейство — ${FAMILIES_DIR}/cats/cats.json`);
  }
  for (const { id, file: familyFile } of familyEntries(dataDir)) {
    const file = `${id}/${id}.json`;
    if (!fs.existsSync(familyFile)) {
      errors.push(`${FAMILIES_DIR}/${id}: нет файла семейства ${file} — папка семейства называется как его id`);
      continue;
    }
    const raw = await readJson(familyFile, errors);
    if (!raw) continue;
    checkRenamedNotes(raw, `${FAMILIES_DIR}/${file}`, errors);
    const data = withoutEmpty(raw, `${FAMILIES_DIR}/${file}`, errors) ?? {};
    if (typeof data.title !== 'object') errors.push(`${FAMILIES_DIR}/${file}, title: нужны переводы — { "en": "…", "ru": "…", "vi": "…" }`);
    for (const [i, member] of (data.members ?? []).entries()) {
      const where = `${FAMILIES_DIR}/${file}, members[${i}]`;
      // "site": false — изделие просто не показывается в семействе; с ошибками — о них уже сказано выше
      if (!slugOwners.has(member.product)) errors.push(`${where}: нет изделия со slug «${member.product}»`);
      if (familyOf.has(member.product)) {
        errors.push(`${where}: «${member.product}» уже в семействе «${familyOf.get(member.product)}» — изделие может быть только в одном`);
      }
      familyOf.set(member.product, id);
    }
    // notInBase — члены семейства, которых ещё нет в базе: только для себя, на сайт не идёт
    const { notInBase } = data;
    if (notInBase !== undefined && (!Array.isArray(notInBase) || notInBase.some((name) => typeof name !== 'string' || name.trim() === ''))) {
      errors.push(`${FAMILIES_DIR}/${file}: "notInBase" — список названий изделий, которых ещё нет в базе: ["Mystic Grey Starlit"]`);
    }
    const members = (data.members ?? []).filter((member) => products.has(member.product)).map(toSiteNote);
    const { $schema, notInBase: _private, ...familyData } = data;
    if (members.length >= 2) {
      families.set(id, { $comment: GENERATED_NOTE, ...familyData, members });
    } else {
      // Плашка семейства — выбор между изделиями: из одного выбирать нечего
      const shown = members.length ? `только ${members.map((m) => m.product).join(', ')}` : 'ни одного';
      logger.warn(`семейство «${id}» на сайте не показывается: из его изделий на сайте ${shown}, а нужно минимум два ("site": true)`);
    }
  }

  for (const error of await Promise.all(photoReads.map(readPhoto))) {
    if (error) errors.push(error);
  }

  return { products, families, media, photos };
}

/**
 * Размер фото → в публичные данные (ширины копий, пропорция для разметки). У фото изделия ещё и проверка 3:4.
 * Поворот из EXIF учитывается: телефон пишет 4032×3024 + «повернуть», а это вертикальный кадр
 */
async function readPhoto({ photo, where, field, rel, source, ratio }) {
  if (!fs.existsSync(source)) return null; // «файл не найден» уже в списке ошибок
  let size;
  try {
    size = await readPhotoSize(source);
  } catch {
    return `${where}: ${mediaLabel(rel, field)} не читается — нужен JPEG, PNG или TIFF`;
  }
  const { width, height } = size;
  photo.width = width;
  photo.height = height;
  photo.widths.push(...photoWidths(width, { thumb: ratio === THUMB_RATIO }));
  if (!ratio || isRatio(width, height, ratio)) return null;
  // Подсказка: самый большой кадр нужной пропорции, который помещается в фото
  const units = Math.min(Math.floor(width / ratio.width), Math.floor(height / ratio.height));
  const crop = `${units * ratio.width}×${units * ratio.height}`;
  const need = ratio === THUMB_RATIO ? '40:22' : '3:4';
  return `${where}: ${mediaLabel(rel, field)} не ${need}, а ${width}×${height} — обрежьте до ${crop}`;
}

/** В ошибках файл называем по имени, без пути и расширения: «фото DSC03846», «видео spin», «thumb» */
function mediaLabel(rel, field) {
  if (field === 'thumb') return 'thumb';
  const name = path.basename(rel).replace(/\.[^.]+$/, '');
  return `${VIDEO_RE.test(rel) ? 'видео' : 'фото'} ${name}`;
}

/**
 * Штуки изделия и `remakeNote` → то, что видит сайт: наличие по точкам с ценами, цена в шапке, ремейк.
 * Ушедшие штуки (с `out`: продана, подарена, брак, себе) и служебные поля отбрасываются.
 * К точке добавляется её комментарий из `locationNotes`, если там есть штуки в наличии.
 * Проверяется для всех изделий, включая не попадающие на сайт: id штук уникальны по всей базе.
 */
function toSales(data, where, itemOwners, slug, errors, logger) {
  // Даты, мастер и цена — только у штук, а хотя бы одна штука есть всегда (её сплели)
  for (const field of ['craftedAt', 'createdAt', 'maker']) {
    if (field in data) errors.push(`${where}: "${field}" — поле штуки (items), уберите из изделия`);
  }
  if ('price' in data) errors.push(`${where}: "price" — поле штуки (items); цена ремейка — "remakeNote.price"`);
  const items = Array.isArray(data.items) ? data.items : [];
  if (items.length === 0) errors.push(`${where}: в "items" нужна хотя бы одна штука (ушедшие не удаляются, у них out)`);

  const available = new Map(); // точка → цены штук в наличии (должны совпадать)
  // id → { materials, size, attachTo, layers }: у каждой штуки свои, на сайт идут от каноничной
  const parsed = new Map();
  const availableSizes = []; // { size, id, location } — штуки в наличии

  items.forEach((item, index) => {
    const at = `${where}, items[${index}]`;
    if (!item.id) {
      errors.push(`${at}: нет id`);
      return;
    }
    if (!ITEM_ID_RE.test(item.id)) errors.push(`${at}: id — 3–4 заглавные латинские буквы и две цифры, например PWST01, а сейчас «${item.id}»`);
    if (itemOwners.has(item.id)) errors.push(`${at}: id «${item.id}» уже есть у штуки в «${itemOwners.get(item.id)}»`);
    itemOwners.set(item.id, slug);
    if (!MAKERS.includes(item.maker)) errors.push(`${at}: "maker" — одно из ${MAKERS.join(', ')}`);
    // altName — необязательно: своё имя штуки (Sunlit Orchard: Early Pick). Пустым не пишется
    if ('altName' in item && (typeof item.altName !== 'string' || item.altName.trim() === '')) errors.push(`${at}: "altName" — имя строкой, например "${data.title}: Lite"; не нужно — уберите поле`);
    if (data.category === 'charm') {
      if (!ATTACH_TO.includes(item.attachTo)) errors.push(`${at}: у брелка нужен "attachTo" — одно из ${ATTACH_TO.join(', ')}`);
    } else if ('attachTo' in item) {
      errors.push(`${at}: "attachTo" — только у брелков (charm), а это «${data.category}»`);
    }
    // Слои плетения — только у брелков: целое число от 1 (2 — два слоя кирпичиком). У брелка на сайте обязательно
    if (data.category === 'charm') {
      if (item.layers !== undefined && item.layers !== '' && !(Number.isInteger(item.layers) && item.layers > 0)) errors.push(`${at}: "layers" — целое число больше нуля, без кавычек, а сейчас ${JSON.stringify(item.layers)}`);
      else if (data.site === true && (item.layers === undefined || item.layers === '')) errors.push(`${at}: "layers" — сколько слоёв плетения: 1, 2, 3…`);
    } else if (item.layers !== undefined && item.layers !== '') errors.push(`${at}: "layers" — только у брелков (charm), а это «${data.category}»`);
    if (!isPrice(item.price)) errors.push(`${at}: "price" — цена в донгах числом без кавычек, а сейчас ${JSON.stringify(item.price)}`);
    if ('createdAt' in item) errors.push(`${at}: поле "createdAt" теперь называется "craftedAt"`);
    else if (!isDateOrInterval(item.craftedAt)) errors.push(`${at}: "craftedAt" — когда сплетена, в формате ${DATE_OR_INTERVAL_FORMATS}, а сейчас ${item.craftedAt === undefined ? 'пусто' : JSON.stringify(item.craftedAt)}`);

    // Исход — один объект out: { type, date, paid?, privateNote? }. Нет out — штука в наличии
    const out = item.out;
    for (const field of ['soldAt', 'giftedAt', 'lostAt', 'keptAt', 'paid']) {
      if (field in item) errors.push(`${at}: "${field}" теперь внутри "out": { "type", "date", "paid", "privateNote" }`);
    }
    if (out !== undefined) {
      if (typeof out !== 'object' || out === null) {
        errors.push(`${at}: "out" — объект { "type", "date", "paid" }`);
      } else {
        if (!OUT_TYPES.includes(out.type)) errors.push(`${at}: "out.type" — одно из ${OUT_TYPES.join(', ')}, а сейчас ${JSON.stringify(out.type)}`);
        if (!isDateOrInterval(out.date)) errors.push(`${at}: "out.date" — дата в формате ${DATE_OR_INTERVAL_FORMATS}, а сейчас ${JSON.stringify(out.date)}`);
        // paid — сколько реально получено, обязательно всегда: у продажи обычно равно price, у остальных исходов — 0
        if (!(Number.isInteger(out.paid) && out.paid >= 0)) {
          errors.push(`${at}: нужен "out.paid" — сколько реально получено, в донгах числом (0 для gift, lost, kept, guest-selfmade)`);
        } else if (out.type !== 'sold' && out.paid !== 0) {
          errors.push(`${at}: у «${out.type}» "out.paid" должен быть 0`);
        }
        if (out.type === 'guest-selfmade' && item.maker !== 'guest') errors.push(`${at}: "out.type": "guest-selfmade" — только у штук гостя ("maker": "guest")`);
        const extra = Object.keys(out).filter((key) => !OUT_FIELDS.includes(key));
        if (extra.length) errors.push(`${at}: лишние поля в "out": ${extra.join(', ')}`);
      }
    }

    // Неудачная штука — flawed: { price?, privateNote? }. Лежит у нас, но на сайте наличием не считается
    const { flawed } = item;
    if (flawed !== undefined) {
      if (typeof flawed !== 'object' || flawed === null || Array.isArray(flawed)) {
        errors.push(`${at}: "flawed" — объект { "price", "privateNote" }`);
      } else {
        if (flawed.price !== undefined && !isPrice(flawed.price)) errors.push(`${at}: "flawed.price" — цена со скидкой в донгах числом без кавычек, а сейчас ${JSON.stringify(flawed.price)}`);
        const extra = Object.keys(flawed).filter((key) => !FLAWED_FIELDS.includes(key));
        if (extra.length) errors.push(`${at}: лишние поля в "flawed": ${extra.join(', ')}`);
      }
    }

    // Материалы обязательны у штук в наличии; у ушедших (out) и неудачных (flawed) их может не быть совсем — состав не помню
    if (!('materials' in item) && out === undefined && flawed === undefined) errors.push(`${at}: у штуки в наличии нужны "materials" (у ушедших с "out" можно без них)`);
    const materials = 'materials' in item ? toMaterials(item.materials, at, errors, data.category) : undefined;
    const size = toSize(item.size, at, errors, data.category);
    parsed.set(item.id, { materials, size, attachTo: item.attachTo, layers: item.layers });

    // Где лежит — считается из консигнаций: открытая передача — у партнёра, иначе в мастерской
    const location = toLocation(item, at, errors);
    if (location === undefined) return;
    if (out !== undefined) return;
    if (flawed !== undefined) {
      if (location !== 'atelier') errors.push(`${at}: неудачная штука ("flawed") числится у партнёра (${location}) — закройте передачу ("to") или уберите "flawed"`);
      return;
    }
    if (size) availableSizes.push({ size, id: item.id, location });
    if (!available.has(location)) available.set(location, []);
    available.get(location).push(item.price);
  });

  // Ремейк — когда в Далате штук нет: все заказы и доставка — из Далата, партнёры ничего не отправляют,
  // поэтому ремейк есть всегда, даже если штуки лежат у партнёров. Материалы считаем всегда доступными;
  // если что-то не так — пишем в remakeNote.publicNote, остальное решается в мессенджере.
  // Поле remakeNote необязательно (своя цена, комментарий), но пока штука в Далате есть, его быть не должно
  const inAtelier = available.has('atelier');
  if ('remake' in data) errors.push(`${where}: "remake" теперь называется "remakeNote"`);
  if ('order' in data) errors.push(`${where}: "order" теперь называется "sort" (npm run fill-data переименует)`);
  if (inAtelier && 'remakeNote' in data) {
    errors.push(`${where}: "remakeNote" — только когда в мастерской нет штук; пока штука там есть, очистите`);
  }
  const remake = data.remakeNote ?? {};
  const extra = Object.keys(remake).filter((key) => !REMAKE_FIELDS.includes(key));
  if (extra.length) errors.push(`${where}: лишние поля в "remakeNote": ${extra.join(', ')}`);
  if ('price' in remake && !isPrice(remake.price)) errors.push(`${where}: "remakeNote.price" — цена в донгах числом без кавычек`);

  // Цена. Все штуки в наличии — по одной цене, где бы ни лежали: иначе сборка падает
  const availablePrices = [...new Set([...available.values()].flat())];
  if (availablePrices.length > 1) {
    const byLocation = [...available].map(([loc, prices]) => `${loc}: ${[...new Set(prices)].join(', ')}`).join('; ');
    errors.push(`${where}: у штук в наличии цена должна быть одна, а сейчас ${byLocation}`);
  }
  // Политика магазина: цена везде и для всех одна. Есть штуки в наличии — ремейк стоит столько же;
  // поднять цену ремейка = поднять её и у штук в наличии
  if (availablePrices.length && 'price' in remake && remake.price !== availablePrices[0]) {
    errors.push(`${where}: "remakeNote.price" ${remake.price} не совпадает с ценой штук в наличии (${availablePrices.join(', ')}) — цена везде одна`);
  }
  // Цена ремейка: штуки в наличии, а если в наличии ничего нет — remakeNote.price, тогда она обязательна.
  // Цены ушедших штук на цену сайта не влияют: это история (для накладных и отчётов)
  if (!availablePrices.length && !('price' in remake)) {
    errors.push(`${where}: в наличии ничего нет — укажите "remakeNote.price"`);
  }
  const remakePrice = availablePrices[0] ?? remake.price;

  const locationNotes = data.locationNotes ?? {};
  for (const locationId of Object.keys(locationNotes)) {
    if (!LOCATION_ORDER.includes(locationId)) {
      errors.push(`${where}, locationNotes: неизвестная точка «${locationId}»`);
    } else if (!available.has(locationId) && data.site === true) {
      logger.warn(`${where}: комментарий к «${locationId}» на сайте не виден — там нет штук в наличии`);
    }
  }

  const stock = LOCATION_ORDER.filter((id) => available.has(id)).map((locationId) => ({
    locationId,
    quantity: available.get(locationId).length,
    ...toSiteNote(structuredClone(locationNotes[locationId])),
  }));

  // Цена в шапке, каталоге и на плашке семейства: штуки в наличии → ремейк
  const price = availablePrices[0] ?? remakePrice;

  // Размер, материалы, attachTo и layers на сайте — каноничной штуки (canonicalItem), даже если она продана,
  // а в наличии другие: до неё могли быть пробы, после — заказы в своих цветах. Владелец выбирает её сам
  const canonicalId = data.canonicalItem;
  const canonical = parsed.get(canonicalId);
  if (canonicalId === undefined) {
    errors.push(`${where}: нужен "canonicalItem" — id штуки, чьи размер и материалы показывать на сайте`);
  } else if (!canonical) {
    errors.push(`${where}: "canonicalItem": ${JSON.stringify(canonicalId)} — такой штуки в "items" нет, есть: ${[...parsed.keys()].join(', ')}`);
  } else if (data.site === true && !canonical.materials) {
    errors.push(`${where}: у каноничной штуки ${canonicalId} нужны "materials" — они показываются на сайте`);
  }
  const { materials, size, attachTo, layers } = canonical ?? {};

  // Размер для браслетов и колец критичен: если штука в наличии не такого размера, как каноничная (вес не в счёт —
  // у ручной работы он всегда чуть разный), у её точки обязателен комментарий для посетителей (locationNotes).
  // Про другие цвета сборка не напоминает: такой комментарий владелец пишет сам
  if (size) {
    const key = ({ weight, ...rest }) => JSON.stringify(rest);
    for (const other of availableSizes) {
      if (key(other.size) === key(size)) continue;
      if (!data.locationNotes?.[other.location]?.publicNote) {
        errors.push(`${where}: размер штуки ${other.id} (${other.location}) не такой, как на сайте (у ${canonicalId}) — опишите отличие в "locationNotes.${other.location}.publicNote"`);
      }
    }
  }

  return {
    stock,
    price,
    materials,
    size,
    attachTo,
    layers,
    ...(!inAtelier
      ? {
          remake: {
            price: remakePrice,
            ...(remake.publicNote ? { note: structuredClone(remake.publicNote) } : {}),
            noteImages: structuredClone(remake.publicNoteImages ?? []),
          },
        }
      : {}),
  };
}

/** Путь к цветам бисера и бусин в withoutEmpty: items[0].materials.beads.Toho Aiko */
const BEAD_COLORS_FIELD_RE = /(^|\.)materials\.(beads|additionalBeads|threads)\.[^[\]]+$/;

/**
 * Размер и вес — по категории (SIZE_FIELDS): числа, длины в см, вес в г → { kind: category, …поля }.
 * Подписи, единицы и обхват запястья — на сайте (src/utils/size.ts)
 */
function toSize(size, where, errors, category) {
  if (size === undefined) return undefined;
  const fields = SIZE_FIELDS[category];
  if (!fields) return undefined; // неизвестная категория — о ней уже сказано
  if (typeof size !== 'object' || size === null || Array.isArray(size)) {
    errors.push(`${where}, size: объект с числами: { ${Object.keys(fields).map((k) => `"${k}": …`).join(', ')} }`);
    return undefined;
  }
  const result = {};
  for (const [key, value] of Object.entries(size)) {
    if (key === 'wristFrom') errors.push(`${where}, size.wristFrom: уберите — обхват запястья сайт считает сам из длины`);
    else if (!(key in fields)) errors.push(`${where}, size: лишнее поле «${key}» — можно ${Object.keys(fields).join(', ')}`);
    else if (typeof value !== 'number' || !(value > 0)) errors.push(`${where}, size.${key}: число без кавычек больше нуля, а сейчас ${JSON.stringify(value)}`);
    else result[key] = value;
  }
  return Object.keys(result).length ? { kind: category, ...result } : undefined;
}

/**
 * Фурнитура — по категории: у брелка — ключ из CHARM_FINDING_KEYS («basic-keyring»), у серёг — строка, у браслета —
 * детали из BRACELET_PARTS («tarin-thomas-18k»), у колец и обмоток для ручек её нет
 */
/** Метки: { группа: [метки из TAGS] } — без чужих групп, неизвестных меток и повторов */
function checkTags(tags, where, errors) {
  if (typeof tags !== 'object' || tags === null || Array.isArray(tags)) {
    errors.push(`${where}: "tags" — объект: { "theme": ["cute"], "creatures": ["cats"] }`);
    return;
  }
  for (const [group, list] of Object.entries(tags)) {
    const known = TAGS[group];
    if (!known) {
      errors.push(`${where}: tags «${group}» — неизвестная группа, одна из: ${Object.keys(TAGS).join(', ')}`);
      continue;
    }
    if (!Array.isArray(list)) {
      errors.push(`${where}: tags.${group} — список: ["${Object.keys(known)[0]}"], нет меток — []`);
      continue;
    }
    list.forEach((tag, i) => {
      if (!(tag in known)) errors.push(`${where}: tags.${group}: ${JSON.stringify(tag)} — одна из: ${Object.keys(known).join(', ')}. Новая — в TAGS (scripts/data-rules.mjs)`);
      else if (list.indexOf(tag) !== i) errors.push(`${where}: tags.${group}: «${tag}» записана дважды`);
    });
    // any — «и без повода тоже»: только рядом с конкретной меткой; один any — это пустой список
    if (list.length === 1 && list[0] === 'any') errors.push(`${where}: tags.${group}: "any" — только вместе с другой меткой (["any", "${Object.keys(known).find((k) => k !== 'any')}"]); подходит всегда — оставьте []`);
  }
}

/** Старое название вместо ключа: « — теперь ключом "toho-aiko"» */
const legacyHint = (name) => (typeof name === 'string' && LEGACY_KEYS[name] ? ` — теперь ключом "${LEGACY_KEYS[name]}"` : '');

function toFindings(materials, at, errors, category) {
  // Поле фурнитуры своё у категории: чужое — ошибка («findings» у брелка → «fastener»)
  const own = FINDINGS_FIELDS[category];
  for (const name of Object.values(FINDINGS_FIELDS)) {
    if (name !== own && name in materials) {
      errors.push(`${at}, materials.${name}: у «${category}» ${own ? `фурнитура в "${own}"` : 'фурнитуры нет — уберите поле'}`);
    }
  }
  if (!own) return undefined;
  const findings = materials[own];
  if (findings === undefined) return undefined;
  const field = `${at}, materials.${own}`;
  if (category === 'charm') {
    if (!(findings in CHARM_FINDING_KEYS)) {
      errors.push(`${field}: у брелка — одно из: ${Object.keys(CHARM_FINDING_KEYS).join(', ')}, а сейчас ${JSON.stringify(findings)}${legacyHint(findings)}`);
      return undefined;
    }
    return { charm: CHARM_FINDING_KEYS[findings].id };
  }
  if (category === 'earrings') {
    if (typeof findings !== 'string') {
      errors.push(`${field}: у серёг — строка текста, «Hypoallergenic stainless steel ear hooks»`);
      return undefined;
    }
    return { text: findings };
  }
  if (category === 'bracelet') {
    if (typeof findings !== 'object' || findings === null || Array.isArray(findings)) {
      errors.push(`${field}: у браслета — объект деталей: { "slideTubes": "tarin-thomas-18k", "chain": "basic", … }`);
      return undefined;
    }
    const bracelet = [];
    for (const [part, value] of Object.entries(findings)) {
      if (!(part in BRACELET_PARTS)) {
        errors.push(`${field}: неизвестная деталь «${part}» — одна из: ${Object.keys(BRACELET_PARTS).join(', ')}`);
        continue;
      }
      const option = braceletOptions(part)[value];
      if (!option) {
        errors.push(`${field}.${part}: одно из: ${Object.keys(braceletOptions(part)).join(', ')}, а сейчас ${JSON.stringify(value)}`);
        continue;
      }
      bracelet.push({ part, brand: option.brand, metal: option.metal });
    }
    // Порядок деталей на сайте — как в BRACELET_PARTS, а не как в JSON
    const order = Object.keys(BRACELET_PARTS);
    bracelet.sort((a, b) => order.indexOf(a.part) - order.indexOf(b.part));
    return bracelet.length ? { bracelet } : undefined;
  }
  return undefined;
}

/** Коды цветов бисера и ниток — как на упаковке: числа и строки ("402B", "#426", "Smoke"), без повторов */
function toColorCodes(rawColors, field, errors) {
  const colors = [];
  for (const color of rawColors) {
    const code = Number.isInteger(color) && color >= 0 ? String(color) : typeof color === 'string' ? color.trim() : '';
    if (!code) errors.push(`${field}: код цвета — строка или число, а сейчас ${JSON.stringify(color)}`);
    else if (colors.includes(code)) errors.push(`${field}: цвет ${code} записан дважды`);
    else colors.push(code);
  }
  return colors;
}

/**
 * materials штуки → для сайта: { beads: [{ name, pairName, short, premium, colors }],
 *   additionalBeads: [{ id, branded, rank, colors }], threads: [{ name, id, colors }],
 *   findings: { charm } | { text } | { bracelet: [{ part, brand, metal }] } }.
 * HTML собирает сайт (src/utils/materials.ts) — с переводом приписок. Пусто — undefined
 */
function toMaterials(materials, at, errors, category) {
  if (typeof materials !== 'object' || materials === null || Array.isArray(materials)) {
    errors.push(`${at}: "materials" теперь объект: { "beads": { "toho-aiko": ["41", "PF557"] }, "threads": { "fireline": ["smoke"] }, "findings": … }`);
    return undefined;
  }
  const extra = Object.keys(materials).filter((key) => !MATERIAL_FIELDS.includes(key));
  if (extra.includes('other')) errors.push(`${at}: "materials.other" больше нет — нитки в "threads", фурнитура в "findings"`);
  const unknown = extra.filter((key) => key !== 'other');
  if (unknown.length) errors.push(`${at}: лишние поля в "materials": ${unknown.join(', ')} — можно ${MATERIAL_FIELDS.join(', ')}`);

  const beads = [];
  const rawBeads = materials.beads ?? {};
  if (typeof rawBeads !== 'object' || rawBeads === null || Array.isArray(rawBeads)) {
    errors.push(`${at}: "materials.beads" — объект: тип бисера → коды цветов, { "toho-aiko": ["41", "PF557"] }`);
  } else {
    for (const [key, rawColors] of Object.entries(rawBeads)) {
      const field = `${at}, materials.beads «${key}»`;
      const type = BEADS[key];
      if (!type) {
        errors.push(`${field}: неизвестный бисер${legacyHint(key) || ` — одно из: ${Object.keys(BEADS).join(', ')}. Новый тип — в BEAD_TYPES (scripts/data-rules.mjs)`}`);
        continue;
      }
      if (!Array.isArray(rawColors)) {
        errors.push(`${field}: коды цветов списком — ["201", "402B", "#426"], неизвестны — []`);
        continue;
      }
      const colors = toColorCodes(rawColors, field, errors);
      beads.push({ name: type.name, pairName: type.pairName ?? type.name, short: type.short, premium: Boolean(type.premium), colors });
    }
  }

  const additionalBeads = [];
  const rawAdditionalBeads = materials.additionalBeads ?? {};
  if (typeof rawAdditionalBeads !== 'object' || rawAdditionalBeads === null || Array.isArray(rawAdditionalBeads)) {
    errors.push(`${at}: "materials.additionalBeads" — объект: тип бусин → цвета, { "unbranded-bicones": ["black"] }`);
  } else {
    for (const [key, rawColors] of Object.entries(rawAdditionalBeads)) {
      const field = `${at}, materials.additionalBeads «${key}»`;
      const type = ADDITIONAL_BEADS[key];
      if (!type) {
        errors.push(`${field}: неизвестные бусины${legacyHint(key) || ` — одно из: ${Object.keys(ADDITIONAL_BEADS).join(', ')}. Новый тип — в ADDITIONAL_BEAD_TYPES (scripts/data-rules.mjs)`}`);
        continue;
      }
      if (!Array.isArray(rawColors)) {
        errors.push(`${field}: цвета списком — ["black"], неизвестны — []`);
        continue;
      }
      const colors = [];
      for (const color of rawColors) {
        if (!ADDITIONAL_BEAD_COLORS.includes(color)) errors.push(`${field}: цвет ${JSON.stringify(color)} — одно из: ${ADDITIONAL_BEAD_COLORS.join(', ')}. Новый — в ADDITIONAL_BEAD_COLORS (scripts/data-rules.mjs) и перевод в ui.ts`);
        else if (colors.includes(color)) errors.push(`${field}: цвет ${color} записан дважды`);
        else colors.push(color);
      }
      additionalBeads.push({ id: type.id, branded: Boolean(type.branded), rank: type.rank ?? 0, colors });
    }
  }

  const threads = [];
  const rawThreads = materials.threads ?? {};
  if (typeof rawThreads !== 'object' || rawThreads === null || Array.isArray(rawThreads)) {
    errors.push(`${at}: "materials.threads" — объект: нитка → цвета, { "fireline": ["smoke"] }`);
  } else {
    for (const [key, rawColors] of Object.entries(rawThreads)) {
      const field = `${at}, materials.threads «${key}»`;
      const type = THREADS[key];
      if (!type) {
        errors.push(`${field}: неизвестная нитка${legacyHint(key) || ` — одно из: ${Object.keys(THREADS).join(', ')}. Новый тип — в THREAD_TYPES (scripts/data-rules.mjs)`}`);
        continue;
      }
      if (!Array.isArray(rawColors)) {
        errors.push(`${field}: цвета списком ключей — ["smoke"], ["#10"], неизвестны — []`);
        continue;
      }
      // Цвета — ключи из списка нитки: "black-satin", "#02"; на сайт — названия как на катушке
      const unknown = rawColors.filter((color) => !(color in type.colors));
      if (unknown.length) errors.push(`${field}: цвета ${unknown.map((c) => JSON.stringify(c)).join(', ')} нет в списке — ${Object.keys(type.colors).join(', ')}`);
      threads.push({ name: type.name, id: type.id, colors: toColorCodes(rawColors, field, errors).map((color) => type.colors[color] ?? color) });
    }
  }

  // Цвета бисера — секрет автора купленной схемы: остаются в базе, на сайт не уходят даже в данных
  if ('secretColors' in materials) errors.push(`${at}: "secretColors" теперь "colorsPublic": "yes", "no" или "replaced"`);
  // Обязательно, если materials есть, и у скрытых: решить осознанно, можно ли показывать цвета (копирайт автора схемы)
  const colorsPublic = materials.colorsPublic;
  if (colorsPublic === undefined) {
    errors.push(`${at}: нужен "materials.colorsPublic" — можно ли публиковать цвета бисера: ${COLORS_PUBLIC.join(', ')}`);
  } else if (!COLORS_PUBLIC.includes(colorsPublic)) {
    errors.push(`${at}: "materials.colorsPublic" — одно из ${COLORS_PUBLIC.join(', ')}, а сейчас ${JSON.stringify(colorsPublic)}`);
  }
  if (colorsPublic === 'no') for (const bead of beads) bead.colors = [];
  const findings = toFindings(materials, at, errors, category);
  return beads.length || additionalBeads.length || threads.length || findings
    ? { beads, ...(colorsPublic !== 'yes' ? { colorsPublic } : {}), additionalBeads, threads, ...(findings ? { findings } : {}) }
    : undefined;
}

const LANGS = ['en', 'ru', 'vi'];
const PUBLIC_NOTE_RE = /(^|\.)publicNote$/;
/** Поля с переводами по имени: ошибка найдётся, даже если неверны все три языка. title — у семейств, alt — подпись к фото */
const TRANSLATED_FIELD_RE = /(^|\.)(publicNote|title|alt)$/;
/** Объект с переводами: известное поле или любой объект с ключом-языком. description — одна строка, проверяется отдельно */
const isTranslation = (field, keys) =>
  field !== 'description' && (TRANSLATED_FIELD_RE.test(field) || keys.some((key) => LANGS.includes(key)));

/**
 * Убирает пустые значения: "", пустые массивы и объекты, массивы из пустых строк,
 * переводы { en: "", ru: "", vi: "" }. Наполовину заполненный перевод — ошибка: забыли язык.
 * Опечатка в языке (vn вместо vi) — тоже ошибка: иначе её заметила бы только схема Astro, а в dev она
 * лишь пишет в лог и молча оставляет на сайте прошлые данные.
 */
/**
 * credits — кто сделал: crafter (кто сплёл) и designer (автор схемы) обязательны, остальное — по желанию и любое
 * (photographer — автор фото, можно добавить автора видео, соавтора…). Сайт выводит все пары по порядку.
 * Только имена текстом, без HTML. Если все имена — bunnybearbeads, сайт секцию не выводит
 */
const CREDIT_REQUIRED = ['crafter', 'designer'];
/** Старые имена ролей → новые (npm run fill-data переименует сам) */
const RENAMED_CREDITS = { craft: 'crafter', maker: 'crafter', design: 'designer', photo: 'photographer' };

/** required — у изделий на сайте: credits, crafter и designer обязательны; у скрытых — только формат того, что вписано */
function checkCredits(credits, where, errors, required = true) {
  if (typeof credits !== 'object' || credits === null || Array.isArray(credits)) {
    errors.push(`${where}: нет "credits" — нужны "crafter" (кто сплёл) и "designer" (автор схемы), остальное — по желанию`);
    return;
  }
  for (const [old, name] of Object.entries(RENAMED_CREDITS)) {
    if (old in credits) errors.push(`${where}, credits.${old}: теперь называется "${name}" (npm run fill-data переименует)`);
  }
  for (const key of required ? CREDIT_REQUIRED : []) {
    if (credits[key] === undefined) errors.push(`${where}, credits.${key}: обязательно`);
  }
  for (const [key, value] of Object.entries(credits)) {
    if (typeof value !== 'string') errors.push(`${where}, credits.${key}: имя строкой`);
    else if (/<[a-z/!]/i.test(value)) errors.push(`${where}, credits.${key}: просто имя, без HTML`);
  }
  // Плетение и фото — только известные имена: опечатка в нике не уйдёт на сайт
  if (credits.crafter !== undefined && !CREDIT_CRAFTERS.includes(credits.crafter)) {
    errors.push(`${where}, credits.crafter: одно из ${CREDIT_CRAFTERS.join(', ')}, а сейчас ${JSON.stringify(credits.crafter)}. Новое имя — в CREDIT_CRAFTERS (scripts/data-rules.mjs)`);
  }
  if (credits.photographer !== undefined && !PHOTOGRAPHERS.includes(credits.photographer)) {
    errors.push(`${where}, credits.photographer: одно из ${PHOTOGRAPHERS.join(', ')}, а сейчас ${JSON.stringify(credits.photographer)}. Новый — в PHOTOGRAPHERS (scripts/data-rules.mjs)`);
  }
}

function withoutEmpty(value, where, errors, field = '') {
  if (value === '' || value === null) return undefined;
  if (PUBLIC_NOTE_RE.test(field) && (typeof value !== 'object' || Array.isArray(value))) {
    errors.push(`${where}, ${field}: нужны переводы — { "en": "…", "ru": "…", "vi": "…" }`);
    return undefined;
  }
  if (Array.isArray(value)) {
    const list = value.map((v, i) => withoutEmpty(v, where, errors, `${field}[${i}]`)).filter((v) => v !== undefined);
    // Бисер с неизвестными цветами — "Toho Aiko": [] — значимая запись, а не пустое поле
    if (BEAD_COLORS_FIELD_RE.test(field)) return list;
    return list.length ? list : undefined;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length && isTranslation(field, keys)) {
      const unknown = keys.filter((key) => !LANGS.includes(key));
      const notText = LANGS.filter((lang) => value[lang] != null && typeof value[lang] !== 'string');
      const missing = LANGS.filter((lang) => value[lang] == null || (typeof value[lang] === 'string' && value[lang].trim() === ''));
      if (unknown.length) errors.push(`${where}, ${field}: неизвестный язык ${unknown.map((key) => `«${key}»`).join(', ')} — нужны ${LANGS.join(', ')}`);
      if (notText.length) errors.push(`${where}, ${field}: перевод — строка текста: ${notText.join(', ')}`);
      // Все три пустые — поле из шаблона, его просто нет. С опечаткой в языке про нехватку не повторяем
      if (missing.length === LANGS.length && !unknown.length) return undefined;
      if (missing.length && !unknown.length) errors.push(`${where}, ${field}: не хватает перевода: ${missing.join(', ')}`);
      return value;
    }
    const entries = keys
      .map((key) => [key, withoutEmpty(value[key], where, errors, field ? `${field}.${key}` : key)])
      .filter(([, v]) => v !== undefined);
    return entries.length ? Object.fromEntries(entries) : undefined;
  }
  return value;
}

const CONSIGNMENT_FIELDS = ['location', 'from', 'to', 'documented', 'price', 'privateNote'];
const PARTNERS = LOCATION_ORDER.filter((id) => id !== 'atelier');

/**
 * Консигнации штуки (`consignments`) → где она сейчас: последняя передача без `to` — у этого партнёра, иначе — atelier.
 * У ушедшей штуки (out) все передачи закрыты: ушла прямо с консигнации — `to` последней = `out.date`,
 * раньше — забрали назад, и ушла она уже из мастерской. Передачи идут по порядку и не пересекаются;
 * `from` можно пропустить, если дата неизвестна: у закрытой передачи (с `to`) — всегда, у открытой — только при `documented`;
 * `price` — только у закрытых передач: нынешняя цена — в price штуки. undefined — штуку дальше не считаем
 */
function toLocation(item, at, errors) {
  if ('location' in item || 'consignedAt' in item) {
    errors.push(`${at}: "location" и "consignedAt" заменены на "consignments": [{ "location": "ngay-mai", "from": "2026-11-02" }] — запустите npm run fill-data`);
    return LOCATION_ORDER.includes(item.location) ? item.location : undefined;
  }
  const list = item.consignments ?? [];
  if (!Array.isArray(list)) {
    errors.push(`${at}: "consignments" — список передач: [{ "location", "from", "to"? }]`);
    return undefined;
  }
  let prevEnd; // [поле, дата] — до неё должна начаться следующая передача
  list.forEach((entry, i) => {
    const field = `${at}, consignments[${i}]`;
    const fail = (message) => errors.push(`${field}: ${message}`);
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return fail('передача — объект { "location", "from", "to"? }');
    const extra = Object.keys(entry).filter((key) => !CONSIGNMENT_FIELDS.includes(key));
    if (extra.length) fail(`лишние поля: ${extra.join(', ')} — можно ${CONSIGNMENT_FIELDS.join(', ')}`);
    if (!PARTNERS.includes(entry.location)) fail(`"location" — точка партнёра: ${PARTNERS.join(', ')}, а сейчас ${JSON.stringify(entry.location)}`);
    for (const key of ['from', 'to', 'documented']) {
      if (key in entry && !isDateOrInterval(entry[key])) fail(`"${key}" — дата в формате ${DATE_OR_INTERVAL_FORMATS}, а сейчас ${JSON.stringify(entry[key])}`);
    }
    // Когда отдали, бывает неизвестно: у закрытой передачи from можно пропустить, у открытой нужна хоть одна дата — для накладных
    if (!('to' in entry) && !('from' in entry) && !('documented' in entry)) fail('нужен "from" — когда передана (у штуки, которая там сейчас, — "from" или "documented")');
    if (!('to' in entry) && i < list.length - 1) fail('у передачи без "to" штука ещё там — после неё других передач быть не может');
    // Ушла от партнёра (продана, подарена…) — передача закрыта днём ухода: "to" = "out.date"
    // Ушла (out) прямо с консигнации — передача закрывается днём ухода: "to" = "out.date" (fill-data дописывает сам).
    // Закрыта раньше — забрали назад, и штука ушла уже из мастерской: to только не позже out.date
    if (!('to' in entry) && item.out !== undefined) fail(`штука ушла (out) прямо с консигнации — закройте передачу днём ухода: "to": ${JSON.stringify(item.out?.date ?? '')}`);
    if ('price' in entry) {
      if (!isPrice(entry.price)) fail(`"price" — цена в донгах числом без кавычек, а сейчас ${JSON.stringify(entry.price)}`);
      else if (!('to' in entry)) fail('"price" — только у закрытых передач (с "to"): нынешняя цена — в "price" штуки');
      else if (entry.price === item.price) fail('"price" такая же, как у штуки, — уберите: пишется, только если отличалась');
    }
    // Порядок дат: передача после прошлой и после того, как сплели; забрали после того, как отдали
    const start = entry.from ?? entry.documented;
    const checks = [
      ['craftedAt', item.craftedAt, 'from', entry.from],
      [...(prevEnd ?? []), 'from', start],
      ['from', entry.from, 'documented', entry.documented],
      ['from', start, 'to', entry.to],
      ['documented', entry.documented, 'to', entry.to],
      ['to', entry.to, 'out.date', i === list.length - 1 ? item.out?.date : undefined],
    ];
    for (const [aName, a, bName, b] of checks) {
      if (aName && isDateOrInterval(a) && isDateOrInterval(b) && dateRange(a)[0] > dateRange(b)[1]) fail(`"${bName}" ${b} раньше, чем ${aName} ${a}`);
    }
    if ('to' in entry) prevEnd = ['to прошлой передачи', entry.to];
  });
  // С ошибками — всё равно лучшая догадка, чтобы не сыпались следом ошибки наличия: сборка и так упадёт
  const last = list.at(-1);
  return last && !('to' in last) && PARTNERS.includes(last.location) ? last.location : 'atelier';
}

/** Неполная дата или интервал («a - b») → [первый день, последний день] в виде ГГГГ-ММ-ДД, для сравнения строками */
function dateRange(value) {
  if (value.includes(' - ')) {
    const [start, end] = value.split(' - ');
    return [dateRange(start)[0], dateRange(end)[1]];
  }
  const [year, part, day] = value.split('-');
  const pad = (n) => String(n).padStart(2, '0');
  const lastDay = (m) => new Date(Date.UTC(+year, m, 0)).getUTCDate();
  if (!part) return [`${year}-01-01`, `${year}-12-31`];
  if (part[0] === 'Q' || part[0] === 'H') {
    const months = part[0] === 'Q' ? 3 : 6;
    const end = +part[1] * months;
    return [`${year}-${pad(end - months + 1)}-01`, `${year}-${pad(end)}-${lastDay(end)}`];
  }
  if (!day) return [`${year}-${part}-01`, `${year}-${part}-${lastDay(+part)}`];
  if (day[0] === 'W') {
    const first = (+day[1] - 1) * 7 + 1;
    return [`${year}-${part}-${pad(first)}`, `${year}-${part}-${pad(day[1] === '5' ? lastDay(+part) : first + 6)}`];
  }
  if (day[0] === 'H') return day[1] === '1' ? [`${year}-${part}-01`, `${year}-${part}-15`] : [`${year}-${part}-16`, `${year}-${part}-${lastDay(+part)}`];
  return [value, value];
}

function isPartialDate(value) {
  const match = typeof value === 'string' && value.match(PARTIAL_DATE_RE);
  if (!match) return false;
  // W5 — с 29-го: в феврале невисокосного года его нет
  if (match[4] === '5') return new Date(Date.UTC(+match[1], +match[2], 0)).getUTCDate() >= 29;
  if (!match[3]) return true;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function isDateOrInterval(value) {
  if (typeof value !== 'string') return false;
  if (!value.includes(' - ')) return isPartialDate(value);
  const parts = value.split(' - ');
  if (parts.length !== 2) return false;
  const [start, end] = parts;
  return isPartialDate(start) && isPartialDate(end) && dateRange(start)[1] < dateRange(end)[0];
}

function isPrice(value) {
  return Number.isInteger(value) && value > 0;
}

/** Пишет файл, только если содержимое изменилось — иначе dev-сервер перезагружается зря */
async function writeIfChanged(file, data) {
  const content = `${JSON.stringify(data, null, 2)}\n`;
  const current = await fsp.readFile(file, 'utf8').catch(() => null);
  if (current === content) return false;
  await fsp.writeFile(file, content);
  return true;
}

async function writeJsonDir(dir, entries) {
  await fsp.mkdir(dir, { recursive: true });
  let changed = 0;
  for (const [id, data] of entries) {
    if (await writeIfChanged(path.join(dir, `${id}.json`), data)) changed += 1;
  }
  for (const file of await fsp.readdir(dir)) {
    if (file.endsWith('.json') && !entries.has(file.slice(0, -5))) {
      await fsp.unlink(path.join(dir, file));
      changed += 1;
    }
  }
  return changed;
}

/**
 * Копия видео без метаданных: в ролике с телефона записаны геолокация, модель, дата. Фото чистит sharp
 * (photos.mjs), а видео ffmpeg переупаковывает без пережатия: берёт только картинку и звук
 * (служебные дорожки iPhone тоже могут нести координаты), метаданные и главы отбрасывает
 */
async function copyVideoWithoutMetadata(source, dest) {
  const tmp = `${dest}.tmp${path.extname(dest)}`;
  try {
    await execFileAsync(ffmpegPath, [
      '-y', '-loglevel', 'error', '-i', source,
      '-map', '0:v', '-map', '0:a?', '-map_metadata', '-1', '-map_chapters', '-1',
      '-c', 'copy', ...(/\.(mp4|mov)$/i.test(dest) ? ['-movflags', '+faststart'] : []), tmp,
    ]);
    await fsp.rename(tmp, dest);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw new Error(`не удалось скопировать видео без метаданных: ${source}\n${err.stderr || err.message}`);
  }
}

/** Копирует фото и видео, если файл новый или изменился; лишнее удаляет. Постеры видео не трогает */
async function syncMedia(media, photos) {
  let changed = 0;
  // Копии фото сжимает syncPhotos — здесь они только не удаляются как лишние
  const keep = new Set([...photos].flatMap(([base, { widths }]) => photoFiles(base, widths)));
  for (const [target, source] of media) {
    keep.add(target);
    if (VIDEO_RE.test(target)) keep.add(target.replace(/\.[^.]+$/, '.jpg')); // постер от generate-posters
    const dest = path.join(OUT_MEDIA, target);
    const src = fs.statSync(source);
    const dst = fs.statSync(dest, { throwIfNoEntry: false });
    const isVideo = VIDEO_RE.test(target);
    // utimes округляет время до миллисекунды, поэтому сравниваем с допуском. Копия видео без метаданных
    // по размеру отличается от исходника — у видео сверяем только время
    const sameTime = dst && Math.abs(dst.mtimeMs - src.mtimeMs) < 1;
    if (sameTime && (isVideo || dst.size === src.size)) continue;
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    if (isVideo) await copyVideoWithoutMetadata(source, dest);
    else await fsp.copyFile(source, dest);
    await fsp.utimes(dest, src.atime, src.mtime);
    changed += 1;
  }

  if (!fs.existsSync(OUT_MEDIA)) return changed;
  const stale = [];
  await walkFiles(OUT_MEDIA, (file) => {
    const rel = path.relative(OUT_MEDIA, file).split(path.sep).join('/');
    if (!keep.has(rel)) stale.push(file);
  });
  for (const file of stale) {
    await fsp.unlink(file);
    changed += 1;
  }
  // Пустые папки после удаления
  const prune = async (dir) => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await prune(path.join(dir, entry.name));
    }
    if (dir !== OUT_MEDIA && (await fsp.readdir(dir)).length === 0) await fsp.rmdir(dir);
  };
  await prune(OUT_MEDIA);
  return changed;
}

/**
 * Собирает данные сайта из data/. Падает со списком всех проблем, если в базе что-то не так;
 * в этом случае ничего не пишет.
 */
export async function exportData(logger = console) {
  if (!fs.existsSync(DATA_DIR)) {
    throw new Error(`нет папки ${path.relative(ROOT, DATA_DIR)}/ — сделайте data/ ссылкой на папку в Dropbox (README, «Данные товаров»)`);
  }
  const dataDir = fs.realpathSync(DATA_DIR);
  const errors = [];
  const { products, families, media, photos } = await collect(dataDir, errors, logger);
  if (errors.length) throw new DataErrors(errors);
  // Схемы для подсказок в редакторе пишет fill-data, а не сборка: сборка в базу не пишет
  for (const [name, content] of Object.entries(schemaFiles(dataDir))) {
    if (!fs.existsSync(path.join(dataDir, name)) || fs.readFileSync(path.join(dataDir, name), 'utf8') !== content) {
      logger.warn(`${name} устарела — запустите npm run fill-data, чтобы обновить подсказки в редакторе`);
    }
  }

  const compressed = await syncPhotos(photos, OUT_MEDIA, PHOTO_CACHE, logger);
  const changed =
    (await writeJsonDir(OUT_PRODUCTS, products)) +
    (await writeJsonDir(OUT_FAMILIES, families)) +
    (await syncMedia(media, photos)) +
    compressed;
  // Постеры для видео, у которых нет своего (кадр через ffmpeg, рядом с копией видео)
  await generateMissingPosters(OUT_MEDIA, logger);

  logger.info(
    (IS_DEMO ? 'ДЕМО-база: ' : '') +
    `изделий: ${products.size}, семейств: ${families.size}, фото: ${photos.size}, видео: ${media.size}` +
      (changed ? ` — обновлено файлов: ${changed}` : ' — без изменений'),
  );
  return true;
}

/**
 * Следит за data/ в dev и пересобирает данные при изменениях.
 * Astro перезапускает сервер внутри того же процесса (например, после правки конфига),
 * поэтому прежний наблюдатель закрываем — иначе остаётся старый со старым кодом экспорта.
 */
let failed = false;
const notify = (title, text) => {
  if (process.platform !== 'darwin') return;
  // Текст — аргументами, а не в строке скрипта: кавычки и « » в сообщениях ничего не ломают
  execFile('osascript', ['-e', 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run', title, text], () => {});
};
/** Экспорт прошёл: если до этого падал — одно уведомление «База изделий: всё ок», иначе тишина */
export function notifyDataOk() {
  if (!failed) return;
  failed = false;
  notify('База изделий', 'Всё ок, сайт собран');
}
/**
 * Уведомление macOS об упавшем экспорте: заголовок — сколько проблем, текст — первая. Только при ошибке —
 * на каждый упавший экспорт, даже с той же ошибкой (владелец так попросил)
 */
export function notifyDataError(error) {
  failed = true;
  const lines = String(error.message).split('\n');
  const count = lines[0].match(/проблем: (\d+)/)?.[1];
  const first = (lines.find((line) => line.startsWith('  - ')) ?? lines[0]).replace(/^\s*-\s*/, '');
  const title = count ? `База изделий: проблем ${count}` : 'База изделий: ошибка экспорта';
  notify(title, first.slice(0, 240));
}

/**
 * Слепок базы: путь, размер и время изменения каждого файла (без скрытых). Одно действие в Finder/Dropbox —
 * пачка событий за секунду-две (запись частями, Корзина, служебные атрибуты Dropbox); если слепок не изменился,
 * повторный экспорт не нужен — иначе дубли в логе и уведомлениях
 */
function dataSnapshot(dir) {
  const parts = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const stat = fs.statSync(full, { throwIfNoEntry: false });
        if (stat) parts.push(`${path.relative(dir, full)}\t${stat.size}\t${stat.mtimeMs}`);
      }
    }
  };
  walk(dir);
  return parts.sort().join('\n');
}

export function watchData(logger = console) {
  globalThis.__productDataWatcher?.close();
  if (!fs.existsSync(DATA_DIR)) return;
  const dataDir = fs.realpathSync(DATA_DIR);
  let timer;
  let running = false;
  let again = false;
  // Экспорт при старте dev уже был — слепок от него
  let snapshot = dataSnapshot(dataDir);
  // Экспорты не идут параллельно: изменение во время экспорта — ещё один экспорт после него
  const run = async () => {
    if (running) {
      again = true;
      return;
    }
    const current = dataSnapshot(dataDir);
    if (current === snapshot) return;
    snapshot = current;
    running = true;
    try {
      await exportData(logger);
      notifyDataOk();
    } catch (error) {
      logger.error(error.message);
      notifyDataError(error);
    } finally {
      running = false;
      if (again) {
        again = false;
        run();
      }
    }
  };
  // Симлинк: следим за настоящей папкой в Dropbox. Скрытые файлы и папки (.idea — WebStorm пишет туда
  // постоянно, .DS_Store, служебные файлы Dropbox) на сайт не влияют — иначе экспорт крутится без конца
  globalThis.__productDataWatcher = fs.watch(dataDir, { recursive: true }, (_event, file) => {
    if (file && String(file).split(/[\\/]/).some((part) => part.startsWith('.'))) return;
    clearTimeout(timer);
    timer = setTimeout(run, 300);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  exportData().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
