export interface MemoryStrength {
  detail: number;
  importance: number;
  emotion: number;
  consolidation: number;
  createdAt: number;
  evaluatedAt: number;
  lastRehearsedAt: number;
}
export function projectMemory(
  memory: MemoryStrength,
  now: number,
  interference = 0,
): MemoryStrength {
  const days = Math.max(0, now - memory.evaluatedAt) / 86_400_000;
  const rate =
    0.12 *
    (1 - 0.55 * Math.abs(memory.emotion)) *
    (1 - 0.65 * memory.consolidation) *
    (1 + 0.9 * interference);
  return {
    ...memory,
    detail: memory.detail * Math.exp(-Math.max(0.005, rate) * days),
    importance: memory.importance * Math.exp(-0.002 * days),
    emotion: memory.emotion * 2 ** (-days / 10),
    evaluatedAt: Math.max(now, memory.evaluatedAt),
  };
}
export function rehearseMemory(memory: MemoryStrength, now: number): MemoryStrength {
  const current = projectMemory(memory, now);
  if (now - memory.lastRehearsedAt < 180 * 60_000) return current;
  return {
    ...current,
    consolidation: Math.min(1, current.consolidation + 0.15 * (1 - current.consolidation)),
    lastRehearsedAt: now,
  };
}
