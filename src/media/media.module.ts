import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { RedisModule } from '../redis/redis.module';

// Presentation Controllers
import { MediaSourceJobsController } from '../presentation/controllers/media-jobs.controller';
import { MediaSourceLegacyController } from '../presentation/controllers/media-legacy.controller';
import { MediaSourceProxyController } from '../presentation/controllers/media-proxy.controller';
import { HealthController } from '../presentation/controllers/health.controller';

// Application Use Cases
import { CreateJobUseCase } from '../application/use-cases/create-job.use-case';
import { GetJobSnapshotUseCase } from '../application/use-cases/get-job-snapshot.use-case';
import { StartProcessingUseCase } from '../application/use-cases/start-processing.use-case';
import { CancelJobUseCase } from '../application/use-cases/cancel-job.use-case';
import { ProxyImageUseCase } from '../application/use-cases/proxy-image.use-case';
import { SyncSearchUseCase } from '../application/use-cases/sync-search.use-case';

// Infrastructure Services (Clean Architecture: Split Services)
import { MediaSourceHttpClient } from '../infrastructure/scraping/media-source-http-client.service';
import { MediaSourceSearchService } from '../infrastructure/scraping/media-source-search.service';
import { MediaPlaybackResolverService } from '../infrastructure/scraping/media-playback-resolver.service';
import { MediaSourceMediaService } from '../infrastructure/scraping/media-source-content.service';
import { MediaSourceImageProxyService } from '../infrastructure/scraping/media-image-proxy.service';
import { MediaSourceStreamService } from '../infrastructure/scraping/media-stream.service';
import { MediaHlsService } from '../infrastructure/scraping/media-hls.service';
import { LegacyResponseFormatter } from '../infrastructure/scraping/legacy-response-formatter.service';
import { MediaSourceHtmlScraperService } from '../infrastructure/scraping/media-source-scraper.service';

// Infrastructure Persistence & Queue
import { RedisJobRepository } from '../infrastructure/persistence/redis-job.repository';
import { RedisImageCacheService } from '../infrastructure/persistence/redis-image-cache.service';
import { TokenBucketRateLimiterService } from '../infrastructure/queue/token-bucket-rate-limiter.service';
import { BullMqQueueService } from '../infrastructure/queue/bullmq-queue.service';
import { MediaSourceJobProcessor } from '../infrastructure/queue/media-job.processor';

@Module({
  imports: [QueueModule, RedisModule],
  controllers: [
    MediaSourceJobsController,
    MediaSourceLegacyController,
    MediaSourceProxyController,
    HealthController,
  ],
  providers: [
    // Application Use Cases
    CreateJobUseCase,
    GetJobSnapshotUseCase,
    StartProcessingUseCase,
    CancelJobUseCase,
    ProxyImageUseCase,
    SyncSearchUseCase,

    // Specialized Scraping Services
    MediaSourceHttpClient,
    MediaSourceSearchService,
    MediaPlaybackResolverService,
    MediaSourceMediaService,
    MediaSourceImageProxyService,
    MediaSourceStreamService,
    MediaHlsService,
    LegacyResponseFormatter,
    MediaSourceHtmlScraperService,

    // Core Interface Bindings
    {
      provide: 'IScraperService',
      useClass: MediaSourceHtmlScraperService,
    },
    {
      provide: 'ISraperService',
      useClass: MediaSourceHtmlScraperService,
    },
    {
      provide: 'IJobRepository',
      useClass: RedisJobRepository,
    },
    {
      provide: 'IImageCache',
      useClass: RedisImageCacheService,
    },
    {
      provide: 'IRateLimiter',
      useClass: TokenBucketRateLimiterService,
    },
    {
      provide: 'IQueueProvider',
      useClass: BullMqQueueService,
    },
    BullMqQueueService,
    MediaSourceJobProcessor,
  ],
  exports: ['IScraperService', 'ISraperService', 'IJobRepository'],
})
export class MediaSourceModule {}
