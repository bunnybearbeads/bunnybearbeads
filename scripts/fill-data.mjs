/**
 * `npm run fill-data` — приводит JSON изделий и семейств к одному виду: порядок полей, старые имена → новые,
 * форматирование. Заполненное не трогает.
 *
 * Все возможные поля с пустыми значениями вписываются только в НОВЫЙ файл — тот, что ещё не проходил
 * через fill-data (нет "$schema"; можно и пустой файл): при первом заполнении видно, куда что вписать.
 * Дальше владелец сам решает, какие пустые поля оставить: удалённое пустое поле обратно не вписывается.
 * Пустые значения ("", [], { en: "", ru: "", vi: "" }, массив из пустых строк) экспорт считает
 * отсутствующими, так что на обязательность полей это не влияет.
 *
 * Запускается только вручную: пишет прямо в базу в Dropbox. Удобно после добавления нового изделия.
 *
 * Заодно обновляет схемы для подсказок в редакторе (`_system/product.schema.json`,
 * `_system/family.schema.json`) и вписывает в каждый JSON ссылку на свою схему — `"$schema"`. См. scripts/data-rules.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TAGS, BRACELET_PARTS, braceletOptions, LEGACY_BRACELET_KEYS, FINDINGS_FIELDS, THREAD_TYPES, LEGACY_KEYS, toKey, SIZE_FIELDS, DEMO_DIR, familyEntries, FAMILY_SCHEMA_REF, LOCATION_ORDER, PRODUCT_SCHEMA_REF, schemaFiles } from './data-rules.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const LOCATIONS = LOCATION_ORDER;

const text = () => ({ en: '', ru: '', vi: '' });
/** Фото — список путей через запятую; пустой — просто [] */
const images = () => [];
const comment = () => ({ publicNote: text(), publicNoteImages: images() });

/** Порядок и пустые значения полей. Функция — чтобы у каждого файла были свои объекты */
const PRODUCT = () => ({
  /** Подсказки в редакторе (Ctrl+Пробел) — scripts/data-rules.mjs */
  $schema: PRODUCT_SCHEMA_REF,
  site: false,
  /** Нужны новые фото изделия; на сайт не попадает, пустым не вписывается */
  needsPhoto: '',
  /** Нужно фото, по которому виден размер изделия; на сайт не попадает, пустым не вписывается */
  needsSizePhoto: '',
  sort: '',
  title: '',
  slug: '',
  /** charm, bracelet, ring, earrings, pen-wrap */
  category: '',
  /** По-английски, как title: переводов пока нет */
  description: '',
  gallery: images(),
  /** Кто сделал: crafter — кто сплёл (пока всегда bunnybearbeads), designer — автор схемы, photographer — автор фото, по желанию; можно добавить другие роли */
  credits: { crafter: 'bunnybearbeads', designer: '', photographer: '' },
  /** Метки для каталога: группа → метки из TAGS (data-rules.mjs) */
  tags: Object.fromEntries(Object.keys(TAGS).map((group) => [group, []])),
  locationNotes: {},
  remakeNote: { price: '', publicNote: text(), publicNoteImages: images(), privateNote: '' },
  /** Для себя, на сайт не попадает */
  privateNote: '',
  /** id каноничной штуки: её размер, материалы, attachTo и layers — на сайте */
  canonicalItem: '',
  items: [],
});

