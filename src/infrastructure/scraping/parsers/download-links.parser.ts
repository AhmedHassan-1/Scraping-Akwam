import * as cheerio from 'cheerio';
import { DownloadQuality, PlaybackType } from '../../../core/domain/entities/download-quality.entity';

export interface WatchServerItem {
  postId: string;
  server: string;
  quality: string;
  name: string;
  isDirect: boolean;
  size: string;
  link: string;
  isActive: boolean;
}

export interface WatchPageMetadata {
  csrfToken: string;
  postId: string;
  qualityTabs: { quality: string; isActive: boolean }[];
  activeIframeSrc: string;
  initialServers: WatchServerItem[];
}

export class DownloadLinksParser {
  static parseEpisodeHeader(htmlBuffer: Buffer, fallback = ''): string {
    const $ = cheerio.load(htmlBuffer);
    return (
      this.cleanTitle($('h1').first().text()) ||
      this.cleanTitle($('meta[property="og:title"]').attr('content') || '') ||
      this.cleanTitle($('title').text()) ||
      fallback
    );
  }

  static parseEpisodeQualities(
    htmlBuffer: Buffer,
    origin = process.env.MEDIA_SOURCE_URL || 'https://m.myseed.tv',
    detailUrl?: string,
  ): DownloadQuality[] {
    const $ = cheerio.load(htmlBuffer);
    const pagePath = this.pathOf(detailUrl || '').replace(/\/$/, '');
    const findAction = (action: 'watch' | 'download') => {
      const buttons = $(action === 'watch' ? 'a.watch__btn[href]' : 'a.download__btn[href]');
      for (const anchor of [...buttons.toArray(), ...$('a[href]').toArray()]) {
        const url = this.resolveUrl($(anchor).attr('href') || '', origin);
        const path = this.pathOf(url).replace(/\/$/, '');
        if (!path.endsWith('/' + action)) continue;
        if (pagePath && path !== pagePath + '/' + action) continue;
        if (new URL(url).origin === new URL(origin).origin) return url;
      }
      return '';
    };
    const watchUrl = findAction('watch');
    const downloadUrl = findAction('download');

    if (watchUrl) {
      return [{
        quality: 'مشاهدة على MySeed',
        downloadUrl,
        watchUrl,
        size: '',
        mediaType: 'page',
      }];
    }
    const sources = this.parsePlaybackSources(htmlBuffer, origin, detailUrl);
    return downloadUrl ? sources.map((source) => ({ ...source, downloadUrl })) : sources;
  }

