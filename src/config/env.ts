function value(name: string, fallback = ""): string {
  return (process.env[name] || fallback).trim();
}
export const env = {
  supabaseUrl: value("SUPABASE_URL"),
  supabaseServiceRoleKey: value("SUPABASE_SERVICE_ROLE_KEY"),
  sessionSecret: value("SESSION_SECRET"),
  sessionId: value("SESSION_ID", "jarvis-primary"),
  mochiApiKey: value("MOCHI_API_KEY"),
  cinesubzApiBaseUrl: value("CINESUBZ_API_BASE_URL", "https://mochi-apis.koyeb.app").replace(/\/+$/, ""),
};
