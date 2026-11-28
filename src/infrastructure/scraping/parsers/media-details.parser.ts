import * as cheerio from 'cheerio';
import { Movie } from '../../../core/domain/entities/movie.entity';
import { Series } from '../../../core/domain/entities/series.entity';
import { MediaCandidateKind } from '../../../core/domain/entities/search-candidate.entity';
import { DownloadLinksParser } from './download-links.parser';

export interface ParsedMediaDetails {
  isSeries: boolean;
  movie?: Movie;
  series?: Series;
  episodeUrls?: string[];
}

export class MediaDetailsParser {
  static parse(
    htmlBuffer: Buffer,
    fallbackTitle: string,
    itemUrl?: string,
    kind?: MediaCandidateKind,
    origin = process.env.MEDIA_SOURCE_URL || 'https://m.myseed.tv',
  ): ParsedMediaDetails {
    const $ = cheerio.load(htmlBuffer);
    const pageUrl = this.resolveUrl(itemUrl || '', origin);
    const pagePath = this.decodePath(pageUrl);
    const heading = this.cleanTitle($('h1').first().text());
    const title =
      heading ||
      this.cleanTitle($('meta[property="og:title"]').attr('content') || '') ||
      this.cleanTitle($('title').text()) ||
      fallbackTitle;
    const image = this.extractPoster($, title, origin);
    const year = this.extractLabeledValue($, /^(?:السنة|سنة العرض|year)(?:\s|:|$)/i);
    const country = this.extractLabeledValue($, /^(?:البلد|بلد العرض|الدولة|country)(?:\s|:|$)/i);
    const quality = this.extractLabeledValue($, /^(?:الجودة|جودة العرض|quality)(?:\s|:|$)/i);
    const language = this.extractLabeledValue($, /^(?:اللغة|لغة العرض|language)(?:\s|:|$)/i);
    const duration = this.extractLabeledValue($, /^(?:المدة|مدة العرض|duration)(?:\s|:|$)/i);
    const rating = this.extractRating($);
    const information = this.extractCategories($);
    const isSeriesPage = kind === 'series' || /\/selary\//i.test(pagePath);
    const isEpisode = !isSeriesPage &&
      (kind === 'episode' || /(?:الحلقة|حلقة|episode)[\s-]*\d/i.test(title + ' ' + pagePath));

    if (isEpisode) {
      const parentLink = $('a[href*="/selary/"]')
        .filter((_, el) => Boolean($(el).text().trim()))
        .first();
      const parentTitle =
        this.cleanTitle(parentLink.attr('title') || '') ||
        this.cleanTitle(parentLink.find('h1, h2, h3').first().text()) ||
        this.cleanTitle(parentLink.text()) ||
        this.deriveSeriesTitle(title);
      const parentImage = this.resolveUrl(image, origin);
      return {
        isSeries: true,
        series: {
          title: parentTitle || fallbackTitle,
          image: parentImage,
          rating,
          language,
          quality,
          year,
          country,
          duration,
          information,
          episodes: [],
        },
        episodeUrls: pageUrl ? [pageUrl] : [],
      };
    }

    const episodeUrls = this.extractEpisodeUrls($, origin, pageUrl);
    if (isSeriesPage) {
      return {
        isSeries: true,
        series: {
          title,
          image: this.resolveUrl(image, origin),
          rating,
          language,
          quality,
          year,
          country,
          duration,
          information,
          episodes: [],
        },
        episodeUrls,
      };
    }

    const qualities = DownloadLinksParser.parseEpisodeQualities(htmlBuffer, origin, pageUrl);
    const movie: Movie = {
      title,
      image: this.resolveUrl(image, origin),
      rating,
      language,
      quality,
      year,
      country,
      duration,
      information,
      qualities,
    };
    return { isSeries: false, movie };
  }

