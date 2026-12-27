import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useColumnVisibility } from "@refref/ui/hooks/use-column-visibility";
import { useIsWorkspaceAdmin } from "@refref/ui/hooks/use-workspace-admin";
import { useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import type { ConsoleOperation, ConsoleRequest, ConsoleResponse } from "@refref/api-contracts/apps/v1";
import { Button } from "@refref/ui/components/ui/button";
import { consoleClient, usePartnerPrograms, useUrlWorkspaceId } from "../../lib/console";
import { ConsoleError } from "../../lib/console-client";
import { formatPartnerAmount, tr } from "../../lib/partner-language";

export interface DirectorySearch {
  directory?: "native" | "partner";
  page?: number;
  size?: number;
  order?: string;
  direction?: "asc" | "desc";
  filters?: Record<string, string>;
  detail?: string;
}
export interface DirectoryProps {
  projectId: string;
  userId: string;
  search: DirectorySearch;
  change: (next: DirectorySearch) => void;
}
const sizes = [10, 20, 30, 40, 50];
// Search text can identify a person. Keep it in the form and the POST body,
// never in a route, share link, or subsequent browser history entry.
const publicFields: Record<string, true> = {
  kind: true, createdAt: true, status: true, eventType: true, programId: true, referralId: true, definitionId: true,
  currency: true, benefitKind: true, fulfillmentStatus: true, rewardType: true, participantId: true, eventId: true, group: true,
};
export function directorySearch(raw: Record<string, unknown>): DirectorySearch {
  const { directory, page, size, order, direction, filters, detail } = raw;
  if (directory !== "native" && directory !== "partner") return {};
  const safe = filters && typeof filters === "object" ? Object.fromEntries(Object.entries(filters)
    .filter(([key, value]) => Object.hasOwn(publicFields, key) && typeof value === "string" && value.length > 0 && value.length <= 512)) : {};
  return { directory,
    ...(typeof page === "number" && Number.isInteger(page) && page > 0 && page <= 2_147_483_647 && { page }),
    ...(typeof size === "number" && sizes.includes(size) && { size }),
    ...(typeof order === "string" && { order }),
    ...((direction === "asc" || direction === "desc") && { direction }),
    ...(Object.keys(safe).length && { filters: safe }),
    ...(typeof detail === "string" && detail && { detail }),
  };
}

export function partnerMoney(amount: bigint | null, currency: string | null) {
  if (amount === null) return "—";
  return currency && /^[A-Z]{3}$/.test(currency) ? `${formatPartnerAmount(amount, currency)} ${currency}`
    : `${amount} ${tr("мин. ед.", "minor units")} ${currency ?? ""}`;
}

export const inputStyle = "block h-8 w-full min-w-0 rounded-md border bg-background px-2 text-sm";
export const linkStyle = "text-left underline underline-offset-4 [overflow-wrap:anywhere]";
export function DirectoryNav({ search, change, single = false }: Pick<DirectoryProps, "search" | "change"> & { single?: boolean }) {
  const { projectId } = useParams({ strict: false });
  const partnerPrograms = usePartnerPrograms(projectId);
  return <nav className="flex flex-wrap gap-2" aria-label={tr("Выбор истории", "History view")}>
    <Button size="sm" variant="outline" onClick={() => change({})}>{tr("Обзор", "Overview")}</Button>
    <Button size="sm" variant={search.directory === "native" ? "default" : "outline"}
      onClick={() => change({ directory: "native" })}>{single ? tr("Все записи", "All records") : tr("Все записи Core", "All Core records")}</Button>
    {!single && (partnerPrograms || search.directory === "partner") && <Button size="sm" variant={search.directory === "partner" ? "default" : "outline"}
      onClick={() => change({ directory: "partner" })}>{tr("Партнёрские записи", "Partner records")}</Button>}
  </nav>;
}

// Drop the mounted rows, outstanding reads and private search terms together.
// A refused request can only be retried from a fresh, empty form.
const AccessFailure = createContext<((error: ConsoleError) => void) | null>(null);
export function DirectoryAccess({ children }: { children: ReactNode }) {
  const role = useIsWorkspaceAdmin();
  const [failure, setFailure] = useState<ConsoleError>();
  if (failure) return <div role="alert" className="space-x-2">
    <span>{failure.message}</span>
    <Button size="sm" variant="outline" onClick={() => setFailure(undefined)}>{tr("Повторить", "Retry")}</Button>
  </div>;
  if (role === undefined) return <p role="status">{tr("Проверяем доступ…", "Checking access…")}</p>;
  return <AccessFailure.Provider key={String(role)} value={setFailure}>{children}</AccessFailure.Provider>;
}

type QueryState = { error: Error | null; isPending: boolean; refetch: () => Promise<unknown> };
export function ReadState({ query }: { query: QueryState }) {
  const denied = useContext(AccessFailure);
  useEffect(() => {
    if (query.error instanceof ConsoleError && [401, 403].includes(query.error.status)) denied?.(query.error);
  }, [denied, query.error]);
  if (query.error) return <div role="alert" className="space-x-2 text-sm">
    <span>{query.error.message}</span><Button variant="outline" size="sm" onClick={() => void query.refetch()}>{tr("Повторить", "Retry")}</Button>
  </div>;
  return query.isPending ? <p role="status">{tr("Загрузка…", "Loading…")}</p> : null;
}

export function useDirectory<T extends string>(
  { search, change }: DirectoryProps, sorts: readonly T[], fields: Record<string, string>,
  table: string, columns: [label: string, ...associatedFields: string[]][],
) {
  const [privateFields, setPrivate] = useState<Record<string, string>>({});
  const visibility = useColumnVisibility(`directory.${table}`);
  const apply = useRef<HTMLButtonElement>(null);
  const hidden = new Set<string>();
  const headers = columns.map(([label, ...keys], index) => {
    if (!index || visibility.columnVisibility[index] !== false) return label;
    for (const key of keys) hidden.add(key);
    return null;
  });
  const { page = 1, size = 10, direction = "desc", filters = {} } = search;
  const sort = sorts.find(field => field === search.order) ?? sorts[0]!;
  const criteria: Record<string, string> = {};
  for (const key of Object.keys(fields)) {
    const value = publicFields[key] ? filters[key] : privateFields[key];
    if (value) criteria[key] = value;
  }
  const reset = (next: DirectorySearch) => change({ ...search, detail: undefined, page: 1, ...next });
  function remove(key: string) {
    const next = { ...(publicFields[key] ? filters : privateFields) };
    delete next[key];
    if (publicFields[key]) reset({ filters: Object.keys(next).length ? next : undefined });
    else { setPrivate(next); reset({}); }
    apply.current?.focus();
  }
  const controls = <div className="space-y-3 text-sm">
    <details className="w-fit max-w-full" onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.currentTarget.open = false;
      event.currentTarget.querySelector("summary")?.focus();
    }}>
      <summary className="cursor-pointer font-medium">{tr("Столбцы", "Columns")}</summary>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        {columns.map(([label], index) => index > 0 && <label key={label} className="flex items-center gap-1">
          <input type="checkbox" aria-label={label} checked={headers[index] !== null}
            onChange={event => visibility.onColumnVisibilityChange({ ...visibility.columnVisibility, [index]: event.target.checked })} />
          {label}
        </label>)}
        <Button type="button" size="sm" variant="outline" disabled={visibility.isDefault} onClick={visibility.reset}>
          {tr("Сбросить столбцы", "Reset columns")}
        </Button>
      </div>
    </details>
    <form className="flex flex-wrap items-end gap-2" autoComplete="off" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const local: Record<string, string> = {}, shared: Record<string, string> = {};
      for (const key of Object.keys(fields)) {
        const raw = String(data.get(key) ?? "");
        const value = key.endsWith("Id") ? raw : raw.trim();
        if (value) (publicFields[key] ? shared : local)[key] = value;
      }
      setPrivate(local);
      reset({ filters: shared });
    }}>
      {Object.entries(fields).map(([field, label]) => <label key={`${field}:${criteria[field] ?? ""}`}
        hidden={hidden.has(field)} className="min-w-36 flex-1">{label}
        {field === "kind" ? <select name={field} className={inputStyle} defaultValue={criteria[field] ?? ""}>
          <option value="">{tr("Все", "Any")}</option><option value="individual">{tr("Человек", "Individual")}</option>
          <option value="group">{tr("Группа", "Group")}</option>
        </select> : <input name={field} type={field === "createdAt" ? "date" : "search"} className={inputStyle}
          maxLength={field.endsWith("Id") ? 512 : 500} defaultValue={criteria[field] ?? ""} />}
      </label>)}
      <Button size="sm" type="submit" ref={apply}>{tr("Применить фильтры", "Apply filters")}</Button>
      <Button size="sm" type="button" variant="outline" onClick={event => {
        event.currentTarget.form?.reset(); setPrivate({}); reset({ filters: undefined });
      }}>{tr("Очистить", "Clear")}</Button>
    </form>
    <div className="flex flex-wrap items-end gap-2">
      {Object.entries(criteria).map(([key, value]) => <button type="button" key={key}
        aria-label={`${tr("Снять фильтр", "Remove filter")}: ${fields[key]}`}
        className="max-w-full rounded-md border bg-muted px-2 py-1 text-left [overflow-wrap:anywhere]"
        onClick={() => remove(key)} onKeyDown={event => {
          if (event.target !== event.currentTarget || (event.key !== "Delete" && event.key !== "Backspace")) return;
          event.preventDefault();
          remove(key);
        }}>{fields[key]}: {value} ×</button>)}
      <label>{tr("Сортировать", "Sort by")}<select aria-label={tr("Сортировать", "Sort by")} className={inputStyle} value={sort} onChange={event => reset({ order: event.target.value })}>
        {sorts.map(field => <option key={field} value={field}>{fields[field] ?? ({
          createdAt: tr("Дата создания", "Created"), disbursedAt: tr("Дата выдачи", "Disbursed"),
          amount: tr("Сумма", "Amount"), type: "Event type", processingState: "Processing state", sourceEventId: "Source event ID",
        } as Record<string, string>)[field] ?? field}</option>)}
      </select></label>
      <button className="h-8 underline underline-offset-4" onClick={() => reset({ direction: direction === "asc" ? "desc" : "asc" })}>
        {direction === "asc" ? tr("По возрастанию", "Ascending") : tr("По убыванию", "Descending")}
      </button>
      <Button type="button" size="sm" variant="outline" disabled={!search.order && !search.direction}
        onClick={() => reset({ order: undefined, direction: undefined })}>{tr("Сбросить сортировку", "Reset sort")}</Button>
      <label className="ml-auto">{tr("На странице", "Per page")}<select className={inputStyle} value={size} onChange={event => reset({ size: Number(event.target.value) })}>
        {sizes.map(n => <option key={n}>{n}</option>)}
      </select></label>
    </div>
  </div>;
  return { input: { ...criteria, page, pageSize: size, sort, direction }, controls, columns: headers,
    detail: (id?: string) => change({ ...search, detail: id }),
    pager(total: number) {
      const last = Math.max(1, Math.ceil(total / size));
      const go = (n: number) => change({ ...search, page: n, detail: undefined });
      return <nav className="flex flex-wrap items-center gap-2 text-sm tabular-nums" aria-label={tr("Страницы", "Pages")}>
        <span role="status" className="mr-auto">{tr("Всего", "Total")}: {total}</span>
        <Button size="sm" variant="outline" disabled={page === 1} onClick={() => go(1)}>{tr("Первая", "First")}</Button>
        <Button size="sm" variant="outline" disabled={page === 1} onClick={() => go(page - 1)}>{tr("Назад", "Previous")}</Button>
        <form key={`${page}-${last}`} className="flex items-center gap-1" onSubmit={event => {
          event.preventDefault(); go(Number(new FormData(event.currentTarget).get("page")));
        }}>
          <input className="h-8 w-20 rounded-md border px-2" name="page" aria-label={tr("Страница", "Page")} type="number" required min={1} max={last} defaultValue={page} />
          / {last}<Button size="sm" variant="ghost" type="submit">{tr("Перейти", "Go")}</Button>
        </form>
        <Button size="sm" variant="outline" disabled={page >= last} onClick={() => go(page + 1)}>{tr("Далее", "Next")}</Button>
        <Button size="sm" variant="outline" disabled={page === last} onClick={() => go(last)}>{tr("Последняя", "Last")}</Button>
      </nav>;
    } };
}

