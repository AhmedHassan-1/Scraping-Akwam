import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { DownloadQuality } from '../../core/domain/entities/download-quality.entity';
import { MediaSourceHttpClient } from './media-source-http-client.service';
import { MediaSourceStreamService } from './media-stream.service';
import {
  DownloadLinksParser,
  WatchPageMetadata,
  WatchServerItem,
} from './parsers/download-links.parser';

interface ResolvedVideo {
  url: string;
  referer: string;
}

@Injectable()
export class MediaPlaybackResolverService {
  private readonly logger = new Logger(MediaPlaybackResolverService.name);

  constructor(private readonly httpClient: MediaSourceHttpClient) {}

  async refreshMySeedPlayback(rawPageUrl: string): Promise<DownloadQuality[]> {
    let page: URL;
    try {
      page = new URL(rawPageUrl);
    } catch {
      throw new BadRequestException('رابط صفحة المشاهدة غير صالح');
    }
    if (!this.isMySeedWatchPage(page.href) ||
        page.origin !== new URL(this.httpClient.siteOrigin).origin ||
        page.username || page.password || !/^\/[^/]+\/watch\/?$/.test(page.pathname)) {
      throw new BadRequestException('رابط صفحة المشاهدة خارج مصدر الوسائط');
    }
    page.pathname = page.pathname.replace(/\/?$/, '/');
    page.search = '';
    page.hash = '';

    const sources = await this.resolveMySeedWatchPage(page.href, {
      quality: 'مشاهدة',
      watchUrl: page.href,
      downloadUrl: page.href.replace(/\/watch\/$/, '/download/'),
      mediaType: 'page',
      size: '',
    });
    return sources.filter((source) => source.mediaType === 'video');
  }

  async resolveQualitiesSequential(
    qualities: DownloadQuality[],
    signal?: AbortSignal,
    onQuality?: (qualityName: string) => void,
  ): Promise<DownloadQuality[]> {
    const resolved: DownloadQuality[] = [];

    for (const quality of qualities) {
      if (!(quality.watchUrl || quality.downloadUrl) || signal?.aborted) {
        resolved.push(quality);
        continue;
      }

      onQuality?.(quality.quality);
      const targetUrl = quality.watchUrl || quality.downloadUrl;

      if (quality.mediaType === 'video') {
        MediaSourceStreamService.registerExtractedHost(targetUrl);
        resolved.push(quality);
        continue;
      }

      if (quality.mediaType === 'embed') {
        const direct = await this.tryResolveEmbed(targetUrl, quality.watchPageUrl || targetUrl, signal);
        if (direct) {
          MediaSourceStreamService.registerExtractedHost(direct.url);
          resolved.push({
            ...quality,
            mediaType: 'video',
            watchUrl: direct.url,
            downloadUrl: direct.url,
            streamReferer: direct.referer,
          });
        } else {
          resolved.push(quality);
        }
        continue;
      }

      if (this.isMySeedWatchPage(targetUrl)) {
        const watchSources = await this.resolveMySeedWatchPage(
          targetUrl,
          quality,
          signal,
          onQuality,
        );
        resolved.push(...watchSources);
        continue;
      }

      try {
        const response = await this.httpClient.get(targetUrl, { signal });
        const origin = this.safeOrigin(targetUrl);
        const sources = DownloadLinksParser.parsePlaybackSources(
          Buffer.from(response.data),
          origin,
          targetUrl,
        );
        if (sources.length) {
          for (const source of sources) {
            const sourceUrl = source.watchUrl || source.downloadUrl;
            if (source.mediaType === 'video') {
              MediaSourceStreamService.registerExtractedHost(sourceUrl);
              resolved.push({
                ...source,
                downloadUrl: sourceUrl,
                watchPageUrl: quality.downloadUrl || targetUrl,
                size: quality.size || source.size,
              });
            } else {
              const direct = await this.tryResolveEmbed(sourceUrl, targetUrl, signal);
              if (direct) {
                MediaSourceStreamService.registerExtractedHost(direct.url);
                resolved.push({
                  ...source,
                  mediaType: 'video',
                  watchUrl: direct.url,
                  downloadUrl: direct.url,
                  watchPageUrl: quality.downloadUrl || targetUrl,
                  size: quality.size || source.size,
                  streamReferer: direct.referer,
                });
              } else {
                resolved.push({
                  ...source,
                  downloadUrl: quality.downloadUrl || source.downloadUrl,
                  watchPageUrl: targetUrl,
                  size: quality.size || source.size,
                });
              }
            }
          }
        } else {
          resolved.push({ ...quality, mediaType: 'page', watchUrl: targetUrl });
        }
      } catch (error) {
        this.logger.warn(`Could not inspect playback page for ${quality.quality}: ${error}`);
        resolved.push({ ...quality, mediaType: 'page', watchUrl: targetUrl });
      }
    }

    const deduplicated = new Map<string, DownloadQuality>();
    for (const quality of resolved) {
      const key = `${quality.mediaType || 'page'}:${quality.watchUrl || quality.downloadUrl}`;
      if (!deduplicated.has(key)) deduplicated.set(key, quality);
    }
    return [...deduplicated.values()];
  }

