import type { MovieResult } from "./types";
import { env } from "../config/env";

const CINE_SUBZ_API = `${env.cinesubzApiBaseUrl}/api/movie/cinesubz`;
const CINESUBZ_HOST = "cinesubz.net";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim()
    : "";
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map(asString).filter(Boolean)
    : [];
}

function yearFromTitle(title: string): number | undefined {
  const match = title.match(/\b(18\d{2}|19\d{2}|20\d{2})\b/);

  return match ? Number(match[1]) : undefined;
}

function numericRating(value: unknown): string | undefined {
  const raw = asString(value);

  if (!raw) return undefined;

  const match = raw.match(/\d+(?:\.\d+)?/);

  return match ? match[0] : undefined;
}

function isAdult(value: JsonRecord): boolean {
  if (value.adult === true) return true;

  const genres = Array.isArray(value.genres)
    ? value.genres.map(entry =>
        typeof entry === "string"
          ? entry
          : asString(asRecord(entry).name)
      )
    : typeof value.genres === "string"
      ? [value.genres]
      : [];

  const labels = [
    asString(value.badge),
    asString(value.type),
    asString(value.ageRating),
    asString(value.certification),
    asString(value.contentRating),
    ...genres
  ]
    .filter(Boolean)
    .join(" ");

  return /(?:\badult\b|\b18\s*\+|\b18\s*plus\b|\bxxx\b|\br18\+?(?=\W|$)|\bnc[- ]?17\b|\berotic\b|\bporn(?:ographic)?\b)/i.test(labels);
}

function isCineSubzMovieUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase().replace(/^www\./, "");

    return (
      url.protocol === "https:" &&
      hostname === CINESUBZ_HOST &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.pathname.startsWith("/movies/")
    );
  } catch {
    return false;
  }
}

// Accept CineSubz resolver URLs without enforcing
// a specific resolver path structure.
function isCineSubzResolverUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase().replace(/^www\./, "");

    return (
      url.protocol === "https:" &&
      hostname === CINESUBZ_HOST &&
      !url.username &&
      !url.password &&
      !url.port
    );
  } catch {
    return false;
  }
}

// Read download options from supported CineSubz response structures.
function mapCineSubzDownloadLinks(
  info: JsonRecord,
  root: JsonRecord
): Array<{ label: string; url: string }> {
  const records: JsonRecord[] = [];
  const visited = new Set<JsonRecord>();

  function collect(record: JsonRecord, depth: number): void {
    if (visited.has(record) || depth > 3) return;

    visited.add(record);
    records.push(record);

    for (const key of ["data", "result", "info"]) {
      const nested = asRecord(record[key]);

      if (Object.keys(nested).length > 0) {
        collect(nested, depth + 1);
      }
    }
  }

  collect(root, 0);
  collect(info, 0);

  const rawLinks: unknown[] = [];

  for (const record of records) {
    for (const key of [
      "downloadLinks",
      "download_links",
      "downloads"
    ]) {
      const value = record[key];

      if (Array.isArray(value)) {
        rawLinks.push(...value);
      }
    }
  }

  const mapped = rawLinks.map((raw, index) => {
    const item = asRecord(raw);

    const url = asString(
      item.link || item.url || item.href
    );

    const label =
      asString(
        item.info ||
        item.quality ||
        item.label ||
        item.name
      ) || `Quality ${index + 1}`;

    return {
      label: label.slice(0, 160),
      url
    };
  });

  const validLinks = mapped
    .filter(item => item.url && isCineSubzResolverUrl(item.url))
    .filter((item, index, array) =>
      array.findIndex(other => other.url === item.url) === index
    )
    .slice(0, 8);

  console.info(
    `[CineSubz] Quality mapping: received=${rawLinks.length}, accepted=${validLinks.length}, rejected=${mapped.length - validLinks.length}`
  );

  return validLinks;
}

