/**
 * Time utilities for race tracking scheduler
 * All times are in server time (UTC)
 */

/**
 * Get current server time formatted for display
 */
export function getServerTimeDisplay(): string {
  const now = new Date();
  const time = now.toTimeString().split(' ')[0]; // HH:MM:SS
  const date = now.toISOString().split('T')[0]; // YYYY-MM-DD

  return `**${time}** on ${date} (Server Time)`;
}

/**
 * Get Discord timestamp for current time
 */
export function getCurrentTimestamp(): string {
  const unix = Math.floor(Date.now() / 1000);
  return `<t:${unix}:T>`; // Shows in user's local timezone automatically
}

export function getRelativeTimestamp(date: Date): string {
  const unix = Math.floor(date.getTime() / 1000);
  return `<t:${unix}:R>`; // Relative time (e.g., "in 5 minutes", "2 hours ago")
}
export function getNextDayRelativeTimestamp(date: Date): string {
  const unix = Math.floor(date.getTime() / 1000) + 86400;
  return `<t:${unix}:R>`; // Relative time (e.g., "in 5 minutes", "2 hours ago")
}

/**
 * Format time input (HH:MM or HH:MM:SS) to database format
 */
export function parseTimeInput(input: string): { hour: number; minute: number; formatted: string } | null {
  const patterns = [
    /^(\d{1,2}):(\d{2})$/, // "10:00"
    /^(\d{1,2}):(\d{2}):(\d{2})$/, // "10:00:00"
  ];

  for (const pattern of patterns) {
    const match = input.match(pattern);
    if (match) {
      const hour = parseInt(match[1]);
      const minute = parseInt(match[2]);

      // Validate
      if (hour >= 0 && hour < 24 && minute >= 0 && minute < 60) {
        const formatted = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`;
        return { hour, minute, formatted };
      }
    }
  }

  return null;
}

/**
 * Format time for display (no AM/PM, just 24-hour)
 */
export function formatTime24(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}