  private async resolveMySeedWatchPage(
    pageUrl: string,
    baseQuality: DownloadQuality,
    signal?: AbortSignal,
    onQuality?: (qualityName: string) => void,
  ): Promise<DownloadQuality[]> {
    try {
      const watchRes = await this.httpClient.get(pageUrl, { signal, maxRedirects: 0 });
      const origin = this.safeOrigin(pageUrl);
      const meta = DownloadLinksParser.parseWatchPageMetadata(
        Buffer.from(watchRes.data),
        origin,
      );

      const tabs = meta.qualityTabs.length
        ? [...meta.qualityTabs].sort(
            (a, b) => (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0),
          )
        : [{ quality: meta.initialServers[0]?.quality || '480', isActive: true }];

      const videoQualities: DownloadQuality[] = [];
      const fallbackEmbeds: DownloadQuality[] = [];
      const downloadPageUrl = baseQuality.downloadUrl || pageUrl;

      for (const tab of tabs) {
        if (signal?.aborted) break;

        const label = /^\d+$/.test(tab.quality) ? `${tab.quality}p` : tab.quality;
        onQuality?.(label);

        const resolvedTab = await this.resolveQualityTab(
          origin,
          pageUrl,
          tab,
          meta,
          signal,
        );

        if (resolvedTab.video) {
          MediaSourceStreamService.registerExtractedHost(resolvedTab.video.url);
          videoQualities.push({
            quality: label,
            downloadUrl: resolvedTab.video.url,
            watchUrl: resolvedTab.video.url,
            watchPageUrl: pageUrl,
            size: resolvedTab.size || baseQuality.size || '',
            mediaType: 'video',
            streamReferer: resolvedTab.video.referer,
          });
        } else if (resolvedTab.embedUrl) {
          fallbackEmbeds.push({
            quality: label,
            downloadUrl: downloadPageUrl,
            watchUrl: resolvedTab.embedUrl,
            watchPageUrl: pageUrl,
            size: resolvedTab.size || baseQuality.size || '',
            mediaType: 'embed',
          });
        }
      }

      if (videoQualities.length > 0) return videoQualities;
      if (fallbackEmbeds.length > 0) return fallbackEmbeds;
    } catch (error) {
      this.logger.warn(`Failed to extract MySeed media from ${pageUrl}: ${error}`);
    }

    return [{ ...baseQuality, mediaType: 'page', watchUrl: pageUrl }];
  }

  private async resolveQualityTab(
    origin: string,
    pageUrl: string,
    tab: { quality: string; isActive: boolean },
    meta: WatchPageMetadata,
    signal?: AbortSignal,
  ): Promise<{ video?: ResolvedVideo; embedUrl?: string; size: string }> {
    const matchingInitial = meta.initialServers.filter(
      (s) => !s.quality || s.quality === tab.quality,
    );

    if (tab.isActive || matchingInitial.length > 0) {
      const result = await this.resolveFromServerList(
        origin,
        pageUrl,
        tab.quality,
        meta.postId,
        meta.csrfToken,
        matchingInitial,
        tab.isActive ? meta.activeIframeSrc : '',
        signal,
      );
      if (result.video || result.embedUrl) return result;
    }

    if (
      meta.postId &&
      meta.csrfToken &&
      typeof (this.httpClient as any).post === 'function'
    ) {
      try {
        const form = new URLSearchParams({
          post_id: meta.postId,
          quality: tab.quality,
          csrf_token: meta.csrfToken,
        });
        const res = await this.httpClient.post<{
          type?: string;
          html?: string;
          server?: string;
        }>(`${origin}/get__quality__servers/`, form.toString(), {
          signal,
          headers: {
            'X-Requested-With': 'XMLHttpRequest',
            Referer: pageUrl,
            Origin: origin,
          },
        });

        const servers = DownloadLinksParser.parseQualityServersHtml(
          res.data?.html || '',
          origin,
        );
        const defaultServerUrl = res.data?.server
          ? this.resolveUrl(res.data.server, pageUrl)
          : '';

        return this.resolveFromServerList(
          origin,
          pageUrl,
          tab.quality,
          meta.postId,
          meta.csrfToken,
          servers,
          defaultServerUrl,
          signal,
        );
      } catch (error) {
        this.logger.debug(
          `get__quality__servers failed for quality ${tab.quality}: ${error}`,
        );
      }
    }

    return { size: '' };
  }