const ITEM = () => ({
  id: '',
  /** Необязательно: своё имя штуки с особенностью, не дотягивающей до вариации (Sunlit Orchard: Early Pick); пустым не вписывается */
  altName: '',
  price: '',
  craftedAt: '',
  /**
   * Передачи партнёрам по порядку: { location, from, to?, documented?, price?, privateNote? }. Последняя без to — штука там;
   * нет открытой — в мастерской. Шаблон нового изделия — с одной пустой передачей
   */
  consignments: [{ location: '', from: '' }],
  /** Только у брелков (category: charm) — там обязательно: keys, phone, mirror, bag */
  attachTo: '',
  maker: '',
  privateNote: '',
  /** Только у брелков: слоёв плетения у этой штуки — целое число от 1 (2 — два слоя кирпичиком) */
  layers: '',
  /** Размер и вес штуки — по категории: числа, длины в см, вес в г (поля — SIZE_FIELDS в data-rules.mjs) */
  size: '',
  /**
   * Материалы штуки: бисер, бусины, нитки — тип → цвета. Фурнитура — последним полем, своё у категории (FINDINGS_FIELDS):
   * findings у браслета, fastener у брелка, earWires у серёг (дописывает fillFindings)
   */
  materials: { colorsPublic: '', beads: {}, additionalBeads: {}, threads: {} },
  /** Неудачная штука: цена со скидкой и что не так; пустым не вписывается */
  flawed: { price: '', privateNote: '' },
  out: { type: '', date: '', paid: '', privateNote: '' },
});

/** Размер и вес по категории: все поля, пустыми (видно, что вписать); заполненное не трогаем */
function fillSize(size, category) {
  const fields = SIZE_FIELDS[category];
  if (!fields) return size;
  const empty = Object.fromEntries(Object.keys(fields).map((key) => [key, '']));
  return size === '' || isPlainObject(size) ? fill(empty, size === '' ? {} : size) : size;
}

/**
 * Фурнитура по категории: у брелка и серёг — строка, у браслета — все детали пустыми (видно, что можно вписать),
 * у колец и обмоток для ручек поля нет. Заполненное не трогаем — если оно не того вида, подскажет сборка
 */
function fillFindings(materials, category) {
  // Старые нитки названиями «FireLine»: ["Black Satin"] → ключами fireline: ["black-satin"]
  if (isPlainObject(materials.threads)) {
    materials.threads = Object.fromEntries(Object.entries(materials.threads).map(([name, colors]) =>
      THREAD_TYPES[name] ? [toKey(name), Array.isArray(colors) ? colors.map((c) => (typeof c === 'string' ? toKey(c) : c)) : colors] : [name, colors]));
  }
  // Старые названия бисера, бусин и креплений брелка → ключи: «Toho Aiko» → toho-aiko
  for (const field of ['beads', 'additionalBeads']) {
    if (isPlainObject(materials[field])) {
      materials[field] = Object.fromEntries(Object.entries(materials[field]).map(([name, colors]) => [LEGACY_KEYS[name] ?? name, colors]));
    }
  }
  // Фурнитура была в findings у всех категорий — теперь своё поле: fastener у брелка, earWires у серёг
  const own = FINDINGS_FIELDS[category];
  if (own && own !== 'findings' && 'findings' in materials && !(own in materials)) {
    materials[own] = materials.findings;
    delete materials.findings;
  }
  // attachment у брелка — прежнее имя fastener
  if (own === 'fastener' && 'attachment' in materials && !('fastener' in materials)) {
    materials.fastener = materials.attachment;
    delete materials.attachment;
  }
  if (own === 'fastener' && LEGACY_KEYS[materials.fastener]) materials.fastener = LEGACY_KEYS[materials.fastener];
  // Бусины бывают почти только у браслетов: у остальных пустое additionalBeads не вписываем (заполненное — оставляем)
  if (category !== 'bracelet' && isBlank(materials.additionalBeads)) delete materials.additionalBeads;
  const { [own ?? 'findings']: findings, ...rest } = materials;
  if (category === 'bracelet') {
    const empty = Object.fromEntries(Object.keys(BRACELET_PARTS).map((part) => [part, '']));
    // Старые полные названия «Finrusiac rhodium-plated brass» → короткие ключи «finrusiac-rhodium»
    if (isPlainObject(findings)) {
      for (const [part, value] of Object.entries(findings)) {
        if (!BRACELET_PARTS[part]) continue;
        const key = Object.entries(braceletOptions(part)).find(([, { label }]) => label === value)?.[0] ?? (braceletOptions(part)[value] ? undefined : LEGACY_BRACELET_KEYS[value]);
        if (key) findings[part] = key;
      }
    }
    return { ...rest, findings: isPlainObject(findings) || findings === '' ? fill(empty, findings === '' ? {} : findings) : findings };
  }
  if (own) return { ...rest, [own]: findings ?? '' };
  return isBlank(findings) ? rest : { ...rest, findings };
}

