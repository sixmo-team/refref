import assert from "node:assert/strict";
import { it } from "vitest";
import { callbackPath } from "@refref/types";
import { isConsoleSignup } from "../src/admission.js";

const app = "https://app.test";
const auth = "https://auth.test";
const config = { appURL: app, trustedOrigins: [app, auth] };
const personal = (value: unknown) => isConsoleSignup(value, config, auth);

it("declines accidental workspace provisioning for direct and wrapped portal returns", () => {
  for (const suffix of ["", "/", "?productId=live", "/join/one_2", "/rules/terms_3"]) {
    const portal = app + "/participant-portal" + suffix;
    for (const target of [portal, callbackPath(portal), auth + callbackPath(portal)])
      assert.equal(personal(target), false);
  }
  for (const invalid of [undefined, "", "//app.test/", "/callback?redirectTo=invalid", app + "/participant-portal/join/x?a=1",
    app + "/%70articipant-portal", "https://other.test/account", { enabled: true }])
    assert.equal(personal(invalid), false);
});

it("keeps ordinary Console creation and explicit invitation distinct from portal onboarding", () => {
  for (const page of [app, app + "/projects", "/callback", "/accept-invitation/invite_1", callbackPath(app + "/settings/profile")])
    assert.equal(personal(page), true);
});