  private async resolveFromServerList(
    origin: string,
    pageUrl: string,
    qualityCode: string,
    postId: string,
    csrfToken: string,
    servers: WatchServerItem[],
    defaultServerUrl: string,
    signal?: AbortSignal,
  ): Promise<{ video?: ResolvedVideo; embedUrl?: string; size: string }> {
    const sortedServers = [...servers].sort(
      (a, b) => Number(b.isDirect) - Number(a.isDirect),
    );
    const activeSize =
      sortedServers.find((s) => s.isActive && s.size)?.size ||
      sortedServers.find((s) => s.isDirect && s.size)?.size ||
      '';
    let firstEmbedUrl = '';

    if (defaultServerUrl) {
      if (!firstEmbedUrl && !this.isDirectVideoUrl(defaultServerUrl)) {
        firstEmbedUrl = defaultServerUrl;
      }
      if (this.shouldInspectServerUrl(defaultServerUrl, origin)) {
        const video = await this.resolveServerUrlToDirectVideo(
          defaultServerUrl,
          pageUrl,
          origin,
          signal,
        );
        if (video) return { video, size: activeSize };
      }
    }

    for (const item of sortedServers) {
      if (signal?.aborted) break;

      let candidateUrl = item.link;
      if (!candidateUrl && item.server && postId && csrfToken && typeof (this.httpClient as any).post === 'function') {
        if (item.isActive && defaultServerUrl) {
          continue;
        }
        candidateUrl = await this.fetchWatchServerUrl(
          origin,
          pageUrl,
          item.postId || postId,
          qualityCode,
          item.server,
          csrfToken,
          signal,
        );
      }

      if (!candidateUrl) continue;
      if (!firstEmbedUrl && !this.isDirectVideoUrl(candidateUrl)) {
        firstEmbedUrl = candidateUrl;
      }

      if (!item.isDirect && !this.shouldInspectServerUrl(candidateUrl, origin)) {
        continue;
      }

      const video = await this.resolveServerUrlToDirectVideo(
        candidateUrl,
        pageUrl,
        origin,
        signal,
      );
      if (video) {
        return { video, size: item.size || activeSize };
      }
    }

    return {
      embedUrl: firstEmbedUrl || undefined,
      size: activeSize,
    };
  }

  private async fetchWatchServerUrl(
    origin: string,
    pageUrl: string,
    postId: string,
    qualityCode: string,
    serverId: string,
    csrfToken: string,
    signal?: AbortSignal,
  ): Promise<string> {
    try {
      const form = new URLSearchParams({
        post_id: postId,
        quality: qualityCode,
        server: serverId,
        csrf_token: csrfToken,
      });
      const res = await this.httpClient.post<{ type?: string; server?: string }>(
        `${origin}/get__watch__server/`,
        form.toString(),
        {
          signal,
          headers: {
            'X-Requested-With': 'XMLHttpRequest',
            Referer: pageUrl,
            Origin: origin,
          },
        },
      );
      return res.data?.server ? this.resolveUrl(res.data.server, pageUrl) : '';
    } catch (error) {
      this.logger.debug(
        `get__watch__server failed (q=${qualityCode}, s=${serverId}): ${error}`,
      );
      return '';
    }
  }

  private async tryResolveEmbed(
    rawUrl: string,
    refererUrl: string,
    signal?: AbortSignal,
  ): Promise<ResolvedVideo | null> {
    const origin = this.safeOrigin(refererUrl || rawUrl);
    if (!this.shouldInspectServerUrl(rawUrl, origin)) return null;
    return this.resolveServerUrlToDirectVideo(rawUrl, refererUrl, origin, signal);
  }