const FAMILY = () => ({ $schema: FAMILY_SCHEMA_REF, title: text(), members: [] });
const MEMBER = () => ({ product: '', publicNote: text() });

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Накладывает данные на шаблон: порядок ключей — как в шаблоне, затем неизвестные ключи как были.
 * Массивы с данными не трогаются (кроме items/members — их элементы тоже дополняются).
 */
function fill(template, data) {
  if (!isPlainObject(template) || !isPlainObject(data)) return data === undefined ? template : data;
  const out = {};
  for (const [key, empty] of Object.entries(template)) {
    out[key] = key in data ? fill(empty, data[key]) : empty;
  }
  for (const [key, value] of Object.entries(data)) {
    if (!(key in out)) out[key] = value;
  }
  return out;
}

/** Копия объекта с новым ключом сразу после after (или в конце): { location, from, to, price } */
function insertAfter(object, after, key, value) {
  const entries = Object.entries(object);
  const at = entries.findIndex(([k]) => k === after);
  entries.splice(at === -1 ? entries.length : at + 1, 0, [key, value]);
  return Object.fromEntries(entries);
}

const isBlank = (v) =>
  v === '' || (Array.isArray(v) && v.every(isBlank)) || (isPlainObject(v) && Object.values(v).every(isBlank));

/**
 * Файл уже был заполнен раньше: из дописанного шаблоном убираем пустые поля, которых в файле не было —
 * владелец их удалил сам. Поля со значением по умолчанию (site: false, crafter…) остаются
 */
function dropAddedBlanks(result, source) {
  if (Array.isArray(result) && Array.isArray(source)) {
    result.forEach((value, i) => {
      if (i in source) dropAddedBlanks(value, source[i]);
    });
    return;
  }
  if (!isPlainObject(result) || !isPlainObject(source)) return;
  for (const key of Object.keys(result)) {
    if (!(key in source)) {
      if (key !== '$schema' && isBlank(result[key])) delete result[key];
    } else {
      dropAddedBlanks(result[key], source[key]);
    }
  }
}

/** JSON из файла; пустой файл — новое изделие или семейство: {} */
function read(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return raw.trim() ? JSON.parse(raw) : {};
}

/** Поля с фото: массив из одних пустых строк → [] */
function compactImages(value) {
  if (Array.isArray(value)) return value.map(compactImages);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) =>
      [key, (key === 'gallery' || key === 'publicNoteImages') && Array.isArray(v) && v.every((x) => x === '') ? [] : compactImages(v)],
    ),
  );
}

/** Комментарии к точкам: заполненные остаются, пустые убираются; заполненных нет — undefined, поля не будет */
function fillLocationNotes(notes = {}) {
  const filled = Object.entries(notes).filter(([, note]) => !isBlank(note));
  if (filled.length === 0) return undefined;
  return Object.fromEntries(filled.map(([id, note]) => [id, fill(comment(), note)]));
}

/** Пустой перевод — одной строкой: так короче, а после ввода текста его можно разложить */
const EMPTY_TEXT_RE = /\{\n\s*"en": "",\n\s*"ru": "",\n\s*"vi": ""\n\s*\}/g;

