export interface MovieResult {
  id: string;
  mediaType?: "movie";
  title: string;
  year?: number;
  overview?: string;
  rating?: string;
  ageRating?: string;
  sourceBadge?: string;
  sourceProvider?: "cinesubz";
  sourceUrl?: string;
  posterUrl?: string;
  runtime?: number;
  genres?: string[];
  imdbId?: string;
  countries?: string[];
  directors?: string[];
  cast?: string[];
  subtitleBy?: string;
  downloadLinks?: Array<{ label: string; url: string }>;
}
