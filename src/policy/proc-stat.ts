/** Linux process facts, shared by the gate and its in-worker client. */
import fs from 'node:fs';

export function readProcStat(pid: number): { state: string; ppid: number; startTime: string } | null {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(')');
    if (close < 0) return null;
    const fields = raw.slice(close + 2).split(' ');
    const state = fields[0] ?? '';
    const ppid = Number(fields[1]);
    const startTime = fields[19] ?? '';
    if (!state || !Number.isInteger(ppid) || !startTime) return null;
    return { state, ppid, startTime };
  } catch {
    return null;
  }
}
