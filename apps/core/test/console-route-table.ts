import { expect } from "vitest";
import {
  appsV1Prefix,
  consoleRoutes,
  pathParams,
  type ConsoleOperation,
} from "@refref/api-contracts/apps/v1";

/** The `requestId` of each error body: the Fastify request id. */
export const requestId = expect.stringMatching(/^rq_[a-z0-9]{16}$/) as unknown;

export interface ConsoleRouteEntry {
  method: "GET" | "POST" | "PUT" | "PATCH";
  /**
   * The full path. Every route starts with `/apps/v1/workspaces/:workspaceId`,
   * and a Project route goes on with `/projects/:projectId`.
   */
  url: string;
  /** Only a Workspace owner or admin can use the route. */
  admin: boolean;
  /** The route names a Project of the Workspace. */
  project: boolean;
}

/** The Workspace and the Project that a Console request names in its path. */
export interface ConsoleScope {
  workspaceId: string;
  /** Only for a Project route. */
  projectId?: string;
}

/** The operations that only a Workspace owner or admin can use. */
const adminOnly: Record<ConsoleOperation, boolean> = {
  "partner.catalog": false,
  "partner.search": false,
  "partner.create": false,
  "partner.get": false,
  "console.invite": false,
  "customers.directory": false,
  "events.directory": false,
  "partner.activity": false,
  "rewards.directory": false,
  "partner.rewards": false,
  "partner.customer": false,
  "partner.event": false,
  "partner.reward": false,
  "partner.breakdown": false,
  "partner.update": false,
  "partner.configure": true,
  "partner.approve": true,
  "partner.archive": true,
  "partner.ruleCreate": true,
  "partner.ruleUpdate": true,
  "partner.ruleToggle": true,
  "partner.ruleRemove": true,
  "partner.ruleReorder": true,
  "partner.eventCreate": true,
  "partner.eventStatus": true,
  "partner.commissionDecision": true,
  "partner.commissionDisburse": true,
  "partner.payoutClaim": true,
  "partner.payouts": true,
  "partner.performance": false,
  "partner.payoutComplete": true,
  "partner.payoutReject": true,
  "partner.list": true,
  "partner.settings": true,
  "partner.publish": true,
  "partner.selfService": true,
  "partner.verifyOwnership": true,
  "partner.enrollReferrer": true,
  "partner.setCodeActive": true,
  // Every member can leave; the service refuses the last owner.
  "workspace.leave": false,
  "workspace.team": false,
  "workspace.updateRole": true,
  "workspace.removeMember": true,
  "project.getAll": false,
  "programTemplates.getAll": false,
  "project.create": true,
  "project.get": false,
  // Every member can edit the Project.
  "project.update": false,
  "project.updateMobileApp": true,
  "project.updateQualifyingEventTypes": true,
  "projectSecrets.get": true,
  "projectSecrets.rotate": true,
  "program.getAll": false,
  "program.create": true,
  "program.getById": false,
  "program.readiness": false,
  "program.publish": true,
  "program.pause": true,
  "program.resume": true,
  "program.end": true,
  "program.updateName": true,
  "program.updateConfig": true,
  "program.duplicate": true,
  "analytics.summary": false,
  "analytics.period": false,
  "participants.getAll": false,
  "participants.getById": false,
  "referrers.getAll": false,
  "referrers.enroll": true,
  "referrers.enrollById": true,
  "referrers.endEnrollment": true,
  "referrers.createRefCode": true,
  "referrers.createLink": true,
  "links.getAll": false,
  "links.update": true,
  "referrals.getAll": false,
  "referrals.getById": false,
  "referrals.record": true,
  "referrals.void": true,
  "events.getAll": false,
  "events.getById": false,
  "events.diagnosis": false,
  "events.purchases": false,
  "events.purchaseTotals": false,
  "rewards.getAll": false,
  "rewards.getById": false,
  "rewards.void": true,
  "rewards.evaluations": false,
  "rewards.adjustments": false,
  "benefitRules.getByProgram": false,
  "benefitRules.create": true,
  "benefitRules.terms": false,
  "benefitRules.publishTerms": true,
  "benefitRules.rename": true,
  "rewards.fulfill": true,
  "rewards.revoke": true,
  "customUnits.getAll": false,
  "customUnits.create": true,
  "customUnits.update": true,
  "customUnits.remove": true,
  "webhooks.getAll": false,
  "webhooks.create": true,
  "webhooks.update": true,
  "webhooks.remove": true,
  "webhooks.rotateSecret": true,
  "webhooks.sendTest": true,
  "webhooks.deliveries": false,
  "webhooks.attempts": false,
  "webhooks.resend": true,
  "search.global": false,
  "deliverySettings.get": false,
  "deliverySettings.update": true,
};

/**
 * The route of each Console operation: the route of the shared
 * `consoleRoutes` table, under `/apps/v1`, with its admin flag.
 */
export const consoleRouteTable = Object.fromEntries(
  (Object.keys(consoleRoutes) as ConsoleOperation[]).map((operation) => [
    operation,
    {
      method: consoleRoutes[operation].method,
      url: `${appsV1Prefix}${consoleRoutes[operation].path}`,
      admin: adminOnly[operation],
      project: pathParams(consoleRoutes[operation].path).includes("projectId"),
    },
  ]),
) as Record<ConsoleOperation, ConsoleRouteEntry>;

/**
 * The request of `operation` as an `app.inject` call: the route path with
 * the Workspace and Project of `scope` and the other parameters, and the
 * other fields in the query string of a GET request or in the JSON body of
 * another request.
 */
export function consoleRequest(
  operation: ConsoleOperation,
  scope: ConsoleScope,
  request: Record<string, unknown> = {},
) {
  const { method, url } = consoleRouteTable[operation];
  const fields = { ...request };
  let path = url;
  for (const name of pathParams(url)) {
    const value =
      name === "workspaceId" || name === "projectId"
        ? scope[name]
        : fields[name];
    delete fields[name];
    if (typeof value !== "string")
      throw new Error(`${operation} needs the path parameter ${name}`);
    path = path.replace(`:${name}`, encodeURIComponent(value));
  }
  return method === "GET"
    ? {
        method,
        url: path,
        query: Object.fromEntries(
          Object.entries(fields).map(([key, value]) => {
            if (typeof value !== "string" && typeof value !== "number")
              throw new Error(`${operation} needs a scalar query value for ${key}`);
            return [key, String(value)];
          }),
        ),
      }
    : { method, url: path, payload: fields };
}
