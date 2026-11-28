import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, IsUrl, MaxLength, Matches } from 'class-validator';

export class StreamVideoDto {
  @ApiProperty({
    description: 'رابط ملف فيديو مباشر من نطاق مصدر الوسائط',
    example: 'https://m.myseed.tv/uploads/sample-video.mp4',
    maxLength: 2048,
  })
  @IsNotEmpty({ message: 'رابط الفيديو مطلوب' })
  @MaxLength(2048, { message: 'طول رابط الفيديو يجب ألا يتجاوز 2048 حرف' })
  @IsUrl(
    { protocols: ['https', 'http'], require_protocol: true, require_tld: true },
    { message: 'رابط الفيديو يجب أن يكون رابطاً صالحاً' },
  )
  @Matches(/^https?:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?(\/.*)?$/, {
    message: 'صيغة رابط الفيديو غير مقبولة أمنياً',
  })
  url!: string;

  @ApiPropertyOptional({
    description: 'ترويسة Referer المطلوبة لخادم التوزيع (اختياري)',
    maxLength: 512,
  })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  ref?: string;

  @ApiPropertyOptional({
    description: 'تفعيل وضع التحميل المباشر للملف بدلاً من البث (1 = تحميل)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  download?: string;

  @ApiPropertyOptional({
    description: 'حجم جزء البث بالميجابايت (1 إلى 8)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  chunk?: string;

  @ApiPropertyOptional({ description: 'بث الفيديو بالتتابع عند تعطل طلبات الأجزاء (1)' })
  @IsOptional()
  @Matches(/^1$/)
  sequential?: string;
}
