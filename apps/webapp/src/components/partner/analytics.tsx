import { useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { MetricChart } from "@refref/ui/components/metric-chart";
import { Button } from "@refref/ui/components/ui/button";
import { formatCount } from "@refref/ui/lib/format";
import { useConsoleQuery, usePartnerPrograms, useUrlWorkspaceId } from "../../lib/console";
import { tr } from "../../lib/partner-language";
import { inputStyle, linkStyle, ReadState } from "./directory";

type Range = { days: number } | { startDate: string; endDate: string };
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
function month(previous: boolean) {
  const now = new Date();
  const year = now.getUTCFullYear(), index = now.getUTCMonth() - Number(previous);
  return { startDate: date(Date.UTC(year, index, 1)), endDate: date(previous ? Date.UTC(year, index + 1, 0) : now.getTime()) };
}

export function PartnerAnalytics({ projectId, programId, userId }: { projectId: string; programId?: string; userId: string }) {
  const workspaceId = useUrlWorkspaceId();
  const navigate = useNavigate();
  const admitted = usePartnerPrograms(projectId);
  const catalog = useConsoleQuery("partner.catalog", {}, projectId, { enabled: admitted, expectedUserId: userId });
  const [period, setPeriod] = useState("30");
  const [range, setRange] = useState<Range>({ days: 30 });
  const [invalidRange, setInvalidRange] = useState(false);
  const query = useConsoleQuery("partner.performance", { ...range, programId }, projectId, { expectedUserId: userId });
  const { data } = query;
  const ratio = data?.participants ? 100 * data.referrals / data.participants : 0;
  const params = { workspaceId, projectId };
  return <section className="flex-1 space-y-5 overflow-auto p-5 text-sm tabular-nums">
    <nav className="flex flex-wrap gap-4">
      <Link to="/$workspaceId/$projectId/analytics" params={params} search={{}} className={linkStyle}>
        {tr("Основная аналитика", "Native analytics")}</Link>
      <Link to="/$workspaceId/$projectId/programs" params={params} className={linkStyle}>{tr("Программы", "Programs")}</Link>
      {programId && <Link to="/$workspaceId/$projectId/analytics" params={params} search={{ source: "partner" }} className={linkStyle}>
        {tr("Все партнёрские направления", "All partner referrals")}</Link>}
    </nav>
    <h1 className="text-xl font-semibold [overflow-wrap:anywhere]">{tr("Партнёрские направления", "Partner referrals")}
      {programId && ` · ${tr("Программа", "Program")} ${programId}`}</h1>
    <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
      event.preventDefault();
      if (period !== "custom") return;
      const fields = new FormData(event.currentTarget);
      const startDate = String(fields.get("startDate")), endDate = String(fields.get("endDate"));
      // Date inputs yield ISO calendar days. Include both UTC endpoints.
      const days = (Date.parse(endDate) - Date.parse(startDate)) / 86_400_000 + 1;
      if (!(days >= 1 && days <= 365)) return setInvalidRange(true);
      setInvalidRange(false);
      setRange({ startDate, endDate });
    }}>
      {admitted && (catalog.error || !catalog.data ? <ReadState query={catalog} /> :
        <label>{tr("Программа", "Program")}
          <select name="reportProgram" className={inputStyle} value={programId ?? ""}
            onChange={event => void navigate({ to: "/$workspaceId/$projectId/analytics", params,
              search: { source: "partner", partnerProgramId: event.target.value || undefined } })}>
            <option value="">{tr("Все партнёрские направления", "All partner referrals")}</option>
            {programId && !catalog.data.some(program => program.id === programId) && <option disabled value={programId}>{programId}</option>}
            {catalog.data.map(program => <option key={program.id} value={program.id}>{program.name} · {program.status}</option>)}
          </select>
        </label>)}
      <label>{tr("Период графика (UTC)", "Chart period (UTC)")}
        <select name="reportRange" className={inputStyle} value={period} onChange={event => {
          const choice = event.target.value;
          setPeriod(choice);
          setInvalidRange(false);
          if (choice !== "custom") setRange(choice === "previous" || choice === "current"
            ? month(choice === "previous") : { days: Number(choice) });
        }}>
          {[7, 30, 60, 90].map(days => <option key={days} value={days}>{days} {tr("дней", "days")}</option>)}
          <option value="current">{tr("Этот месяц", "This month")}</option>
          <option value="previous">{tr("Прошлый месяц", "Previous month")}</option>
          <option value="custom">{tr("Указать даты", "Custom dates")}</option>
        </select>
      </label>
      {period === "custom" && <>
        <label>{tr("С", "From")}<input type="date" name="startDate" className={inputStyle} required /></label>
        <label>{tr("По", "Through")}<input type="date" name="endDate" className={inputStyle} required /></label>
        <Button size="sm" type="submit">{tr("Применить даты", "Apply dates")}</Button>
      </>}
    </form>
    {invalidRange ? <p role="alert">{tr("Выберите от 1 до 365 последовательных дат UTC.", "Choose 1 to 365 consecutive UTC dates.")}</p>
      : query.error || !data ? <ReadState query={query} /> : <>
      <div className="border-y py-4">
        {data.series.some(row => row.referrals) ? <MetricChart label={tr("Направления", "Referrals")}
          values={data.series.map(row => row.referrals)} labels={data.series.map(row => row.date)} format={formatCount} />
          : <p>{tr("За период направлений нет", "No referrals in this period")}</p>}
      </div>
      <h2 className="font-semibold">{tr("Всего за всё время · динамика за 30 дней к предыдущим 30", "All time · last 30 days vs. prior 30")}</h2>
      <dl className="grid max-w-xl grid-cols-[1fr_auto] gap-x-4 gap-y-2">
        <dt>{tr("Участники проекта", "Project participants")}</dt><dd>{formatCount(data.participants)} ({data.participantTrend.toFixed(1)}%)</dd>
        <dt>{tr("Направления", "Referrals")}</dt><dd>{formatCount(data.referrals)} ({data.referralTrend.toFixed(1)}%)</dd>
        {!programId && <><dt>{tr("Направления / участники проекта", "Referrals / project participants")}</dt><dd>{ratio.toFixed(1)}%</dd></>}
      </dl>
      <h2 className="font-semibold">{tr("Лидеры по направлениям", "Top referrers")}</h2>
      <ol className="max-w-xl divide-y">
        {data.top.map(person => <li key={person.id} className="flex justify-between gap-4 py-2 [overflow-wrap:anywhere]">
          <span>{person.name || person.email || person.id}
            {person.name && person.email && <span className="block text-muted-foreground">{person.email}</span>}
          </span><span>{formatCount(person.referralCount)}</span></li>)}
      </ol>
    </>}
  </section>;
}
