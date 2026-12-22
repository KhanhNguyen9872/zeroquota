export function PageRouteSkeleton() {
  return (
    <div className="h-full overflow-hidden p-4 sm:p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 rounded-xl zq-skeleton" />
          <div className="space-y-2">
            <div className="h-4 w-36 rounded zq-skeleton" />
            <div className="h-3 w-56 rounded zq-skeleton" />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="h-8 w-24 rounded-lg zq-skeleton" />
          <div className="h-8 w-28 rounded-lg zq-skeleton" />
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className="rounded-2xl border border-zinc-800/70 bg-zinc-950/60 p-4 space-y-2.5"
          >
            <div className="h-3 w-24 rounded zq-skeleton" />
            <div className="h-6 w-32 rounded zq-skeleton" />
            <div className="h-2 w-full rounded-full zq-skeleton" />
          </div>
        ))}
      </div>
      <div className="rounded-2xl border border-zinc-800/70 bg-zinc-950/60 p-4 space-y-3">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="flex items-center gap-3">
            <div className="h-10 w-10 shrink-0 rounded-lg zq-skeleton" />
            <div className="flex-1 space-y-1.5">
              <div className="h-3 w-2/5 rounded zq-skeleton" />
              <div className="h-2.5 w-1/4 rounded zq-skeleton" />
            </div>
            <div className="h-5 w-16 rounded-full zq-skeleton" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function ReclaimerRowsSkeleton({ rows = 7 }: { rows?: number }) {
  return (
    <div className="divide-y divide-zinc-800/70">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div className="h-4 w-4 shrink-0 rounded zq-skeleton" />
            <div className="h-9 w-9 shrink-0 rounded-lg zq-skeleton" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="h-3 w-44 max-w-[65%] rounded zq-skeleton" />
              <div className="h-2.5 w-28 max-w-[45%] rounded zq-skeleton" />
            </div>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <div className="hidden sm:block h-3 w-14 rounded zq-skeleton" />
            <div className="h-5 w-16 rounded-md zq-skeleton" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function ReclaimerJobsListSkeleton({ count = 3 }: { count?: number }) {
  return (
    <div className="space-y-2">
      {Array.from({ length: count }).map((_, i) => (
        <div
          key={i}
          className="rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3 space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="h-3.5 w-24 rounded zq-skeleton" />
            <div className="h-3 w-14 rounded zq-skeleton" />
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="h-2.5 w-20 rounded zq-skeleton" />
            <div className="h-2.5 w-24 rounded zq-skeleton" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function DuplicateGroupsSkeleton({ groups = 4 }: { groups?: number }) {
  return (
    <div className="space-y-3 pt-1">
      {Array.from({ length: groups }).map((_, gIdx) => (
        <div
          key={gIdx}
          className="rounded-2xl border border-zinc-800/70 bg-zinc-950/70 p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="h-5 w-24 rounded-full zq-skeleton" />
              <div className="h-3.5 w-32 rounded zq-skeleton" />
            </div>
            <div className="h-4 w-20 rounded zq-skeleton" />
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
            {[0, 1, 2].map((cIdx) => (
              <div key={cIdx} className="space-y-1.5">
                <div className="aspect-square rounded-xl zq-skeleton" />
                <div className="h-2.5 w-3/4 rounded zq-skeleton" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

export function ListRowsSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="space-y-2">
      {Array.from({ length: rows }).map((_, i) => (
        <div
          key={i}
          className="flex items-center justify-between gap-3 rounded-xl border border-zinc-800/70 bg-zinc-900/40 px-3.5 py-3"
        >
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div className="h-8 w-8 shrink-0 rounded-lg zq-skeleton" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="h-3 w-48 max-w-[70%] rounded zq-skeleton" />
              <div className="h-2.5 w-32 max-w-[50%] rounded zq-skeleton" />
            </div>
          </div>
          <div className="h-6 w-16 shrink-0 rounded-lg zq-skeleton" />
        </div>
      ))}
    </div>
  );
}

export function SettingsPageSkeleton() {
  return (
    <div className="h-full overflow-hidden p-4 sm:p-6 space-y-4 sm:space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-zinc-800/70 bg-zinc-900/50 p-4 sm:p-5">
        <div className="flex items-center gap-3">
          <div className="h-9 w-9 sm:h-10 sm:w-10 rounded-xl zq-skeleton" />
          <div className="space-y-2">
            <div className="h-4 w-32 rounded zq-skeleton" />
            <div className="h-3 w-64 max-w-[60vw] rounded zq-skeleton" />
          </div>
        </div>
        <div className="h-8 w-24 rounded-xl zq-skeleton" />
      </div>
      {[0, 1, 2].map((card) => (
        <div
          key={card}
          className="rounded-2xl border border-zinc-800/70 bg-zinc-950 p-5 space-y-3"
        >
          <div className="h-4 w-44 rounded zq-skeleton" />
          <div className="space-y-2.5 pt-1">
            {[0, 1, 2].map((row) => (
              <div key={row} className="flex items-center justify-between gap-4 py-1.5">
                <div className="space-y-1.5 flex-1">
                  <div className="h-3.5 w-48 rounded zq-skeleton" />
                  <div className="h-2.5 w-72 max-w-[80%] rounded zq-skeleton" />
                </div>
                <div className="h-6 w-11 rounded-full zq-skeleton" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
