const limitPerMinute = 600;
const minuteMs = 60_000;
const maxKeys = 4_096;

/** 로컬 대체는 Worker 바인딩과 같은 limit 인터페이스를 제공합니다. */
export function createMemoryRateLimiter(clock = Date.now) {
  const counts = new Map();
  let nextSweepAt = 0;
  return {
    async limit({ key }) {
      const now = clock();
      if (now >= nextSweepAt) {
        for (const [id, entry] of counts) {
          if (entry.expiresAt <= now) counts.delete(id);
        }
        nextSweepAt = now + minuteMs;
      }
      const entry = counts.get(key);
      if (entry && entry.expiresAt > now) {
        if (entry.count >= limitPerMinute) return { success: false };
        entry.count += 1;
        return { success: true };
      }
      if (!entry && counts.size >= maxKeys) return { success: false };
      counts.set(key, { count: 1, expiresAt: now + minuteMs });
      return { success: true };
    },
  };
}
