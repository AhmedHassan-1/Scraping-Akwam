import {
  BadRequestException,
  Controller,
  Get,
  Param,
  Query,
  Req,
  Res,
  HttpException,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiQuery,
  ApiBadRequestResponse,
  ApiNotFoundResponse,
  ApiTooManyRequestsResponse,
  ApiProduces,
  ApiOkResponse,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import { UserRateLimitGuard } from '../../queue/user-rate-limit.guard';
import { RateLimit } from '../../queue/rate-limit.decorator';
import { ProxyImageDto } from '../../application/dtos/proxy-image.dto';
import { StreamVideoDto } from '../../application/dtos/stream-video.dto';
import { HlsStreamDto } from '../../application/dtos/hls-stream.dto';
import { ErrorResponseDto } from '../../application/dtos/error-response.dto';
import { ProxyImageUseCase } from '../../application/use-cases/proxy-image.use-case';
import { MediaSourceStreamService } from '../../infrastructure/scraping/media-stream.service';
import { MediaHlsService } from '../../infrastructure/scraping/media-hls.service';
import { MediaPlaybackResolverService } from '../../infrastructure/scraping/media-playback-resolver.service';

@ApiTags('utils')
@Controller('media')
export class MediaSourceProxyController {
  constructor(
    private readonly proxyImageUseCase: ProxyImageUseCase,
    private readonly streamService: MediaSourceStreamService,
    private readonly hlsService: MediaHlsService,
    private readonly playbackResolver: MediaPlaybackResolverService,
  ) {}

  @ApiOperation({
    summary: 'بروكسي جلب صور البوسترات الآمن (Safe Image Proxy)',
    description:
      'يجلب صورة البوستر من نطاق MySeed المعتمد ويعيد بثها للعميل لحل مشاكل CORS ومنع الـ Hotlinking.\n\n' +
      '**ميزات الحماية والأداء:**\n' +
      '- 🛡️ **SSRF Protection:** يسمح بروكسي الصور بنطاق MySeed ونطاقاته الفرعية فقط.\n' +
      '- 🛑 **Anti-Redirect:** إيقاف تتبع الـ Redirects لمنع استهداف الشبكات الداخلية أو Cloud Metadata (`169.254.169.254`).\n' +
      '- 📏 **Size Limit:** حد أقصى لحجم الصورة 5 ميجابايت.\n' +
      '- ⚡ **Redis Cache:** تخزين الصورة في Upstash Redis لمدة 24 ساعة لتقليل الضغط وسرعة الاستجابة.\n' +
      '- 📦 **Browser Cache-Control:** ترويسة كاش للمتصفح لمدة يوم كامل (`max-age=86400`).\n' +
      '- 🚦 **Dedicated Image Rate Limiting:** محدد سرعة منفصل للصور بمعدل 150 صورة/دقيقة لا يؤثر على مهام البحث.',
  })
  @ApiQuery({
    name: 'url',
    required: true,
    description: 'رابط الصورة المباشر من نطاق MySeed',
    example: 'https://m.myseed.tv/wp-content/uploads/poster.webp',
  })
  @ApiProduces('image/jpeg', 'image/png', 'image/webp', 'image/avif')
  @ApiOkResponse({
    description: 'ملف الصورة الثنائي الأصلي (Binary Image Data)',
    schema: {
      type: 'string',
      format: 'binary',
    },
  })
  @ApiBadRequestResponse({
    description: 'رابط الصورة غير مسموح به، أو خارج النطاق المصرح، أو ليس صورة صالحة',
    type: ErrorResponseDto,
  })
  @ApiNotFoundResponse({
    description: 'تعذر جلب الصورة من الخادم المصدر',
    type: ErrorResponseDto,
  })
  @ApiTooManyRequestsResponse({
    description: 'تجاوز حد جلب الصور المسموح به لكل عنوان IP (150 صورة/دقيقة)',
    type: ErrorResponseDto,
  })
  @Get('proxy-image')
  @UseGuards(UserRateLimitGuard)
  @RateLimit({ scope: 'images' })
  async proxyImage(@Query() dto: ProxyImageDto, @Res() res: Response) {
    const { buffer, contentType } = await this.proxyImageUseCase.execute(dto.url);
    res.set({
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=86400',
    });
    res.send(buffer);
  }

  @ApiOperation({
    summary: 'استخراج الرابط المباشر للـ CDN بدون بروكسي (Direct CDN URL)',
    description:
      'يتحقق من صلاحية رابط الفيديو ويُرجع الرابط المباشر مع الـ Referer المناسب لاستخدامه في مشغلات خارجية.\n\n' +
      '**ملاحظة:** بعض مشغلات الفيديو لا تدعم إرسال Referer مخصص، لذا قد يفشل التشغيل المباشر إذا كان الـ CDN يتطلب Referer. استخدم `proxyUrl` كبديل آمن.',
  })
  @ApiQuery({
    name: 'url',
    required: true,
    description: 'رابط ملف الفيديو المباشر من نطاق MySeed',
    example: 'https://cdn.myseed.tv/uploads/sample-video.mp4',
  })
  @ApiOkResponse({
    description: 'بيانات الرابط المباشر مع Referer المناسب',
    schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'الرابط المباشر للـ CDN' },
        referer: { type: 'string', description: 'الـ Referer المطلوب لإتمام التشغيل' },
        proxyUrl: { type: 'string', description: 'رابط البروكسي البديل (chunked 3 MB – آمن دائماً)' },
      },
    },
  })
  @ApiBadRequestResponse({
    description: 'الرابط غير مسموح به أو خارج النطاقات المعتمدة',
    type: ErrorResponseDto,
  })
  @Get('direct-url')
  @UseGuards(UserRateLimitGuard)
  @RateLimit({ scope: 'images' })
  getDirectUrl(@Query() dto: StreamVideoDto, @Res({ passthrough: true }) res: Response) {
    const parsed = this.streamService.validateUrl(dto.url);
    res.set('Cache-Control', 'private, max-age=60');
    const referer = dto.ref || `${parsed.origin}/`;
    const proxyParams = new URLSearchParams({ url: dto.url, chunk: '3' });
    if (dto.ref) proxyParams.set('ref', dto.ref);
    const hlsParams = new URLSearchParams({ url: dto.url, seg: '6' });
    if (dto.ref) hlsParams.set('ref', dto.ref);
    return {
      url: dto.url,
      referer,
      proxyUrl: `/media/stream?${proxyParams.toString()}`,
      hlsUrl: `/media/hls/playlist.m3u8?${hlsParams.toString()}`,
    };
  }

  @ApiOperation({
    summary: 'إعادة توجيه مباشرة لرابط الـ CDN بدون بروكسي (Direct CDN Redirect)',
    description:
      'يتحقق من صلاحية الرابط ثم يُعيد توجيه العميل (302) مباشرةً إلى رابط الـ CDN.\n\n' +
      '**الفائدة:** الفيديو يُحمَّل من الـ CDN مباشرةً جزء بجزء (Range requests) دون أي ضغط على السيرفر.',
  })
  @ApiQuery({
    name: 'url',
    required: true,
    description: 'رابط ملف الفيديو المباشر من نطاق مصدر الوسائط',
    example: 'https://cdn.myseed.tv/uploads/sample-video.mp4',
  })
  @ApiOkResponse({ description: '302 Redirect للرابط المباشر على الـ CDN' })
  @ApiBadRequestResponse({
    description: 'الرابط غير مسموح به أو خارج النطاقات المعتمدة',
    type: ErrorResponseDto,
  })
  @Get('redirect')
  @UseGuards(UserRateLimitGuard)
  @RateLimit({ scope: 'images' })
  redirectToCdn(@Query() dto: StreamVideoDto, @Res() res: Response) {
    const parsed = this.streamService.validateUrl(dto.url);
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.redirect(302, parsed.href);
  }

  @ApiOperation({
    summary: 'التحقق من صلاحية رابط الفيديو قبل التشغيل (Pre-flight Verify)',
    description:
      'يرسل HEAD request للـ CDN بالـ Referer الصح ويتأكد إن الرابط شغال.\n\n' +
      'استخدمه قبل تحميل المشغل — لو رجع ok: true يبقى الرابط سليم وجاهز للبث.',
  })
  @ApiQuery({ name: 'url', required: true, description: 'رابط ملف الفيديو المباشر' })
  @ApiQuery({ name: 'ref', required: false, description: 'Referer اختياري' })
  @ApiOkResponse({
    description: 'الرابط شغال',
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        contentType: { type: 'string' },
        contentLength: { type: 'number', nullable: true },
        acceptRanges: { type: 'boolean' },
      },
    },
  })
  @ApiBadRequestResponse({ description: 'الرابط غير مسموح به', type: ErrorResponseDto })
  @Get('verify')
  @UseGuards(UserRateLimitGuard)
  @RateLimit({ scope: 'images' })
  async verifyVideo(@Query() dto: StreamVideoDto, @Res({ passthrough: true }) res: Response) {
    try {
      const info = await this.streamService.verifyUrl(dto.url, dto.ref);
      res.set('Cache-Control', 'no-store');
      return { ok: true, ...info };
    } catch (err: any) {
      throw new HttpException(
        { ok: false, message: err?.message || 'الرابط غير متاح' },
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  @ApiOperation({ summary: 'استخراج روابط ملفات الفيديو من صفحة المشاهدة' })
  @Get('playback')
  @UseGuards(UserRateLimitGuard)
  @RateLimit({ scope: 'jobs' })
  async refreshPlayback(@Query() dto: StreamVideoDto, @Res({ passthrough: true }) res: Response) {
    res.set('Cache-Control', 'no-store');
    return { sources: await this.playbackResolver.refreshMySeedPlayback(dto.url) };
  }

  @ApiOperation({
    summary: 'بروكسي البث المباشر للفيديو بمواصفات HTTP 206 Partial Content (Live Streaming Proxy)',
    description:
      'يبث مقطع الفيديو المباشر من سيرفرات التوزيع المعتمدة لمشغل Plyr.io والمتصفحات.\n\n' +
      '**الميزات الفنية:**\n' +
      '- 🎬 **Direct HTML5 & Plyr.io Playback:** يفرض ترويسة `Content-Type: video/mp4` و `Content-Disposition: inline` مما يمكن المشغل من البدء في أقل من 200ms.\n' +
      '- ⚡ **Chunked Range Requests (206):** يدعم التقديم والترجيع (Seeking) السريع دون تحميل الملف بالكامل. أرسل `chunk=3` لتفعيل أجزاء 3 MB.\n' +
      '- 🛡️ **SSRF Protection:** يسمح بروكسي البث بنطاق MySeed ونطاقاته الفرعية فقط.',
  })
  @ApiQuery({
    name: 'url',
    required: true,
    description: 'رابط ملف الفيديو المباشر من نطاق MySeed',
    example: 'https://m.myseed.tv/uploads/sample-video.mp4',
  })
  @ApiQuery({
    name: 'chunk',
    required: false,
    description: 'حجم جزء البث بالميجابايت (1–8). القيمة الافتراضية 3 MB لكل جزء.',
    example: '3',
  })
  @ApiProduces('video/mp4', 'video/webm', 'video/x-matroska')
  @Get('stream')
  streamVideo(
    @Query() dto: StreamVideoDto,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    this.streamService.streamVideo(dto.url, req, res);
  }

  @ApiOperation({
    summary: 'قائمة تشغيل HLS مقسمة حسب المدة الزمنية (Duration-Segmented HLS Playlist)',
    description:
      'يحلل ترويسة الفيديو فقط (moov) عبر طلبات Range محدودة ويُنتج قائمة HLS (fMP4) مقسمة إلى أجزاء زمنية (الافتراضي 6 ثوانٍ لكل جزء)، لتقليل الضغط على المتصفح وجلب المقاطع حسب موضع المشاهدة فقط.',
  })
  @ApiOkResponse({ description: 'قائمة تشغيل M3U8 صالحة لمشغل hls.js' })
  @ApiBadRequestResponse({ description: 'الرابط غير مسموح به أو غير صالح', type: ErrorResponseDto })
  @Get('hls/playlist.m3u8')
  async getHlsPlaylist(@Query() dto: HlsStreamDto, @Res() res: Response) {
    const result = await this.hlsService.getPlaylist(dto.url, dto.ref, dto.seg);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'private, max-age=120');
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (result.durationSec !== undefined) {
      res.setHeader('X-Media-Duration', String(result.durationSec.toFixed(3)));
    }
    if (result.segmentCount !== undefined) {
      res.setHeader('X-Media-Segments', String(result.segmentCount));
    }
    res.send(result.content);
  }

  @ApiOperation({
    summary: 'مقطع التهيئة الأولي لـ fMP4 (HLS Initialization Segment)',
  })
  @Get('hls/init.mp4')
  async getHlsInit(@Query() dto: HlsStreamDto, @Res() res: Response) {
    const initBuf = await this.hlsService.getInitSegment(dto.url, dto.ref, dto.seg);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', initBuf.length);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(initBuf);
  }

  @ApiOperation({
    summary: 'جلب جزء فيديو زمني محدد (On-Demand fMP4 Segment)',
  })
  @Get('hls/seg/:segment')
  async getHlsSegment(
    @Param('segment') segment: string,
    @Query() dto: HlsStreamDto,
    @Res() res: Response,
  ) {
    const match = segment.match(/^(\d+)\.m4s$/);
    if (!match) {
      throw new BadRequestException('صيغة معرف الجزء غير صالحة');
    }
    const index = parseInt(match[1], 10);
    const segBuf = await this.hlsService.getMediaSegment(dto.url, dto.ref, dto.seg, index);
    res.setHeader('Content-Type', 'video/iso.segment');
    res.setHeader('Content-Length', segBuf.length);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(segBuf);
  }

  @ApiOperation({
    summary: 'بروكسي مقاطع ومفاتيح HLS لقوائم m3u8 الخارجية',
  })
  @Get('hls/proxy')
  async proxyHlsAsset(@Query() dto: HlsStreamDto, @Res() res: Response) {
    const { body, contentType } = await this.hlsService.proxyUpstreamHlsAsset(dto.url, dto.ref);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', body.length);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(body);
  }
}