/** Цвета в материалах штук (бисер, бусины, нитки) — одной строкой: ["10", "201", "306"], а не столбиком */
const COLOR_FIELDS = ['beads', 'additionalBeads', 'threads'];
function inlineColors(data) {
  const inline = [];
  const items = (data.items ?? []).map((item) => {
    if (!isPlainObject(item)) return item;
    const materials = isPlainObject(item.materials) ? { ...item.materials } : item.materials;
    for (const field of isPlainObject(materials) ? COLOR_FIELDS : []) {
      if (!isPlainObject(materials[field])) continue;
      materials[field] = Object.fromEntries(Object.entries(materials[field]).map(([key, colors]) => {
        if (!Array.isArray(colors) || colors.length === 0 || colors.some((c) => typeof c === 'object' && c !== null)) return [key, colors];
        inline.push(colors);
        return [key, `@@inline-colors-${inline.length - 1}@@`];
      }));
    }
    return { ...item, materials };
  });
  // Метки — тоже одной строкой: "creatures": ["cats", "birds"]
  let { tags } = data;
  if (isPlainObject(tags)) {
    tags = Object.fromEntries(Object.entries(tags).map(([group, list]) => {
      if (!Array.isArray(list) || list.length === 0 || list.some((x) => typeof x === 'object' && x !== null)) return [group, list];
      inline.push(list);
      return [group, `@@inline-colors-${inline.length - 1}@@`];
    }));
  }
  const prepared = Array.isArray(data.items) ? { ...data, items } : { ...data };
  if (tags !== undefined) prepared.tags = tags;
  return { data: prepared, inline };
}

/** Массив одной строкой, с пробелами как у людей: ["10", "201"] */
const inlineJson = (value) => `[${value.map((c) => JSON.stringify(c)).join(', ')}]`;

function write(file, data) {
  const { data: prepared, inline } = inlineColors(compactImages(data));
  const content = `${JSON.stringify(prepared, null, 2)
    .replace(EMPTY_TEXT_RE, '{ "en": "", "ru": "", "vi": "" }')
    .replace(/"@@inline-colors-(\d+)@@"/g, (_, i) => inlineJson(inline[i]))}\n`;
  if (fs.readFileSync(file, 'utf8') === content) return false;
  fs.writeFileSync(file, content);
  return true;
}

/** Поля изделия, которые нужны редко: пустыми не вписываются даже в новое изделие (locationNotes — тоже, см. fillLocationNotes) */
const SKIP_IF_BLANK = ['needsPhoto', 'needsSizePhoto', 'locationNotes', 'remakeNote'];

let changed = 0;

