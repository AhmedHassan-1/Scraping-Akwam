import * as cheerio from 'cheerio';
import {
  MediaCandidateKind,
  MediaSearchType,
  SearchCandidate,
} from '../../../core/domain/entities/search-candidate.entity';

export type { MediaCandidateKind, MediaSearchType } from '../../../core/domain/entities/search-candidate.entity';

export class SearchPageParser {
  private static readonly siteOrigin = 'https://m.myseed.tv';
  private static readonly maxCandidates = 20;

  static parse(
    htmlBuffer: Buffer,
    origin = process.env.MEDIA_SOURCE_URL || this.siteOrigin,
    searchType: MediaSearchType = 'all',
  ): SearchCandidate[] {
    const $ = cheerio.load(htmlBuffer);
    const candidates: SearchCandidate[] = [];
    const seen = new Set<string>();

    // MySeed uses movie__block anchors for movies and episodes, while series
    // search results use a direct anchor inside .series__box.
    let resultLinks = $('a.movie__block[href], .series__box > a[href]');
    if (!resultLinks.length) {
      resultLinks = $('main article a[href], .search__results a[href], .search-results a[href]');
    }

    resultLinks.each((_, anchor) => {
      if (candidates.length >= this.maxCandidates) return false;

      const link = $(anchor);
      const url = this.resolveUrl(link.attr('href') || '', origin);
      if (!url || !this.isContentUrl(url)) return;

      const canonicalUrl = url.replace(/\/$/, '').toLowerCase();
      if (seen.has(canonicalUrl)) return;

      const card = link.closest(
        'article, li, .item__contents, .series__box, .entry-box, .item, .movie-item, .series-item, .episode-item, .post, [class*="movie-card"], [class*="media-card"], [class*="item-box"]',
      );
      const scope = card.length ? card : link.parent().parent();
      const title =
        link.attr('title')?.trim() ||
        link.attr('aria-label')?.trim() ||
        scope.find('h1, h2, h3, h4, .title, [class*="title"]').first().text().trim() ||
        link.find('img').attr('alt')?.trim() ||
        link.text().replace(/\s+/g, ' ').trim();
      if (!title) return;

      const image = this.extractImage($, scope, origin);
      const kind = this.classify(url, title, searchType, link.attr('class') || '');
      seen.add(canonicalUrl);
      candidates.push({
        id: candidates.length,
        title,
        image,
        url,
        kind,
      });
    });

    return candidates;
  }

  private static classify(
    url: string,
    title: string,
    searchType: MediaSearchType,
    className = '',
  ): MediaCandidateKind {
    if (searchType === 'episodes') return 'episode';
    if (searchType === 'series' || /\/selary\//i.test(url)) return 'series';
    if (searchType === 'movies') return 'movie';
    if (/\bis__series\b/i.test(className)) return 'series';
    if (/\bis__episode\b/i.test(className)) return 'episode';
    if (/\bis__movie\b/i.test(className)) return 'movie';

    return /الحلقة|حلقة|episode/i.test(`${title} ${url}`) ? 'episode' : 'movie';
  }

  private static isContentUrl(url: string): boolean {
    try {
      const path = decodeURIComponent(new URL(url).pathname).toLowerCase();
      if (!path || path === '/') return false;
      if (/\/(find|search|category|genre|tag|main|movies|series|episodes|watch|download)(\/|$)/i.test(path)) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private static extractImage(
    $: cheerio.CheerioAPI,
    scope: cheerio.Cheerio<any>,
    origin: string,
  ): string {
    const image = scope.find('img').first();
    const attributes = [
      'data-src',
      'data-lazy-src',
      'data-original',
      'data-poster',
      'src',
      'data-srcset',
      'srcset',
    ];

    for (const attribute of attributes) {
      const raw = image.attr(attribute);
      const url = this.resolveUrl(raw?.split(',')[0]?.trim().split(/\s+/)[0] || '', origin);
      if (url && !this.isPlaceholder(url)) return url;
    }

    const style = `${scope.attr('style') || ''} ${image.attr('style') || ''}`;
    const background = style.match(/url\(\s*['"]?([^'")\s]+)['"]?\s*\)/i)?.[1];
    const url = this.resolveUrl(background || '', origin);
    return url && !this.isPlaceholder(url) ? url : '';
  }

  private static resolveUrl(raw: string, origin: string): string {
    if (!raw || /^data:/i.test(raw)) return '';
    try {
      const url = new URL(raw, origin);
      return ['http:', 'https:'].includes(url.protocol) ? url.toString() : '';
    } catch {
      return '';
    }
  }

  private static isPlaceholder(url: string): boolean {
    return /placeholder|1x1|blank\.|spacer|no-image/i.test(url);
  }
}
