import { Injectable } from '@nestjs/common';
import { Movie } from '../../core/domain/entities/movie.entity';
import { Series } from '../../core/domain/entities/series.entity';
import { MediaSearchType, SearchCandidate } from '../../core/domain/entities/search-candidate.entity';
import {
  IScraperService,
  ItemCompleteCallback,
  ProgressCallback,
  EpisodeCompleteCallback,
} from '../../core/interfaces/scraper.interface';
import { MediaSourceSearchService } from './media-source-search.service';
import { MediaSourceMediaService } from './media-source-content.service';
import { MediaSourceImageProxyService } from './media-image-proxy.service';
import { LegacyResponseFormatter } from './legacy-response-formatter.service';

@Injectable()
export class MediaSourceHtmlScraperService implements IScraperService {
  constructor(
    private readonly searchService: MediaSourceSearchService,
    private readonly mediaService: MediaSourceMediaService,
    private readonly imageProxyService: MediaSourceImageProxyService,
    private readonly responseFormatter: LegacyResponseFormatter,
  ) {}

  async discoverCandidates(
    search: string,
    signal?: AbortSignal,
    onProgress?: ProgressCallback,
    searchType: MediaSearchType = 'all',
  ): Promise<SearchCandidate[]> {
    return this.searchService.discoverCandidates(search, signal, onProgress, searchType);
  }

  async processCandidates(
    candidates: SearchCandidate[],
    signal?: AbortSignal,
    onProgress?: ProgressCallback,
    onItemComplete?: ItemCompleteCallback,
    onEpisodeComplete?: EpisodeCompleteCallback,
  ): Promise<{ movies: Movie[]; series: Series[] }> {
    return this.mediaService.processCandidates(
      candidates,
      signal,
      onProgress,
      onItemComplete,
      onEpisodeComplete,
    );
  }

  async fetchProxiedImage(
    url: string,
  ): Promise<{ buffer: Buffer; contentType: string }> {
    return this.imageProxyService.fetchProxiedImage(url);
  }

  buildLegacyResponse(movies: Movie[], series: Series[]): any[] {
    return this.responseFormatter.format(movies, series);
  }
}
