import AsyncStorage from "@react-native-async-storage/async-storage";
import { Reflection } from "@/types";
import { supabase } from "@/lib/supabase";

/**
 * Daily Reflections: the whole year is kept on the device.
 *
 * All 366 readings (~460 KB) are downloaded in one request and saved to
 * AsyncStorage. Every read comes from that cache first, so Today, the reader
 * and onboarding show the real reading with a poor or no connection, and a
 * failed request can't swap in the placeholder.
 *
 *  - Cache hit: returned right away. If the cache is more than a week old it
 *    is refreshed in the background (edits made in Supabase still arrive).
 *  - Cache miss (first run, before the year has downloaded): fetch the one
 *    day (small, with retries), add it to the cache, and start the full-year
 *    download in the background.
 *  - Only when there's no cache AND no network does the generic placeholder
 *    come back, flagged `isFallback` so callers retry.
 *
 * Readings are keyed by month and day ("12-11"), not day of year. The table
 * stores Feb 29 as day 366 and Mar 1 as day 60, so a day-of-year lookup was
 * one day off from Feb 29 onward in leap years.
 */

const CACHE_KEY = "daily-reflections-v1";
const REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_FAILED_REFRESH_MS = 60 * 1000;

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

type ReflectionCache = { fetchedAt: number; byDay: Record<string, Reflection> };

let memCache: ReflectionCache | null = null;
let loadPromise: Promise<ReflectionCache | null> | null = null;
let refreshPromise: Promise<boolean> | null = null;
let lastFailedRefresh = 0;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

// "12-11" for the local calendar date.
function monthDayKey(date: Date): string {
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

// "December 11" -> "12-11"; null if the row's label isn't in that shape.
function displayToKey(display: string | null | undefined): string | null {
  const m = /^([A-Za-z]+) (\d{1,2})$/.exec((display ?? "").trim());
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]);
  if (month < 0) return null;
  return `${pad2(month + 1)}-${pad2(Number(m[2]))}`;
}

