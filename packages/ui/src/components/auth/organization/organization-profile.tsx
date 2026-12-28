"use client";

// Local change: RefRef edits this Better Auth UI registry file. Each edit
// has a `Local change:` comment; keep them after a registry update.

import {
  fieldsWithModelValues,
  getAdditionalFieldDefaultValues,
  getAdditionalFieldSubmitValues,
} from "@better-auth-ui/core";
import type { OrganizationAuthClient } from "@better-auth-ui/core/plugins/organization";
import { useAuth, useAuthPlugin } from "@better-auth-ui/react";
import {
  useActiveOrganization,
  useHasPermission,
  useUpdateOrganization,
} from "@better-auth-ui/react/plugins/organization";
import { useEffect } from "react";
import { toast } from "sonner";

import { Card, CardContent } from "@refref/ui/components/ui/card";
import { Field, FieldLabel } from "@refref/ui/components/ui/field";
import { Skeleton } from "@refref/ui/components/ui/skeleton";
import { organizationPlugin } from "@refref/ui/lib/auth/organization-plugin";
import { cn } from "@refref/ui/lib/utils";
import {
  getAuthAdditionalFieldValidators,
  ProfileNameField,
  useAuthForm,
} from "@refref/ui/components/auth/auth-form";
import { ChangeOrganizationLogo } from "@refref/ui/components/auth/organization/change-organization-logo";
import { SlugField } from "@refref/ui/components/auth/organization/slug-field";

export type OrganizationProfileProps = {
  className?: string;
  hideSlug?: boolean;
};

/**
 * Profile card for the active organization: logo (when enabled), display name, and slug.
 */
export function OrganizationProfile({
  className,
  hideSlug: hideSlugProp,
}: OrganizationProfileProps) {
  const { authClient, localization } = useAuth<OrganizationAuthClient>();
  const {
    additionalFields,
    localization: organizationLocalization,
    hideSlug: pluginHideSlug,
  } = useAuthPlugin(organizationPlugin);
  const hideSlug = hideSlugProp ?? pluginHideSlug ?? false;

  const { data: activeOrganization } = useActiveOrganization(authClient);
  const canUpdate = useHasPermission(authClient, {
    permissions: { organization: ["update"] },
  });

  const { mutateAsync: commitOrganizationUpdate, isPending } =
    useUpdateOrganization(authClient, {
      onSuccess: () =>
        toast.success(organizationLocalization.organizationUpdatedSuccess),
    });

  const form = useAuthForm({
    defaultValues: {
      additionalFields: getAdditionalFieldDefaultValues(additionalFields),
      name: "",
      slug: "",
    },
    onSubmit: async ({ value }) => {
      if (!activeOrganization || !canUpdate.data?.success) return;
      await commitOrganizationUpdate({
        data: {
          ...getAdditionalFieldSubmitValues(
            additionalFields,
            value.additionalFields,
          ),
          // Local change: match the trimmed Workspace name accepted by Core.
          name: value.name.trim(),
          ...(!hideSlug && { slug: value.slug }),
        },
      });
    },
  });

  useEffect(() => {
    if (!activeOrganization) return;
    // Local change: keep the declared defaults. A reset with values makes them
    // the defaults, and the next render puts the declared defaults back on a
    // form that the user has not touched, which empties the field.
    form.reset(
      {
        additionalFields: getAdditionalFieldDefaultValues(
          fieldsWithModelValues(
            additionalFields,
            activeOrganization as Record<string, unknown>,
          ),
        ),
        name: activeOrganization.name,
        slug: activeOrganization.slug,
      },
      { keepDefaultValues: true },
    );
  }, [activeOrganization, additionalFields, form]);

  const nameInputId = `${activeOrganization?.id ?? "org"}-name`;
  const slugInputId = `${activeOrganization?.id ?? "org"}-slug`;
  const formDisabled =
    isPending || canUpdate.isPending || !canUpdate.data?.success;

  return (
    <div>
      <h2 className={cn("mb-3 text-sm font-semibold")}>
        {organizationLocalization.organizationProfile}
      </h2>

      <Card className={className}>
        <CardContent>
          <form.AppForm>
            <form.AuthFormRoot className="flex flex-col gap-4">
              <ChangeOrganizationLogo />

              <ProfileNameField
                form={form}
                fields={{ name: "name" }}
                id={nameInputId}
                label={organizationLocalization.name}
                autoComplete="organization"
                placeholder={organizationLocalization.namePlaceholder}
                disabled={formDisabled}
                fallback={activeOrganization ? undefined : (
                  <Skeleton className="h-8 w-full rounded-md" />
                )}
              />

              {!hideSlug && (activeOrganization ? (
                  <form.AppField name="slug">
                    {(field) => (
                      <SlugField
                        id={slugInputId}
                        value={field.state.value}
                        onChange={field.handleChange}
                        currentSlug={activeOrganization.slug}
                        disabled={formDisabled}
                      />
                    )}
                  </form.AppField>
                ) : (
                  <Field>
                    <FieldLabel>{organizationLocalization.slug}</FieldLabel>
                    <Skeleton className="h-8 w-full rounded-md" />
                  </Field>
                ))}

              {activeOrganization &&
                additionalFields.map((configuredField) => (
                  <form.AppField
                    key={configuredField.name}
                    name={`additionalFields.${configuredField.name}`}
                    validators={getAuthAdditionalFieldValidators(
                      configuredField,
                      localization.auth.fieldRequired,
                    )}
                  >
                    {(field) => (
                      <field.AuthFormAdditionalField
                        field={configuredField}
                        isPending={formDisabled}
                        optionalLabel={localization.settings.optional}
                      />
                    )}
                  </form.AppField>
                ))}

              {(canUpdate.isPending || canUpdate.data?.success) && (
                <form.AuthFormSubmitButton
                  disabled={formDisabled || !activeOrganization}
                  size="sm"
                  className="mt-1 w-fit"
                >
                  {localization.settings.saveChanges}
                </form.AuthFormSubmitButton>
              )}
            </form.AuthFormRoot>
          </form.AppForm>
        </CardContent>
      </Card>
    </div>
  );
}
