import PhotoSwipe, { type PhotoSwipeOptions } from 'photoswipe';
import 'photoswipe/style.css';
import { getModalBgOpacity } from './dom';
import { isMobile } from './breakpoints';

export interface CreatePhotoSwipeOptions extends PhotoSwipeOptions {
  /**
   * If true, captures Escape and Tab keydown events during the capture phase
   * so parent dialogs (e.g. HystModal) do not close or hijack focus.
   */
  trapModalKeys?: boolean;
}

/**
 * Creates and returns a configured PhotoSwipe instance with project-wide defaults:
 * - Background opacity derived from CSS variable (--modal-bg / 80%)
 * - No looping: navigation stops at the first and last slide
 * - Smooth wheelToZoom and closeOnVerticalDrag
 * - Predictable click-to-zoom (2.2x magnification even on smaller/medium images)
 * - Maximum zoom level up to 4x
 * - Vertical keyboard navigation (ArrowUp/ArrowDown) in addition to ArrowLeft/ArrowRight
 * - Optional modal key trapping (Escape / Tab isolation)
 */
export function createPhotoSwipe(options: CreatePhotoSwipeOptions): PhotoSwipe {
  const { trapModalKeys, ...restOptions } = options;

  const pswp = new PhotoSwipe({
    bgOpacity: getModalBgOpacity(),
    loop: false,
    wheelToZoom: true,
    closeOnVerticalDrag: true,
    secondaryZoomLevel: (zoomLevel) => Math.max(1, zoomLevel.fit * 2.2),
    maxZoomLevel: (zoomLevel) => Math.max(2.5, zoomLevel.fit * 4),
    ...restOptions,
  });

  // Enable ArrowUp/ArrowDown navigation inside PhotoSwipe (next/prev)
  pswp.on('keydown', (e) => {
    const key = e.originalEvent?.key;
    if (key === 'ArrowDown') {
      e.preventDefault();
      e.originalEvent?.preventDefault();
      pswp.next();
    } else if (key === 'ArrowUp') {
      e.preventDefault();
      e.originalEvent?.preventDefault();
      pswp.prev();
    }
  });

  // Trap Escape and Tab so parent modals (like HystModal) don't close prematurely
  if (trapModalKeys) {
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopImmediatePropagation();
        event.preventDefault();
        pswp.close();
      } else if (event.key === 'Tab') {
        event.stopImmediatePropagation();
      }
    };

    window.addEventListener('keydown', onKeyDownCapture, true);

    pswp.on('destroy', () => {
      window.removeEventListener('keydown', onKeyDownCapture, true);
    });
  }

  return pswp;
}

