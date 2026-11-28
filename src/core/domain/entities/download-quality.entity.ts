export type PlaybackType = 'video' | 'embed' | 'page';

export interface DownloadQuality {
  quality: string;
  downloadUrl: string;
  size: string;
  watchUrl?: string;
  watchPageUrl?: string;
  mediaType?: PlaybackType;
  streamReferer?: string;
}
