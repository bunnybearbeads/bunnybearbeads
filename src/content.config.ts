import { defineCollection, reference, z } from 'astro:content';
import { glob } from 'astro/loaders';
import { CATEGORIES } from './config/categories';

const localizedString = z.object({
  en: z.string(),
  ru: z.string(),
  vi: z.string(),
});

/**
 * Фото, сжатое экспортом в несколько размеров (scripts/photos.mjs): файлы `${base}-${ширина}.jpg`.
 * width/height — оригинала, для пропорции. Выводить через src/components/Photo/Photo.astro
 */
const photoSchema = z.object({
  type: z.literal('photo'),
  base: z.string(),
  widths: z.array(z.number()).nonempty(),
  width: z.number(),
  height: z.number(),
  alt: z.union([z.string(), localizedString]).optional(),
});

/** Видео копируется как есть; постер без своего — кадр из видео рядом (.jpg, scripts/generate-posters.mjs) */
const videoSchema = z.object({
  type: z.literal('video'),
  src: z.string(),
  poster: z.string().optional(),
});
const mediaItemSchema = z.discriminatedUnion('type', [photoSchema, videoSchema]);

/**
 * Сколько штук лежит в точке. Генерируется из базы изделий (data/ → Dropbox)
 * скриптом scripts/export-data.mjs: каждая штука в наличии там — отдельная запись со своей ценой.
 * Доставка и самовывоз из мастерской доступны всегда, поэтому отдельного признака «онлайн» нет.
 */
const stockSchema = z.object({
  locationId: z.enum(['atelier', 'ngay-mai', 'cat-food']),
  quantity: z.number().int().nonnegative(),
  /** Комментарий к штукам в этой точке: чем они немного отличаются от фото */
  note: localizedString.optional(),
  /** Фото и видео к комментарию — превью, открываются во всплывающей галерее */
  noteImages: z.array(mediaItemSchema).default([]),
});



/** Товар. Имя файла — slug, он же адрес страницы: /catalog/<slug> */
const products = defineCollection({
  loader: glob({ pattern: '**/*.json', base: './src/content/products' }),
  schema: z.object({
    /** Место в каталоге (sort в базе): меньше — выше. Без него — после семейств, по категориям (src/utils/products.ts) */
    sort: z.number().optional(),
    /** Название — всегда по-английски, не переводится */
    title: z.string(),
    /** Описание — по-английски, как и title: переводов пока нет */
    description: z.string().optional(),
    /** Цена в шапке, каталоге и на плашке семейства, считается при экспорте: штуки в наличии (у всех одна цена) → ремейк */
    price: z.number(),
    /** Ремейк — есть, когда в Далате штук нет или к ремейку есть комментарий: заказы и доставка — только из Далата */
    remake: z.object({
      price: z.number(),
      /** Комментарий к ремейку — выводится в карточке мастерской, как комментарий к точке */
      note: localizedString.optional(),
      noteImages: z.array(mediaItemSchema).default([]),
    }).optional(),
    category: z.enum(CATEGORIES),
    /** Фото и видео изделия — галерея на странице, первое — обложка в каталоге */
    gallery: z.array(mediaItemSchema).default([]),
    /** Превью 40:22 для плашки в семействе */
    thumb: photoSchema.optional(),
    /** Размер и вес: kind — категория, длины в см, вес в г (подписи и обхват запястья — src/utils/size.ts) */
    size: z.object({
      kind: z.string(),
      width: z.number().optional(),
      height: z.number().optional(),
      length: z.number().optional(),
      weight: z.number().optional(),
      beads: z.number().optional(),
      fingerFrom: z.number().optional(),
      fingerTo: z.number().optional(),
      sizeFrom: z.number().optional(),
      sizeTo: z.number().optional(),
    }).optional(),
    /**
     * Материалы каноничной штуки (canonicalItem в базе), как и size, attachTo, layers. В базе — у штук.
     * HTML собирает src/utils/materials.ts
     */
    materials: z
      .object({
        beads: z.array(z.object({
          name: z.string(),
          pairName: z.string(),
          short: z.string(),
          premium: z.boolean(),
          czech: z.boolean().default(false),
          colors: z.array(z.string()),
        })).default([]),
        /** Цвета бисера: no — секрет автора схемы (сборка их уже вырезала), replaced — свой микс вместо секретного */
        colorsPublic: z.enum(['yes', 'no', 'replaced']).default('yes'),
        additionalBeads: z.array(z.object({
          id: z.string(),
          branded: z.boolean(),
          rank: z.number(),
          colors: z.array(z.string()),
        })).default([]),
        threads: z.array(z.object({
          name: z.string(),
          id: z.string(),
          colors: z.array(z.string()),
        })).default([]),
        /** Фурнитура: у брелка — id из CHARM_FINDINGS, у серёг — текст, у браслета — детали */
        findings: z.object({
          charm: z.string().optional(),
          text: z.string().optional(),
          bracelet: z.array(z.object({ part: z.string(), brand: z.string(), metal: z.string() })).optional(),
        }).optional(),
      })
      .optional(),
    /** Только у брелков: на что сделана каноничная штука (keys, phone…) и сколько в ней слоёв. Пока нигде не выводятся */
    attachTo: z.string().optional(),
    layers: z.number().optional(),
    /** Кто сделал: автор схемы и кто сплёл обязательны, остальные роли — любые (photo…). Просто имена, без HTML */
    credits: z.object({
      crafter: z.string(),
      designer: z.string(),
    }).catchall(z.string()),
    stock: z.array(stockSchema).default([]),
  }),
});

