export type MediaSearchType = 'all' | 'movies' | 'series' | 'episodes';
export type MediaCandidateKind = 'movie' | 'series' | 'episode';

export interface SearchCandidate {
  id: number;
  title: string;
  image: string;
  url: string;
  kind?: MediaCandidateKind;
}
