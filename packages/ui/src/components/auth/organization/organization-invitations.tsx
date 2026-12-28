"use client";

import {
  hasMemberRole,
  type OrganizationAuthClient,
} from "@better-auth-ui/core/plugins/organization";
import { useAuth, useAuthPlugin } from "@better-auth-ui/react";
import {
  useCancelInvitation,
  useHasPermission,
} from "@better-auth-ui/react/plugins/organization";
import { useInvitationList, type ListedInvitation } from "@refref/ui/hooks/use-invitation-list";
import { type ComponentProps, useState } from "react";
import { toast } from "sonner";

import { Card } from "@refref/ui/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@refref/ui/components/ui/table";
import { organizationPlugin } from "@refref/ui/lib/auth/organization-plugin";
import { cn } from "@refref/ui/lib/utils";
import { InviteMemberDialog } from "@refref/ui/components/auth/organization/invite-member-dialog";
import { OrganizationInvitationRow } from "@refref/ui/components/auth/organization/organization-invitation-row";
import { OrganizationInvitationRowSkeleton } from "@refref/ui/components/auth/organization/organization-invitation-row-skeleton";
import { OrganizationInvitationsEmpty } from "@refref/ui/components/auth/organization/organization-invitations-empty";
import { OrganizationSortableTableHead } from "@refref/ui/components/auth/organization/organization-sortable-table-head";
import {
  createOrganizationColumnHelper,
  ORGANIZATION_TABLE_PAGE_SIZE,
  useOrganizationTable,
} from "@refref/ui/lib/auth/organization-table";
import { OrganizationTableBulkAction } from "@refref/ui/components/auth/organization/organization-table-bulk-action";
import { OrganizationTablePagination } from "@refref/ui/components/auth/organization/organization-table-pagination";
import { OrganizationTableSelectAll } from "@refref/ui/components/auth/organization/organization-table-selection";
import { useOrganizationTableState } from "@refref/ui/lib/auth/organization-table-state";
import { OrganizationTableFilters } from "@refref/ui/components/auth/organization/organization-table-filters";

// Local change: expiration affects displayed rows, facets and bulk actions together.
const invitationColumnHelper = createOrganizationColumnHelper<ListedInvitation>();
const invitationColumns = invitationColumnHelper.columns([
  invitationColumnHelper.accessor("email", {
    enableHiding: false,
    filterFn: "includesString",
  }),
  invitationColumnHelper.accessor(
    (invitation) => new Date(invitation.createdAt).getTime(),
    { id: "createdAt", enableGlobalFilter: false },
  ),
  invitationColumnHelper.accessor("role", {
    enableGlobalFilter: false,
    filterFn: (row, columnId, value) =>
      hasMemberRole(row.getValue<string>(columnId), String(value)),
  }),
  invitationColumnHelper.accessor("status", {
    enableGlobalFilter: false,
    filterFn: (row, columnId, value) =>
      row.getValue(columnId) === String(value),
  }),
]);
const INVITATION_COLUMN_IDS = ["email", "createdAt", "role", "status"] as const;

/** Props for the `OrganizationInvitations` component. */
export type OrganizationInvitationsProps = {
  className?: string;
};

/**
 * Organization invitations table with invite control and per-row actions.
 */
