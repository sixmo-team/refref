"use client";

import { hasMemberRole } from "@better-auth-ui/core/plugins/organization";
import { useAuthPlugin } from "@better-auth-ui/react";
import type { Table } from "@tanstack/react-table";
import { Filter, Search, X } from "lucide-react";
import type { ReactNode } from "react";

import { Badge } from "@refref/ui/components/ui/badge";
import { Button, buttonVariants } from "@refref/ui/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@refref/ui/components/ui/dropdown-menu";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@refref/ui/components/ui/input-group";
import { invitationStatusLabel } from "@refref/ui/hooks/use-invitation-list";
import { organizationPlugin } from "@refref/ui/lib/auth/organization-plugin";
import { INVITATION_STATUSES, type organizationTableFeatures } from "@refref/ui/lib/auth/organization-table";
import { OrganizationTableViewOptions } from "@refref/ui/components/auth/organization/organization-table-view-options";

export function OrganizationTableFilters<TData extends { role: string | null }>({
  table,
  columns,
  disabled,
  globalFilter,
  roleFilter,
}: {
  table: Table<typeof organizationTableFeatures, TData>;
  columns: ("role" | "teams" | "createdAt" | "status")[];
  disabled: boolean;
  /** Server-paged members have neither full-list search nor local role counts. */
  globalFilter?: string;
  roleFilter: string;
}) {
  const { localization, roles } = useAuthPlugin(organizationPlugin);
  const roleRows = globalFilter === undefined
    ? undefined
    : table.getColumn("role")?.getFacetedRowModel().flatRows;
  const statusColumn = columns.includes("status") ? table.getColumn("status") : undefined;
  const status = statusColumn?.getFilterValue();
  const statusFilter = INVITATION_STATUSES.find(value => value === status) ?? "all";
  const counts = statusColumn?.getFacetedUniqueValues();

  function renderFilter(id: "role" | "status", value: string, items: ReactNode) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          className={buttonVariants({ size: "sm", variant: "outline" })}
          disabled={disabled}
        >
          <Filter />
          {localization[id]}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuRadioGroup
            value={value}
            onValueChange={(next) =>
              table.getColumn(id)?.setFilterValue(next === "all" ? undefined : next)
            }
          >
            <DropdownMenuRadioItem value="all">{localization.all}</DropdownMenuRadioItem>
            {items}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  function renderBadge(id: "role" | "status", label: ReactNode) {
    return (
      <Badge variant="secondary" className={statusColumn ? "gap-1" : "w-fit gap-1"}>
        {localization[id]}: {label}
        <Button
          aria-label={localization.clear}
          className="size-4 rounded-sm text-muted-foreground"
          onClick={() => table.getColumn(id)?.setFilterValue(undefined)}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <X className="size-3" />
        </Button>
      </Badge>
    );
  }

  const roleBadge = roleFilter !== "all" && renderBadge(
    "role",
    <span className="capitalize">{roles[roleFilter] ?? roleFilter}</span>,
  );
  const statusBadge = statusFilter !== "all" && renderBadge(
    "status",
    invitationStatusLabel(statusFilter, localization),
  );

  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        {globalFilter !== undefined && (
          <InputGroup className="min-w-0 sm:w-[220px]">
            <InputGroupInput
              type="search"
              value={globalFilter}
              onChange={(event) => table.setGlobalFilter(event.target.value)}
              aria-label={localization.search}
              placeholder={localization.search}
              disabled={disabled}
            />
            <InputGroupAddon>
              <Search className="text-muted-foreground" />
            </InputGroupAddon>
          </InputGroup>
        )}
        {renderFilter("role", roleFilter, Object.entries(roles).map(([role, label]) => {
          let count = 0;
          if (roleRows) {
            for (const row of roleRows) if (hasMemberRole(row.original.role, role)) count++;
          }
          return (
            <DropdownMenuRadioItem key={role} value={role}>
              {label}{globalFilter !== undefined && ` (${count})`}
            </DropdownMenuRadioItem>
          );
        }))}
        {statusColumn && renderFilter("status", statusFilter, INVITATION_STATUSES.map((value) => (
          <DropdownMenuRadioItem key={value} value={value}>
            {invitationStatusLabel(value, localization)} ({counts?.get(value) ?? 0})
          </DropdownMenuRadioItem>
        )))}
        <div className="ms-auto">
          <OrganizationTableViewOptions
            columns={columns.map((id) => {
              const column = table.getColumn(id);
              return {
                id,
                label: id === "createdAt" ? localization.invitedAt : localization[id],
                visible: column?.getIsVisible() ?? true,
                onVisibleChange: (visible) => column?.toggleVisibility(visible),
              };
            })}
            disabled={disabled}
            localization={localization}
          />
        </div>
      </div>
      {statusColumn ? (roleBadge || statusBadge) && (
        <div className="flex flex-wrap gap-2">{roleBadge}{statusBadge}</div>
      ) : roleBadge}
    </>
  );
}
