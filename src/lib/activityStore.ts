import { useSyncExternalStore } from "react";
import type { PageId } from "./types";

export type ActivityTaskKind =
  | "move_to_locked"
  | "unlock_from_locked"
  | "trash"
  | "restore_trash"
  | "restore_all_trash"
  | "delete_permanent"
  | "empty_trash"
  | "favorite"
  | "archive"
  | "album_add"
  | "album_remove"
  | "download"
  | "copy_image"
  | "sync_library"
  | "sync_locked"
  | "probe_locked"
  | "smart_reclaim_locked"
  | "recover_relock"
  | "clear_cache"
  | "move_cache"
  | "duplicates"
  | "takeout"
  | "reclaim_job"
  | "upload_queue";

export interface ActivityTask {
  id: string;
  kind: ActivityTaskKind;
  status: "running" | "done" | "error";
  count?: number;
  labelExtra?: string;
  percent?: number | null;
  detail?: string;
  error?: string;
  targetPage?: PageId;
  stoppable?: boolean;
  startedAt: number;
  finishedAt?: number;
}

export interface StartActivityOpts {
  id?: string;
  kind: ActivityTaskKind;
  count?: number;
  labelExtra?: string;
  percent?: number | null;
  detail?: string;
  targetPage?: PageId;
  stoppable?: boolean;
}

const MAX_FINISHED_TASKS = 8;
let seq = 1;
let tasks: ActivityTask[] = [];
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore subscriber failure
    }
  });
}

function pruneFinished(list: ActivityTask[]): ActivityTask[] {
  const running = list.filter((t) => t.status === "running");
  const finished = list
    .filter((t) => t.status !== "running")
    .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
    .slice(0, MAX_FINISHED_TASKS);
  return [...running, ...finished];
}

export const activityStore = {
  getSnapshot(): ActivityTask[] {
    return tasks;
  },

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  start(opts: StartActivityOpts): string {
    const id = opts.id ?? `act_${Date.now()}_${seq++}`;
    const now = Date.now();
    const existing = tasks.find((t) => t.id === id);
    const nextTask: ActivityTask = {
      id,
      kind: opts.kind,
      status: "running",
      count: opts.count,
      labelExtra: opts.labelExtra,
      percent: opts.percent ?? null,
      detail: opts.detail,
      error: undefined,
      targetPage: opts.targetPage,
      stoppable: opts.stoppable,
      startedAt: existing?.status === "running" ? existing.startedAt : now,
      finishedAt: undefined,
    };
    const rest = tasks.filter((t) => t.id !== id);
    tasks = pruneFinished([nextTask, ...rest]);
    emit();
    return id;
  },

  update(id: string, patch: Partial<Omit<ActivityTask, "id">>): void {
    let changed = false;
    tasks = tasks.map((t) => {
      if (t.id !== id) return t;
      changed = true;
      return { ...t, ...patch };
    });
    if (changed) emit();
  },

  finish(id: string, detail?: string): void {
    let changed = false;
    const now = Date.now();
    tasks = pruneFinished(
      tasks.map((t) => {
        if (t.id !== id) return t;
        changed = true;
        return {
          ...t,
          status: "done",
          percent: 100,
          detail: detail ?? t.detail,
          error: undefined,
          stoppable: false,
          finishedAt: now,
        };
      })
    );
    if (changed) emit();
  },

  fail(id: string, err: unknown): void {
    let changed = false;
    const now = Date.now();
    const msg = err instanceof Error ? err.message : String(err);
    tasks = pruneFinished(
      tasks.map((t) => {
        if (t.id !== id) return t;
        changed = true;
        return {
          ...t,
          status: "error",
          error: msg,
          stoppable: false,
          finishedAt: now,
        };
      })
    );
    if (changed) emit();
  },

  dismiss(id: string): void {
    const next = tasks.filter((t) => t.id !== id);
    if (next.length !== tasks.length) {
      tasks = next;
      emit();
    }
  },

  clearFinished(): void {
    const next = tasks.filter((t) => t.status === "running");
    if (next.length !== tasks.length) {
      tasks = next;
      emit();
    }
  },
};

export async function trackActivity<T>(
  opts: StartActivityOpts,
  fn: (id: string) => Promise<T>,
  doneDetail?: (res: T) => string | undefined
): Promise<T> {
  const id = activityStore.start(opts);
  try {
    const res = await fn(id);
    activityStore.finish(id, doneDetail ? doneDetail(res) : undefined);
    return res;
  } catch (e) {
    activityStore.fail(id, e);
    throw e;
  }
}

export function useActivityTasks(): ActivityTask[] {
  return useSyncExternalStore(activityStore.subscribe, activityStore.getSnapshot);
}
