import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Button } from "@refref/ui/components/ui/button";
import { useIsWorkspaceAdmin } from "@refref/ui/hooks/use-workspace-admin";
import { config } from "../../lib/config";
import { useConsoleQuery, useUrlWorkspaceId } from "../../lib/console";
import { groupById } from "../../lib/customer-rows";
import { formatPartnerDate, tr } from "../../lib/partner-language";
import { DirectoryAccess, DirectoryNav, DirectoryTable, linkStyle, ReadState, useDirectory, usePartnerAction, type DirectoryProps } from "./directory";

export function CustomerDirectory(props: DirectoryProps) {
  return <DirectoryAccess><CustomerRows {...props} /></DirectoryAccess>;
}

function CustomerRows(props: DirectoryProps) {
  const { projectId, userId } = props;
  const workspaceId = useUrlWorkspaceId();
  const view = useDirectory(props, ["createdAt", "name", "email", "externalId"] as const, {
    name: tr("Имя", "Name"), email: "Email", externalId: tr("Внешний ID", "External ID"), kind: tr("Вид", "Kind"), createdAt: tr("Создан (UTC)", "Created (UTC)"),
  }, "customers", [[tr("Клиент", "Customer")], ["Email", "email"], [tr("Внешний ID", "External ID"), "externalId"],
    [tr("Вид", "Kind"), "kind"], [tr("Создан", "Created"), "createdAt"]]);
  const query = useConsoleQuery("customers.directory", view.input, projectId, { expectedUserId: userId });
  return <section className="flex-1 space-y-4 overflow-auto p-5">
    <h1 className="text-xl font-semibold">{tr("Клиенты", "Customers")}</h1>
    <DirectoryNav {...props} single />
    {view.controls}
    <DirectoryTable query={query} pager={view.pager} columns={view.columns}
      cells={row => [<Link className={linkStyle} to="/$workspaceId/$projectId/participants/$id" params={{ workspaceId, projectId, id: row.id }}>
        {row.name || row.id}</Link>, row.email, row.externalId, row.kind, formatPartnerDate(row.createdAt)]} />
  </section>;
}

function ShareLink({ path, active }: { path: string; active: boolean }) {
  const [notice, setNotice] = useState("");
  const url = `${config.partnerOrigin}${path}`;
  if (!active) return <span className="text-muted-foreground">{path}</span>;
  return <div className="flex flex-wrap items-center gap-2">
    <a className={linkStyle} href={url} target="_blank" rel="noreferrer">{url}</a>
    <Button size="sm" variant="outline" onClick={async () => {
      try { await navigator.clipboard.writeText(url); setNotice(tr("Скопировано", "Copied")); }
      catch { setNotice(tr("Выделите ссылку и скопируйте вручную.", "Select the link and copy it manually.")); }
    }}>{tr("Копировать", "Copy")}</Button>
    <span role="status">{notice}</span>
  </div>;
}

export function PartnerCustomer({ projectId, id, userId }: { projectId: string; id: string; userId: string }) {
  const workspaceId = useUrlWorkspaceId();
  const admin = useIsWorkspaceAdmin() === true;
  const action = usePartnerAction({ projectId, userId });
  const query = useConsoleQuery("partner.customer", { id }, projectId, { expectedUserId: userId });
  if (!query.data || query.error) return <ReadState query={query} />;
  const { referralCount, eventsCount, recentReferrals, codes, links } = query.data;
  const byCode = groupById(links, link => link.codeId);
  return <section className="space-y-4 text-sm [overflow-wrap:anywhere]">
    <h2 className="text-base font-semibold">{tr("Партнёрская история", "Partner history")}</h2>
    <p>{tr("Приглашения", "Outgoing referrals")}: {referralCount} · {tr("События", "Events")}: {eventsCount}</p>
    {recentReferrals.length > 0 && <div>
      <h3 className="font-medium">{tr("Последние приглашения", "Recent referrals")}</h3>
      <ul className="divide-y">{recentReferrals.map(row => <li key={row.id} className="flex flex-wrap justify-between gap-2 py-2">
        <Link className={linkStyle} to="/$workspaceId/$projectId/developers" params={{ workspaceId, projectId }}
          search={{ tab: "events", directory: "partner", filters: { referralId: row.id } }}>{row.name || row.email || row.id}</Link>
        {row.name && row.email && <span>{row.email}</span>}
        <span>{tr("Внешний ID", "External ID")}: {row.externalId}</span>
        {formatPartnerDate(row.createdAt)}
      </li>)}</ul>
    </div>}
    <h3 className="font-medium">{tr("Коды и ссылки", "Codes and links")}</h3>
    {action.notice}
    {!codes.length && <p>{tr("У клиента пока нет партнёрских кодов.", "This customer has no partner codes.")}</p>}
    <ul className="divide-y">{codes.map(row => <li key={row.codeId} className="space-y-2 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <strong>{row.code}</strong>{row.isActive ? tr("Включён", "Active") : tr("Выключен", "Disabled")}
        <Link className={linkStyle} to="/$workspaceId/$projectId/partners/$programId" params={{ workspaceId, projectId, programId: row.programId }}>{row.programId}</Link>
        {admin && <Button size="sm" variant="outline" disabled={action.busy || query.isFetching}
          onClick={() => void action.run("partner.setCodeActive", { codeId: row.codeId, isActive: !row.isActive })}>
          {row.isActive ? tr("Выключить", "Disable") : tr("Включить", "Enable")} {row.code}
        </Button>}
      </div>
      <ShareLink path={`/r/${encodeURIComponent(row.code)}`} active={row.isActive} />
      {byCode.get(row.codeId)?.map(link => <ShareLink key={`${link.productSlug}/${link.slug}`}
        path={`/r/${encodeURIComponent(link.productSlug)}/${encodeURIComponent(link.slug)}`} active={row.isActive} />)}
    </li>)}</ul>
  </section>;
}