export function OrganizationInvitations({
  className,
  ...props
}: OrganizationInvitationsProps & ComponentProps<"div">) {
  const { authClient, localization } = useAuth<OrganizationAuthClient>();
  const { localization: organizationLocalization } = useAuthPlugin(organizationPlugin);
  const { invitations, isPending: invitationsPending } = useInvitationList(authClient);

  const canInvite = useHasPermission(authClient, {
    permissions: { invitation: ["create"] },
  });
  const canCancel = useHasPermission(authClient, {
    permissions: { invitation: ["cancel"] },
  });

  const isPending = invitationsPending || canCancel.isPending;
  const tableState = useOrganizationTableState(
    "organizationInvitations",
    ORGANIZATION_TABLE_PAGE_SIZE,
    INVITATION_COLUMN_IDS,
  );
  const { globalFilter, pagination } = tableState;

  const table = useOrganizationTable(
    {
      atoms: tableState.atoms,
      columns: invitationColumns,
      data: invitations,
      enableRowSelection: (row) =>
        canCancel.data?.success === true && row.original.status === "pending",
      globalFilterFn: "includesString",
      getRowId: (invitation) => invitation.id,
    },
    () => null,
  );

  const cancelInvitations = useCancelInvitation(authClient);
  const role = table.getColumn("role")?.getFilterValue();
  const roleFilter = typeof role === "string" ? role : "all";
  const selectedInvitations = table.getSelectedRowModel().rows.filter(row => row.getCanSelect());
  const showSelection = canCancel.data?.success === true;
  const visibleColumnCount = table.getVisibleLeafColumns().length;

  async function cancelSelectedInvitations() {
    const results = await Promise.allSettled(
      selectedInvitations.map((row) =>
        cancelInvitations.mutateAsync({ invitationId: row.original.id }),
      ),
    );
    const canceledCount = results.filter(
      (result) => result.status === "fulfilled",
    ).length;

    if (canceledCount > 0) {
      toast.success(
        organizationLocalization.invitationsCanceled.replace(
          "{{count}}",
          String(canceledCount),
        ),
      );
    }
    table.resetRowSelection(true);
  }

  const [inviteOpen, setInviteOpen] = useState(false);

  return (
    <div className={cn("flex flex-col gap-3", className)} {...props}>
      <h3 className="truncate text-sm font-semibold">
        {organizationLocalization.invitations}
      </h3>

      <div className="flex flex-col gap-4">
        <OrganizationTableFilters
          table={table}
          columns={["createdAt", "role", "status"]}
          disabled={isPending}
          globalFilter={globalFilter}
          roleFilter={roleFilter}
        />

        {selectedInvitations.length > 0 && (
          <OrganizationTableBulkAction
            actionLabel={organizationLocalization.cancelSelectedInvitations}
            cancelLabel={localization.settings.cancel}
            count={selectedInvitations.length}
            description={
              organizationLocalization.cancelSelectedInvitationsDescription
            }
            isPending={cancelInvitations.isPending}
            onConfirm={cancelSelectedInvitations}
            selectedLabel={organizationLocalization.selectedCount}
          />
        )}

        <Card className="p-0">
          <Table aria-label={organizationLocalization.invitations}>
            <TableHeader>
              <TableRow>
                {showSelection && (
                  <TableHead className="w-10">
                    <OrganizationTableSelectAll
                      allSelected={table.getIsAllPageRowsSelected()}
                      disabled={isPending}
                      localization={organizationLocalization}
                      onCheckedChange={(checked) =>
                        table.toggleAllPageRowsSelected(checked)
                      }
                      someSelected={table.getIsSomePageRowsSelected()}
                    />
                  </TableHead>
                )}

                <OrganizationSortableTableHead
                  column={table.getColumn("email")}
                >
                  {localization.auth.email}
                </OrganizationSortableTableHead>

                {table.getColumn("createdAt")?.getIsVisible() && (
                  <OrganizationSortableTableHead
                    column={table.getColumn("createdAt")}
                  >
                    {organizationLocalization.invitedAt}
                  </OrganizationSortableTableHead>
                )}

                {table.getColumn("role")?.getIsVisible() && (
                  <OrganizationSortableTableHead
                    column={table.getColumn("role")}
                  >
                    {organizationLocalization.role}
                  </OrganizationSortableTableHead>
                )}

                {table.getColumn("status")?.getIsVisible() && (
                  <OrganizationSortableTableHead
                    column={table.getColumn("status")}
                  >
                    {organizationLocalization.status}
                  </OrganizationSortableTableHead>
                )}

                <TableHead className="text-end">
                  {organizationLocalization.actions}
                </TableHead>
              </TableRow>
            </TableHeader>

            <TableBody>
              {isPending ? (
                <OrganizationInvitationRowSkeleton />
              ) : !table.getRowModel().rows.length ? (
                <TableRow>
                  <TableCell
                    colSpan={visibleColumnCount + 1 + Number(showSelection)}
                  >
                    <OrganizationInvitationsEmpty
                      isInvitePending={canInvite.isPending}
                      onInvitePress={
                        canInvite.data?.success
                          ? () => setInviteOpen(true)
                          : undefined
                      }
                    />
                  </TableCell>
                </TableRow>
              ) : (
                table
                  .getRowModel()
                  .rows.map((row) => (
                    <OrganizationInvitationRow
                      key={row.original.id}
                      invitation={row.original}
                      selectableRow={showSelection ? row : undefined}
                      showCreatedAt={table
                        .getColumn("createdAt")
                        ?.getIsVisible()}
                      showRole={table.getColumn("role")?.getIsVisible()}
                      showStatus={table.getColumn("status")?.getIsVisible()}
                    />
                  ))
              )}
            </TableBody>
          </Table>
        </Card>

        <OrganizationTablePagination
          canNextPage={table.getCanNextPage()}
          canPreviousPage={table.getCanPreviousPage()}
          disabled={isPending}
          localization={organizationLocalization}
          onFirstPage={() => table.firstPage()}
          onLastPage={() => table.lastPage()}
          onNextPage={() => table.nextPage()}
          onPageSizeChange={(pageSize) => table.setPageSize(pageSize)}
          onPreviousPage={() => table.previousPage()}
          pageCount={table.getPageCount()}
          pageIndex={pagination.pageIndex}
          pageSize={pagination.pageSize}
          rowCount={table.getRowCount()}
          visibleRowCount={table.getRowModel().rows.length}
        />
      </div>

      {canInvite.data?.success && (
        <InviteMemberDialog open={inviteOpen} onOpenChange={setInviteOpen} />
      )}
    </div>
  );
}
