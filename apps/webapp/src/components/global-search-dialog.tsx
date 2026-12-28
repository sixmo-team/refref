import { useState } from "react";
import {
  IconListDetails,
  IconSearch,
  IconSettings,
  IconUsers,
} from "@tabler/icons-react";
import { useRouteContext, useRouter } from "@tanstack/react-router";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@refref/ui/components/ui/command";
import { useDebounce } from "@refref/ui/hooks/use-debounce";
import { useIsWorkspaceAdmin } from "@refref/ui/hooks/use-workspace-admin";
import { searchSettingsPages } from "../lib/settings-pages";
import {
  projectHref,
  useConsoleQuery,
  useUrlWorkspaceId,
} from "../lib/console";
import { participantLabel } from "./record-links";

/** The search dialog; `global-search.tsx` loads it on the first open. */
export default function GlobalSearchDialog({
  projectId,
  open,
  setOpen,
}: {
  projectId: string;
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  const workspaceId = useUrlWorkspaceId();
  const [search, setSearch] = useState("");
  const query = search.trim();
  const debouncedSearch = useDebounce(query, 300);
  const admin = useIsWorkspaceAdmin();
  const userId = useRouteContext({ from: "/_app", select: context => context.userId });
  const router = useRouter();

  const { data: matches, isLoading, error } = useConsoleQuery(
    "partner.search",
    { query: debouncedSearch },
    projectId,
    { enabled: open && !!query && query === debouncedSearch, expectedUserId: userId },
  );
  const searchResults = matches && {
    ...matches,
    settingsPages: searchSettingsPages(debouncedSearch, workspaceId, projectId, admin),
  };

  const handleSelect = (url: string) => {
    setOpen(false);
    setSearch("");
    void router.navigate({ href: url });
  };

  return (
    <CommandDialog open={open} onOpenChange={setOpen} shouldFilter={false}>
      <CommandInput
        placeholder="Search participants, programs, and settings..."
        maxLength={100}
        value={search}
        onValueChange={setSearch}
      />
      <CommandList>
        {!query ? (
          <CommandEmpty>Start typing to search...</CommandEmpty>
        ) : query !== debouncedSearch || isLoading ? (
          <CommandEmpty>
            <div className="flex items-center justify-center py-6">
              <IconSearch className="mr-2 h-4 w-4 animate-pulse" />
              <span>Searching...</span>
            </div>
          </CommandEmpty>
        ) : error ? (
          <CommandEmpty>Search unavailable. Try again.</CommandEmpty>
        ) : searchResults ? (
          <>
            {searchResults.participants.length > 0 && (
              <CommandGroup heading="Participants">
                {searchResults.participants.map((participant) => (
                  <CommandItem
                    key={participant.id}
                    value={`participant:${participant.id}`}
                    onSelect={() =>
                      handleSelect(
                        projectHref(
                          workspaceId,
                          projectId,
                          `participants/${encodeURIComponent(participant.id)}`,
                        ),
                      )
                    }
                  >
                    <IconUsers className="mr-2 h-4 w-4" />
                    <div className="flex flex-col">
                      <span>{participantLabel(participant)}</span>
                      {participant.email && <span className="text-xs">{participant.email}</span>}
                      <span className="text-xs text-muted-foreground">
                        {participant.kind} · ID: {participant.id}
                      </span>
                    </div>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}

            {searchResults.programs.length > 0 && (
              <CommandGroup heading="Programs">
                {searchResults.programs.map((program) => (
                  <CommandItem
                    key={`${program.source}:${program.id}`}
                    value={`${program.source}:${program.id}`}
                    onSelect={() =>
                      handleSelect(
                        projectHref(
                          workspaceId,
                          projectId,
                          `${program.source === "partner" ? "partners" : "programs"}/${encodeURIComponent(program.id)}`,
                        ),
                      )
                    }
                  >
                    <IconListDetails className="mr-2 h-4 w-4" />
                    <span>{program.name}</span>
                    <span className="text-muted-foreground ml-auto text-xs">{program.source === "partner" ? "Partner" : "Core"}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}

            {searchResults.settingsPages.length > 0 && (
              <CommandGroup heading="Settings">
                {searchResults.settingsPages.map((setting) => (
                  <CommandItem
                    key={setting.id}
                    onSelect={() => handleSelect(setting.href)}
                  >
                    <IconSettings className="mr-2 h-4 w-4" />
                    <span>{setting.name}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}

            {searchResults.participants.length === 0 &&
              searchResults.programs.length === 0 &&
              searchResults.settingsPages.length === 0 && (
                <CommandEmpty>No results found.</CommandEmpty>
              )}
          </>
        ) : (
          <CommandEmpty>No results found.</CommandEmpty>
        )}
      </CommandList>
    </CommandDialog>
  );
}