/**
 * Семейство — товары, которые показываются рядом на странице каждого из них:
 * варианты одного изделия или изделия по одной схеме. Товар состоит не больше чем в одном семействе.
 */
const families = defineCollection({
  loader: glob({ pattern: '**/*.json', base: './src/content/families' }),
  schema: z.object({
    title: localizedString,
    members: z.array(
      z.object({
        product: reference('products'),
        /** Чем этот товар отличается от остальных. Выводится под плашкой */
        note: localizedString.optional(),
      })
    ).min(2),
  }),
});

const blog = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/blog' }),
  schema: z.object({
    title: z.string(),
    excerpt: z.string(),
    date: z.string(),
    author: z.string().default('Anna BunnyBear'),
    coverImage: z.string().optional(),
    tags: z.array(z.string()).optional(),
  }),
});

const faq = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/faq' }),
  schema: z.object({
    question: z.string(),
    icon: z.string().default('❓'),
    order: z.number().default(99),
  }),
});

const about = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/about' }),
  schema: z.object({
    title: z.string(),
    subtitle: z.string(),
    seoTitle: z.string(),
    seoDesc: z.string(),
  }),
});

const home = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/home' }),
  schema: z.object({
    seoTitle: z.string(),
    seoDesc: z.string(),
    hero: z.object({
      titlePrefix: z.string(),
      titleAccent: z.string(),
      greeting: z.string(),
      tagline: z.string(),
      authorName: z.string(),
      authorRole: z.string(),
      badgeCrafted: z.string(),
      badgeUnique: z.string(),
      btnExplore: z.string(),
      btnOrder: z.string(),
    }),
    featuresTitle: z.string(),
    featuresSubtitle: z.string(),
    features: z.array(
      z.object({
        icon: z.string(),
        title: z.string(),
        desc: z.string(),
      })
    ),
  }),
});

const contacts = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/contacts' }),
  schema: z.object({
    seoTitle: z.string(),
    seoDesc: z.string(),
    title: z.string(),
    subtitle: z.string(),
    introHeading: z.string(),
    telegramBox: z.object({
      badge: z.string(),
      heading: z.string(),
      description: z.string(),
      btnText: z.string(),
      url: z.string(),
      perks: z.array(
        z.object({
          icon: z.string(),
          title: z.string(),
          text: z.string(),
        })
      ),
    }),
    channels: z.object({
      telegram: z.object({ label: z.string(), value: z.string(), url: z.string() }),
      instagram: z.object({ label: z.string(), value: z.string(), url: z.string() }),
      email: z.object({ label: z.string(), value: z.string() }),
      location: z.object({ label: z.string(), value: z.string() }),
    }),
  }),
});

export const collections = { products, families, blog, faq, about, home, contacts };