function rowToReflection(row: any): Reflection {
  return {
    date: row.date_display || `Day ${row.day_of_year}`,
    title: row.title,
    quote: row.quote,
    source: row.source,
    reflection: row.reflection,
    thought: row.meditation || row.thought, // meditation field, fallback to thought
    homeQuote: row.home_quote || undefined,
  };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function loadCache(): Promise<ReflectionCache | null> {
  if (memCache) return memCache;
  if (!loadPromise) {
    loadPromise = AsyncStorage.getItem(CACHE_KEY)
      .then((raw) => {
        if (!raw) return memCache;
        const parsed = JSON.parse(raw) as ReflectionCache;
        if (!parsed?.byDay || typeof parsed.fetchedAt !== "number") return memCache;
        // A day fetched on its own may already be in memory: keep it.
        memCache = memCache
          ? { fetchedAt: parsed.fetchedAt, byDay: { ...parsed.byDay, ...memCache.byDay } }
          : parsed;
        return memCache;
      })
      .catch((e) => {
        console.error("[reflections] cache read failed", e);
        return memCache;
      });
  }
  return loadPromise;
}

async function saveCache(cache: ReflectionCache): Promise<void> {
  memCache = cache;
  try {
    await AsyncStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch (e) {
    console.error("[reflections] cache write failed", e);
  }
}

/**
 * Download the whole year into the cache. Concurrent calls share one request;
 * after a failure it waits a minute before trying again. Resolves true when
 * the cache was refreshed.
 */
export function refreshReflectionCache(): Promise<boolean> {
  if (refreshPromise) return refreshPromise;
  if (Date.now() - lastFailedRefresh < RETRY_FAILED_REFRESH_MS) return Promise.resolve(false);
  refreshPromise = (async () => {
    try {
      const { data, error } = await supabase
        .from("daily_reflections")
        .select("*")
        .order("day_of_year", { ascending: true });
      if (error) throw error;
      const byDay: Record<string, Reflection> = {};
      for (const row of data ?? []) {
        const key = displayToKey(row.date_display);
        if (key) byDay[key] = rowToReflection(row);
      }
      // A partial answer would hide days we already have: keep the old cache.
      if (Object.keys(byDay).length < 365) throw new Error(`only ${Object.keys(byDay).length} readings`);
      await saveCache({ fetchedAt: Date.now(), byDay });
      return true;
    } catch (e) {
      lastFailedRefresh = Date.now();
      console.error("[reflections] full refresh failed", e);
      return false;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

// One day straight from Supabase, with retries for transient failures
// (cold-launch network, edge-gateway 502 bursts).
async function fetchOneDay(date: Date): Promise<Reflection | null> {
  const display = `${MONTHS[date.getMonth()]} ${pad2(date.getDate())}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(600 * attempt);
    const { data, error } = await supabase
      .from("daily_reflections")
      .select("*")
      .eq("date_display", display)
      .maybeSingle();
    if (!error && data) return rowToReflection(data);
    if (!error && !data) return null; // no such row: retrying won't help
    console.error(`[reflections] fetch ${display} failed (attempt ${attempt + 1})`, error);
  }
  return null;
}

function placeholder(date: Date): Reflection {
  return {
    date: monthDayKey(date),
    title: "ONE DAY AT A TIME",
    quote: "Just for today I will try to live through this day only, and not tackle my whole life problem at once.",
    source: "JUST FOR TODAY",
    reflection: "This simple prayer reminds us that recovery happens one day at a time. We don't have to solve all our problems today, we just need to stay sober today. When we focus on just today, the overwhelming nature of 'forever' becomes manageable.",
    thought: "Today is the only day I have. I will make the most of it by staying present and working my program.",
    isFallback: true,
  };
}

// The reading for a date: from the on-device cache when possible.
export async function getReflectionForDate(date: Date): Promise<Reflection> {
  const key = monthDayKey(date);
  const cache = await loadCache();

  const hit = cache?.byDay[key];
  if (hit) {
    if (Date.now() - cache!.fetchedAt > REFRESH_AFTER_MS) refreshReflectionCache().catch(() => {});
    return hit;
  }

  // Not cached yet: start the full-year download, and get this day on its own
  // so the screen doesn't wait for the whole year.
  const full = refreshReflectionCache();
  const one = await fetchOneDay(date);
  if (one) {
    const current = memCache ?? { fetchedAt: 0, byDay: {} };
    if (!current.byDay[key]) {
      // fetchedAt 0 keeps a one-day cache "stale", so the full download is retried.
      saveCache({ fetchedAt: current.fetchedAt, byDay: { ...current.byDay, [key]: one } }).catch(() => {});
    }
    return one;
  }

  // The single fetch failed; the full download may still have landed.
  if (await full) {
    const fromFull = memCache?.byDay[key];
    if (fromFull) return fromFull;
  }

  console.error(`[reflections] no reading for ${key}; showing the placeholder`);
  return placeholder(date);
}

// Today's reading.
export async function getTodaysReflection(): Promise<Reflection> {
  return getReflectionForDate(new Date());
}

// Start loading the cache (and refresh it if it's missing, partial or old)
// without waiting. Called at app start so the year is on the device before
// it's needed.
export function warmReflectionCache(): void {
  loadCache()
    .then((cache) => {
      if (!cache || Date.now() - cache.fetchedAt > REFRESH_AFTER_MS || Object.keys(cache.byDay).length < 365) {
        return refreshReflectionCache();
      }
    })
    .catch(() => {});
}

// Every reading in calendar order (for potential future use).
export async function getAllReflections(): Promise<Reflection[]> {
  let cache = await loadCache();
  if (!cache || Object.keys(cache.byDay).length < 365) {
    await refreshReflectionCache();
    cache = memCache;
  }
  if (!cache) return [];
  return Object.keys(cache.byDay).sort().map((k) => cache!.byDay[k]);
}
