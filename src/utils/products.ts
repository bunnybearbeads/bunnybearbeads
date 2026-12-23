import { getCollection, type CollectionEntry } from 'astro:content';
import type { LocalizedString } from '../i18n/utils';

export type ProductEntry = CollectionEntry<'products'>;
export type ProductData = ProductEntry['data'];
export type Stock = ProductData['stock'];
export type Remake = ProductData['remake'];

/** Сколько штук лежит в точке (0, если точки нет) */
export function getLocationQty(stock: Stock, locationId: string): number {
  return stock.find((s) => s.locationId === locationId)?.quantity ?? 0;
}

/** Точки, где товар реально есть (quantity > 0) */
export function getAvailableLocations(stock: Stock): string[] {
  return stock
    .filter((s) => s.quantity > 0)
    .map((s) => s.locationId);
}

/** Первое фото для карточки каталога; если первым идёт видео — путь к его постеру */
export function getFirstImage(images: ProductData['gallery']): NonNullable<ProductData['thumb']> | string | undefined {
  const first = images[0];
  if (!first || first.type === 'photo') return first;
  return first.poster ?? first.src.replace(/\.[^.]+$/, '.jpg');
}

/**
 * Цена в донгах как HTML: 320000 → `320.<small class="price-thousands">000</small>&nbsp;₫`.
 * Последние три цифры во вьетнамских ценах почти всегда нули — уменьшаем их,
 * чтобы взгляд цеплялся за значимую часть. Выводить через set:html / innerHTML.
 */
export function formatPrice(price: number): string {
  const [head, ...groups] = Number(price).toLocaleString('vi-VN').split('.');
  const last = groups.pop();
  const main = [head, ...groups].join('.');
  const number = last === undefined ? main : `${main}.<small class="price-thousands">${last}</small>`;
  return `${number}&nbsp;₫`;
}

/** Короткая цена для плашек: 240000 → «240k» */
export function formatPriceShort(price: number): string {
  return `${Number((price / 1000).toFixed(1))}k`;
}

/** Порядок категорий в каталоге для изделий без sort и без семейства */
const CATEGORY_ORDER: ProductData['category'][] = ['bracelet', 'charm', 'ring', 'earrings', 'pen-wrap'];

const byTitle = (a: ProductEntry, b: ProductEntry) =>
  a.data.title.localeCompare(b.data.title, 'en', { sensitivity: 'base' });

/**
 * Все товары в порядке каталога:
 * 1. с явным sort — по sort, при равном — по названию;
 * 2. из семейств — семейства по названию, внутри в порядке семейства;
 * 3. остальные — по категориям (CATEGORY_ORDER), внутри по названию.
 * Фильтр каталога только прячет карточки, так что в разделе порядок тот же.
 * Порядок загрузки коллекции не гарантирован, поэтому везде есть последний ключ — название
 */
export async function getProducts(): Promise<ProductEntry[]> {
  const products = await getCollection('products');
  const families = (await getCollection('families')).sort((a, b) =>
    a.data.title.en.localeCompare(b.data.title.en, 'en', { sensitivity: 'base' }),
  );

  const sorted = products
    .filter((p) => p.data.sort !== undefined)
    .sort((a, b) => a.data.sort! - b.data.sort! || byTitle(a, b));
  const placed = new Set(sorted.map((p) => p.id));

  const inFamilies: ProductEntry[] = [];
  const byId = new Map(products.map((p) => [p.id, p]));
  for (const family of families) {
    for (const { product } of family.data.members) {
      const entry = byId.get(product.id);
      if (!entry || placed.has(entry.id)) continue;
      inFamilies.push(entry);
      placed.add(entry.id);
    }
  }

  const rest = products
    .filter((p) => !placed.has(p.id))
    .sort(
      (a, b) =>
        CATEGORY_ORDER.indexOf(a.data.category) - CATEGORY_ORDER.indexOf(b.data.category) || byTitle(a, b),
    );

  return [...sorted, ...inFamilies, ...rest];
}

export interface FamilyMember {
  product: ProductEntry;
  note?: LocalizedString;
}

export interface Family {
  id: string;
  title: LocalizedString;
  members: FamilyMember[];
}

/**
 * Семейство товара, если товар в нём состоит. Падает при сборке, если товар
 * указан в двух семействах или в семействе есть несуществующий товар.
 */
export async function getFamilyOf(productId: string): Promise<Family | undefined> {
  const products = new Map((await getCollection('products')).map((p) => [p.id, p]));
  const families = await getCollection('families');
  const owners = new Map<string, string>();
  let found: Family | undefined;

  for (const family of families) {
    const members = family.data.members.map(({ product, note }) => {
      const entry = products.get(product.id);
      if (!entry) throw new Error(`семейство «${family.id}»: нет изделия «${product.id}»`);
      const owner = owners.get(product.id);
      if (owner) {
        throw new Error(`изделие «${product.id}» в двух семействах: «${owner}» и «${family.id}»`);
      }
      owners.set(product.id, family.id);
      return { product: entry, note };
    });
    if (members.some((m) => m.product.id === productId)) {
      found = { id: family.id, title: family.data.title, members };
    }
  }

  return found;
}