  private async resolveServerUrlToDirectVideo(
    rawServerUrl: string,
    refererUrl: string,
    origin: string,
    signal?: AbortSignal,
  ): Promise<ResolvedVideo | null> {
    const serverUrl = this.resolveUrl(rawServerUrl, refererUrl || origin);
    if (!serverUrl) return null;

    if (this.isDirectVideoUrl(serverUrl)) {
      return { url: serverUrl, referer: refererUrl || `${origin}/` };
    }

    if (this.isVidsPhp(serverUrl)) {
      if (new URL(serverUrl).origin !== origin) return null;
      try {
        const res = await this.httpClient.get(serverUrl, {
          signal,
          maxRedirects: 0,
          headers: { Referer: refererUrl || `${origin}/` },
        });
        const buf = Buffer.from(res.data);
        const directVideos = DownloadLinksParser.extractDirectVideoUrls(
          buf,
          this.safeOrigin(serverUrl),
          serverUrl,
        );
        if (directVideos.length) {
          return { url: directVideos[0], referer: `${this.safeOrigin(serverUrl)}/` };
        }

        const gatewayUrl = DownloadLinksParser.parseGatewayIframe(buf, serverUrl);
        if (!gatewayUrl) return null;
        const gateway = new URL(gatewayUrl);
        if (gateway.origin !== 'https://d.myseed.tv' || gateway.pathname !== '/player-gateway.php') return null;

        const gwRes = await this.httpClient.get(gatewayUrl, {
          signal,
          maxRedirects: 0,
          headers: { Referer: `${origin}/` },
        });
        const gwOrigin = this.safeOrigin(gatewayUrl);
        const gwVideos = DownloadLinksParser.extractDirectVideoUrls(
          Buffer.from(gwRes.data),
          gwOrigin,
          gatewayUrl,
        );
        if (gwVideos.length) {
          return { url: gwVideos[0], referer: `${gwOrigin}/` };
        }
      } catch (error) {
        this.logger.debug(`Failed resolving vids.php player ${serverUrl}: ${error}`);
      }
      return null;
    }

    if (this.isArabseedEmbed(serverUrl)) {
      const directTarget = this.normalizeArabseedEmbed(serverUrl);
      const fromDirect = await this.extractFromEmbedUrl(
        directTarget,
        `${origin}/`,
        signal,
      );
      if (fromDirect) return fromDirect;

      if (directTarget !== serverUrl) {
        const wrappedUrl = `${origin}/vid.php?url=${this.b64Url(serverUrl)}`;
        try {
          const wrapRes = await this.httpClient.get(wrappedUrl, {
            signal,
            headers: { Referer: refererUrl || `${origin}/` },
          });
          const innerUrl = DownloadLinksParser.parseGatewayIframe(
            Buffer.from(wrapRes.data),
            wrappedUrl,
          );
          if (innerUrl) {
            return this.extractFromEmbedUrl(innerUrl, `${origin}/`, signal);
          }
        } catch {
          // Ignore wrapper fallback error
        }
      }
    }

    return null;
  }

  private async extractFromEmbedUrl(
    embedUrl: string,
    referer: string,
    signal?: AbortSignal,
  ): Promise<ResolvedVideo | null> {
    try {
      const res = await this.httpClient.get(embedUrl, {
        signal,
        headers: { Referer: referer },
      });
      const embedOrigin = this.safeOrigin(embedUrl);
      const videos = DownloadLinksParser.extractDirectVideoUrls(
        Buffer.from(res.data),
        embedOrigin,
        embedUrl,
      );
      if (videos.length) {
        return { url: videos[0], referer: `${embedOrigin}/` };
      }
    } catch (error) {
      this.logger.debug(`Failed extracting from embed ${embedUrl}: ${error}`);
    }
    return null;
  }

  private shouldInspectServerUrl(rawUrl: string, origin: string): boolean {
    const resolved = this.resolveUrl(rawUrl, origin);
    if (!resolved) return false;
    return (
      this.isDirectVideoUrl(resolved) ||
      this.isVidsPhp(resolved) ||
      this.isArabseedEmbed(resolved)
    );
  }

  private isDirectVideoUrl(value: string): boolean {
    return /\.(mp4|m3u8|webm|mov)(?:[?#]|$)/i.test(value);
  }

  private isVidsPhp(value: string): boolean {
    try {
      const url = new URL(value);
      return url.pathname === '/vids.php';
    } catch {
      return false;
    }
  }

  private isArabseedEmbed(value: string): boolean {
    try {
      const url = new URL(value);
      return (
        /(^|\.)arabseed\.(me|top)$/i.test(url.hostname) &&
        /^\/embed-/i.test(url.pathname)
      );
    } catch {
      return false;
    }
  }

  private normalizeArabseedEmbed(value: string): string {
    try {
      const url = new URL(value);
      if (/(^|\.)arabseed\.me$/i.test(url.hostname)) {
        url.hostname = 'd.arabseed.top';
      }
      return url.toString();
    } catch {
      return value;
    }
  }

  private isMySeedWatchPage(value: string): boolean {
    try {
      const url = new URL(value);
      return (
        /(^|\.)myseed\.tv$/i.test(url.hostname) &&
        /\/watch\/?$/.test(url.pathname)
      );
    } catch {
      return false;
    }
  }

  private b64Url(value: string): string {
    return Buffer.from(value, 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  private safeOrigin(value: string): string {
    try {
      return new URL(value).origin;
    } catch {
      return 'https://m.myseed.tv';
    }
  }

  private resolveUrl(raw: string, base: string): string {
    if (!raw || /^data:/i.test(raw)) return '';
    try {
      const url = new URL(raw, base);
      return ['http:', 'https:'].includes(url.protocol) ? url.toString() : '';
    } catch {
      return '';
    }
  }
}