export function DirectoryTable<T extends { id: string }>({ query, columns, cells, pager }: {
  query: QueryState & { data?: { total: number; rows: T[] } }; columns: (string | null)[];
  cells: (row: T) => ReactNode[]; pager: (total: number) => ReactNode;
}) {
  if (query.error || !query.data) return <ReadState query={query} />;
  return <>
    {!query.data.rows.length ? <p role="status">{tr("Нет записей. Измените фильтры или страницу.", "No records. Change the filters or page.")}</p> :
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-left text-[13px] tabular-nums">
          <thead className="bg-muted/50"><tr>{columns.map(label => label && <th key={label} scope="col" className="px-3 py-2 font-medium whitespace-nowrap">{label}</th>)}</tr></thead>
          <tbody>{query.data.rows.map(row => <tr key={row.id} className="border-t align-top hover:bg-muted/30">
            {cells(row).map((value, i) => columns[i] && <td key={columns[i]} className="min-w-24 px-3 py-2 [overflow-wrap:anywhere]">{value ?? "—"}</td>)}
          </tr>)}</tbody>
        </table>
      </div>}
    {pager(query.data.total)}
  </>;
}

// A synchronous latch closes the gap before React can disable the control.
// A refusal is never replayed, including after a revision conflict.
export function usePartnerAction({ projectId, userId }: Pick<DirectoryProps, "projectId" | "userId">) {
  const workspaceId = useUrlWorkspaceId();
  const client = useQueryClient();
  const latch = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run<K extends ConsoleOperation>(operation: K, input: ConsoleRequest<K>, done?: (result: ConsoleResponse<K>) => void) {
    if (latch.current) return;
    latch.current = true; setBusy(true); setError("");
    const refresh = () => client.invalidateQueries({
      queryKey: ["console", workspaceId],
      predicate: ({ queryKey: key }) => {
        const scope = key[3] as { projectId?: string; expectedUserId?: string } | undefined;
        return String(key[2]).startsWith("partner.") && scope?.projectId === projectId &&
          (!scope.expectedUserId || scope.expectedUserId === userId);
      },
    });
    try {
      const result = await consoleClient(workspaceId, operation, input, projectId, { expectedUserId: userId });
      await refresh();
      if (mounted.current) done?.(result);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : tr("Изменение не сохранено.", "Change not saved."));
      // Another operator may already have disbursed the reward or resolved
      // the event. Refresh both the detail and its list before re-enabling.
      if (reason instanceof ConsoleError && reason.status === 409) await refresh();
      if (reason instanceof ConsoleError && (reason.status === 401 || reason.status === 403))
        await client.invalidateQueries({ queryKey: ["workspace-role", workspaceId] });
    } finally { latch.current = false; setBusy(false); }
  }
  return { run, busy, notice: error ? <p role="alert" className="text-danger">{error}</p> : null };
}
