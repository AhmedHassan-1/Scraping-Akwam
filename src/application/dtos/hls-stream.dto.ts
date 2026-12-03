import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, IsUrl, Matches, MaxLength } from 'class-validator';

export class HlsStreamDto {
  @ApiProperty({
    description: 'رابط ملف الفيديو المباشر أو قائمة التشغيل HLS من نطاق مصدر الوسائط',
    example: 'https://cdn.myseed.tv/uploads/sample-video.mp4',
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
    description: 'مدة كل جزء بالثواني (من 3 إلى 15 ثانية، الافتراضي 6)',
    example: '6',
  })
  @IsOptional()
  @Matches(/^(?:[3-9]|1[0-5])$/, {
    message: 'مدة الجزء يجب أن تكون بين 3 و 15 ثانية',
  })
  seg?: string;
}