  static parsePlaybackSources(
    htmlBuffer: Buffer,
    origin = process.env.MEDIA_SOURCE_URL || 'https://m.myseed.tv',
    pageUrl?: string,
  ): DownloadQuality[] {
    const html = htmlBuffer.toString('utf8');
    const $ = cheerio.load(html);
    const sources: DownloadQuality[] = [];
    const seen = new Set<string>();
    const add = (raw: string | undefined, label: string, mediaType: PlaybackType) => {
      const url = this.resolveUrl(raw || '', origin);
      if (!url || url === pageUrl || seen.has(url)) return;
      seen.add(url);
      sources.push({ quality: label || `Server ${sources.length + 1}`, downloadUrl: url, watchUrl: url, size: '', mediaType });
    };

    const officialPlayer = $('iframe#video_frame').attr('src');
    if (officialPlayer && this.isMySeedPlayer(officialPlayer, origin)) {
      add(officialPlayer, 'مشغل MySeed', 'embed');
      return sources;
    }

    $('video, video source, iframe').each((index, element) => {
      const node = $(element);
      const raw = node.attr('src') || node.attr('data-src') || node.attr('data-url') || node.attr('data-embed');
      if (this.isRedirectVideoUrl(raw || '', origin)) return;
      const isFrame = element.tagName.toLowerCase() === 'iframe';
      const label =
        node.attr('title') ||
        node.attr('data-title') ||
        (node.attr('id') === 'video_frame' ? 'مشغل MySeed' : `Server ${index + 1}`);
      add(raw, label, isFrame ? 'embed' : 'video');
    });

    $('[data-src], [data-url], [data-embed], [data-link], [data-iframe]').each((index, element) => {
      const node = $(element);
      const identity = `${node.attr('id') || ''} ${node.attr('class') || ''}`;
      if (!/server|player|embed|source|مشاهدة|سيرفر/i.test(identity)) return;
      const raw = node.attr('data-src') || node.attr('data-url') || node.attr('data-embed') || node.attr('data-link') || node.attr('data-iframe');
      if (this.isRedirectVideoUrl(raw || '', origin)) return;
      const label = node.attr('data-title') || node.attr('title') || node.text().trim() || `Server ${index + 1}`;
      add(raw, label, this.isVideoUrl(raw || '') ? 'video' : 'embed');
    });

    $('a[href]').each((index, element) => {
      const node = $(element);
      const label = `${node.text()} ${node.attr('title') || ''}`;
      if (!/server|سيرفر/i.test(label)) return;
      add(node.attr('href'), node.text().trim() || `Server ${index + 1}`, 'embed');
    });

    const scriptMediaUrls = html.match(/https?:\\?\/\\?\/[^\s"'<>\\]+?\.(?:mp4|m3u8|webm)(?:\?[^\s"'<>\\]*)?/gi) || [];
    for (const raw of scriptMediaUrls) {
      const normalized = raw.replace(/\\\//g, '/');
      if (this.isRedirectVideoUrl(normalized, origin)) continue;
      add(normalized, `Server ${sources.length + 1}`, /\/embed\//i.test(normalized) ? 'embed' : 'video');
    }

    return sources;
  }

  static parseWatchPageMetadata(
    htmlBuffer: Buffer,
    origin = process.env.MEDIA_SOURCE_URL || 'https://m.myseed.tv',
  ): WatchPageMetadata {
    const html = htmlBuffer.toString('utf8');
    const $ = cheerio.load(html);

    const csrfToken =
      html.match(/csrf__token['"]?\s*:\s*["']([^"']+)["']/)?.[1] || '';
    const postId =
      html.match(/(?:psot_id|post_id)['"]?\s*:\s*["']?(\d+)["']?/)?.[1] ||
      $('[data-post]').first().attr('data-post') ||
      '';

    const qualityTabs: { quality: string; isActive: boolean }[] = [];
    const seenQualities = new Set<string>();
    $('[data-quality]').each((_, element) => {
      const node = $(element);
      const q = (node.attr('data-quality') || '').trim();
      if (!q || seenQualities.has(q)) return;
      seenQualities.add(q);
      qualityTabs.push({
        quality: q,
        isActive: node.hasClass('active'),
      });
    });

    const activeIframeSrc = this.resolveUrl(
      $('iframe#video_frame').attr('src') || $('.player__iframe iframe').first().attr('src') || '',
      origin,
    );

    const initialServers = this.parseServerElements($, '.servers__list li', origin);

    return {
      csrfToken,
      postId,
      qualityTabs,
      activeIframeSrc,
      initialServers,
    };
  }

  static parseQualityServersHtml(
    htmlFragment: string,
    origin = process.env.MEDIA_SOURCE_URL || 'https://m.myseed.tv',
  ): WatchServerItem[] {
    const $ = cheerio.load(htmlFragment || '');
    return this.parseServerElements($, 'li[data-server], li[data-link]', origin);
  }

  static parseGatewayIframe(htmlBuffer: Buffer, pageUrl: string): string {
    const $ = cheerio.load(htmlBuffer);
    const src = $('iframe[src]').first().attr('src') || '';
    return this.resolveUrl(src, pageUrl);
  }

  static extractDirectVideoUrls(
    htmlBuffer: Buffer,
    origin: string,
    pageUrl?: string,
  ): string[] {
    const html = htmlBuffer.toString('utf8');
    const $ = cheerio.load(html);
    const urls: string[] = [];
    const seen = new Set<string>();

    const add = (raw: string | undefined) => {
      if (!raw) return;
      const resolved = this.resolveUrl(raw, pageUrl || origin);
      if (!resolved || resolved === pageUrl || seen.has(resolved)) return;
      if (this.isRedirectVideoUrl(resolved, origin)) return;
      seen.add(resolved);
      urls.push(resolved);
    };

    $('video source, video').each((_, element) => {
      const node = $(element);
      add(node.attr('src') || node.attr('data-src'));
    });

    const scriptMediaUrls =
      html.match(
        /https?:\\?\/\\?\/[^\s"'<>\\]+?\.(?:mp4|m3u8|webm)(?:\?[^\s"'<>\\]*)?/gi,
      ) || [];
    for (const raw of scriptMediaUrls) {
      add(raw.replace(/\\\//g, '/'));
    }

    return urls;
  }

  private static parseServerElements(
    $: cheerio.CheerioAPI,
    selector: string,
    origin: string,
  ): WatchServerItem[] {
    const items: WatchServerItem[] = [];
    $(selector).each((_, element) => {
      const node = $(element);
      const server = (node.attr('data-server') || '').trim();
      const rawLink = (node.attr('data-link') || '').trim();
      if (!server && !rawLink) return;
      items.push({
        postId: (node.attr('data-post') || '').trim(),
        server,
        quality: (node.attr('data-qu') || '').trim(),
        name: (node.attr('data-server-name') || node.text() || '').trim(),
        isDirect: node.attr('data-direct-arabseed') === '1',
        size: (node.attr('data-file-size') || '').trim(),
        link: rawLink ? this.resolveUrl(rawLink, origin) : '',
        isActive: node.hasClass('active'),
      });
    });
    return items;
  }

  private static isVideoUrl(url: string): boolean {
    return /\.(mp4|m3u8|webm|mov)(?:[?#]|$)/i.test(url);
  }

  private static pathOf(url: string): string {
    try {
      return decodeURIComponent(new URL(url).pathname);
    } catch {
      return '';
    }
  }

  private static isRedirectVideoUrl(raw: string, origin: string): boolean {
    try {
      const url = new URL(raw, origin);
      return url.hostname.toLowerCase() === 'm.myseed.tv' && /^\/video\//i.test(url.pathname);
    } catch {
      return false;
    }
  }

  private static isMySeedPlayer(raw: string, origin: string): boolean {
    try {
      const url = new URL(raw, origin);
      return url.origin === new URL(origin).origin &&
        /(^|\.)myseed\.tv$/i.test(url.hostname) && url.pathname === '/vids.php';
    } catch {
      return false;
    }
  }

  private static cleanTitle(raw: string): string {
    return raw.replace(/\s+/g, ' ').split(/\s*[|｜]\s*/)[0].trim();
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