/** Большой размер фото для лайтбокса из data-pswp-* (photoLarge в utils/photos.ts) */
export function largePhoto(el: HTMLElement): { src: string; width: number; height: number } | undefined {
  const { pswpSrc, pswpWidth, pswpHeight } = el.dataset;
  if (!pswpSrc) return undefined;
  return { src: pswpSrc, width: Number(pswpWidth), height: Number(pswpHeight) };
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Подпись под фото: из data-pswp-caption-title (жирным) и data-pswp-caption у ссылки.
 * У PhotoSwipe своей подписи нет — добавляем элемент интерфейса и обновляем его при смене слайда
 */
function addCaption(pswp: PhotoSwipe): void {
  pswp.on('uiRegister', () => {
    pswp.ui?.registerElement({
      name: 'custom-caption',
      order: 9,
      isButton: false,
      appendTo: 'root',
      onInit: (el) => {
        pswp.on('change', () => {
          const { captionTitle, caption } = (pswp.currSlide?.data ?? {}) as { captionTitle?: string; caption?: string };
          el.innerHTML = [
            captionTitle ? `<strong class="pswp__custom-caption-title">${escapeHtml(captionTitle)}</strong>` : '',
            caption ? escapeHtml(caption) : '',
          ].filter(Boolean).join(' ');
          el.hidden = !captionTitle && !caption;
        });
      },
    });
  });
}

export interface OpenSimpleLightboxOptions {
  items: HTMLAnchorElement[];
  initialIndex?: number;
  triggerElement?: HTMLElement;
  trapModalKeys?: boolean;
}

/** Полоса нативных контролов внизу видео: клики по ней — браузеру, не PhotoSwipe */
const VIDEO_CONTROLS_HEIGHT = 56;

/**
 * Видео в простой галерее (фото к комментариям: ссылка с data-pswp-video и data-pswp-poster).
 * Ведёт себя как видео в лайтбоксе галереи изделия (Gallery/galleryLightbox.ts), но без синхронизации
 * со страницей — на странице у комментариев только постер:
 * - активный слайд играет сам (без звука, по кругу), соседние — на паузе;
 * - на десктопе контролы сразу, клик по кадру — пауза/play;
 * - на смартфоне первый тап показывает контролы и ставит на паузу (Safari иначе закрывает кадр своими кнопками);
 * - пауза и позиция помнятся, пока галерея открыта: PhotoSwipe пересоздаёт дальние слайды при листании.
 */
function setupVideoSlides(pswp: PhotoSwipe): void {
  const states = new Map<number, { userPaused: boolean; hasControls: boolean; currentTime: number }>();
  const stateOf = (index: number) => {
    let state = states.get(index);
    if (!state) {
      state = { userPaused: false, hasControls: !isMobile(), currentTime: 0 };
      states.set(index, state);
    }
    return state;
  };

  pswp.addFilter('preventPointerEvent', (prevent, e) => ((e.target as HTMLElement | null)?.closest('video') ? false : prevent));
  pswp.on('pointerDown', (e) => {
    const video = (e.originalEvent?.target as HTMLElement | null)?.closest('video');
    if (video && e.originalEvent.clientY >= video.getBoundingClientRect().bottom - VIDEO_CONTROLS_HEIGHT) e.preventDefault();
  });
  pswp.on('doubleTapAction', (e) => {
    if ((e.originalEvent?.target as HTMLElement | null)?.closest('video')) e.preventDefault();
  });

  const sync = () => {
    pswp.element?.querySelectorAll<HTMLVideoElement>('video[data-slide-index]').forEach((video) => {
      const index = Number(video.dataset.slideIndex);
      if (index === pswp.currIndex && !stateOf(index).userPaused) video.play().catch(() => {});
      else video.pause();
    });
  };

  pswp.on('contentAppend', ({ content }) => {
    const video = content.element?.querySelector<HTMLVideoElement>('video');
    if (!video) return;
    const index = content.index;
    const state = stateOf(index);
    video.dataset.slideIndex = String(index);
    video.controls = state.hasControls;
    // Во весь экран — не нужно: галерея и так на весь экран
    video.setAttribute('controlslist', 'nofullscreen');

    if (state.currentTime > 0) {
      const restore = () => {
        video.currentTime = state.currentTime;
      };
      if (video.readyState >= 1) restore();
      else video.addEventListener('loadedmetadata', restore, { once: true });
    }
    video.addEventListener('timeupdate', () => {
      state.currentTime = video.currentTime;
    });

    let wasPaused = false;
    let downAt = { x: 0, y: 0 };
    video.addEventListener('pointerdown', (event) => {
      downAt = { x: event.clientX, y: event.clientY };
      wasPaused = video.paused;
    });
    video.addEventListener('click', (event) => {
      event.stopPropagation();
      if (isMobile()) {
        if (!state.hasControls) {
          state.hasControls = true;
          state.userPaused = true;
          video.controls = true;
          video.pause();
        }
        return;
      }
      // Листали свайпом по видео — это не клик
      if (Math.hypot(event.clientX - downAt.x, event.clientY - downAt.y) > 6) return;
      if (event.clientY >= video.getBoundingClientRect().bottom - VIDEO_CONTROLS_HEIGHT) return;
      if (wasPaused) video.play().catch(() => {});
      else video.pause();
    });
    // Паузой пользователя считаем только паузу на текущем слайде, не при листании и закрытии
    video.addEventListener('pause', () => {
      if (pswp.currIndex === index && !pswp.isDestroying) state.userPaused = true;
    });
    video.addEventListener('play', () => {
      if (pswp.currIndex === index) state.userPaused = false;
    });

    if (index === pswp.currIndex && !state.userPaused) video.play().catch(() => {});
  });

  pswp.on('change', sync);
  pswp.on('contentActivate', sync);
  pswp.on('afterInit', sync);
  pswp.on('openingAnimationEnd', sync);
  pswp.on('contentDeactivate', ({ content }) => content.element?.querySelector('video')?.pause());
  pswp.on('close', () => pswp.element?.querySelectorAll('video').forEach((video) => video.pause()));
}

/**
 * Opens a simple PhotoSwipe lightbox from an array of anchor elements: photos and videos (data-pswp-video).
 */
export function openSimpleLightbox({
  items,
  initialIndex = 0,
  triggerElement,
  trapModalKeys = true,
}: OpenSimpleLightboxOptions): PhotoSwipe {
  const dataSource = items.map((item) => {
    const { pswpVideo, pswpPoster } = item.dataset;
    if (pswpVideo) {
      return {
        html: `<div class="pswp-video-container"><video src="${escapeHtml(pswpVideo)}"${pswpPoster ? ` poster="${escapeHtml(pswpPoster)}"` : ''} loop muted playsinline preload="auto"></video></div>`,
        element: item,
      };
    }
    const img = item.querySelector<HTMLImageElement>('img');
    const naturalW = img?.naturalWidth || 0;
    const naturalH = img?.naturalHeight || 0;
    const thumbCropped = Boolean(
      item.dataset.pswpCropped !== undefined ||
      item.dataset.cropped !== undefined ||
      (img && window.getComputedStyle(img).objectFit === 'cover')
    );
    const large = largePhoto(item);
    const { pswpCaptionTitle, pswpCaption } = item.dataset;
    return {
      src: large?.src || item.href || img?.currentSrc || img?.src || '',
      width: large?.width || (naturalW > 0 ? naturalW : 1200),
      height: large?.height || (naturalH > 0 ? naturalH : 900),
      alt: img?.alt || '',
      msrc: img?.src || item.href || '',
      element: img || item,
      thumbCropped,
      captionTitle: pswpCaptionTitle,
      caption: pswpCaption,
    };
  });

  const pswp = createPhotoSwipe({
    dataSource,
    index: initialIndex >= 0 ? initialIndex : 0,
    trapModalKeys,
  });
  if (dataSource.some((item) => 'caption' in item && (item.caption || item.captionTitle))) addCaption(pswp);
  if (dataSource.some((item) => 'html' in item)) setupVideoSlides(pswp);

  // Resolve real dimensions asynchronously for any image that wasn't decoded yet
  items.forEach((item, idx) => {
    const img = item.querySelector<HTMLImageElement>('img');
    if (item.dataset.pswpWidth || (img && img.naturalWidth > 0)) return;
    const slide = dataSource[idx];
    const src = slide && 'src' in slide ? slide.src : '';
    if (!src) return;
    const probe = new Image();
    probe.onload = () => {
      if (probe.naturalWidth > 0 && probe.naturalHeight > 0) {
        Object.assign(slide, { width: probe.naturalWidth, height: probe.naturalHeight });
        pswp.refreshSlideContent(idx);
      }
    };
    probe.src = src;
  });

  if (triggerElement) {
    pswp.on('destroy', () => {
      triggerElement.focus();
    });
  }

  pswp.init();
  return pswp;
}

const initializedGalleries = new Set<string>();

/**
 * Attaches a delegated click handler for simple lightboxes matching selector pairs.
 * Safe to call multiple times (idempotent per container+item selector).
 */
export function initSimpleLightbox(
  containerSelector = '[data-lightbox-gallery]',
  itemSelector = 'a'
): void {
  if (typeof document === 'undefined') return;

  const key = `${containerSelector}::${itemSelector}`;
  if (initializedGalleries.has(key)) return;
  initializedGalleries.add(key);

  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    const link = target?.closest<HTMLAnchorElement>(itemSelector);
    if (!link) return;

    const container = link.closest<HTMLElement>(containerSelector);
    if (!container) return;

    e.preventDefault();

    const items = Array.from(container.querySelectorAll<HTMLAnchorElement>(itemSelector));
    const initialIndex = items.indexOf(link);
    const isInsideModal = Boolean(link.closest('.hystmodal, [role="dialog"]'));

    openSimpleLightbox({
      items,
      initialIndex: initialIndex >= 0 ? initialIndex : 0,
      triggerElement: link,
      trapModalKeys: isInsideModal,
    });
  });
}
