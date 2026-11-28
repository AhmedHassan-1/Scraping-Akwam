import {
  Controller,
  Get,
  Query,
  Req,
  Res,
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
import { ErrorResponseDto } from '../../application/dtos/error-response.dto';
import { ProxyImageUseCase } from '../../application/use-cases/proxy-image.use-case';
import { MediaSourceStreamService } from '../../infrastructure/scraping/media-stream.service';
import { MediaPlaybackResolverService } from '../../infrastructure/scraping/media-playback-resolver.service';

@ApiTags('utils')
@Controller('media')
export class MediaSourceProxyController {
  constructor(
    private readonly proxyImageUseCase: ProxyImageUseCase,
    private readonly streamService: MediaSourceStreamService,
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
      '- ⚡ **Full Range Requests (206):** يدعم التقديم والترجيع (Seeking) السريع دون تحميل الملف بالكامل.\n' +
      '- 🛡️ **SSRF Protection:** يسمح بروكسي البث بنطاق MySeed ونطاقاته الفرعية فقط.',
  })
  @ApiQuery({
    name: 'url',
    required: true,
    description: 'رابط ملف الفيديو المباشر من نطاق MySeed',
    example: 'https://m.myseed.tv/uploads/sample-video.mp4',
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
}
