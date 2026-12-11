import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { RedisService } from '../../redis/redis.service';
import {
  IQueueProvider,
  QueueStatusResult,
  QueueMetricsResult,
} from '../../core/interfaces/queue-provider.interface';

export type MediaSourceJobType = 'discover' | 'process';

export interface MediaSourceJobPayload {
  type: MediaSourceJobType;
  jobId: string;
  selectedIds?: number[];
}

const QUEUE_STATUS_SCRIPT = `
local prioritizedKey = KEYS[1]
local waitKey = KEYS[2]
local pausedKey = KEYS[3]
local activeKey = KEYS[4]
local waitingTotal = redis.call('ZCARD', prioritizedKey)
  + redis.call('LLEN', waitKey)
  + redis.call('LLEN', pausedKey)

for i = 1, 2 do
  local jobId = ARGV[i]
  local rank = redis.call('ZRANK', prioritizedKey, jobId)
  if rank then
    return { rank + 1, waitingTotal, rank, 0 }
  end
end

for i = 1, 2 do
  local jobId = ARGV[i]
  local position = redis.call('LPOS', waitKey, jobId)
  if position then
    local absolutePosition = redis.call('ZCARD', prioritizedKey) + position + 1
    return { absolutePosition, waitingTotal, absolutePosition - 1, 0 }
  end
end

for i = 1, 2 do
  local jobId = ARGV[i]
  local position = redis.call('LPOS', pausedKey, jobId)
  if position then
    local absolutePosition = redis.call('ZCARD', prioritizedKey)
      + redis.call('LLEN', waitKey) + position + 1
    return { absolutePosition, waitingTotal, absolutePosition - 1, 0 }
  end
end

for i = 1, 2 do
  if redis.call('LPOS', activeKey, ARGV[i]) then
    return { 0, waitingTotal, 0, 1 }
  end
end

return { 0, waitingTotal, 0, 0 }
`;

@Injectable()
export class BullMqQueueService implements IQueueProvider, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BullMqQueueService.name);
  public queue!: Queue<MediaSourceJobPayload>;

  constructor(
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    const connection = this.redis.getBullMqConnection();
    const concurrency = this.config.get<number>('queue.maxConcurrentJobs', 1);

    this.queue = new Queue<MediaSourceJobPayload>('media-jobs', { connection });
    this.queue.on('error', (err) => {
      this.logger.warn(`BullMQ Queue Redis connection event: ${err.message}`);
    });
    this.logger.log(`BullMQ Queue initialized (concurrency=${concurrency})`);
  }

  async onModuleDestroy() {
    await this.queue?.close();
  }

  resolveUserPriority(bypass: boolean): number {
    if (bypass) return 100;
    return this.config.get<number>('queue.defaultPriority', 10);
  }

  toBullPriority(userPriority: number, bypass: boolean): number {
    if (bypass) return 1;
    return 101 - userPriority;
  }

  async addDiscoverJob(jobId: string, bullPriority: number): Promise<void> {
    await this.queue.add(
      'discover',
      { type: 'discover', jobId },
      {
        jobId,
        priority: bullPriority,
        removeOnComplete: 100,
        removeOnFail: 50,
      },
    );
  }

  async addProcessJob(jobId: string, selectedIds: number[], bullPriority: number): Promise<void> {
    await this.queue.add(
      'process',
      { type: 'process', jobId, selectedIds },
      {
        jobId: `${jobId}-process`,
        priority: bullPriority,
        removeOnComplete: 100,
        removeOnFail: 50,
      },
    );
  }

  async getQueueStatus(jobId: string): Promise<QueueStatusResult> {
    const [position, waitingTotal, ahead, active] = (await this.redis.client.eval(
      QUEUE_STATUS_SCRIPT,
      4,
      this.queue.toKey('prioritized'),
      this.queue.toKey('wait'),
      this.queue.toKey('paused'),
      this.queue.toKey('active'),
      jobId,
      `${jobId}-process`,
    )) as number[];
    return {
      position: Number(position),
      waitingTotal: Number(waitingTotal),
      ahead: Number(ahead),
      isActive: Number(active) === 1,
    };
  }

  async getQueueMetrics(): Promise<QueueMetricsResult> {
    const counts = await this.queue.getJobCounts(
      'waiting',
      'active',
      'completed',
      'failed',
      'delayed',
      'prioritized',
    );
    return {
      waiting: (counts.waiting || 0) + (counts.prioritized || 0),
      active: counts.active || 0,
      completed: counts.completed || 0,
      failed: counts.failed || 0,
      delayed: counts.delayed || 0,
    };
  }
}
