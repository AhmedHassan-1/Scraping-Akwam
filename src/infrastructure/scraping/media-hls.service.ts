import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  MediaSourceStreamService,
  RangeIgnoredError,
} from './media-stream.service';
import {
  Mp4ParseError,
  Mp4SegmentPlan,
  RangeFetcher,
  buildMediaSegment,
  buildMp4SegmentPlan,
  fetchMoovAndFtyp,
} from './mp4-fragmenter';

interface CachedHlsEntry {
  kind: 'mp4' | 'm3u8';
  plan?: Mp4SegmentPlan;
  playlistText?: string;
  resolvedUrl: string;
  resolvedReferer: string;
  estimatedBytes: number;
  lastAccessedAt: number;
}

@Injectable()
export class MediaHlsService {
  private readonly logger = new Logger(MediaHlsService.name);

  private readonly DEFAULT_SEGMENT_SEC = 6;
  private readonly CACHE_TTL_MS = 15 * 60 * 1000;
  private readonly MAX_CACHE_ENTRIES = 16;
  private readonly MAX_CACHE_BYTES = 48 * 1024 * 1024;

  private readonly cache = new Map<string, CachedHlsEntry>();
  private readonly inFlight = new Map<string, Promise<CachedHlsEntry>>();
  private totalCachedBytes = 0;

  constructor(private readonly streamService: MediaSourceStreamService) {}

  parseSegmentDuration(rawSeg?: string): number {
    if (!rawSeg) return this.DEFAULT_SEGMENT_SEC;
    const parsed = parseInt(rawSeg, 10);
    if (isNaN(parsed)) return this.DEFAULT_SEGMENT_SEC;
    return Math.max(3, Math.min(15, parsed));
  }

  async getPlaylist(
    targetUrl: string,
    refParam: string | undefined,
    segParam: string | undefined,
  ): Promise<{ content: string; durationSec?: number; segmentCount?: number }> {
    const segSec = this.parseSegmentDuration(segParam);
    const entry = await this.getOrBuildEntry(targetUrl, refParam, segSec);

    if (entry.kind === 'm3u8' && entry.playlistText) {
      return { content: entry.playlistText };
    }

    const plan = entry.plan!;
    const qs = new URLSearchParams({ url: targetUrl, seg: String(segSec) });
    if (refParam) qs.set('ref', refParam);
    const qsStr = qs.toString();

    const lines: string[] = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      `#EXT-X-TARGETDURATION:${plan.targetDurationSec}`,
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      `#EXT-X-MAP:URI="/media/hls/init.mp4?${qsStr}"`,
    ];

    for (const seg of plan.segments) {
      lines.push(`#EXTINF:${seg.durationSec.toFixed(6)},`);
      lines.push(`/media/hls/seg/${seg.index}.m4s?${qsStr}`);
    }
    lines.push('#EXT-X-ENDLIST');

