import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
} from '@nestjs/common';
import { Request, Response } from 'express';
import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { pipeline } from 'stream';

export class RangeIgnoredError extends Error {
  constructor(message = 'الخادم المصدر تجاهل طلب النطاق (Range)') {
    super(message);
    this.name = 'RangeIgnoredError';
  }
}

@Injectable()
export class MediaSourceStreamService implements OnModuleDestroy {
  private readonly logger = new Logger(MediaSourceStreamService.name);

  private readonly httpKeepAliveAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 12,
    maxFreeSockets: 6,
    keepAliveMsecs: 15000,
  });

  private readonly httpsKeepAliveAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 12,
    maxFreeSockets: 6,
    keepAliveMsecs: 15000,
  });

  onModuleDestroy(): void {
    this.httpKeepAliveAgent.destroy();
    this.httpsKeepAliveAgent.destroy();
  }

  // Progressive chunk size: 3MB (3,145,728 bytes).
  // Balances instant playback startup (<200ms) with smooth, buffer-efficient playback.
  // Prevents network saturation, memory bloat, and severe video lag.
  private readonly DEFAULT_CHUNK_SIZE = 3 * 1024 * 1024;
  private readonly MIN_CHUNK_SIZE = 1 * 1024 * 1024;
  private readonly MAX_CHUNK_SIZE = 8 * 1024 * 1024;

  // Allowed domains pattern
  private readonly allowedDomainPatterns = [
    /(^|\.)myseed\.tv$/i,
    /(^|\.)arabseed\.(top|me)$/i,
    /(^|\.)cdn\.makeup$/i,
  ];

  // Dynamically allowed media CDN hosts extracted by MediaPlaybackResolverService
  private static readonly allowedExtractedHosts = new Set<string>();
  private static readonly MAX_DYNAMIC_HOSTS = 500;

  private readonly allowedRefererOrigins = [
    'https://d.arabseed.top/',
    'https://d.myseed.tv/',
    'https://m.myseed.tv/',
    'https://m.arabseed.me/',
  ];

  static registerExtractedHost(targetUrl: string): void {
    try {
      const parsed = new URL(targetUrl);
      if (!['http:', 'https:'].includes(parsed.protocol)) return;
      const hostname = parsed.hostname.toLowerCase();
      if (this.isPrivateHost(hostname)) return;
      if (this.allowedExtractedHosts.size >= this.MAX_DYNAMIC_HOSTS) {
        const oldest = this.allowedExtractedHosts.values().next().value;
        if (oldest) this.allowedExtractedHosts.delete(oldest);
      }
      this.allowedExtractedHosts.add(hostname);
    } catch {
      // Ignore malformed extracted URL
    }
  }

  private static isPrivateHost(hostname: string): boolean {
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '0.0.0.0' ||
      hostname === '::1' ||
      hostname.startsWith('192.168.') ||
      hostname.startsWith('10.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname) ||
      hostname === '169.254.169.254' ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal') ||
      hostname.endsWith('.invalid')
    );
  }

  /**
   * Resolves a bounded Range header to prevent overwhelming browser memory & bandwidth.
   * If the client sends an open-ended range ("bytes=0-" or "bytes=3145728-"), or requests an excessively large slice,
   * it caps the slice to a chunk size (default 3MB) so the browser loads chunk-by-chunk on demand.
   */
  resolveBoundedRange(
    rawRange: string | undefined,
    chunkParam?: string | number,
  ): string {
    let chunkSize = this.DEFAULT_CHUNK_SIZE;
    if (chunkParam) {
      const parsed = parseInt(String(chunkParam), 10);
      if (!isNaN(parsed) && parsed > 0) {
        chunkSize = Math.max(
          this.MIN_CHUNK_SIZE,
          Math.min(this.MAX_CHUNK_SIZE, parsed * 1024 * 1024),
        );
      }
    }

    if (!rawRange) {
      return `bytes=0-${chunkSize - 1}`;
    }

    const trimmed = rawRange.trim();
    const match = trimmed.match(/^bytes=(\d*)-(\d*)$/);

    if (!match) {
      return trimmed;
    }

    const startStr = match[1];
    const endStr = match[2];

    // Suffix range: bytes=-1048576 (e.g. requesting last 1MB for MP4 moov metadata)
    if (!startStr && endStr) {
      return trimmed;
    }

    const start = startStr ? parseInt(startStr, 10) : 0;

    if (endStr) {
      const end = parseInt(endStr, 10);
      const requestedLength = end - start + 1;

      // Honor smaller ranges (e.g. metadata probing bytes=0-1024)
      if (requestedLength <= chunkSize) {
        return `bytes=${start}-${end}`;
      }

      // Cap excessively large ranges to prevent buffer bloating
      const cappedEnd = start + chunkSize - 1;
      return `bytes=${start}-${cappedEnd}`;
    }

    // Open-ended range: bytes=start- -> cap to start + chunkSize - 1
    const cappedEnd = start + chunkSize - 1;
    return `bytes=${start}-${cappedEnd}`;
  }

  validateUrl(targetUrl: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      throw new BadRequestException('رابط الفيديو غير صالح');
    }

    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new BadRequestException('بروتوكول الرابط يجب أن يكون HTTP أو HTTPS');
    }

    if (parsed.username || parsed.password || parsed.port) {
      throw new BadRequestException('رابط الفيديو يجب أن يستخدم المنفذ الافتراضي');
    }

    const hostname = parsed.hostname.toLowerCase();

    // Prevent SSRF / Private network access
    if (MediaSourceStreamService.isPrivateHost(hostname)) {
      throw new BadRequestException('الوصول للشبكات الداخلية محظور أمنياً');
    }

    const isAllowed =
      this.allowedDomainPatterns.some((pattern) => pattern.test(hostname)) ||
      MediaSourceStreamService.allowedExtractedHosts.has(hostname);

    if (!isAllowed) {
      throw new BadRequestException(
        `نطاق الخادم (${hostname}) غير مصرح به للبث المباشر`,
      );
    }

    return parsed;
  }

  resolveCandidateReferers(
    rawRef: string | undefined,
    parsedTarget: URL,
  ): string[] {
    const candidates: string[] = [];
    if (rawRef) {
      try {
        const refUrl = new URL(rawRef);
        const normalizedOrigin = `${refUrl.protocol}//${refUrl.host}/`;
        if (this.allowedRefererOrigins.includes(normalizedOrigin)) {
          candidates.push(normalizedOrigin);
        }
      } catch {
        // Ignore invalid ref parameter
      }
    }
    for (const origin of [
      'https://d.arabseed.top/',
      'https://d.myseed.tv/',
      `${parsedTarget.origin}/`,
    ]) {
      if (!candidates.includes(origin)) candidates.push(origin);
    }
    return candidates;
  }

  /**
   * Fetches a bounded buffer (or Range slice) from an approved video/HLS host with Referer rotation,
   * SSRF-safe redirects, and automatic retries if a CDN edge intermittently ignores Range (HTTP 200).
   */
  async fetchBufferWithReferers(
    targetUrl: string,
    options: {
      ref?: string;
      range?: string;
      maxBytes?: number;
      timeoutMs?: number;
      rangeRetries?: number;
      networkRetries?: number;
    } = {},
  ): Promise<{
    statusCode: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
    finalUrl: URL;
    referer: string;
  }> {
    const parsed = this.validateUrl(targetUrl);
    const candidateReferers = this.resolveCandidateReferers(options.ref, parsed);
    const maxBytes = options.maxBytes ?? 24 * 1024 * 1024;
    const timeoutMs = options.timeoutMs ?? 20000;
    const maxRangeRetries = options.range ? (options.rangeRetries ?? 3) : 0;
    const maxNetworkRetries = options.networkRetries ?? (options.range ? 1 : 0);

    const executeAttempt = (
      rangeRetryCount: number,
      networkRetryCount: number,
    ): Promise<{
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      body: Buffer;
      finalUrl: URL;
      referer: string;
    }> =>
      new Promise((resolve, reject) => {
        let settled = false;
        let activeReq: http.ClientRequest | null = null;
        let activeRes: http.IncomingMessage | null = null;

        // Fail fast on the initial attempt when a retry is still available so stalled CDN edges recover quickly.
        const effectiveTimeoutMs =
          networkRetryCount < maxNetworkRetries
            ? Math.min(9000, timeoutMs)
            : Math.min(13000, timeoutMs);

        const hardTimer = setTimeout(() => {
          try {
            activeRes?.destroy();
          } catch (_) {}
          try {
            activeReq?.destroy();
          } catch (_) {}
          failWith(new Error('انتهت مهلة الاتصال بالخادم المصدر'), true);
        }, effectiveTimeoutMs);

        const cleanupTimer = () => clearTimeout(hardTimer);

        const failWith = (err: Error, retryable: boolean) => {
          if (settled) return;
          settled = true;
          cleanupTimer();
          if (retryable && networkRetryCount < maxNetworkRetries) {
            setTimeout(() => {
              executeAttempt(rangeRetryCount, networkRetryCount + 1).then(resolve, reject);
            }, 150);
            return;
          }
          reject(err);
        };

        const succeedWith = (val: {
          statusCode: number;
          headers: http.IncomingHttpHeaders;
          body: Buffer;
          finalUrl: URL;
          referer: string;
        }) => {
          if (settled) return;
          settled = true;
          cleanupTimer();
          resolve(val);
        };

        const attempt = (currentUrl: URL, refererIdx: number, redirectDepth = 0) => {
          if (settled) return;
          const client = currentUrl.protocol === 'https:' ? https : http;
          const referer = candidateReferers[refererIdx] || `${currentUrl.origin}/`;

          const headers: Record<string, string> = {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            Accept: '*/*',
            'Accept-Encoding': 'identity',
            Connection: 'keep-alive',
            Referer: referer,
          };
          if (options.range) {
            headers.Range = options.range;
          }

          const req = client.request(
            currentUrl,
            {
              method: 'GET',
              headers,
              agent:
                currentUrl.protocol === 'https:'
                  ? this.httpsKeepAliveAgent
                  : this.httpKeepAliveAgent,
              timeout: effectiveTimeoutMs,
            },
            (res) => {
              activeRes = res;
              const statusCode = res.statusCode || 0;

              if (
                (statusCode === 403 || statusCode === 401) &&
                refererIdx + 1 < candidateReferers.length
              ) {
                res.resume();
                return attempt(currentUrl, refererIdx + 1, redirectDepth);
              }

              if (
                [301, 302, 303, 307, 308].includes(statusCode) &&
                res.headers.location &&
                redirectDepth < 3
              ) {
                res.resume();
                try {
                  const nextUrl = this.validateUrl(
                    new URL(res.headers.location, currentUrl).href,
                  );
                  return attempt(nextUrl, refererIdx, redirectDepth + 1);
                } catch (err: any) {
                  return failWith(new Error(err?.message || 'redirect غير مسموح به'), false);
                }
              }

              const contentLength = parseInt(res.headers['content-length'] || '0', 10);

              // If a CDN edge intermittently ignores Range and returns 200 full-file, abort & retry cleanly
              if (
                options.range &&
                statusCode === 200 &&
                (contentLength > maxBytes || !res.headers['content-range'])
              ) {
                res.destroy();
                req.destroy();
                if (rangeRetryCount < maxRangeRetries) {
                  if (settled) return;
                  settled = true;
                  cleanupTimer();
                  const delayMs = 150 * (rangeRetryCount + 1);
                  setTimeout(() => {
                    executeAttempt(rangeRetryCount + 1, networkRetryCount).then(resolve, reject);
                  }, delayMs);
                  return;
                }
                if (contentLength > maxBytes) {
                  return failWith(
                    new RangeIgnoredError(
                      `خادم الفيديو تجاهل طلب النطاق (200 OK بحجم ${contentLength})`,
                    ),
                    false,
                  );
                }
              }

              if (contentLength > maxBytes) {
                res.destroy();
                return failWith(
                  new Error(`حجم البيانات (${contentLength}) يتجاوز الحد المسموح`),
                  false,
                );
              }

              const chunks: Buffer[] = [];
              let received = 0;

              res.on('data', (chunk: Buffer) => {
                received += chunk.length;
                if (received > maxBytes) {
                  req.destroy();
                  res.destroy();
                  failWith(new Error('تجاوزت البيانات المستلمة الحد المسموح'), false);
                  return;
                }
                chunks.push(chunk);
              });

              res.on('end', () => {
                succeedWith({
                  statusCode,
                  headers: res.headers,
                  body: Buffer.concat(chunks, received),
                  finalUrl: currentUrl,
                  referer,
                });
              });

              res.on('error', (err) => {
                failWith(new Error(`خطأ في استلام البيانات: ${err.message}`), true);
              });
            },
          );

          activeReq = req;
          req.on('error', (err) => failWith(new Error(`تعذر الاتصال: ${err.message}`), true));
          req.on('timeout', () => {
            req.destroy();
            failWith(new Error('انتهت مهلة الاتصال بالخادم المصدر'), true);
          });
          req.end();
        };

        attempt(parsed, 0);
      });

    return executeAttempt(0, 0);
  }

  /**
   * يتحقق من إمكانية الوصول للـ URL عبر HEAD request مع الـ Referer الصح.
   * يرجع metadata الفيديو لو شغال، أو يرمي exception لو فاشل.
   */
  async verifyUrl(
    targetUrl: string,
    refParam?: string,
  ): Promise<{ contentType: string; contentLength: number | null; acceptRanges: boolean }> {
    const parsed = this.validateUrl(targetUrl);
    const candidateReferers = this.resolveCandidateReferers(refParam, parsed);

    return new Promise((resolve, reject) => {
      const attempt = (refererIdx: number, redirectDepth = 0) => {
        const client = parsed.protocol === 'https:' ? https : http;
        const referer = candidateReferers[refererIdx] || `${parsed.origin}/`;

        const req = client.request(
          redirectDepth === 0 ? parsed : parsed,
          {
            method: 'HEAD',
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              Accept: '*/*',
              Referer: referer,
            },
            timeout: 10000,
          },
          (res) => {
            const status = res.statusCode || 0;
            res.resume();

            if ((status === 403 || status === 401) && refererIdx + 1 < candidateReferers.length) {
              return attempt(refererIdx + 1, redirectDepth);
            }

            if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirectDepth < 3) {
              try {
                this.validateUrl(new URL(res.headers.location, parsed).href);
                return attempt(refererIdx, redirectDepth + 1);
              } catch {
                return reject(new Error('redirect غير مسموح به'));
              }
            }

            if (status !== 200 && status !== 206) {
              return reject(new Error(`CDN رجع ${status}`));
            }

            const ct = res.headers['content-type'] || '';
            const cl = res.headers['content-length'];
            resolve({
              contentType: ct,
              contentLength: cl ? parseInt(cl, 10) : null,
              acceptRanges: res.headers['accept-ranges'] === 'bytes',
            });
          },
        );

        req.on('error', (err) => reject(new Error(`تعذر الاتصال: ${err.message}`)));
        req.on('timeout', () => { req.destroy(); reject(new Error('انتهت مهلة التحقق')); });
        req.end();
      };

      attempt(0);
    });
  }

  streamVideo(targetUrl: string, req: Request, res: Response): void {
    const parsed = this.validateUrl(targetUrl);

    const isDownload = String(req.query?.download || '') === '1';
    const sequential = !isDownload && req.query?.sequential === '1';
    const chunkParam = (req.query?.chunk as string | undefined) || undefined;
    const rawRange = req.headers.range;
    // دايماً نطبق الـ chunking — حتى لو مفيش chunk param (default 3MB)
    const targetRange = sequential ? undefined : isDownload
      ? rawRange
      : this.resolveBoundedRange(rawRange, chunkParam);

    const clientUserAgent =
      req.headers['user-agent'] ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

    const candidateReferers = this.resolveCandidateReferers(
      req.query?.ref as string | undefined,
      parsed,
    );
    const isHead = req.method?.toUpperCase() === 'HEAD';

    let activeRemoteReq: http.ClientRequest | null = null;
    let clientClosed = false;

    res.on('close', () => {
      clientClosed = true;
      if (!res.writableFinished) activeRemoteReq?.destroy();
    });

    res.on('error', (err) => {
      this.logger.debug(`Client stream response error: ${err.message}`);
      clientClosed = true;
      try {
        activeRemoteReq?.destroy();
      } catch (_) {}
    });

    const attemptStream = (
      currentUrl: URL,
      refererIdx: number,
      redirectDepth = 0,
      rangeRetryCount = 0,
    ) => {
      if (clientClosed || res.writableEnded) return;

      const client = currentUrl.protocol === 'https:' ? https : http;
      const referer = candidateReferers[refererIdx] || `${currentUrl.origin}/`;

      const headers: Record<string, string> = {
        'User-Agent': clientUserAgent,
        Accept: '*/*',
        Referer: referer,
      };
      if (targetRange) {
        headers.Range = targetRange;
      }

      const remoteReq = client.request(
        currentUrl,
        {
          method: isHead ? 'HEAD' : 'GET',
          headers,
          timeout: 30000,
        },
        (remoteRes) => {
          const statusCode = remoteRes.statusCode || 200;

          // Retry with alternate allowed Referer if CDN rejects current Referer with 403/401
          if (
            (statusCode === 403 || statusCode === 401) &&
            refererIdx + 1 < candidateReferers.length
          ) {
            remoteRes.resume();
            attemptStream(currentUrl, refererIdx + 1, redirectDepth, rangeRetryCount);
            return;
          }

          // Retry cleanly if CDN edge intermittently ignores Range and sends 200 full-file
          const remoteContentLen = parseInt(remoteRes.headers['content-length'] || '0', 10);
          if (
            !isDownload &&
            !isHead &&
            targetRange &&
            statusCode === 200 &&
            remoteContentLen > this.MAX_CHUNK_SIZE &&
            rangeRetryCount < 2
          ) {
            remoteRes.destroy();
            remoteReq.destroy();
            setTimeout(() => {
              attemptStream(currentUrl, refererIdx, redirectDepth, rangeRetryCount + 1);
            }, 150 * (rangeRetryCount + 1));
            return;
          }

          // Safely follow validated HTTP redirects
          if (
            [301, 302, 303, 307, 308].includes(statusCode) &&
            remoteRes.headers.location &&
            redirectDepth < 3
          ) {
            remoteRes.resume();
            try {
              const nextUrl = this.validateUrl(new URL(remoteRes.headers.location, currentUrl).href);
              attemptStream(nextUrl, refererIdx, redirectDepth + 1);
              return;
            } catch {
              // Fall through to normal error handling
            }
          }

          if (statusCode === 416) {
            remoteRes.resume();
            const contentRange = remoteRes.headers['content-range'];
            if (contentRange) res.setHeader('Content-Range', contentRange);
            res.status(416).end();
            return;
          }

          const contentType = this.playbackMimeType(remoteRes.headers['content-type'], currentUrl);
          if ((statusCode !== 200 && statusCode !== 206) || !contentType) {
            remoteRes.destroy();
            res.status(502).json({ message: 'المصدر لم يُرجع ملف فيديو صالحًا' });
            return;
          }
          if (sequential && statusCode === 206) {
            remoteRes.destroy();
            res.status(502).json({ message: 'المصدر لم يقبل طلب البث المتتابع' });
            return;
          }

          // Set standard streaming headers for seamless HTML5 <video> & Plyr playback
          res.statusCode = statusCode;
          res.setHeader('Content-Type', contentType);
          res.setHeader('Accept-Ranges', sequential ? 'none' : 'bytes');
          res.setHeader(
            'Content-Disposition',
            isDownload ? 'attachment; filename="video.mp4"' : 'inline',
          );
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.setHeader(
            'Access-Control-Allow-Headers',
            'Range, Accept, Origin, Content-Type',
          );
          res.setHeader(
            'Access-Control-Expose-Headers',
            'Content-Range, Content-Length, Accept-Ranges',
          );
          res.setHeader('Cache-Control', 'private, max-age=300');

          if (remoteRes.headers['content-range']) {
            res.setHeader('Content-Range', remoteRes.headers['content-range']);
          }
          if (remoteRes.headers['content-length']) {
            res.setHeader('Content-Length', remoteRes.headers['content-length']);
          }

          if (isHead) {
            remoteRes.resume();
            res.end();
            return;
          }

          remoteRes.on('error', (err) => {
            this.logger.debug(`Remote stream response error: ${err.message}`);
          });

          pipeline(remoteRes, res, (err) => {
            if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
              this.logger.debug(`Video stream pipeline ended: ${err.message}`);
            }
          });
        },
      );

      activeRemoteReq = remoteReq;

      remoteReq.on('error', (err) => {
        if (clientClosed || res.writableEnded) return;
        this.logger.error(`Stream proxy error for ${currentUrl.hostname}: ${err.message}`);
        if (!res.headersSent) {
          res.status(502).json({
            statusCode: 502,
            message: 'تعذر الاتصال بخادم الفيديو المصدر',
          });
        }
      });

      remoteReq.on('timeout', () => {
        try {
          remoteReq.destroy();
        } catch (_) {}
        if (!res.headersSent) {
          res.status(504).json({
            statusCode: 504,
            message: 'انتهت مهلة الاتصال بخادم الفيديو المصدر',
          });
        }
      });

      remoteReq.end();
    };

    attemptStream(parsed, 0);
  }

  private playbackMimeType(header: string | undefined, url: URL): string {
    const type = header?.split(';')[0].trim().toLowerCase();
    if (type?.startsWith('video/') || type === 'application/vnd.apple.mpegurl' ||
        type === 'application/x-mpegurl') return type;
    if (type !== 'application/octet-stream' && type !== 'binary/octet-stream') return '';

    const extension = url.pathname.split('.').pop()?.toLowerCase();
    switch (extension) {
      case 'mp4': return 'video/mp4';
      case 'webm': return 'video/webm';
      case 'mov': return 'video/quicktime';
      case 'm3u8': return 'application/vnd.apple.mpegurl';
      default: return '';
    }
  }
}