  private static extractEpisodeUrls(
    $: cheerio.CheerioAPI,
    origin: string,
    pageUrl: string,
  ): string[] {
    const scopes: cheerio.Cheerio<any>[] = [];
    const explicitLists = $('#episodes, .episodes, .episode-list, .episodes-list, .list-episodes, .season-episodes, .series__list, [class*="episodes-grid"]');
    if (explicitLists.length) {
      explicitLists.each((_, element) => {
        scopes.push($(element));
      });
    } else {
      $('h2, h3, h4').each((_, heading) => {
        if (/الحلقات|episodes/i.test($(heading).text())) {
          const section = $(heading).closest('section, .widget, .content, .panel, [class*="episode"]');
          const fallbackSection = $(heading).parent().parent();
          scopes.push(section.length ? section : fallbackSection);
        }
      });
    }
    if (!scopes.length) scopes.push($('main').length ? $('main') : $('body'));

    const urls = new Set<string>();
    for (const scope of scopes) {
      scope.find('a[href]').each((_, anchor) => {
        const link = $(anchor);
        const label = `${link.text()} ${link.attr('title') || ''}`;
        const url = this.resolveUrl(link.attr('href') || '', origin);
        const path = this.decodePath(url);
        if (!url || url === pageUrl || /\/selary\//i.test(path) || /\/watch\//i.test(path)) return;
        if (/الحلقة|حلقة|episode/i.test(label) || /الحلقة|episode-/i.test(path)) urls.add(url);
      });
    }
    return [...urls];
  }

  private static extractCategories($: cheerio.CheerioAPI): string[] {
    const values = new Set<string>();
    $('a[href*="/category/"], a[href*="/genre/"], a[href*="/tag/"]').each((_, link) => {
      const value = $(link).text().trim();
      if (value) values.add(value);
    });
    return [...values];
  }

  private static extractPoster($: cheerio.CheerioAPI, title: string, origin: string): string {
    const preferred = [
      '.single__cover img',
      '.poster__single img',
      '.myseed-responsive-cover img',
      '.image__poster img',
      '.poster img',
      '.cover img',
    ];
    const candidates: string[] = [];

    for (const selector of preferred) {
      $(selector).each((_, element) => {
        const image = $(element);
        const alt = image.attr('alt') || '';
        if (alt && title && !alt.toLowerCase().includes(title.toLowerCase())) return;
        for (const attribute of ['data-src', 'data-lazy-src', 'data-original', 'src']) {
          const value = image.attr(attribute)?.trim();
          if (value) candidates.push(value);
        }
      });
    }

    $('img[alt]').each((_, element) => {
      const image = $(element);
      const alt = image.attr('alt') || '';
      if (title && alt.toLowerCase().includes(title.toLowerCase())) {
        candidates.push(image.attr('data-src') || image.attr('src') || '');
      }
    });

    // MySeed's og:image and twitter:image are often the site logo on detail pages.
    candidates.push(
      $('meta[property="og:image"]').attr('content') || '',
      $('meta[name="twitter:image"]').attr('content') || '',
    );

    for (const candidate of candidates) {
      const resolved = this.resolveUrl(candidate, origin);
      if (resolved && !/logo333|default-user-image|placeholder|no-image/i.test(resolved)) return resolved;
    }
    return '';
  }

  private static extractLabeledValue($: cheerio.CheerioAPI, expression: RegExp): string {
    let result = '';
    $('.title__kit').each((_, labelElement) => {
      const label = $(labelElement).text().replace(/\s+/g, ' ').trim();
      if (!expression.test(label)) return;

      const item = $(labelElement).closest('li');
      const values = item
        .find('.tags__list a')
        .map((__, valueElement) => $(valueElement).text().replace(/\s+/g, ' ').trim())
        .get()
        .filter(Boolean);
      if (!values.length) {
        item.children('a').each((__, valueElement) => {
          const value = $(valueElement).text().replace(/\s+/g, ' ').trim();
          if (value) values.push(value);
        });
      }
      result = values.join(', ');
      return false;
    });
    return result;
  }

  private static extractRating($: cheerio.CheerioAPI): string {
    const explicit = $('[itemprop="ratingValue"]').first().attr('content') ||
      $('.rating__value, .rating__average, .imdb__rating').first().text().trim();
    const match = explicit.match(/\d(?:\.\d+)?/);
    return match?.[0] || '';
  }

  private static cleanTitle(raw: string): string {
    return raw.replace(/\s+/g, ' ').split(/\s*[|｜]\s*/)[0].trim();
  }

  private static deriveSeriesTitle(episodeTitle: string): string {
    return episodeTitle
      .replace(/^مشاهدة\s+/i, '')
      .replace(/\s+(?:الحلقة|حلقة|episode)\s+.*$/i, '')
      .trim();
  }

  private static decodePath(url: string): string {
    try {
      return decodeURIComponent(new URL(url).pathname);
    } catch {
      return '';
    }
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
}
