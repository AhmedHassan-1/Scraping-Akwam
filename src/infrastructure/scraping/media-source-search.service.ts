import { Injectable, Logger } from '@nestjs/common';
import { SearchCandidate } from '../../core/domain/entities/search-candidate.entity';
import { ProgressCallback } from '../../core/interfaces/scraper.interface';
import { MediaSourceHttpClient } from './media-source-http-client.service';
import { MediaSearchType, SearchPageParser } from './parsers/search-page.parser';

@Injectable()
export class MediaSourceSearchService {
  private readonly logger = new Logger(MediaSourceSearchService.name);

  constructor(private readonly httpClient: MediaSourceHttpClient) {}

  async discoverCandidates(
    search: string,
    signal?: AbortSignal,
    onProgress?: ProgressCallback,
    searchType: MediaSearchType = 'all',
  ): Promise<SearchCandidate[]> {
    onProgress?.({
      phase: 'discover',
      message: 'جاري البحث في MySeed...',
      current: 0,
      total: 1,
    });

    const searchUrl = new URL('/find/', this.httpClient.siteOrigin);
    searchUrl.searchParams.set('word', search);
    if (searchType !== 'all') searchUrl.searchParams.set('type', searchType);
    const response = await this.httpClient.get(searchUrl.toString(), { signal });

    const candidates = SearchPageParser.parse(
      Buffer.from(response.data),
      this.httpClient.siteOrigin,
      searchType,
    );

    onProgress?.({
      phase: 'discover',
      message: `تم العثور على ${candidates.length} نتيجة`,
      current: 1,
      total: 1,
    });

    return candidates;
  }
}