async function cinesubzRequest<T>(
  endpoint: string,
  params: Record<string, string>
): Promise<T> {
  if (!env.mochiApiKey) {
    throw new Error("MOCHI_API_KEY is not configured on the server.");
  }

  const url = new URL(`${CINE_SUBZ_API}/${endpoint}`);

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  url.searchParams.set("api_key", env.mochiApiKey);

  const response = await fetch(url, {
    headers: {
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) {
    throw new Error(
      `CineSubz API request failed (${response.status}).`
    );
  }

  const body = await response.json() as T;
  const record = asRecord(body);

  if (record.success === false) {
    throw new Error(
      asString(record.message) ||
      "CineSubz API returned an unsuccessful response."
    );
  }

  return body;
}

function mapCineSubzSearchItem(
  raw: unknown
): MovieResult | null {
  const item = asRecord(raw);

  if (isAdult(item)) return null;

  const title = asString(item.title);
  const sourceUrl = asString(item.url);

  if (!title || !isCineSubzMovieUrl(sourceUrl)) {
    return null;
  }

  const badge = asString(item.badge);

  return {
    id: sourceUrl,
    mediaType: "movie",
    title,
    year: Number(item.year) || yearFromTitle(title),
    rating: numericRating(item.rating),
    sourceBadge: badge || undefined,
    posterUrl: asString(item.image) || undefined,
    sourceUrl,
    sourceProvider: "cinesubz",
    overview: "Open this result to view movie details."
  };
}

function mapCineSubzInfo(
  raw: unknown,
  fallbackUrl: string
): MovieResult | null {
  const root = asRecord(raw);
  const data = asRecord(root.data);
  const info = Object.keys(data).length ? data : root;

  const title = asString(info.title || info.name);

  if (!title || isAdult(root) || isAdult(info)) {
    return null;
  }

  const castValue = info.cast;

  const cast = Array.isArray(castValue)
    ? castValue.map(entry => {
        if (typeof entry === "string") return entry;

        const person = asRecord(entry);

        return asString(person.name || person.actor);
      }).filter(Boolean)
    : [];

  const duration = asString(info.duration);
  const runtimeMatch = duration.match(/\d+/);

  const genres = Array.isArray(info.genres)
    ? info.genres.map(entry =>
        typeof entry === "string"
          ? entry
          : asString(asRecord(entry).name)
      ).filter(Boolean)
    : [];

  const downloadLinks = mapCineSubzDownloadLinks(info, root);

  console.info(
    `[CineSubz] Details mapped: titleAvailable=${Boolean(title)}, qualities=${downloadLinks.length}`
  );

  return {
    id: fallbackUrl,
    mediaType: "movie",
    title,
    year: Number(info.year) || yearFromTitle(title),
    overview: asString(info.description),
    rating: numericRating(info.rating),
    ageRating: asString(
      info.ageRating || info.certification
    ) || undefined,
    sourceBadge: asString(info.quality) || undefined,
    sourceUrl: fallbackUrl,
    sourceProvider: "cinesubz",
    runtime: runtimeMatch
      ? Number(runtimeMatch[0])
      : undefined,
    genres,
    imdbId: asString(info.imdbId) || undefined,
    posterUrl: asString(info.poster || info.image) || undefined,
    countries: asStringArray(
      info.country ? [info.country] : info.countries
    ),
    directors: asStringArray(
      info.director ? [info.director] : info.directors
    ),
    cast,
    subtitleBy: asString(info.subtitleBy) || undefined,
    downloadLinks
  };
}

export const mediaProvider = {
  async search(query: string, page = 1): Promise<MovieResult[]> {
    const clean = query.trim();
    if (!clean || clean.length > 100 || !Number.isInteger(page) || page < 1 || page > 50) return [];
    const response = await cinesubzRequest<unknown>("search", { q: clean, filter: "movie", page: String(page) });
    const root = asRecord(response);
    const data = asRecord(root.data);
    const rawMovies = Array.isArray(data.movies) ? data.movies : [];
    return rawMovies.map(mapCineSubzSearchItem).filter((movie): movie is MovieResult => Boolean(movie));
  },

  async getDetails(movieUrl: string): Promise<MovieResult | null> {
    if (!isCineSubzMovieUrl(movieUrl)) return null;
    const response = await cinesubzRequest<unknown>("info", { url: movieUrl });
    return mapCineSubzInfo(response, movieUrl);
  },

  async getAuthorizedLinks(movieUrl: string): Promise<Array<{ label: string; url: string }>> {
    if (!isCineSubzMovieUrl(movieUrl)) return [];
    const response = await cinesubzRequest<unknown>("info", { url: movieUrl });
    const root = asRecord(response);
    const data = asRecord(root.data);
    const info = Object.keys(data).length ? data : root;
    if (isAdult(root) || isAdult(info)) return [];
    return mapCineSubzDownloadLinks(info, root);
  },

  // Resolve the selected quality immediately before delivery.
  async resolveDownloadLink(
    movieUrl: string,
    resolverUrl: string,
    qualityLabel: string
  ): Promise<Array<{ label: string; url: string }>> {
    if (!isCineSubzMovieUrl(movieUrl) || !isCineSubzResolverUrl(resolverUrl)) {
      throw new Error("Invalid CineSubz movie or quality link.");
    }

    const requestedQuality = qualityLabel.toLowerCase().match(/\b(360|480|720|1080)p?\b/)?.[1];
    if (!requestedQuality) {
      throw new Error("Unsupported movie quality. Choose 360p, 480p, 720p, or 1080p.");
    }

    // Re-fetch CineSubz's current options so a stale or substituted resolver
    // URL cannot be used for a different movie or quality.
    const currentOptions = await this.getAuthorizedLinks(movieUrl);
    const selectedOption = currentOptions.find(option => option.url === resolverUrl);
    const selectedQuality = selectedOption?.label.toLowerCase().match(/\b(360|480|720|1080)p?\b/)?.[1];
    if (!selectedOption || selectedQuality !== requestedQuality) {
      throw new Error("The selected CineSubz resolver no longer matches this movie and quality. Search again and select the quality again.");
    }

    const response = await cinesubzRequest<unknown>(
      "download",
      {
        url: resolverUrl,
        type: "movie"
      }
    );

    const root = asRecord(response);
    const data = asRecord(root.data);

    if (data.success === false) {
      throw new Error(
        asString(data.message) ||
        "CineSubz could not resolve this quality."
      );
    }

    const rawLinks = Array.isArray(data.dl_links)
      ? data.dl_links
      : Array.isArray(data.downloadLinks)
        ? data.downloadLinks
        : [];

    const resolved = rawLinks
      .map(raw => {
        const item = asRecord(raw);

        if (
          asString(item.type).toLowerCase() !== "direct"
        ) {
          return null;
        }

        const url = asString(item.url);

        return {
          label: qualityLabel.slice(0, 180),
          url
        };
      })
      .filter(
        (
          item
        ): item is { label: string; url: string } => {
          if (!item) return false;

          try {
            const parsed = new URL(item.url);

            return (
              parsed.protocol === "https:" &&
              !parsed.username &&
              !parsed.password &&
              parsed.hostname.toLowerCase().endsWith(
                ".r2.cloudflarestorage.com"
              )
            );
          } catch {
            return false;
          }
        }
      )
      .filter((item, index, array) =>
        array.findIndex(other => other.url === item.url) === index
      )
      .slice(0, 8);

    if (!resolved.length) {
      throw new Error(
        "CineSubz did not return a direct media URL for this quality."
      );
    }

    console.info(
      `[CineSubz] Direct links resolved: count=${resolved.length}`
    );

    return resolved;
  }
};