/** Настоящая база и демо-база data/_system/demo — одинаковой структуры */
function fillBase(dataDir) {
  for (const folder of fs.readdirSync(dataDir).sort()) {
    const file = path.join(dataDir, folder, `${folder}.json`);
    if (folder.startsWith('_') || folder.startsWith('.') || !fs.existsSync(file)) continue;
    let data = read(file);
    // Нет $schema — файл ещё не проходил через fill-data: новое изделие, вписываем все поля
    const isNew = !('$schema' in data);
    // credits: craft и maker → crafter, design → designer, photo → photographer (порядок ролей сохраняется)
    if (isPlainObject(data.credits)) {
      const RENAMED = { craft: 'crafter', maker: 'crafter', design: 'designer', photo: 'photographer' };
      data.credits = Object.fromEntries(Object.entries(data.credits).map(([role, name]) => [RENAMED[role] ?? role, name]));
    }
    // tags.animals → tags.creatures (там теперь и призраки)
    if (isPlainObject(data.tags) && 'animals' in data.tags && !('creatures' in data.tags)) {
      data.tags = Object.fromEntries(Object.entries(data.tags).map(([group, list]) => [group === 'animals' ? 'creatures' : group, list]));
    }
    // order → sort (место в каталоге)
    if ('order' in data && !('sort' in data)) {
      data = Object.fromEntries(Object.entries(data).map(([key, value]) => [key === 'order' ? 'sort' : key, value]));
    }
    // remake → remakeNote
    if ('remake' in data && !('remakeNote' in data)) {
      data.remakeNote = data.remake;
      delete data.remake;
    }
    const result = fill(PRODUCT(), data);
    result.$schema = PRODUCT_SCHEMA_REF;
    // thumb больше не поле: берётся из _thumbs по имени папки. Заполненное оставляем — сборка подскажет
    if (isBlank(result.thumb)) delete result.thumb;
    // Размер был у изделия — теперь у штук: копируем в штуки, где его ещё нет
    const productSize = data.size;
    delete result.size;
    // Редкие поля — только заполненные, пустые шаблоны не вписываем
    result.locationNotes = fillLocationNotes(data.locationNotes);
    for (const key of SKIP_IF_BLANK) if (isBlank(result[key])) delete result[key];
    // Слои были у изделия — теперь у штук: копируем в штуки, где их ещё нет
    const productLayers = data.layers;
    delete result.layers;
    result.items = (data.items ?? []).map((source) => {
      let item = isPlainObject(productSize) && !isPlainObject(source.size) ? { ...source, size: productSize } : source;
      if (productLayers !== undefined && !isBlank(productLayers) && (item.layers === undefined || isBlank(item.layers))) item = { ...item, layers: productLayers };
      // location + consignedAt (до 15.12.2026) → consignments: у партнёра — одна открытая передача, в мастерской — ничего
      if ('location' in item || 'consignedAt' in item) {
        const { location, consignedAt, ...rest } = item;
        item = location && location !== LOCATIONS[0] && !('consignments' in rest)
          ? { ...rest, consignments: [{ location, from: consignedAt ?? '' }] }
          : rest;
      }
      const filled = fill(ITEM(), item);
      if (isBlank(filled.consignments) && !isNew) delete filled.consignments;
      // Ушла от партнёра — передача закрывается днём ухода: to = out.date (с 15.12.2026)
      const lastConsignment = Array.isArray(filled.consignments) ? filled.consignments.at(-1) : undefined;
      if (isPlainObject(lastConsignment) && !('to' in lastConsignment) && lastConsignment.location && typeof item.out?.date === 'string' && item.out.date !== '') {
        filled.consignments = [...filled.consignments.slice(0, -1), insertAfter(lastConsignment, 'from', 'to', item.out.date)];
      }
      if (filled.altName === '') delete filled.altName;
      if (result.category !== 'charm' && filled.layers === '') delete filled.layers;
      filled.size = fillSize(filled.size, result.category);
      // Нет out — штука в наличии: пустой шаблон не вписываем
      if (isBlank(filled.out)) delete filled.out;
      if (isBlank(filled.flawed)) delete filled.flawed;
      if (result.category !== 'charm' && filled.attachTo === '') delete filled.attachTo;
      filled.materials = fillFindings(filled.materials, result.category);
      return filled;
    });
    if (isNew) {
      if (result.title === '') result.title = folder;
    } else {
      dropAddedBlanks(result, data);
    }
    if (write(file, result)) changed += 1;
  }

  for (const { file } of familyEntries(dataDir)) {
    if (!fs.existsSync(file)) continue;
    const data = read(file);
    const result = fill(FAMILY(), data);
    result.$schema = FAMILY_SCHEMA_REF;
    result.members = (data.members ?? []).map((member) => fill(MEMBER(), member));
    if ('$schema' in data) dropAddedBlanks(result, data);
    if (write(file, result)) changed += 1;
  }

  // Схемы для подсказок — после изделий: в схеме семейства список slug
  for (const [name, content] of Object.entries(schemaFiles(dataDir))) {
    const file = path.join(dataDir, name);
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    changed += 1;
  }
}

const realDir = fs.realpathSync(DATA_DIR);
fillBase(realDir);
if (fs.existsSync(path.join(realDir, DEMO_DIR))) fillBase(path.join(realDir, DEMO_DIR));

console.log(changed ? `обновлено файлов: ${changed}` : 'все файлы уже в порядке, ничего не изменено');