    return {
      content: `${lines.join('\n')}\n`,
      durationSec: plan.durationSec,
      segmentCount: plan.segments.length,
    };
  }

  async getInitSegment(
    targetUrl: string,
    refParam: string | undefined,
    segParam: string | undefined,
  ): Promise<Buffer> {
    const segSec = this.parseSegmentDuration(segParam);
    const entry = await this.getOrBuildEntry(targetUrl, refParam, segSec);
    if (entry.kind !== 'mp4' || !entry.plan) {
      throw new BadRequestException('مقطع التهيئة غير متاح لهذا النوع من البث');
    }
    return entry.plan.initSegment;
  }

  async getMediaSegment(
    targetUrl: string,
    refParam: string | undefined,
    segParam: string | undefined,
    segmentIndex: number,
  ): Promise<Buffer> {
    const segSec = this.parseSegmentDuration(segParam);
    const entry = await this.getOrBuildEntry(targetUrl, refParam, segSec);
    if (entry.kind !== 'mp4' || !entry.plan) {
      throw new BadRequestException('الأجزاء المجزأة غير متاحة لهذا النوع من البث');
    }

    if (segmentIndex < 0 || segmentIndex >= entry.plan.segments.length) {
      throw new BadRequestException(`رقم الجزء (${segmentIndex}) خارج النطاق`);
    }

    const fetcher = this.createRangeFetcher(entry.resolvedUrl, entry.resolvedReferer);
    try {
      return await buildMediaSegment(entry.plan, segmentIndex, fetcher);
    } catch (err: any) {
      const cacheKey = this.cacheKey(targetUrl, refParam, segSec);
      if (err instanceof Mp4ParseError) {
        this.deleteCacheEntry(cacheKey);
        throw new UnprocessableEntityException(err.message);
      }
      if (err instanceof RangeIgnoredError) {
        throw new BadGatewayException(err.message);
      }
      this.logger.warn(`Failed building HLS segment ${segmentIndex}: ${err?.message || err}`);
      throw new BadGatewayException('تعذر جلب جزء الفيديو من الخادم المصدر');
    }
  }

  async proxyUpstreamHlsAsset(
    targetUrl: string,
    refParam?: string,
  ): Promise<{ body: Buffer; contentType: string }> {
    const res = await this.streamService.fetchBufferWithReferers(targetUrl, {
      ref: refParam,
      maxBytes: 24 * 1024 * 1024,
      timeoutMs: 25000,
    });
    if (res.statusCode !== 200 && res.statusCode !== 206) {
      throw new BadGatewayException(`الخادم المصدر أعاد حالة ${res.statusCode}`);
    }
    const rawCt = (res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    let contentType = rawCt || 'application/octet-stream';
    const pathLower = res.finalUrl.pathname.toLowerCase();
    if (contentType === 'application/octet-stream' || contentType === 'binary/octet-stream') {
      if (pathLower.endsWith('.ts')) contentType = 'video/mp2t';
      else if (pathLower.endsWith('.m4s')) contentType = 'video/iso.segment';
      else if (pathLower.endsWith('.mp4')) contentType = 'video/mp4';
      else if (pathLower.endsWith('.aac')) contentType = 'audio/aac';
      else if (pathLower.endsWith('.m3u8')) contentType = 'application/vnd.apple.mpegurl';
    }
    return { body: res.body, contentType };
  }

  private cacheKey(url: string, ref: string | undefined, segSec: number): string {
    return `${url}|${ref || ''}|${segSec}`;
  }

  private async getOrBuildEntry(
    targetUrl: string,
    refParam: string | undefined,
    segSec: number,
  ): Promise<CachedHlsEntry> {
    this.streamService.validateUrl(targetUrl);
    const key = this.cacheKey(targetUrl, refParam, segSec);

    const existing = this.getCacheEntry(key);
    if (existing) return existing;

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const task = this.buildEntry(targetUrl, refParam, segSec)
      .then((entry) => {
        this.setCacheEntry(key, entry);
        return entry;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, task);
    return task;
  }

  private async buildEntry(
    targetUrl: string,
    refParam: string | undefined,
    segSec: number,
  ): Promise<CachedHlsEntry> {
    const parsed = this.streamService.validateUrl(targetUrl);
    const isPlaylistExt = parsed.pathname.toLowerCase().endsWith('.m3u8');

    const initialRes = await this.streamService
      .fetchBufferWithReferers(targetUrl, {
        ref: refParam,
        range: isPlaylistExt ? undefined : 'bytes=0-65535',
        maxBytes: 4 * 1024 * 1024,
        timeoutMs: 20000,
      })
      .catch((err: any) => {
        if (err instanceof RangeIgnoredError) {
          throw new UnprocessableEntityException(err.message);
        }
        throw new BadGatewayException(err?.message || 'تعذر الاتصال بخادم الفيديو المصدر');
      });

    if (initialRes.statusCode !== 200 && initialRes.statusCode !== 206) {
      throw new BadGatewayException(`الخادم المصدر أعاد حالة ${initialRes.statusCode}`);
    }

    const ct = (initialRes.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const headText = initialRes.body.subarray(0, 16).toString('utf8').trimStart();
    const looksLikeM3u8 =
      isPlaylistExt ||
      ct === 'application/vnd.apple.mpegurl' ||
      ct === 'application/x-mpegurl' ||
      headText.startsWith('#EXTM3U');

    if (looksLikeM3u8) {
      const fullRes =
        initialRes.statusCode === 206
          ? await this.streamService.fetchBufferWithReferers(initialRes.finalUrl.href, {
              ref: initialRes.referer,
              maxBytes: 4 * 1024 * 1024,
              timeoutMs: 20000,
            })
          : initialRes;
      const rewritten = this.rewriteUpstreamM3u8(
        fullRes.body.toString('utf8'),
        fullRes.finalUrl,
        fullRes.referer,
        segSec,
      );
      return {
        kind: 'm3u8',
        playlistText: rewritten,
        resolvedUrl: fullRes.finalUrl.href,
        resolvedReferer: fullRes.referer,
        estimatedBytes: Buffer.byteLength(rewritten, 'utf8'),
        lastAccessedAt: Date.now(),
      };
    }

    if (initialRes.statusCode !== 206) {
      throw new UnprocessableEntityException(
        'خادم الفيديو لا يدعم طلبات النطاق (HTTP 206) للتقطيع الزمني',
      );
    }

    // Early guard against WebM/Matroska (EBML header 0x1A45DFA3) or HTML error pages
    if (
      initialRes.body.length >= 4 &&
      ((initialRes.body[0] === 0x1a &&
        initialRes.body[1] === 0x45 &&
        initialRes.body[2] === 0xdf &&
        initialRes.body[3] === 0xa3) ||
        headText.startsWith('<'))
    ) {
      throw new UnprocessableEntityException(
        'صيغة الملف ليست MP4 قياسية قابلة للتقطيع الزمني',
      );
    }

    const contentRange = String(initialRes.headers['content-range'] || '');
    const rangeMatch = contentRange.match(/^bytes\s+\d+-\d+\/(\d+)$/i);
    if (!rangeMatch) {
      throw new UnprocessableEntityException('تعذر تحديد الحجم الكلي للفيديو من الترويسة');
    }
    const totalSize = parseInt(rangeMatch[1], 10);
    if (!totalSize || totalSize < 64) {
      throw new UnprocessableEntityException('حجم ملف الفيديو غير صالح للتقطيع');
    }

    const resolvedUrl = initialRes.finalUrl.href;
    const resolvedReferer = initialRes.referer;
    const rangeFetcher = this.createRangeFetcher(resolvedUrl, resolvedReferer);

    try {
      const { moovBuf } = await fetchMoovAndFtyp(rangeFetcher, initialRes.body, totalSize);
      const plan = buildMp4SegmentPlan(moovBuf, segSec, totalSize);
      const estimatedBytes =
        plan.initSegment.length +
        plan.videoTrack.sampleCount * 12 +
        (plan.audioTrack?.sampleCount || 0) * 12;

      return {
        kind: 'mp4',
        plan,
        resolvedUrl,
        resolvedReferer,
        estimatedBytes,
        lastAccessedAt: Date.now(),
      };
    } catch (err: any) {
      if (err instanceof Mp4ParseError) {
        throw new UnprocessableEntityException(err.message);
      }
      throw new BadGatewayException(err?.message || 'فشل تحليل بيانات الفيديو للتقطيع');
    }
  }

  private createRangeFetcher(resolvedUrl: string, resolvedReferer: string): RangeFetcher {
    return async (start: number, endInclusive: number): Promise<Buffer> => {
      if (endInclusive < start) return Buffer.alloc(0);
      const res = await this.streamService.fetchBufferWithReferers(resolvedUrl, {
        ref: resolvedReferer,
        range: `bytes=${start}-${endInclusive}`,
        maxBytes: 24 * 1024 * 1024,
        timeoutMs: 25000,
      });
      if (res.statusCode !== 206 && res.statusCode !== 200) {
        throw new Error(`Upstream range request failed with HTTP ${res.statusCode}`);
      }
      return res.body;
    };
  }

  private rewriteUpstreamM3u8(
    rawText: string,
    baseUrl: URL,
    referer: string,
    segSec: number,
  ): string {
    const toProxied = (rawUri: string, isPlaylistHint = false): string => {
      const abs = new URL(rawUri, baseUrl).href;
      MediaSourceStreamService.registerExtractedHost(abs);
      const isNestedPlaylist =
        isPlaylistHint || /\.m3u8(?:[?#]|$)/i.test(abs);
      const params = new URLSearchParams({ url: abs, ref: referer });
      if (isNestedPlaylist) {
        params.set('seg', String(segSec));
        return `/media/hls/playlist.m3u8?${params.toString()}`;
      }
      return `/media/hls/proxy?${params.toString()}`;
    };

    let expectVariantPlaylist = false;
    return rawText
      .split(/\r?\n/)
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith('#')) {
          expectVariantPlaylist = /^#EXT-X-STREAM-INF\b/i.test(trimmed);
          const isPlaylistTag = /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF)\b/i.test(trimmed);
          return line.replace(/URI="([^"]+)"/gi, (_, uri) => {
            try {
              return `URI="${toProxied(uri, isPlaylistTag)}"`;
            } catch {
              return `URI="${uri}"`;
            }
          });
        }
        const isVariant = expectVariantPlaylist;
        expectVariantPlaylist = false;
        try {
          return toProxied(trimmed, isVariant);
        } catch {
          return line;
        }
      })
      .join('\n');
  }

  private getCacheEntry(key: string): CachedHlsEntry | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.lastAccessedAt > this.CACHE_TTL_MS) {
      this.deleteCacheEntry(key);
      return null;
    }
    entry.lastAccessedAt = Date.now();
    // Refresh LRU order
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  private setCacheEntry(key: string, entry: CachedHlsEntry): void {
    this.deleteCacheEntry(key);
    this.purgeExpiredEntries();

    while (
      this.cache.size >= this.MAX_CACHE_ENTRIES ||
      (this.totalCachedBytes + entry.estimatedBytes > this.MAX_CACHE_BYTES && this.cache.size > 0)
    ) {
      const oldestKey = this.cache.keys().next().value;
      if (!oldestKey) break;
      this.deleteCacheEntry(oldestKey);
    }

    this.cache.set(key, entry);
    this.totalCachedBytes += entry.estimatedBytes;
  }

  private deleteCacheEntry(key: string): void {
    const existing = this.cache.get(key);
    if (!existing) return;
    this.totalCachedBytes = Math.max(0, this.totalCachedBytes - existing.estimatedBytes);
    this.cache.delete(key);
  }

  private purgeExpiredEntries(): void {
    const now = Date.now();
    for (const [k, v] of this.cache.entries()) {
      if (now - v.lastAccessedAt > this.CACHE_TTL_MS) {
        this.deleteCacheEntry(k);
      }
    }
  }
}
